import { createHash, randomBytes } from 'node:crypto';
import { PassThrough, Readable } from 'node:stream';

import {
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
  Optional,
  RequestMethod,
  StreamableFile,
} from '@nestjs/common';
import { PATH_METADATA, VERSION_METADATA } from '@nestjs/common/constants';
import { ApplicationConfig, ModuleRef } from '@nestjs/core';
import { RoutePathFactory } from '@nestjs/core/router/route-path-factory';
import type { Connection } from 'mongoose';

import { accessDeniedException } from '../../common/exceptions/access-denied.exception.js';
import { FRAMEWORK_SECRET_FIELDS } from '../../common/helpers/redact-secrets.helper.js';
import type { IDownloadTickets } from '../../common/interfaces/server-options.interface.js';
import type { DataStore, Where } from '../../common/persistence/data-store.interface.js';
import { isWellFormedId } from '../../common/persistence/id-format.js';
import { InjectStore } from '../../common/persistence/inject-store.decorator.js';
import { InjectConnection, newObjectId } from '../../common/persistence/mongo/mongoose-compat.js';
import { getStoreToken } from '../../common/persistence/persistence.tokens.js';
import { ConfigService } from '../../common/services/config.service.js';
import {
  getTenantContextResolver,
  type ResolvedTenantContext,
} from '../../common/services/core-tenant-context.registry.js';
import { RequestContext } from '../../common/services/request-context.service.js';
import { getApiTokenContext } from '../api-token/core-api-token.helpers.js';
import { getBetterAuthSqlStore } from '../better-auth/core-better-auth-sql.registry.js';
import { ErrorCode } from '../error-code/error-codes.js';
import {
  DOWNLOAD_TICKET_DEFAULTS,
  DOWNLOAD_TICKET_MODEL,
  DOWNLOAD_TICKET_OPTIONS,
  DOWNLOAD_TICKET_PAYLOAD_LIMIT,
  DOWNLOAD_TICKET_PRODUCER_NAME_LENGTH,
  DOWNLOAD_TICKET_TOKEN_BYTES,
  DOWNLOAD_TICKET_TOKEN_PATTERN,
} from './core-download-ticket.constants.js';
import type { CoreDownloadTicket } from './core-download-ticket.models.js';
import {
  resolveDownloadTicketInvalidLinkPage,
  type ResolvedDownloadTicketInvalidLinkPage,
} from './core-download-ticket-page.helper.js';

/**
 * The tenant scope a ticket keeps from the issuing request (see {@link CoreDownloadTicketService.issuingScope}): one
 * tenant, the user's memberships, the administrator bypass, or none
 */
export type DownloadTicketScope = 'admin' | 'none' | 'tenant' | 'tenants';

/** The user a ticket was issued to, loaded again when it is redeemed: current roles, no secrets */
export interface DownloadTicketUser {
  [field: string]: unknown;
  hasRole: (roles: string | string[]) => boolean;
  id: string;
  roles: string[];
}

/** What a producer receives when its ticket is redeemed */
export interface DownloadProducerContext<P = unknown> {
  /** The payload the ticket was issued with */
  payload: P;
  /** For `CrudService` calls on behalf of the user: `{ currentUser: user }` */
  serviceOptions: { currentUser: DownloadTicketUser };
  /** Aborted when the client goes away while the producer runs */
  signal: AbortSignal;
  /** The tenant the ticket was issued in, checked again against an active membership; absent without one */
  tenantId?: string;
  /** Without a bound tenant under multi-tenancy: the user's active memberships */
  tenantIds?: string[];
  /** The user's role in `tenantId` */
  tenantRole?: string;
  /** The ticket, without its token */
  ticket: { createdAt: Date; expiresAt: Date; id: string; producer: string };
  /** The user the ticket was issued to, loaded again: current roles, no secrets */
  user: DownloadTicketUser;
}

/** What a producer answers: the content and how it is named */
export interface DownloadContent {
  /**
   * The content: a buffer or string (sent at once) or a stream (piped) — a Node `Readable`, a `StreamableFile`, or a
   * stream of another implementation (`readable-stream`, which archiver uses; a legacy `Stream`)
   */
  body: Buffer | NodeJS.ReadableStream | Readable | StreamableFile | string | Uint8Array;
  /** `Content-Type` @default 'application/octet-stream' (from a StreamableFile: its own type) */
  contentType?: string;
  /** The name the browser saves the file under */
  filename: string;
  /** The length in bytes, when known; for a buffer or string it is measured */
  size?: number;
}

