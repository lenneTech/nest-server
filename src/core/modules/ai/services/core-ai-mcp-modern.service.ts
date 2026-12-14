import { createHash, createHmac, randomBytes } from 'node:crypto';

import {
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnApplicationBootstrap,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { ModuleRef, ModulesContainer } from '@nestjs/core';
import type { Request, Response } from 'express';

import { Roles } from '../../../common/decorators/roles.decorator.js';
import { RoleEnum } from '../../../common/enums/role.enum.js';
import { isLocalEnv } from '../../../common/helpers/cookies.helper.js';
import { resolveRouteRoles } from '../../../common/helpers/route-roles.helper.js';
import { ConfigService } from '../../../common/services/config.service.js';
import { CoreRedisService } from '../../../common/services/core-redis.service.js';
import { RequestContext } from '../../../common/services/request-context.service.js';
import { AI_MCP_MODERN_HOOKS } from '../core-ai.constants.js';
import { loadModernMcpPackages, type ModernMcpPackages } from '../helpers/ai-mcp-modern.packages.js';
import { allowedMcpResultTypes, MCP_APP_MIME_TYPE } from '../helpers/ai-mcp-result.helper.js';
import { mcpToolAnnotations, mcpToolTitle } from '../helpers/ai-mcp-tool-annotations.helper.js';
import type { IAiTool } from '../interfaces/ai-tool.interface.js';
import { AiToolRegistry, type AiToolUser } from '../tools/ai-tool.registry.js';
import { CoreAiMcpService, type McpCallResult, type McpConfirmationPrompt } from './core-ai-mcp.service.js';

/** What `CoreAiModule.forRoot()` hands the framework's `McpModule` (`filter`), filled by {@link CoreAiMcpModernService}. */
export interface AiMcpModernHooks {
  filter?: <P extends McpPrimitivesLike>(primitives: P, serving: McpServingLike) => Promise<Partial<P>>;
  /**
   * The `filter` function the framework handed its own `McpModule` — how this service tells that module's
   * `McpRegistry` / `McpHttpService` from a project's (a second `McpModule.forRoot()`), whose instances
   * `moduleRef.get(…, { strict: false })` would otherwise return when Nest scanned it last.
   */
  moduleFilter?: (primitives: McpPrimitivesLike, serving: McpServingLike) => unknown;
}

/** One primitive of `@nestjs/mcp`'s registry, as far as this service reads it. */
export interface McpPrimitiveLike {
  options?: { scopes?: readonly string[] };
  /** Where `@nestjs/mcp` found it: `Class.method`, or `Host register("name")` for a runtime registration */
  where?: string;
}

/** The part of `@nestjs/mcp`'s `McpPrimitives` this service reads. */
export interface McpPrimitivesLike {
  prompts: readonly McpPrimitiveLike[];
  resourceTemplates: readonly McpPrimitiveLike[];
  resources: readonly (McpPrimitiveLike & { uri: string })[];
  tools: readonly (McpPrimitiveLike & { name: string })[];
}

/** The part of `@nestjs/mcp`'s `McpServing` this service reads. */
export interface McpServingLike {
  request?: unknown;
}

/** The part of `@nestjs/mcp`'s `McpContext` (a tool call on the 2026-07-28 path) this service reads. */
export interface McpModernCallContext {
  request?: any;
  server?: {
    mcpReq?: {
      envelope?: Record<string, unknown>;
      inputResponses?: Record<string, unknown>;
      requestState?: () => unknown;
    };
  };
  signal?: AbortSignal;
}

/** The confirmation a tool call carries back on the 2026-07-28 path (MRTR), after its signed state was verified. */
interface McpModernConfirmation {
  /** The user answered the question with no, or cancelled it. */
  declined?: boolean;
  /** The user confirmed exactly this call. */
  confirmed?: boolean;
}

/** What the signed `requestState` of a confirmation question carries. */
interface McpConfirmationState {
  /** sha256 of the canonical arguments */
  h: string;
  /** single-use nonce */
  n: string;
  /** tool name */
  t: string;
  /** tenant of the request, '' for none */
  tn: string;
  /** user id */
  u: string;
  v: 1;
}

/** `@nestjs/mcp`'s metadata key of `@Tool()` / `@Resource()` / `@ResourceTemplate()` / `@Prompt()` (a string). */
const MCP_PRIMITIVE_METADATA = 'nestjs:mcp:primitive';

/** The key of the confirmation question inside `inputRequests` / `inputResponses`. */
const CONFIRM_KEY = 'confirm';

/**
 * The MCP 2026-07-28 path of the framework's MCP endpoint (12.18.0), on `@nestjs/mcp`.
 *
 * The endpoint keeps one URL and its authentication: `CoreAiMcpController` resolves the user, checks `ai.mcp.roles`
 * and the tenant, then hands a 2026-07-28 request (`isLegacyRequest()` answers `false`) to {@link serve}, which passes
 * it to `@nestjs/mcp`'s `McpHttpService`. 2025 requests keep the SDK v1 path, sessions and elicitation included.
 *
 * Every tool of the `AiToolRegistry` is registered with `@nestjs/mcp`'s `McpRegistry` under this class (so the
 * global guards run on each call with the class's `@Roles(S_USER)`), and every call goes through
 * `CoreAiMcpService.mcpCallTool()` — the same tool policies, `authorize()`, confirmation, sanitizing and result types
 * as the 2025 path. `filter` hides the tools the user may not use; a project's own `@Tool()` methods are served next to
 * them and guarded by their own decorators. A confirmation is asked with an MRTR `inputRequired` result whose
 * `requestState` is signed and bound to the user, the tenant, the tool and its exact arguments, and used once.
 */
@Injectable()
@Roles(RoleEnum.S_USER)
export class CoreAiMcpModernService implements OnApplicationBootstrap, OnModuleInit {
  protected readonly logger = new Logger(CoreAiMcpModernService.name);

  /** How long a confirmation question may be answered, in seconds. */
  protected readonly confirmationTtlSeconds = 300;

  /** At most this many used confirmation nonces are kept in memory without Redis. */
  protected readonly maxRememberedNonces = 10_000;

  protected packages?: ModernMcpPackages;
  protected mcpRegistry?: { register(registration: Record<string, unknown>): void };
  protected httpService?: { serve(request: unknown, response: unknown): Promise<void> };

  /** Names of the tools this service registered, and the MCP App URIs it registered for them. */
  protected readonly registeredTools = new Map<string, IAiTool>();
  protected readonly registeredApps = new Map<string, string>();

  /**
   * Project primitives that declare `@Roles()` (or `@Restricted()` through the route-roles fallback) on their method or
   * class, by `@nestjs/mcp`'s `where` label, and the classes whose runtime registrations count as guarded. Only these
   * are served: see {@link collectGuardedProjectPrimitives}.
   */
  protected readonly guardedPrimitives = new Set<string>();
  protected readonly guardedHosts = new Set<string>();

  /**
   * A project imports its own `McpModule` next to the framework's. Its `include`, `filter` and `auth` protect its
   * primitives, and the framework endpoint cannot apply them — so while it exists, the framework endpoint serves only
   * the framework's own tools, and the project's primitives stay on the project's endpoint.
   */
  protected projectMcpModulePresent = false;

  /** Used confirmation nonces (without Redis), with the time they may be forgotten. */
  protected readonly usedNonces = new Map<string, number>();

  protected requestStateCodec?: {
    mint(payload: McpConfirmationState): Promise<string>;
    verify(state: string, ctx: unknown): Promise<McpConfirmationState>;
  };

  private warnedNoSecret = false;

  constructor(
    protected readonly moduleRef: ModuleRef,
    protected readonly toolRegistry: AiToolRegistry,
    protected readonly mcpService: CoreAiMcpService,
    @Inject(AI_MCP_MODERN_HOOKS) protected readonly hooks: AiMcpModernHooks,
    @Optional() protected readonly redisService?: CoreRedisService,
    @Optional() protected readonly modulesContainer?: ModulesContainer,
  ) {}

  onModuleInit(): void {
    this.hooks.filter = (primitives, serving) => this.filter(primitives, serving);
  }

  async onApplicationBootstrap(): Promise<void> {
    try {
      this.packages = await loadModernMcpPackages();
    } catch (error) {
      this.logger.error(`MCP 2026-07-28 is unavailable, /ai/mcp serves 2025 clients only: ${(error as Error).message}`);
      return;
    }
    const { McpHttpService, McpRegistry } = this.packages.nestMcp;
    this.mcpRegistry = this.frameworkInstance(McpRegistry) as any;
    this.httpService = this.frameworkInstance(McpHttpService) as any;
    if (!this.mcpRegistry || !this.httpService) {
      this.logger.error('The framework McpModule was not found; /ai/mcp serves 2025 clients only.');
      this.mcpRegistry = undefined;
      this.httpService = undefined;
      return;
    }
    this.reportProjectMcpModule(McpHttpService);
    this.collectGuardedProjectPrimitives();
    this.reportScopedPrimitives();
    this.reportUnguardedPrimitives();
    this.syncTools();
  }

  /**
   * The instance of `type` that belongs to the framework's own `McpModule` — recognised by the `filter` it was given —
   * never a project's second `McpModule`, whose registry has no per-user filter and whose endpoint has its own
   * authentication. `undefined` when none matches.
   */
  protected frameworkInstance(type: unknown): unknown {
    const candidates = this.moduleRef.get(type as any, { each: true, strict: false }) as unknown;
    const list = Array.isArray(candidates) ? candidates : candidates ? [candidates] : [];
    return list.find(
      (instance) =>
        !!this.hooks.moduleFilter &&
        (instance as { options?: { filter?: unknown } } | undefined)?.options?.filter === this.hooks.moduleFilter,
    );
  }

  /**
   * Which project primitives declare roles (12.18.0). The framework's `McpModule` finds every `@Tool()`, `@Resource()`
   * and `@Prompt()` of the application — also ones written for stdio or for a project's own, separately authenticated
   * endpoint, whose only protection was that endpoint. On the framework endpoint a primitive's own `@Roles()` decides
   * each call, and none would mean every signed-in user. So a project primitive is served only when its method or its
   * class declares roles (`resolveRouteRoles()`, the rule of every route); `@Roles(RoleEnum.S_EVERYONE)` is a declared
   * choice and counts. Fail closed: everything else is left out and named at boot.
   */
  protected collectGuardedProjectPrimitives(): void {
    this.guardedPrimitives.clear();
    this.guardedHosts.clear();
    if (!this.modulesContainer) {
      return;
    }
    for (const module of this.modulesContainer.values()) {
      for (const wrapper of module.providers.values()) {
        const instance = wrapper.instance as Record<string, unknown> | undefined;
        if (!instance || typeof instance !== 'object' || wrapper.isAlias) {
          continue;
        }
        const type =
          (wrapper.metatype as (abstract new (...args: never[]) => unknown) | undefined) ?? instance.constructor;
        const className = (type as { name?: string })?.name ?? (instance.constructor as { name?: string })?.name;
        if (resolveRouteRoles(undefined, type).roles.length) {
          this.guardedHosts.add(String(className));
        }
        for (let proto = Object.getPrototypeOf(instance); proto && proto !== Object.prototype;) {
          for (const methodName of Object.getOwnPropertyNames(proto)) {
            const method =
              methodName === 'constructor' ? undefined : Object.getOwnPropertyDescriptor(proto, methodName)?.value;
            if (typeof method === 'function' && Reflect.getMetadata(MCP_PRIMITIVE_METADATA, method)) {
              if (resolveRouteRoles(method, type).roles.length) {
                this.guardedPrimitives.add(`${className}.${methodName}`);
              }
            }
          }
          proto = Object.getPrototypeOf(proto);
        }
      }
    }
  }

  /** Whether a project primitive declares roles — the condition to be served (see collectGuardedProjectPrimitives()). */
  protected isGuardedPrimitive(entry: McpPrimitiveLike): boolean {
    const where = entry.where;
    if (!where) {
      return false;
    }
    if (this.guardedPrimitives.has(where)) {
      return true;
    }
    const registration = / register\(/.exec(where);
    return !!registration && this.guardedHosts.has(where.slice(0, registration.index));
  }

  /** Names the project primitives left out because they declare no roles (12.18.0). */
  protected reportUnguardedPrimitives(): void {
    const registry = this.mcpRegistry as unknown as Partial<McpPrimitivesLike> | undefined;
    const unguarded = [
      ...(registry?.tools ?? []).filter((entry) => !this.registeredTools.has(entry.name)),
      ...(registry?.resources ?? []).filter((entry) => !this.registeredApps.has(entry.uri)),
      ...(registry?.resourceTemplates ?? []),
      ...(registry?.prompts ?? []),
    ]
      .filter((entry) => !this.isGuardedPrimitive(entry))
      .map((entry) => entry.where ?? '?');
    if (unguarded.length) {
      this.logger.error(
        `MCP primitives without @Roles() are not served by the framework endpoint: ${unguarded.join(', ')}. ` +
          'Declare who may call each (on the method or its class; @Roles(RoleEnum.S_EVERYONE) for every signed-in ' +
          'MCP user).',
      );
    }
  }

  /**
   * A project primitive that declares `scopes` is not served (12.18.0): the framework's endpoint authenticates with
   * credentials that carry no OAuth scopes, so the SDK's scope check would pass every call. Named once at boot; serve
   * such a primitive from an endpoint that verifies scoped tokens, or drop the `scopes`.
   */
  protected reportScopedPrimitives(): void {
    const registry = this.mcpRegistry as unknown as Partial<McpPrimitivesLike> | undefined;
    const scoped = [
      ...(registry?.tools ?? []),
      ...(registry?.resources ?? []),
      ...(registry?.resourceTemplates ?? []),
      ...(registry?.prompts ?? []),
    ]
      .filter((entry) => !!entry.options?.scopes?.length)
      .map((entry) => (entry as { where?: string; name?: string }).where ?? (entry as { name?: string }).name);
    if (scoped.length) {
      this.logger.error(
        `MCP primitives with \`scopes\` are not served by the framework endpoint, whose credentials carry no OAuth ` +
          `scopes: ${scoped.join(', ')}. Drop the scopes (guard them with @Roles()) or serve them elsewhere.`,
      );
    }
  }

  /**
   * Since 12.18.0 the framework owns the application's `McpModule`. A project that imports `McpModule.forRoot()` itself
   * runs a second MCP server next to it — possibly on the same `/mcp` route — whose requests skip the framework's
   * authentication, `ai.mcp.roles` and tenant checks. Reported at boot; the project removes its import, and its
   * `@Tool()` methods are served by the framework's endpoint.
   */
  protected reportProjectMcpModule(httpServiceClass: unknown): void {
    if (!this.modulesContainer) {
      return;
    }
    let count = 0;
    for (const module of this.modulesContainer.values()) {
      for (const wrapper of module.providers.values()) {
        if (wrapper.metatype === httpServiceClass && !wrapper.isAlias) {
          count++;
        }
      }
    }
    this.projectMcpModulePresent = count > 1;
    if (count > 1) {
      this.logger.error(
        "The application imports McpModule.forRoot() from @nestjs/mcp itself, next to the framework's MCP endpoint " +
          '(12.18.0). While it is imported, its @Tool(), @Resource() and @Prompt() methods stay on your endpoint only — ' +
          "the framework's endpoint cannot apply your module's include, filter and auth. Remove the import to serve them " +
          "on the framework's endpoint (with its authentication, ai.mcp.roles and tenant checks; methods need @Roles()). " +
          'See the 12.17.x-to-12.18.x migration guide.',
      );
    }
  }

  /** Whether the 2026-07-28 path is ready: the packages loaded and the framework's McpModule registered. */
  isAvailable(): boolean {
    return !!(this.packages && this.mcpRegistry && this.httpService);
  }

  /**
   * Whether a POST to the endpoint belongs to the 2026-07-28 path. Everything that is not 2025 traffic does — the
   * modern path also answers the malformed 2026 requests (`isLegacyRequest()`'s contract).
   */
  async isModernRequest(req: Request): Promise<boolean> {
    if (!this.isAvailable()) {
      return false;
    }
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers ?? {})) {
      if (typeof value === 'string') {
        headers.set(name, value);
      } else if (Array.isArray(value)) {
        headers.set(name, value.join(', '));
      }
    }
    const probe = new Request(`http://localhost${req.originalUrl || req.url || '/'}`, { headers, method: req.method });
    return !(await this.packages!.server.isLegacyRequest(probe, req.body));
  }

  /** Serves one 2026-07-28 request — called by the controller after authentication, `ai.mcp.roles` and the tenant. */
  async serve(req: Request, res: Response): Promise<void> {
    this.syncTools();
    await this.httpService!.serve(req, res);
  }

  /**
   * Registers every tool of the `AiToolRegistry` (and the MCP App of each) that is not registered yet. Runs at
   * bootstrap and before every request: tools added later — an external MCP server, an agent function — appear from the
   * next request on. A tool removed from the registry stays registered but is filtered out and refused.
   */
  protected syncTools(): void {
    if (!this.mcpRegistry || !this.packages) {
      return;
    }
    for (const tool of this.toolRegistry.all()) {
      if (this.registeredTools.has(tool.name)) {
        continue;
      }
      try {
        this.registerTool(tool);
        this.registeredTools.set(tool.name, tool);
      } catch (error) {
        // Marked as handled: a tool @nestjs/mcp refuses (an invalid name, a schema it cannot read) is reported once
        this.registeredTools.set(tool.name, tool);
        this.logger.error(`AI tool "${tool.name}" is not served over MCP 2026-07-28: ${(error as Error).message}`);
      }
    }
  }

  /** Registers one tool with `McpRegistry`, its MCP App as a resource when `ai.mcp.resultTypes` contains `'ui'`. */
  protected registerTool(tool: IAiTool): void {
    const { fromJsonSchema } = this.packages!.server;
    const apps = allowedMcpResultTypes().has('ui') && tool.ui?.uri?.startsWith('ui://');
    this.mcpRegistry!.register({
      handler: (input: Record<string, any>, ctx: McpModernCallContext) => this.callTool(tool.name, input, ctx),
      // The registered class — a project's subclass when it overrides this service
      host: this.constructor,
      kind: 'tool',
      name: tool.name,
      options: {
        annotations: mcpToolAnnotations(tool),
        description: tool.description,
        inputSchema: fromJsonSchema((tool.parameters as Record<string, unknown>) ?? { properties: {}, type: 'object' }),
        title: mcpToolTitle(tool),
        ...(apps ? { _meta: { ui: { resourceUri: tool.ui!.uri }, 'ui/resourceUri': tool.ui!.uri } } : {}),
      },
    });
    if (apps && !this.registeredApps.has(tool.ui!.uri)) {
      const uri = tool.ui!.uri;
      this.mcpRegistry!.register({
        handler: (_input: unknown, ctx: McpModernCallContext) => this.readApp(uri, ctx),
        host: this.constructor,
        kind: 'resource',
        name: `${tool.name}-app`,
        options: { mimeType: MCP_APP_MIME_TYPE, uri },
      });
      this.registeredApps.set(uri, tool.name);
    }
  }

  /**
   * The primitives a request is served: of the framework's tools and MCP Apps only those the user may use
   * (`AiToolRegistry.forUser()`, the 2025 path's rule); a project's own primitives as they are — their decorators and
   * the global guards decide on each call.
   */
  async filter<P extends McpPrimitivesLike>(primitives: P, serving: McpServingLike): Promise<Partial<P>> {
    const user = (serving.request as { user?: AiToolUser } | undefined)?.user;
    const allowed = new Set(this.toolRegistry.forUser(user).map((tool) => tool.name));
    // A primitive with `scopes` is never served here: no credential of this endpoint carries scopes, and the SDK's
    // check lets a request without a verified token through (see reportScopedPrimitives())
    const unscoped = (entry: McpPrimitiveLike) => !entry.options?.scopes?.length;
    // A project primitive is served only when it declares roles (see collectGuardedProjectPrimitives())
    const project = (entry: McpPrimitiveLike) =>
      !this.projectMcpModulePresent && unscoped(entry) && this.isGuardedPrimitive(entry);
    return {
      prompts: primitives.prompts.filter(project),
      resourceTemplates: primitives.resourceTemplates.filter(project),
      resources: primitives.resources.filter((entry) => {
        const tool = this.registeredApps.get(entry.uri);
        return tool === undefined ? project(entry) : unscoped(entry) && allowed.has(tool);
      }),
      tools: primitives.tools.filter((entry) =>
        this.registeredTools.has(entry.name) ? unscoped(entry) && allowed.has(entry.name) : project(entry),
      ),
    } as unknown as Partial<P>;
  }

  /** A tool call on the 2026-07-28 path: the user's confirmation (if any) read back, then `mcpCallTool()`. */
  protected async callTool(name: string, input: Record<string, any>, ctx: McpModernCallContext): Promise<unknown> {
    const user: AiToolUser | undefined = ctx?.request?.user;
    const args = input ?? {};
    const confirmation = await this.readConfirmation(name, args, user, ctx);
    return this.mcpService.mcpCallTool(user, name, args, {
      ...(confirmation.confirmed ? { confirmed: true } : {}),
      ...(confirmation.declined ? { declined: true } : {}),
      ...(ctx?.signal instanceof AbortSignal ? { signal: ctx.signal } : {}),
      requestInput: this.clientCanConfirm(ctx)
        ? (prompt: McpConfirmationPrompt) => this.confirmationQuestion(prompt, name, args, user)
        : undefined,
    });
  }

  /** The HTML of an MCP App, for a user who may use its tool; refused like an unknown resource otherwise. */
  protected async readApp(uri: string, ctx: McpModernCallContext): Promise<unknown> {
    const read = await this.mcpService.mcpReadResource(ctx?.request?.user, uri);
    if (!read) {
      // An HttpException, not the SDK's error class: @nestjs/mcp maps a 404 to its own ResourceNotFoundError
      throw new NotFoundException(`Unknown resource: ${uri}`);
    }
    return read;
  }

  /** Whether the client declared form elicitation in its request envelope — what an MRTR question needs. */
  protected clientCanConfirm(ctx: McpModernCallContext): boolean {
    const capabilities = ctx?.server?.mcpReq?.envelope?.['io.modelcontextprotocol/clientCapabilities'] as
      | { elicitation?: { form?: unknown } }
      | undefined;
    const elicitation = capabilities?.elicitation;
    // An empty `elicitation: {}` means form elicitation, as in the 2025 revision
    return !!elicitation && (elicitation.form !== undefined || Object.keys(elicitation).length === 0);
  }

  /**
   * Builds the confirmation question: an `inputRequired` result with a form elicitation and a signed state that binds
   * the answer to this user, tenant, tool and arguments. No secret, or a failure to sign: the call is refused.
   */
  protected async confirmationQuestion(
    prompt: McpConfirmationPrompt,
    tool: string,
    args: Record<string, any>,
    user: AiToolUser | undefined,
  ): Promise<McpCallResult> {
    const codec = await this.codec();
    if (!codec || !user?.id) {
      return {
        content: [
          {
            text: `"${tool}" needs the user's confirmation, which cannot be asked here. Nothing was run.`,
            type: 'text',
          },
        ],
        isError: true,
      };
    }
    const requestState = await codec.mint({
      h: this.argumentsHash(args),
      n: randomBytes(16).toString('base64url'),
      t: tool,
      tn: RequestContext.getTenantId() ?? '',
      u: String(user.id),
      v: 1,
    });
    const { inputRequired } = this.packages!.server;
    return inputRequired({
      inputRequests: {
        [CONFIRM_KEY]: inputRequired.elicit({
          message: prompt.message,
          requestedSchema: {
            properties: {
              confirm: { description: `Run "${prompt.tool}" now`, title: 'Confirm', type: 'boolean' },
            },
            required: ['confirm'],
            type: 'object',
          },
        }),
      },
      requestState,
      // An MRTR input-required result, which @nestjs/mcp hands the client as it is (toCallToolResult())
    }) as unknown as McpCallResult;
  }

  /**
   * Reads the answer to a confirmation question from a retried call: only with a valid, unexpired, unused state minted
   * for this user, tenant, tool and exact arguments does an `accept` with `confirm: true` count. Anything else — no
   * state, a forged or expired one, other arguments, a replay — counts as unanswered, and the question is asked again.
   */
  protected async readConfirmation(
    tool: string,
    args: Record<string, any>,
    user: AiToolUser | undefined,
    ctx: McpModernCallContext,
  ): Promise<McpModernConfirmation> {
    const raw = ctx?.server?.mcpReq?.requestState?.();
    if (typeof raw !== 'string' || !user?.id) {
      return {};
    }
    const codec = await this.codec();
    if (!codec) {
      return {};
    }
    let state: McpConfirmationState;
    try {
      state = await codec.verify(raw, ctx?.server);
    } catch {
      return {};
    }
    if (
      state?.v !== 1 ||
      state.u !== String(user.id) ||
      state.t !== tool ||
      state.tn !== (RequestContext.getTenantId() ?? '') ||
      state.h !== this.argumentsHash(args)
    ) {
      return {};
    }
    const answer = this.packages!.server.inputResponse(ctx?.server?.mcpReq?.inputResponses, CONFIRM_KEY) as {
      action?: string;
      content?: Record<string, unknown>;
      kind: string;
    };
    if (answer.kind !== 'elicit') {
      return {};
    }
    if (!(await this.useNonce(state.n))) {
      return {};
    }
    if (answer.action === 'accept' && answer.content?.confirm === true) {
      return { confirmed: true };
    }
    return { declined: true };
  }

  /**
   * Marks a confirmation nonce as used; `false` when it was used before. Shared across replicas through Redis when it
   * is configured and up, else per process (a replay on another replica then needs the same user, tenant, tool and
   * arguments within the question's lifetime).
   */
  protected async useNonce(nonce: string): Promise<boolean> {
    const ttl = this.confirmationTtlSeconds;
    if (this.redisService?.enabled && this.redisService.isReady()) {
      try {
        const set = await this.redisService
          .getClient()
          .set(this.redisService.key('ai', 'mcp', 'confirmation', nonce), '1', 'EX', ttl, 'NX');
        return set === 'OK';
      } catch (error) {
        this.logger.warn(
          `Could not record an MCP confirmation in Redis, using this process: ${(error as Error).message}`,
        );
      }
    }
    const now = Date.now();
    if (this.usedNonces.size >= this.maxRememberedNonces) {
      for (const [key, expires] of this.usedNonces) {
        if (expires <= now) {
          this.usedNonces.delete(key);
        }
      }
      if (this.usedNonces.size >= this.maxRememberedNonces) {
        // Full of live entries: refuse rather than forget one that could then be replayed
        return false;
      }
    }
    if (this.usedNonces.has(nonce)) {
      return false;
    }
    this.usedNonces.set(nonce, now + ttl * 1000);
    return true;
  }

  /** sha256 of the arguments in canonical JSON (keys sorted), so the same call hashes alike whatever its key order. */
  protected argumentsHash(args: Record<string, any>): string {
    const canonical = (value: unknown): unknown => {
      if (Array.isArray(value)) {
        return value.map(canonical);
      }
      if (value && typeof value === 'object') {
        return Object.fromEntries(
          Object.keys(value as Record<string, unknown>)
            .sort()
            .map((key) => [key, canonical((value as Record<string, unknown>)[key])]),
        );
      }
      return value;
    };
    return createHash('sha256')
      .update(JSON.stringify(canonical(args ?? {})))
      .digest('base64url');
  }

  /**
   * The codec that signs confirmation states (HMAC-SHA256, `confirmationTtlSeconds`). Its key is derived from
   * `ai.mcp.oauthSecret`, else the AI encryption secret; without either, a development key outside deployed
   * environments only — on a deployed stage confirmations are then refused rather than signed with a known key.
   */
  protected async codec(): Promise<CoreAiMcpModernService['requestStateCodec']> {
    if (this.requestStateCodec) {
      return this.requestStateCodec;
    }
    const secret = this.signingSecret();
    if (!secret) {
      if (!this.warnedNoSecret) {
        this.warnedNoSecret = true;
        this.logger.error(
          'MCP 2026-07-28 cannot ask for confirmations: no secret (ai.mcp.oauthSecret, ai.encryptionSecret, ' +
            'NSC__AI__ENCRYPTION_SECRET or SECRETS_ENCRYPTION_KEY). Tools that need confirmation are refused.',
        );
      }
      return undefined;
    }
    const key = createHmac('sha256', secret).update('lt:ai:mcp:request-state').digest();
    this.requestStateCodec = this.packages!.server.createRequestStateCodec({
      key,
      ttlSeconds: this.confirmationTtlSeconds,
    }) as any;
    return this.requestStateCodec;
  }

  /** The secret the confirmation key is derived from; `undefined` on a deployed stage without one. */
  protected signingSecret(): string | undefined {
    const mcp = ConfigService.get<{ oauthSecret?: unknown }>('ai.mcp');
    const configured =
      (typeof mcp === 'object' && typeof mcp?.oauthSecret === 'string' && mcp.oauthSecret) ||
      ConfigService.get<string>('ai.encryptionSecret') ||
      process.env.NSC__AI__ENCRYPTION_SECRET ||
      process.env.SECRETS_ENCRYPTION_KEY;
    if (typeof configured === 'string' && configured) {
      return configured;
    }
    return isLocalEnv(ConfigService.get<string>('env')) ? 'lt-nest-server-ai-mcp-dev-only-insecure-default' : undefined;
  }
}
