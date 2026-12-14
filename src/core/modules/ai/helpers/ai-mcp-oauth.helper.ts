import { Logger } from '@nestjs/common';

import { resolveServerUrls } from '../../../common/helpers/cookies.helper.js';
import { withoutTrailingSlashes } from '../../../common/helpers/trailing-slash.helper.js';
import { ConfigService } from '../../../common/services/config.service.js';
import { CoreAiMcpOAuthService } from '../services/core-ai-mcp-oauth.service.js';
import { IMountedMcpOAuth, setMountedMcpOAuth } from './ai-mcp-oauth.registry.js';

const logger = new Logger('mountAiMcpOAuth');

/**
 * What is mounted where, keyed on the Express instance (or, for an app without an HTTP adapter, on
 * the object handed in). Shared by `CoreAiMcpOAuthInitializer` and {@link mountAiMcpOAuth}, so the
 * router is mounted once per app no matter which of them gets there first. Holds the PENDING mount:
 * building the router awaits a dynamic import, and a second caller arriving meanwhile must wait for
 * the first instead of passing the check too.
 */
const mountedTargets = new WeakMap<object, Promise<IMountedMcpOAuth>>();

/** The app shape {@link mountAiMcpOAuth} accepts: a Nest application or anything with `get` + `use`. */
export interface IAiMcpOAuthMountTarget {
  get: (token: any) => any;
  getHttpAdapter?: () => { getInstance?: () => unknown } | undefined;
  use: (...args: any[]) => any;
}

/** Where the OAuth router goes and what it advertises. */
export interface IAiMcpOAuthRouterOptions {
  /** Path the IAM endpoints answer under, for the consent page's sign-in (see `IMountedMcpOAuth`). */
  authBasePath?: string;
  /**
   * Public base URL of this server, when it differs from `baseUrl` — the issuer and the host of
   * the MCP resource. Blank, or anything but a string (config arrives as JSON), counts as absent.
   */
  baseUrl?: unknown;
  /** Where `baseUrl` came from, for error messages and the boot log. */
  baseUrlSource?: string;
  /** Path of the MCP endpoint, as Nest registered it. */
  mcpPath: string;
  /** Further paths of the same endpoint (12.18.0, the `/ai/mcp` alias), each with protected resource metadata. */
  aliasPaths?: string[];
}

/**
 * Mount the MCP OAuth 2.1 router (`mcpAuthRouter`) on a NestJS application.
 *
 * @deprecated Since 11.43.0 `CoreModule` mounts the OAuth endpoints itself when `ai.mcp.oauth` is
 * enabled (`CoreAiMcpOAuthInitializer`): during `app.init()`, behind the Nest middleware and ahead of
 * Nest's not-found handler. Called on an app where that already happened, this is a no-op. The call
 * this replaces — after `app.init()`, as the documentation used to say — never worked in a Nest
 * application: Nest registers its not-found handler inside `init()`, so a router added afterwards
 * was never reached and every OAuth endpoint answered 404.
 *
 * Still mounts when nothing mounted the router yet, e.g. on an app built without `CoreModule`'s AI
 * module, or when called BEFORE `app.init()` (the router then sits in front of every Nest
 * middleware). Options the automatic mount derives — `baseUrl` from `ai.mcp.oauthBaseUrl`, the MCP
 * path from the controller's route — are ignored with a warning when the router is already mounted.
 *
 * The base URL must be the server's public URL: it becomes the OAuth issuer and every endpoint in
 * the discovery metadata, and MCP clients follow those URLs. Resolution order:
 *
 * 1. `options.baseUrl`, when non-blank — for an issuer that differs from `baseUrl`
 * 2. `baseUrl` from the server config (`NSC__BASE_URL` in deployed environments)
 * 3. `http://localhost:3000` in `local` / `ci` / `e2e` only
 * 4. otherwise the call throws — it never guesses
 *
 * Steps 2 and 3 are `resolveServerUrls()`, the resolver BetterAuth and CORS use, so the issuer
 * agrees with the URL the rest of the server believes it has. Step 4 is the point: a deployed API
 * that advertised `http://localhost:3000` made Claude Code try to register the client on the
 * user's own machine (`ECONNREFUSED`).
 */
export async function mountAiMcpOAuth(
  app: IAiMcpOAuthMountTarget,
  options: { baseUrl?: string; mcpPath?: string } = {},
): Promise<void> {
  const target = mountTargetOf(app);
  const existing = mountedTargets.get(target);
  if (existing) {
    reportRedundantMount(await existing, options);
    return;
  }
  await mountAiMcpOAuthRouter(target, (router) => app.use(router), app.get(CoreAiMcpOAuthService), {
    baseUrl: options.baseUrl,
    baseUrlSource: 'options.baseUrl',
    mcpPath: options.mcpPath ?? '/ai/mcp',
  });
}