/**
 * Builds the content of a download when its ticket is redeemed — not before, so the work (a PDF rendered by a
 * headless browser, an archive) is done only for a link somebody opens. Runs inside a request context with the
 * ticket's user and tenant, so `CrudService` calls, the Mongoose plugins and the tenant filter decide as for a request
 * of that user. Answer `null` when the thing to download no longer exists (404); throw an `HttpException` to answer
 * with its status. A thrown error releases the ticket, so the same link may be tried again until it expires.
 */
export type DownloadProducer<P = any> = (
  context: DownloadProducerContext<P>,
) => DownloadContent | null | Promise<DownloadContent | null | undefined> | undefined;

/** Options of {@link CoreDownloadTicketService.issue} */
export interface IssueDownloadTicketOptions {
  /**
   * The tenant the ticket is redeemed in. Default: the validated tenant of the current request — only when `user` is
   * the request's user. `null` issues it without a tenant. Checked again against an active membership at redeem
   */
  tenantId?: null | string;
  /** Lifetime in minutes, at most `downloadTickets.maxTtlMinutes` @default downloadTickets.ttlMinutes (15) */
  ttlMinutes?: number;
  /** The user the ticket is for. Default: the user of the current request */
  user?: { id: string };
}

/** An issued ticket. The token is returned only here and never stored */
export interface IssuedDownloadTicket {
  expiresAt: Date;
  id: string;
  /** The redeem route of the token, as Nest registered it (global prefix and version included) */
  path: string;
  token: string;
  /** `path` on the origin of `baseUrl`; absent without a usable `baseUrl` */
  url?: string;
}

/** A redeemed download, ready to send */
export interface ResolvedDownloadContent {
  /** Set for content sent at once */
  buffer?: Buffer;
  contentType: string;
  filename: string;
  size?: number;
  /** Set for content that is piped */
  stream?: Readable;
}

/** Options `CoreDownloadTicketModule.forRoot()` hands the service */
export interface DownloadTicketModuleOptions {
  /** The controller registered for the redeem route */
  controller?: new (...args: any[]) => unknown;
}

/** The numbers of `downloadTickets`, each invalid value replaced by its default */
export interface ResolvedDownloadTicketSettings {
  /** The HTML page for an invalid link (`invalidLinkPage`, 12.20.0) */
  invalidLinkPage: ResolvedDownloadTicketInvalidLinkPage;
  maxTtlMinutes: number;
  ttlMinutes: number;
}

function positiveOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

/**
 * `downloadTickets` with every default applied. An invalid lifetime (0, negative, not a number) falls back to its
 * default, never to "unlimited": a download link is a bearer credential. `ttlMinutes` is held to `maxTtlMinutes`
 */
export function resolveDownloadTicketSettings(config: IDownloadTickets = {}): ResolvedDownloadTicketSettings {
  const maxTtlMinutes = positiveOr(config.maxTtlMinutes, DOWNLOAD_TICKET_DEFAULTS.maxTtlMinutes);
  return {
    invalidLinkPage: resolveDownloadTicketInvalidLinkPage(config.invalidLinkPage),
    maxTtlMinutes,
    ttlMinutes: Math.min(positiveOr(config.ttlMinutes, DOWNLOAD_TICKET_DEFAULTS.ttlMinutes), maxTtlMinutes),
  };
}

