/**
 * `@nestjs/mcp` and `@modelcontextprotocol/server` (SDK v2), the packages behind the MCP 2026-07-28 path of the
 * framework's MCP endpoint (12.18.0). Both are regular dependencies, loaded lazily so an application without `ai.mcp`
 * loads neither.
 *
 * `@modelcontextprotocol/server` is a dual package and `@nestjs/mcp` is ESM: in a CommonJS project a lazy `import()`
 * of the server package may load its CommonJS build while `@nestjs/mcp` holds the ESM one. The framework therefore
 * uses only functions of it whose results are plain data (`fromJsonSchema()`, `inputRequired()`, `inputResponse()`,
 * `isLegacyRequest()`, `createRequestStateCodec()`) — never a class or an `instanceof` across the two.
 *
 * The types below describe the members the framework calls, structurally: a type derived from the `import()` cannot be
 * named in the declarations a vendor-mode project emits.
 */

/** The members of `@nestjs/mcp` the framework uses. */
export interface NestMcpPackage {
  McpHttpService: abstract new (...args: never[]) => unknown;
  McpModule: { forRoot(options: Record<string, unknown>): unknown };
  McpRegistry: abstract new (...args: never[]) => unknown;
}

/** The members of `@modelcontextprotocol/server` the framework uses. */
export interface McpServerPackage {
  createRequestStateCodec(options: { key: Uint8Array | string; ttlSeconds?: number }): {
    mint(payload: unknown, ctx?: unknown): Promise<string>;
    verify(state: string, ctx: unknown): Promise<unknown>;
  };
  fromJsonSchema(schema: Record<string, unknown>): unknown;
  inputRequired: ((spec: { inputRequests?: Record<string, unknown>; requestState?: string }) => unknown) & {
    elicit(params: Record<string, unknown>): unknown;
  };
  inputResponse(
    responses: Record<string, unknown> | undefined,
    key: string,
  ): { action?: string; content?: Record<string, unknown>; kind: string };
  isLegacyRequest(request: Request, parsedBody?: unknown): Promise<boolean>;
  /** The SDK's JSON-RPC error: what a request handler throws to answer with `code` (12.19.0, MCP Tasks) */
  ProtocolError: new (code: number, message: string, data?: unknown) => Error;
}

/** Both packages, as loaded once per process. */
export interface ModernMcpPackages {
  nestMcp: NestMcpPackage;
  server: McpServerPackage;
}

/**
 * The members of `@modelcontextprotocol/server/ext/skills` (and `/ext/skills/node`) the framework uses for
 * `ai.mcp.skills` (12.19.4). Structural like the types above; loaded only when skills are configured. The SDK brands
 * its errors, so a `SkillsExtension` of one copy of the package works on a server of another.
 */
export interface McpSkillsPackage {
  nodeSkillFiles(root: string): { list(dir: string): Promise<unknown[]>; read(path: string): Promise<Uint8Array> };
  SkillsExtension: {
    load(
      files: unknown,
      options?: {
        onWarning?: (warning: { message: string; path: string }) => void;
        prefix?: string;
        strict?: boolean;
      },
    ): Promise<{ entries: readonly unknown[] }>;
    new (options: {
      baseUri?: string;
      onWarning?: (warning: { message: string; path: string }) => void;
      source: unknown;
    }): { attach(mcp: unknown): void };
  };
}

let loading: Promise<ModernMcpPackages> | undefined;
let loadingSkills: Promise<McpSkillsPackage> | undefined;

/** Loads the SDK's Skills extension once (12.19.4); rejects when it cannot be loaded. */
export function loadMcpSkillsPackage(): Promise<McpSkillsPackage> {
  if (!loadingSkills) {
    loadingSkills = Promise.all([
      import('@modelcontextprotocol/server/ext/skills'),
      import('@modelcontextprotocol/server/ext/skills/node'),
    ]).then(([skills, node]) => ({
      nodeSkillFiles: (node as unknown as McpSkillsPackage).nodeSkillFiles,
      SkillsExtension: (skills as unknown as McpSkillsPackage).SkillsExtension,
    }));
    loadingSkills.catch(() => {
      loadingSkills = undefined;
    });
  }
  return loadingSkills;
}

/** Loads both packages once; rejects when either cannot be loaded (the endpoint then serves the 2025 path only). */
export function loadModernMcpPackages(): Promise<ModernMcpPackages> {
  if (!loading) {
    loading = Promise.all([import('@nestjs/mcp'), import('@modelcontextprotocol/server')]).then(
      ([nestMcp, server]) => ({
        nestMcp: nestMcp as unknown as NestMcpPackage,
        server: server as unknown as McpServerPackage,
      }),
    );
    // A failed load is not cached: a test that mocks the packages away must not poison the next one
    loading.catch(() => {
      loading = undefined;
    });
  }
  return loading;
}