/**
 * Builds the OAuth router for `oauthService` and mounts it with `use` — once per `target`.
 *
 * Returns what is mounted on `target`: the new mount, or the one already there (then `use` is not
 * called). The mount is recorded for `setupSwagger()` and for the MCP controller's 401 answer.
 */
export async function mountAiMcpOAuthRouter(
  target: object,
  use: (router: unknown) => void,
  oauthService: CoreAiMcpOAuthService,
  options: IAiMcpOAuthRouterOptions,
): Promise<IMountedMcpOAuth> {
  const existing = mountedTargets.get(target);
  if (existing) {
    return existing;
  }
  const pending = mountRouter(use, oauthService, options);
  mountedTargets.set(target, pending);
  try {
    return await pending;
  } catch (error) {
    // A failed mount mounted nothing; a later attempt must not inherit the failure.
    mountedTargets.delete(target);
    throw error;
  }
}

/** Resolves the issuer, builds the router and mounts it — the part {@link mountAiMcpOAuthRouter} runs once. */
async function mountRouter(
  use: (router: unknown) => void,
  oauthService: CoreAiMcpOAuthService,
  options: IAiMcpOAuthRouterOptions,
): Promise<IMountedMcpOAuth> {
  const { baseUrl, source } = resolveMcpOAuthBaseUrl(options.baseUrl, options.baseUrlSource ?? 'options.baseUrl');
  const issuerUrl = parseAbsoluteUrl(baseUrl, source);
  const resourceServerUrl = new URL(`${baseUrl.replace(/\/$/, '')}${options.mcpPath}`);
  const { getOAuthProtectedResourceMetadataUrl, mcpAuthRouter } =
    await import('@modelcontextprotocol/sdk/server/auth/router.js');
  const provider = oauthService.buildOAuthProvider() as any;
  markAuthorizeReached(provider);

  let router: unknown;
  try {
    router = mcpAuthRouter({ issuerUrl, provider, resourceServerUrl });
  } catch (error) {
    // The SDK's refusals ("Issuer URL must be HTTPS") do not say which URL they refused. Now
    // that the URL can come from config rather than from the call site, that is the one thing
    // an operator needs to know.
    const reason = (error as Error).message;
    throw new Error(`mountAiMcpOAuth: OAuth issuer "${baseUrl}" (from ${source}) rejected: ${reason}`, {
      cause: error,
    });
  }

  router = advertiseClientMetadataDocuments(
    router as (req: any, res: any, next: (error?: unknown) => void) => void,
    oauthService,
  );
  use(guardErrorRedirects(router as (req: any, res: any, next: (error?: unknown) => void) => void, issuerUrl.href));
  const aliases = (options.aliasPaths ?? [])
    .filter((path) => path !== options.mcpPath)
    .map((mcpPath) => {
      const resourceUrl = new URL(`${baseUrl.replace(/\/$/, '')}${mcpPath}`);
      return {
        mcpPath,
        resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resourceUrl),
        resourceUrl: resourceUrl.href,
      };
    });
  if (aliases.length) {
    use(aliasResourceMetadata(aliases, issuerUrl.href));
  }
  const mounted: IMountedMcpOAuth = {
    authBasePath: options.authBasePath,
    baseUrl: baseUrl.replace(/\/$/, ''),
    issuerUrl: issuerUrl.href,
    mcpPath: options.mcpPath,
    // The same conditions mcpAuthRouter() uses to decide whether /register and /revoke exist.
    registration: !!provider?.clientsStore?.registerClient,
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resourceServerUrl),
    resourceUrl: resourceServerUrl.href,
    revocation: !!provider?.revokeToken,
    ...(aliases.length ? { aliases } : {}),
  };
  setMountedMcpOAuth(mounted);
  logger.log(`MCP OAuth issuer: ${issuerUrl.href} (from ${source}), resource: ${resourceServerUrl.href}`);
  return mounted;
}

/**
 * The protected resource metadata (RFC 9728) of each alias route of the MCP endpoint (12.18.0), at its path-aware
 * well-known URL — the same document the SDK serves for the primary route, naming the alias as the resource. A client
 * compares `resource` with the URL it connected to, so each route needs its own.
 */
function aliasResourceMetadata(
  aliases: { resourceMetadataUrl: string; resourceUrl: string }[],
  issuer: string,
): (req: any, res: any, next: (error?: unknown) => void) => void {
  const byPath = new Map(
    aliases.map((alias) => [
      new URL(alias.resourceMetadataUrl).pathname,
      { authorization_servers: [issuer], resource: alias.resourceUrl },
    ]),
  );
  return (req, res, next) => {
    const metadata = req.method === 'GET' || req.method === 'HEAD' ? byPath.get(req.path) : undefined;
    if (!metadata) {
      next();
      return;
    }
    res.set({ 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'public, max-age=3600' });
    res.status(200).json(metadata);
  };
}