/** SHA-256 of a token, hex — what the store keeps instead of the token */
export function hashDownloadToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** A `Content-Type` a producer named, or `application/octet-stream` when it is not a plain media type */
const MEDIA_TYPE = /^[\w!#$&^.+-]+\/[\w!#$&^.+-]+(?:\s*;\s*[\w!#$&^.+-]+=(?:[\w!#$&^.+-]+|"[^"\\\r\n]*"))*$/;

/** The user model whose store a ticket's user is loaded from on a SQL database */
const DOWNLOAD_TICKET_USER_MODEL = 'User';

/**
 * One-time download links (`downloadTickets` config): a signed-in user asks for a link, the link works once, for a
 * few minutes, without a session — what a browser download, an `<a href>` in an app or a link an AI client shows
 * needs, where no `Authorization` header goes along.
 *
 * - **Issue** ({@link issue}) inside a request: the ticket remembers the user and the request's tenant scope (one tenant,
 *   the memberships, the administrator bypass or none — {@link issuingScope}), a registered producer and its payload. Only the SHA-256 of the 256-bit token is stored. A request authenticated by
 *   an API token gets 403: the link would be redeemed with rights the token does not carry.
 * - **Redeem** (`GET /<path>/<token>`, public): the ticket is claimed with one atomic statement, so of two requests
 *   exactly one gets it. The user is loaded again (gone → refused), the tenant scope is checked again and never widened
 *   ({@link resolveTenantScope}), and the producer runs inside a request context with that user and tenant — `CrudService`, the Mongoose
 *   plugins and the tenant filter decide as for a request of that user. A producer that throws releases the ticket,
 *   so the link may be tried again until it expires; one that answered deletes it.
 * - **One answer** for an unknown, used, expired or no longer authorized link: 404 `#LTNS_0504`.
 *
 * Register producers in a project module's `onModuleInit()`:
 *
 * ```typescript
 * constructor(private readonly downloadTickets: CoreDownloadTicketService, private readonly offers: OfferService) {}
 *
 * onModuleInit() {
 *   this.downloadTickets.registerProducer<{ offerId: string }>('offer-pdf', async ({ payload, serviceOptions }) => {
 *     const offer = await this.offers.get(payload.offerId, serviceOptions); // the user's rights apply
 *     return { body: await this.offers.renderPdf(offer), contentType: 'application/pdf', filename: `${offer.title}.pdf` };
 *   });
 * }
 * ```
 *
 * Extend it and register the subclass with `CoreModule.forRoot(env, { downloadTickets: { service } })` — e.g. override
 * {@link mayRedeem} for a project's own account lock, or {@link ticketUrl} behind a proxy that strips a path prefix.
 */
@Injectable()
export class CoreDownloadTicketService implements OnModuleInit {
  protected readonly logger = new Logger(CoreDownloadTicketService.name);
  protected readonly producers = new Map<string, DownloadProducer>();
  protected readonly settings: ResolvedDownloadTicketSettings;
  /** The redeem route with `:token`, computed once */
  protected redeemPathTemplate?: string;

  constructor(
    @InjectStore(DOWNLOAD_TICKET_MODEL) protected readonly store: DataStore<CoreDownloadTicket>,
    @Optional() @InjectConnection() protected readonly connection?: Connection,
    @Optional() protected readonly moduleRef?: ModuleRef,
    @Optional() @Inject(DOWNLOAD_TICKET_OPTIONS) protected readonly options?: DownloadTicketModuleOptions,
  ) {
    this.settings = resolveDownloadTicketSettings(this.config);
  }

  /** The `downloadTickets` configuration (an object; `true` reads as `{}`) */
  protected get config(): IDownloadTickets {
    const value = ConfigService.configFastButReadOnly?.downloadTickets;
    return value && typeof value === 'object' ? value : {};
  }

  onModuleInit(): void {
    for (const key of ['ttlMinutes', 'maxTtlMinutes'] as const) {
      const value = this.config[key];
      if (value !== undefined && positiveOr(value, 0) === 0) {
        this.logger.warn(
          `downloadTickets.${key} must be a positive number of minutes; using ${this.settings[key]} instead`,
        );
      }
    }
    for (const problem of this.settings.invalidLinkPage.problems) {
      this.logger.warn(problem);
    }
  }

  /**
   * The HTML page a browser gets for an invalid link (`downloadTickets.invalidLinkPage`), as read at construction:
   * on or off, texts per language, the default language and the project's CSS. Read by the redeem route
   */
  get invalidLinkPage(): ResolvedDownloadTicketInvalidLinkPage {
    return this.settings.invalidLinkPage;
  }

  // ===================================================================================================================
  // Producers
  // ===================================================================================================================

  /**
   * Register the producer a ticket names. A second registration under the same name replaces the first (a subclass, a
   * test); the name must be a non-empty string of at most 100 characters
   */
  registerProducer<P = any>(name: string, producer: DownloadProducer<P>): void {
    if (typeof name !== 'string' || !name.trim() || name.length > DOWNLOAD_TICKET_PRODUCER_NAME_LENGTH) {
      throw new Error(
        `A download producer needs a name of 1 to ${DOWNLOAD_TICKET_PRODUCER_NAME_LENGTH} characters, got ${JSON.stringify(name)}`,
      );
    }
    if (typeof producer !== 'function') {
      throw new Error(`The download producer "${name}" must be a function`);
    }
    this.producers.set(name, producer as DownloadProducer);
  }

  /** Whether a producer of that name is registered */
  hasProducer(name: string): boolean {
    return this.producers.has(name);
  }

  // ===================================================================================================================
  // Issue
  // ===================================================================================================================

  /**
   * Issue a one-time download link for the producer `producer` with `payload` (JSON, at most 64 KB).
   *
   * Call it after the caller's own rights check: the link lets whoever holds it download what the producer builds,
   * once. The producer runs at redeem with the user's rights as they are THEN.
   *
   * @throws 401 without a signed-in user, 403 (`#LTNS_0505`) for a request authenticated by an API token, an `Error`
   *   for an unknown producer or a payload that is not JSON or too large
   */
  async issue<P = unknown>(
    producer: string,
    payload?: P,
    options: IssueDownloadTicketOptions = {},
  ): Promise<IssuedDownloadTicket> {
    if (!this.producers.has(producer)) {
      throw new Error(`The download producer "${producer}" is not registered`);
    }
    const requestUser = RequestContext.getCurrentUser();
    const user = options.user ?? requestUser;
    if (!user?.id) {
      throw accessDeniedException(undefined);
    }
    // A user token acts without the user's global roles and only with its scopes, a tenant token has no user at all:
    // the link would be redeemed with the full rights of the user. Decided by the credential of the REQUEST — a plain
    // `options.user` carries no token marker, and the request's tenant scope would come along with it
    const request = RequestContext.getRequest() as undefined | { user?: unknown };
    if (getApiTokenContext(requestUser) || getApiTokenContext(request?.user) || getApiTokenContext(user)) {
      throw new ForbiddenException(ErrorCode.DOWNLOAD_TICKET_API_TOKEN);
    }
    const userId = String(user.id);
    const scope = this.issuingScope(options, requestUser && String(requestUser.id) === userId);

    const json = payload === undefined ? undefined : JSON.stringify(payload);
    if (payload !== undefined && json === undefined) {
      throw new Error('The payload of a download ticket must be JSON');
    }
    if (json !== undefined && Buffer.byteLength(json) > DOWNLOAD_TICKET_PAYLOAD_LIMIT) {
      throw new Error(
        `The payload of a download ticket must not exceed ${DOWNLOAD_TICKET_PAYLOAD_LIMIT} bytes as JSON`,
      );
    }

    const token = randomBytes(DOWNLOAD_TICKET_TOKEN_BYTES).toString('base64url');
    const createdAt = new Date();
    const expiresAt = new Date(createdAt.getTime() + this.ttlMinutes(options.ttlMinutes) * 60_000);
    const record = await this.store.insert({
      ...(scope.boundTenant ? { boundTenant: scope.boundTenant } : {}),
      ...(scope.boundTenants ? { boundTenants: scope.boundTenants } : {}),
      createdAt,
      expiresAt,
      ...(json === undefined ? {} : { payload: JSON.parse(json) }),
      producer,
      scope: scope.scope,
      tokenHash: hashDownloadToken(token),
      userId,
    });
    const path = this.ticketPath(token);
    return { expiresAt, id: record.id, path, token, url: this.ticketUrl(path) };
  }

  /**
   * The tenant scope the ticket keeps: exactly what the issuing request had, so a redeem never reaches further — one
   * tenant (`tenant`), the user's memberships at the time (`tenants`), the administrator bypass (`admin`), or none
   * (`none`: no tenant context, the tenant plugin's safety net refuses tenant-scoped data). An explicit
   * `options.tenantId` binds that tenant (`null`: none); a ticket for another user than the request's gets none
   */
  protected issuingScope(
    options: IssueDownloadTicketOptions,
    forRequestUser: boolean,
  ): { boundTenant?: string; boundTenants?: string[]; scope: DownloadTicketScope } {
    if (options.tenantId !== undefined) {
      return options.tenantId ? { boundTenant: options.tenantId, scope: 'tenant' } : { scope: 'none' };
    }
    const context = forRequestUser ? RequestContext.get() : undefined;
    if (context?.tenantId) {
      return { boundTenant: context.tenantId, scope: 'tenant' };
    }
    if (context?.isAdminBypass === true) {
      return { scope: 'admin' };
    }
    if (Array.isArray(context?.tenantIds)) {
      return {
        boundTenants: context.tenantIds.filter((id): id is string => typeof id === 'string' && !!id),
        scope: 'tenants',
      };
    }
    return { scope: 'none' };
  }

  /** The lifetime of a ticket in minutes: the requested one up to `maxTtlMinutes`, an invalid one → the default */
  protected ttlMinutes(requested?: number): number {
    if (requested === undefined) {
      return this.settings.ttlMinutes;
    }
    if (positiveOr(requested, 0) === 0) {
      this.logger.warn(`A download ticket was asked for ${requested} minutes; using ${this.settings.ttlMinutes}`);
      return this.settings.ttlMinutes;
    }
    return Math.min(requested, this.settings.maxTtlMinutes);
  }

  /** The redeem route of a token, as Nest registered it: global prefix, URI version and module path included */
  ticketPath(token: string): string {
    this.redeemPathTemplate ??= this.resolveRedeemPath();
    return this.redeemPathTemplate.replace(':token', encodeURIComponent(token));
  }

  /**
   * The absolute URL of a ticket path: the path on the origin of `baseUrl`. `undefined` without a usable `baseUrl` —
   * then the caller builds it from `path`. Override it behind a proxy that strips a path prefix
   */
  protected ticketUrl(path: string): string | undefined {
    const baseUrl = ConfigService.configFastButReadOnly?.baseUrl;
    if (typeof baseUrl !== 'string' || !baseUrl) {
      return undefined;
    }
    try {
      const origin = new URL(baseUrl);
      return origin.protocol === 'https:' || origin.protocol === 'http:' ? `${origin.origin}${path}` : undefined;
    } catch {
      return undefined;
    }
  }

  /** Computed with Nest's own `RoutePathFactory`, as the MCP OAuth metadata computes the MCP route */
  protected resolveRedeemPath(): string {
    const controller = this.options?.controller;
    const declared = controller ? Reflect.getMetadata(PATH_METADATA, controller) : undefined;
    const ctrlPath = `/${String(declared || this.config.path || DOWNLOAD_TICKET_DEFAULTS.path).replace(/^\/+/, '')}`;
    const fallback = `${ctrlPath}/:token`;
    const applicationConfig = (this.moduleRef as unknown as { container?: { applicationConfig?: ApplicationConfig } })
      ?.container?.applicationConfig;
    if (!applicationConfig) {
      return fallback;
    }
    const versioningOptions = applicationConfig.getVersioning();
    const controllerVersion = versioningOptions
      ? ((controller && Reflect.getMetadata(VERSION_METADATA, controller)) ?? versioningOptions.defaultVersion)
      : undefined;
    const prefix = applicationConfig.getGlobalPrefix();
    const [path] = new RoutePathFactory(applicationConfig).create(
      {
        controllerVersion,
        ctrlPath,
        globalPrefix: prefix ? `/${prefix.replace(/^\/+/, '')}` : '',
        methodPath: '/:token',
        versioningOptions,
      },
      RequestMethod.GET,
    );
    return path || fallback;
  }

  // ===================================================================================================================
  // Redeem
  // ===================================================================================================================

  /**
   * Redeem a token: claim the ticket, load its user again, check the tenant again, run the producer as that user.
   * Called by the redeem route; `request` is the HTTP request, whose `user` and tenant fields are set to the ticket's
   * (a session cookie of another user that came along does not count).
   *
   * @throws 404 (`#LTNS_0504`) for an unknown, used, expired or no longer authorized ticket, and when the producer
   *   answers nothing; whatever the producer throws
   */
  async redeem(
    token: string,
    options: { request?: unknown; signal?: AbortSignal } = {},
  ): Promise<ResolvedDownloadContent> {
    if (typeof token !== 'string' || !DOWNLOAD_TICKET_TOKEN_PATTERN.test(token)) {
      throw this.invalid();
    }
    const ticket = await this.claim(token);
    if (!ticket) {
      throw this.invalid();
    }

    const producer = this.producers.get(ticket.producer);
    if (!producer) {
      // Another replica (a rolling deploy) may know it: released, not spent
      this.logger.warn(`Download ticket ${ticket.id} names the producer "${ticket.producer}", which is not registered`);
      await this.release(ticket);
      throw this.invalid();
    }

    const user = await this.loadUser(ticket.userId);
    if (!user) {
      this.logger.debug(`Download ticket ${ticket.id} refused: its user no longer exists`);
      await this.forget(ticket);
      throw this.invalid();
    }
    if (!(await this.mayRedeem(user, ticket))) {
      this.logger.debug(`Download ticket ${ticket.id} refused by mayRedeem()`);
      await this.forget(ticket);
      throw this.invalid();
    }
    const scope = await this.resolveTenantScope(user, ticket);
    if (!scope) {
      this.logger.debug(`Download ticket ${ticket.id} refused: no active membership in its tenant`);
      await this.forget(ticket);
      throw this.invalid();
    }

    let content: DownloadContent | null | undefined;
    try {
      content = await this.runAs(user, scope, options.request, () =>
        producer({
          payload: ticket.payload,
          serviceOptions: { currentUser: user },
          signal: options.signal ?? new AbortController().signal,
          tenantId: scope.tenantId,
          tenantIds: scope.tenantIds,
          tenantRole: scope.tenantRole,
          ticket: {
            createdAt: ticket.createdAt,
            expiresAt: ticket.expiresAt,
            id: ticket.id,
            producer: ticket.producer,
          },
          user,
        }),
      );
    } catch (error) {
      await this.release(ticket);
      throw error;
    }
    // Resolved, and its stream given a listener, BEFORE the ticket is deleted: a stream that fails while the delete
    // waits for the database (a file that is gone) would otherwise emit 'error' without a listener, which Node turns
    // into an uncaught exception that ends the process. The route answers such a stream with 500 (`stream.errored`)
    let resolved: ResolvedDownloadContent | undefined;
    try {
      resolved = content ? this.resolveContent(content) : undefined;
      resolved?.stream?.on('error', () => undefined);
    } finally {
      await this.forget(ticket);
    }
    if (!resolved) {
      throw this.invalid();
    }
    return resolved;
  }

  /**
   * Whether the ticket's user may still redeem it — the place for a project's own account lock (a deactivated or
   * banned flag the framework does not know). Default: yes. A `false` answers 404 and spends the ticket
   */
  protected mayRedeem(_user: DownloadTicketUser, _ticket: CoreDownloadTicket): boolean | Promise<boolean> {
    return true;
  }

  /**
   * Claim the ticket of a token — one atomic statement, so of two requests exactly one gets it: unused and not
   * expired. Answers the claimed ticket, `null` when there is none
   */
  protected async claim(token: string): Promise<CoreDownloadTicket | null> {
    const now = new Date();
    return (await this.store.updateOne(
      { expiresAt: { $gt: now }, tokenHash: hashDownloadToken(token), usedAt: null } as Where<CoreDownloadTicket>,
      { $set: { usedAt: now } },
    )) as CoreDownloadTicket | null;
  }

  /** Give a claimed ticket back: its producer failed, the link may be tried again until it expires */
  protected async release(ticket: CoreDownloadTicket): Promise<void> {
    try {
      await this.store.updateOne({ id: ticket.id } as Where<CoreDownloadTicket>, { $set: { usedAt: null } });
    } catch (error) {
      this.logger.warn(`Download ticket ${ticket.id} could not be released: ${(error as Error)?.message}`);
    }
  }

  /** Delete a spent ticket. A failure leaves it claimed — unusable — until the expiry removes it */
  protected async forget(ticket: CoreDownloadTicket): Promise<void> {
    try {
      await this.store.deleteById(ticket.id);
    } catch (error) {
      this.logger.warn(`Download ticket ${ticket.id} could not be deleted: ${(error as Error)?.message}`);
    }
  }

  /** The 404 every refusal answers */
  protected invalid(): NotFoundException {
    return new NotFoundException(ErrorCode.DOWNLOAD_TICKET_INVALID);
  }

  // ===================================================================================================================
  // User and tenant
  // ===================================================================================================================

  /**
   * Load the ticket's user as a request user — from where the users live: Better-Auth's SQL store, the `User` store on
   * a SQL source, else the `users` collection on MongoDB (as the API tokens and the token service do). With its
   * current roles, without secrets. `null` when the user no longer exists. Override it for another user store
   */
  protected async loadUser(userId: string): Promise<DownloadTicketUser | null> {
    if (!isWellFormedId(userId)) {
      return null;
    }
    let record: null | Record<string, unknown> = null;
    const iamSql = getBetterAuthSqlStore();
    const users = iamSql ? undefined : this.userStore();
    if (iamSql) {
      record = await iamSql.findUser({ id: userId });
    } else if (users) {
      record = await users.findById(userId);
    } else if (this.connection) {
      record = await this.connection.collection('users').findOne({ _id: newObjectId(userId) });
    }
    return record ? this.toTicketUser(record, userId) : null;
  }

  /** The users' store when the user model (`User`) is routed to SQL; `undefined` keeps the `users` collection */
  protected userStore(): DataStore<Record<string, unknown>> | undefined {
    let store: DataStore<Record<string, unknown>> | undefined;
    try {
      store = this.moduleRef?.get(getStoreToken(DOWNLOAD_TICKET_USER_MODEL), { strict: false });
    } catch {
      return undefined;
    }
    return store && !store.capabilities.mongoosePopulate ? store : undefined;
  }

  /** A user record as the producer sees it: without secret fields, with `id`, `roles` and `hasRole()` */
  protected toTicketUser(record: Record<string, unknown>, userId: string): DownloadTicketUser {
    const user: Record<string, unknown> = { ...record };
    for (const field of FRAMEWORK_SECRET_FIELDS) {
      delete user[field];
    }
    const roles = (Array.isArray(record.roles) ? record.roles : []).filter(
      (role: unknown): role is string => typeof role === 'string',
    );
    return {
      ...user,
      hasRole: (required: string | string[]): boolean =>
        (Array.isArray(required) ? required : [required]).some((role) => roles.includes(role)),
      id: userId,
      roles,
    };
  }

  /**
   * The tenant scope of the redeem: the scope the issuing request had, checked again with the user's CURRENT
   * memberships through `CoreTenantGuard` — never wider than at issue time.
   *
   * | Stored scope | Redeem runs with                                                                      |
   * | ------------ | ------------------------------------------------------------------------------------- |
   * | `tenant`     | that tenant, while an active membership (or the administrator bypass) still reaches it |
   * | `tenants`    | the stored memberships that are still active; none left → refused                     |
   * | `admin`      | the administrator bypass, while the user still holds it                               |
   * | `none`       | no tenant context: the tenant plugin's safety net refuses tenant-scoped data          |
   *
   * `null` refuses the redeem. Without multi-tenancy: no scope
   */
  protected async resolveTenantScope(
    user: DownloadTicketUser,
    ticket: Pick<CoreDownloadTicket, 'boundTenant' | 'boundTenants' | 'scope'>,
  ): Promise<null | ResolvedTenantContext> {
    const config = ConfigService.configFastButReadOnly?.multiTenancy;
    if (!config || config.enabled === false) {
      return {};
    }
    const scope: DownloadTicketScope = ticket.scope ?? (ticket.boundTenant ? 'tenant' : 'none');
    if (scope === 'none') {
      return {};
    }
    const resolver = getTenantContextResolver();
    if (!resolver) {
      // Nothing can check the membership: refused
      return null;
    }
    switch (scope) {
      case 'admin': {
        const resolved = await resolver.resolve(user, undefined);
        return resolved.isAdminBypass === true ? { isAdminBypass: true } : null;
      }
      case 'tenant': {
        const boundTenant = ticket.boundTenant || undefined;
        if (!boundTenant) {
          return null;
        }
        const resolved = await resolver.resolve(user, boundTenant);
        return resolved.tenantId === boundTenant ? resolved : null;
      }
      case 'tenants': {
        const stored = Array.isArray(ticket.boundTenants) ? ticket.boundTenants : [];
        const current = resolver.listActiveTenantIds
          ? await resolver.listActiveTenantIds(user)
          : ((await resolver.resolve(user, undefined)).tenantIds ?? []);
        const tenantIds = stored.filter((id) => current.includes(id));
        return stored.length && !tenantIds.length ? null : { tenantIds };
      }
      default:
        return null;
    }
  }

  /**
   * Run `fn` as the ticket's user in its tenant: the HTTP request carries them (a session of somebody else that came
   * along is replaced), and the request context names them explicitly
   */
  protected runAs<T>(user: DownloadTicketUser, scope: ResolvedTenantContext, request: unknown, fn: () => T): T {
    if (request && typeof request === 'object') {
      Object.assign(request, {
        isAdminBypass: scope.isAdminBypass ?? false,
        tenantId: scope.tenantId,
        tenantIds: scope.tenantIds,
        tenantRole: scope.tenantRole,
        user,
      });
    }
    const outer = RequestContext.get();
    return RequestContext.run(
      {
        currentUser: user,
        fromRequest: true,
        isAdminBypass: scope.isAdminBypass ?? false,
        language: outer?.language,
        request: request ?? outer?.request,
        tenantId: scope.tenantId,
        tenantIds: scope.tenantIds,
        tenantRole: scope.tenantRole,
      },
      fn,
    );
  }

  // ===================================================================================================================
  // Content
  // ===================================================================================================================

  /** What a producer answered, as the route sends it: a buffer or a stream, a checked media type and name */
  protected resolveContent(content: DownloadContent): ResolvedDownloadContent {
    const { body } = content;
    let contentType = content.contentType;
    let size =
      typeof content.size === 'number' && Number.isSafeInteger(content.size) && content.size >= 0
        ? content.size
        : undefined;
    let buffer: Buffer | undefined;
    let stream: Readable | undefined;
    if (body instanceof StreamableFile) {
      const headers = body.getHeaders();
      contentType ??= typeof headers.type === 'string' ? headers.type : undefined;
      size ??= typeof headers.length === 'number' ? headers.length : undefined;
      stream = body.getStream();
    } else if (body instanceof Readable) {
      stream = body;
    } else if (isStreamLike(body)) {
      // A stream of another implementation — `readable-stream`, which archiver and most packers use, or a legacy
      // `Stream` — is no `instanceof Readable` (12.19.3; it was refused with 500). Sent through a native copy, so the
      // route reads `errored` and `destroyed` as on any Node stream
      stream = nativeDownloadCopy(body);
    } else if (typeof body === 'string' || body instanceof Uint8Array) {
      buffer =
        typeof body === 'string' ? Buffer.from(body, 'utf8') : Buffer.from(body.buffer, body.byteOffset, body.length);
      size = buffer.length;
    } else {
      throw new Error('A download producer must answer a Buffer, a string, a stream or a StreamableFile as body');
    }
    return {
      buffer,
      contentType:
        typeof contentType === 'string' && MEDIA_TYPE.test(contentType) ? contentType : 'application/octet-stream',
      filename: typeof content.filename === 'string' && content.filename.trim() ? content.filename.trim() : 'download',
      size,
      stream,
    };
  }
}

/**
 * A native copy of a stream of another implementation. Its data flows through `pipe()`, backpressure included. An
 * error of the source fails the copy, and so does a source that closes before its end, so the route never sends a
 * shorter body as complete. When the copy closes first — the client left and the route released it — the source is
 * destroyed WITHOUT an error. `pipeline()` destroyed it with ERR_STREAM_PREMATURE_CLOSE, which readable-stream emits as
 * 'error', and with archiver's documented handler (`archive.on('error', err => { throw err })`) every cancelled
 * download ended the process (12.19.3 review).
 */
function nativeDownloadCopy(source: NodeJS.ReadableStream): PassThrough {
  const copy = new PassThrough();
  const releasable = source as NodeJS.ReadableStream & { destroy?: (error?: Error) => unknown };
  let ended = false;
  source.on('end', () => {
    ended = true;
  });
  source.on('error', (error: Error) => {
    copy.destroy(error);
  });
  source.on('close', () => {
    if (!ended && !copy.destroyed) {
      copy.destroy(new Error('The download stream closed before it ended'));
    }
  });
  copy.on('close', () => {
    if (!ended) {
      releasable.destroy?.();
    }
  });
  source.pipe(copy);
  return copy;
}

/** A readable stream of any implementation: what `pipe()` and `on()` make one */
function isStreamLike(value: unknown): value is NodeJS.ReadableStream {
  return (
    !!value &&
    typeof value === 'object' &&
    typeof (value as { on?: unknown }).on === 'function' &&
    typeof (value as { pipe?: unknown }).pipe === 'function'
  );
}