/** `res.locals` key: the SDK's authorize handler handed this request to the provider */
const AUTHORIZE_REACHED = Symbol('ltMcpOAuthAuthorizeReached');

/** Marks every request the provider's `authorize` receives, so {@link refuseUnvouchedErrorRedirects} lets its redirects pass */
function markAuthorizeReached(provider: { authorize?: (...args: any[]) => Promise<void> }): void {
  const authorize = provider.authorize;
  if (typeof authorize !== 'function') {
    return;
  }
  provider.authorize = (client: unknown, params: unknown, res: any) => {
    if (res) {
      res.locals = res.locals ?? {};
      res.locals[AUTHORIZE_REACHED] = true;
    }
    return authorize.call(provider, client, params, res);
  };
}

/**
 * The SDK router behind a guard on `/authorize`: an error the SDK finds after the client check (a missing
 * `code_challenge`, a wrong `response_type`) is answered here, never sent to the client's redirect URI. Dynamic client
 * registration takes any redirect URI — it must, for claude.ai, ChatGPT, Cursor and Claude Code — so that 302 made
 * `/authorize` an open redirect on this domain for whoever registered a client (RFC 9700 §4.11.2). The answer has the
 * shape of the SDK's own errors before the client check. What the provider does keeps its redirects: the signed-in
 * user's Allow or Deny, which carry the consent form's token, and the provider's own refusals. One handler, so the
 * router is still mounted with a single `use()`.
 */
function guardErrorRedirects(
  router: (req: any, res: any, next: (error?: unknown) => void) => void,
  issuer: string,
): (req: any, res: any, next: (error?: unknown) => void) => void {
  return (req, res, next) => {
    if (isMcpAuthorizePath(req.path)) {
      refuseUnvouchedErrorRedirects(res, issuer);
    } else if (isAuthorizationServerMetadataPath(req.path)) {
      extendAuthorizationServerMetadata(res);
    }
    router(req, res, next);
  };
}

/**
 * What this authorization server adds to the metadata the SDK serves (RFC 8414): every authorization response names
 * its issuer (`iss`, RFC 9207, 12.17.2), which lets a client tell this server's answers from another one's (MCP
 * 2026-07-28: clients MUST compare a present `iss` with the issuer they started at).
 */
export const MCP_OAUTH_METADATA_ADDITIONS: Readonly<Record<string, unknown>> = Object.freeze({
  authorization_response_iss_parameter_supported: true,
});

/**
 * Added while Client ID Metadata Documents are on (`ai.mcp.clientMetadataDocuments`, 12.18.0): a client may use the
 * HTTPS URL of its metadata document as `client_id` instead of registering. The SDK already lists `none` in
 * `token_endpoint_auth_methods_supported`, the method such a public client uses.
 */
export const MCP_OAUTH_CLIENT_METADATA_DOCUMENT_ADDITIONS: Readonly<Record<string, unknown>> = Object.freeze({
  client_id_metadata_document_supported: true,
});

/**
 * The SDK router behind one more step on the authorization server metadata: it adds
 * {@link MCP_OAUTH_CLIENT_METADATA_DOCUMENT_ADDITIONS} while `oauthService` resolves Client ID Metadata Documents —
 * asked per request, like the configuration it reads.
 */
function advertiseClientMetadataDocuments(
  router: (req: any, res: any, next: (error?: unknown) => void) => void,
  oauthService: CoreAiMcpOAuthService,
): (req: any, res: any, next: (error?: unknown) => void) => void {
  return (req, res, next) => {
    if (isAuthorizationServerMetadataPath(req.path) && oauthService.clientMetadataDocumentsEnabled()) {
      mergeIntoJsonBody(res, MCP_OAUTH_CLIENT_METADATA_DOCUMENT_ADDITIONS);
    }
    router(req, res, next);
  };
}

/** Whether an Express request path is the authorization server metadata (RFC 8414), case and trailing slashes ignored */
function isAuthorizationServerMetadataPath(path: unknown): boolean {
  return withoutTrailingSlashes(String(path ?? '').toLowerCase()) === '/.well-known/oauth-authorization-server';
}

/** Merges {@link MCP_OAUTH_METADATA_ADDITIONS} into the metadata document the SDK answers with */
function extendAuthorizationServerMetadata(res: { json: (body: unknown) => unknown }): void {
  mergeIntoJsonBody(res, MCP_OAUTH_METADATA_ADDITIONS);
}

/** Merges `additions` into the JSON object a response is answered with */
function mergeIntoJsonBody(
  res: { json: (body: unknown) => unknown },
  additions: Readonly<Record<string, unknown>>,
): void {
  const json = res.json.bind(res);
  res.json = (body: unknown) =>
    json(body && typeof body === 'object' && !Array.isArray(body) ? { ...body, ...additions } : body);
}

/**
 * Whether an Express request path is the OAuth `/authorize` route, case and trailing slashes ignored (12.16.1). The
 * router is mounted at the root, so every request no route answered passes here: the slashes are trimmed in linear time.
 */
export function isMcpAuthorizePath(path: unknown): boolean {
  return withoutTrailingSlashes(String(path ?? '').toLowerCase()) === '/authorize';
}

/**
 * Answers an error redirect of the SDK directly unless the request reached the provider's `authorize`, and adds the
 * issuer (`iss`, RFC 9207, 12.17.2) to every authorization response that does go out — the code and every error.
 */
function refuseUnvouchedErrorRedirects(res: any, issuer: string): void {
  const redirect = res.redirect.bind(res);
  res.redirect = (...args: unknown[]) => {
    const statusFirst = typeof args[0] === 'number';
    const target = statusFirst ? args[1] : args[0];
    let url: null | URL = null;
    try {
      url = new URL(String(target));
    } catch {
      // Not an absolute URL: nothing the SDK's error redirect would produce
    }
    const error = url?.searchParams.get('error') ?? null;
    const description = url?.searchParams.get('error_description') ?? null;
    if (error && !res.locals?.[AUTHORIZE_REACHED]) {
      res
        .status(error === 'server_error' ? 500 : 400)
        .json({ error, ...(description ? { error_description: description } : {}) });
      return;
    }
    if (url && (error || url.searchParams.has('code'))) {
      url.searchParams.set('iss', issuer);
      return statusFirst ? redirect(args[0], url.href) : redirect(url.href);
    }
    return redirect(...args);
  };
}

/** The Express instance behind a Nest application, or the object itself for any other shape. */
function mountTargetOf(app: IAiMcpOAuthMountTarget): object {
  const instance = app.getHttpAdapter?.()?.getInstance?.();
  return (typeof instance === 'object' && instance !== null) || typeof instance === 'function'
    ? (instance as object)
    : app;
}

/** A second mount on the same app changes nothing — say so, and name what was ignored. */
function reportRedundantMount(mounted: IMountedMcpOAuth, options: { baseUrl?: string; mcpPath?: string }): void {
  const ignored: string[] = [];
  const baseUrl = options.baseUrl?.trim().replace(/\/$/, '');
  if (baseUrl && baseUrl !== mounted.baseUrl) {
    ignored.push(`baseUrl "${options.baseUrl}" (mounted: "${mounted.baseUrl}"; set ai.mcp.oauthBaseUrl instead)`);
  }
  if (options.mcpPath && options.mcpPath !== mounted.mcpPath) {
    ignored.push(
      `mcpPath "${options.mcpPath}" (mounted: "${mounted.mcpPath}", derived from the MCP controller's route)`,
    );
  }
  if (ignored.length) {
    logger.warn(`The MCP OAuth router is already mounted; this call changed nothing and ignored ${ignored.join(', ')}`);
    return;
  }
  logger.log(
    'The MCP OAuth router is already mounted (CoreModule mounts it when ai.mcp.oauth is enabled); this call can be removed',
  );
}

/**
 * Resolves the issuer base URL. A blank `explicit` value counts as absent, because
 * `BASE_URL=` in an env file yields `''`, not `undefined`.
 */
function resolveMcpOAuthBaseUrl(explicit: unknown, explicitSource: string): { baseUrl: string; source: string } {
  const given = typeof explicit === 'string' ? explicit.trim() : undefined;
  if (given) {
    return { baseUrl: given, source: explicitSource };
  }

  const config = ConfigService.configFastButReadOnly;
  const resolved = resolveServerUrls({ baseUrl: config?.baseUrl, env: config?.env });
  if (resolved.baseUrl) {
    return {
      baseUrl: resolved.baseUrl,
      source:
        resolved.baseUrlSource === 'localhost-default' ? `localhost default (env: ${config?.env})` : 'config.baseUrl',
    };
  }

  throw new Error(
    `mountAiMcpOAuth: no public server URL for the OAuth issuer (env: ${config?.env ?? 'unset'}). ` +
      'Set `baseUrl` in the server config (NSC__BASE_URL) or `ai.mcp.oauthBaseUrl`. ' +
      'A guessed localhost URL would send MCP clients to their own machine.',
  );
}

function parseAbsoluteUrl(value: string, source: string): URL {
  try {
    return new URL(value);
  } catch {
    throw new Error(`mountAiMcpOAuth: "${value}" (from ${source}) is not an absolute URL`);
  }
}
