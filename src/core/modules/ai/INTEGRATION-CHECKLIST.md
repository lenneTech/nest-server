# AI Module Integration Checklist

## Reference Implementation

- Local (npm): `node_modules/@lenne.tech/nest-server/src/server/modules/ai/`
- Local (vendor): `src/server/modules/ai/` in this repo
- GitHub: https://github.com/lenneTech/nest-server/tree/develop/src/server/modules/ai

## Overview

The AI module is **auto-registered by `CoreModule.forRoot()`** when an `ai` config
block is present (presence implies enabled). You only need to:

1. add the `ai` config block,
2. set an encryption secret,
3. create one or more AI tools (project-specific capabilities),
4. register your tools in a module.

No manual `CoreAiModule` import is required for the default setup.

## Required Steps

### 1. Configure the module (`config.env.ts`)

Add an `ai` block to each relevant environment:

```typescript
ai: {
  encryptionSecret: process.env.NSC__AI__ENCRYPTION_SECRET, // REQUIRED in prod (32+ chars)
  maxIterations: 5,
  rateLimit: { max: 20, windowSeconds: 60 },
  defaultConnection: {                 // optional one-time seed
    name: 'Default LLM',
    baseUrl: process.env.AI_BASE_URL,   // any OpenAI-compatible endpoint
    model: process.env.AI_MODEL,
    apiKeyEnv: 'AI_API_KEY',            // prefer env over inline apiKey
    supportsNativeTools: false,         // set per the backend's actual support
  },
}
```

**WHY the encryption secret:** connection API keys are AES-256-GCM encrypted at
rest. Without `ai.encryptionSecret` / `NSC__AI__ENCRYPTION_SECRET` /
`SECRETS_ENCRYPTION_KEY`, an insecure development default is used (logged as a
warning) in non-production environments. In **production/staging the app refuses to
boot** when AI is enabled but no secret is set (mirrors the email/cookie production
guards) — so a missing secret can never silently ship. The MCP OAuth signing secret
(`ai.mcp.oauth`) is stricter: it is required everywhere except `local`, `ci` and `e2e`,
deployed `develop` / `test` stages included — a public key there would let anybody forge
an MCP access token for any user id.

### 2. Set the LLM API key (environment)

```bash
# .env
AI_API_KEY=...
AI_BASE_URL=https://your-openai-compatible-endpoint/v1
NSC__AI__ENCRYPTION_SECRET=<random 32+ char string>
```

Admins can also store/rotate keys at runtime via the connection CRUD endpoints
(stored encrypted; env is only the fallback).

### 3. Create AI tools — REQUIRED for the assistant to do anything domain-specific

> **AI agents / new integrators read this first:** the AI module has **no automatic
> access to your domain models**. Without explicitly registered tools, every domain
> question (e.g. "show me the latest orders", "find user X") gets the answer
> _"I don't have a tool to do that"_ — that's the LLM correctly reporting its
> capabilities, NOT a bug. **You must write a tool for every domain operation that
> should be reachable from chat.**

**Create:** `src/server/modules/ai/tools/<your>.tool.ts`
**Copy from:** the reference tools shipped at
`node_modules/@lenne.tech/nest-server/src/server/modules/ai/tools/` (`find-users.tool.ts`,
`get-user.tool.ts`, `delete-user.tool.ts`, `update-user-job-title.tool.ts`) — those
demonstrate read / restricted-read / destructive-write / mutating-write patterns.

When copying:

- Replace relative framework imports `'../../../../core/...'` with the npm specifier
  `'@lenne.tech/nest-server'`.
- Adjust the relative path to your own services (e.g. `'../../user/user.service'`
  becomes `'../user/user.service'` if you copy `tools/` one level shallower; the
  reference structure assumes `tools/` is a sub-folder of `ai/`).
- For each tool: declare `name` / `description` / `parameters` (JSON-Schema) /
  `roles`; flag mutating ones with `mutating: true`, irreversible ones with
  `destructive: true`, and those that only read with `readOnly: true` (12.17.2 — MCP
  clients run them without asking, and Claude's connector directory wants a hint on every
  tool). Give a `title` where the name in words ("Find users") does not read well.
- **A tool that performs the action of a REST route takes the route's roles**
  (12.17.0): `readonly roles = rolesOfRoute(OfferController, 'findOne')` — declared
  once on the route, read as strictly as the guards decide them, so the tool can never
  allow more than its route. It throws for a route without roles. A project test can
  list the routes no tool covers: `listRoutesWithoutAiTool(app, registry.all(), { except })`.
- Implement `execute(args, context)` by **always** routing through a `CrudService`
  with `context.serviceOptions` — NOT directly through `Model.find()` etc.
  CrudService preserves the caller's `@Restricted` / `@Roles` / `securityCheck()`
  guarantees. Direct Model access bypasses the permission layer and IS a security
  bug.

### 4. Register your tools in a module — REQUIRED

**Create:** `src/server/modules/ai/ai-tools.module.ts` (copy from the framework
reference at `node_modules/@lenne.tech/nest-server/src/server/modules/ai/ai-tools.module.ts`)
and import it in `server.module.ts`:

```typescript
// server.module.ts → imports: [ … , AiToolsModule ]
```

Each tool subclass listed in the module's `providers: []` self-registers in the
global `AiToolRegistry` via the `AiTool` base class. The registry is provided
globally by the auto-registered `CoreAiModule`, so your module only needs to
import whatever services your tools depend on (e.g. `UserModule`).

A consumer project without `AiToolsModule` (or with an empty `providers: []`)
will boot fine — the AI just won't have any domain tools to call.

### 5. (Optional) Override collaborators

For custom behaviour, pass subclasses via `CoreModule.forRoot()`:

```typescript
CoreModule.forRoot(envConfig, {
  ai: { service: MyAiService, resolver: MyAiResolver, promptBuilder: MyPromptBuilder },
});
```

When overriding the resolver, **re-declare all GraphQL decorators**
(`@Mutation`/`@Query`/`@Roles`) — the schema is built from decorators at compile
time.

## Advanced configuration (optional)

```typescript
ai: {
  defaultMode: 'auto',                 // or 'plan' (validate all permissions, then execute atomically)
  documentation: '…',                  // system docs injected into the prompt (or override getDocumentation())
  confirmation: { mutating: { default: false, enforced: false } }, // require confirmation for create/update/delete
  audit: true,                         // persist runs to aiInteractions (required for budget)
  budget: {                            // per-user/tenant token limits (defaults; admins override per user/tenant)
    period: 'day',                     // 'day' | 'month' | 'none'
    user: { maxTokens: 50000 },        // 0/undefined = unlimited
    tenant: { maxTokens: 2000000 },
  },
  contextWindow: 8192,                 // fallback when a connection has no auto-detected window
  maxToolResultChars: 12000,           // cap tool-results fed back to the model
  deferToolSchemas: false,             // catalog = names + descriptions only; schemas via search_tools
  deferToolSummaryChars: 0,            // 0 = full descriptions; set ~200-400 WITH deferToolSchemas
  promptLearning: { autoApply: false },// governed self-improvement (admins approve learned hints)
  mcp: { oauth: true, oauthSecret: process.env.NSC__AI__ENCRYPTION_SECRET },
}
```

- **Data-level permissions:** give data-mutating tools an `authorize()` that checks
  permission WITHOUT mutating (e.g. load the record + verify ownership). It runs before every
  execution — auto mode, plan mode (for every step before anything runs) and MCP (12.3.0+);
  return `data` to hand the loaded record to `execute()` (`context.authorization.data`).
- **Confirmation:** mark create/update/delete tools `mutating: true` and irreversible ones
  `destructive: true`.
- **Self-optimizing prompts:** the system prompt is built from editable, keyed slots —
  admins customize any slot via `aiSlots` (`/ai/slots`, tenant-scoped) and review the
  learned hints the system records on tool failures via `aiPromptHints` (`/ai/prompt-hints`).
  Both are `@Roles(ADMIN)`; build an admin UI with the `useLtAiAdmin` composable
  (`listEffectiveSlots` returns framework defaults + tenant overrides + custom slots with
  `isSystem`/`isOverride` flags; `resetSlot` undoes an override). Hints never relax
  permissions.
- **User prompts ("Vorlagen"):** users author re-usable short prompts for themselves
  (private) or their tenant (public) via `aiPrompts` (`/ai/prompts`, `useLtAiPrompts`).
  Inserted into the chat input by a picker. The list answers ENABLED prompts only — what the
  picker offers; a management screen asks `GET /ai/prompts?includeDisabled=true` (GraphQL
  `findAiPrompts(includeDisabled: true)`, 12.7.0), or a prompt saved with "enabled" off
  disappears from it.
- **Placeholders:** `{{placeholder}}` tokens in both system slots AND user prompts are
  resolved at run time by `CoreAiPlaceholderRegistry`. The current list is served via
  `GET /ai/placeholders` (`useLtAiPlaceholders`) — your slot/prompt editors should render
  it dynamically so project-added placeholders show up without a frontend change. Register
  project-specific placeholders via `placeholderRegistry.register({ name, description, resolve })`.
- **Context window:** detected automatically per connection and persisted; no setup needed.
  Override per connection (`contextWindow`) or globally (`ai.contextWindow`) if a backend
  isn't recognized.
- **Many tools?** `deferToolSchemas: true` keeps the full JSON schemas out of the system
  prompt (the model fetches one on demand via the built-in `search_tools` meta-tool). Set
  `deferToolSummaryChars` (~200–400) ALONGSIDE it — otherwise the descriptions alone
  re-inflate the prompt you just shrank. Both are scoped to the **emulated tool protocol**:
  in auto mode a connection with `supportsNativeTools: true` gets every full description and
  schema in the native `tools` payload regardless, and its prompt catalog lists names only
  (12.3.0+, `ai.nativeToolCatalog: 'full'` restores it), so truncation and the banner are
  skipped there. **Plan mode always uses the emulated protocol**, so a native connection IS truncated
  there — and since plan mode plans in one call without executing, it cannot follow the
  `search_tools` hint. Keep the cap generous if you use plan mode.
  The truncated tail is typically where a tool's preconditions and role limits are written;
  the model is told to fetch the full text first, but that is guidance only — authorization
  stays with the registry's role filter, the execution-time re-check, and the
  `mutating`/`destructive` flags behind the confirmation gate, none of which read the
  description.
- **Guarding the prompt size in a test?** Measure against `ai.contextWindow`, the fallback for
  connections without a window of their own, and name the test that way: it guards the worst
  case, not the window a pinned or detected connection has. Raising its limit removes the guard;
  shrink the catalog instead. At runtime the framework warns once per connection when the system
  prompt and tool definitions take more than half of the real input budget.
- **Where data-level checks belong:** `authorize()` decides whether a call may be tried;
  `execute()` still routes every read and write through `CrudService` +
  `context.serviceOptions`, so `@Restricted`, `securityCheck()` and tenant scoping apply.
  Until 12.2 `authorize()` ran in plan mode only — a project that moved its checks into
  `execute()` for that reason keeps working unchanged.

### MCP server (only when `ai.mcp.enabled` or `ai.mcp` is truthy)

**Route (12.18.0):** `ai.mcp.path`, default `/mcp`, plus `/ai/mcp` as an alias — connect new clients to `/mcp`. The
endpoint speaks MCP 2026-07-28 (through `@nestjs/mcp`) and 2025 on that one URL. Do not import `McpModule.forRoot()`
yourself: the framework owns it, and your `@Tool()` methods are served by its endpoint — each needs `@Roles()` on the
method or its class, otherwise it is left out (named at boot). Optional: `ai.mcp.serverCard`
(public metadata at `<endpoint>/server-card`), `ai.mcp.sse: true` for 2024-11-05 HTTP+SSE clients. Optional since 12.19.0: `ai.mcp.tasks` (long
tool calls answered as MCP tasks for clients that declare the extension; configure `redis` when more than one replica
serves `/mcp`). Optional since 12.19.4: `ai.mcp.skills` (Agent Skills from a `skills/` folder, one folder per skill with a
`SKILL.md`, roles per skill in `metadata.roles`) — copy the folder into the production image, `dist/` does not contain it,
and a missing folder stops the boot. MCP OAuth refresh tokens end after `ai.mcp.refreshTokenIdleDays` (30) days without use. On a deployed
stage set `ai.mcp.oauthSecret` or the AI encryption secret, or tools that need confirmation are refused for 2026
clients.

**No install step needed.** `@modelcontextprotocol/sdk` is a regular dependency of
`@lenne.tech/nest-server` and reaches both consumption modes — npm-mode projects
resolve it transitively, CLI-vendored projects get it merged into their own
`package.json`. `CoreAiMcpController` still `import()`s it lazily, so a project
that never enables MCP pays no startup cost.

A **503 Service Unavailable** from `/ai/mcp` therefore means the module could not be
_resolved_, not that it is missing — check the server log for the underlying error.
The response body carries the stable `#LTNS_0901` code, never the raw error.

> **Confirmation over MCP (12.3.0+).** `tools/call` applies the admin's tool policies and
> `authorize()`, and asks the user through MCP elicitation before a `destructive` tool (or a
> `mutating` one under `ai.confirmation.mutating`) runs. A client without elicitation gets an
> error result. Each user may switch the question off (and on) for themselves via
> `PUT /ai/settings` / `updateAiSettings`; `ai.mcp.confirmation` sets the default
> (`false` = off) and `{ enforced: true }` takes the switch away. **Check your MCP clients**
> and offer users the switch in your UI (`GET /ai/settings` says whether it is enforced).
> See the module README, "Authorization and confirmation over MCP".

> **Result types and MCP Apps (12.17.0, opt-in).** A `tools/call` answer carries the JSON text of the
> sanitized result only. `ai.mcp.resultTypes` (`'image'`, `'resource'`, `'structuredContent'`, `'ui'`)
> lets more through: attachments a tool adds with `withMcpContent()` (not sanitized — attach only what
> the user may see) and MCP Apps via `IAiTool.ui`. Unknown entries are ignored with a warning. See the
> module README, "Result types and MCP Apps".

### MCP OAuth 2.1 (only when `ai.mcp.oauth` is enabled)

**No `main.ts` step.** `CoreModule` mounts the OAuth endpoints itself during `app.init()`
(11.43.0+). Remove a `mountAiMcpOAuth(app)` call from `main.ts` — it is a no-op now.

**WHY not in `main.ts` any more:** the endpoints are an Express router, and Nest registers its
not-found handler inside `app.init()`. Mounted after `app.init()`, as this checklist used to say,
the router sat behind that handler and every OAuth endpoint answered 404.

**Check `NSC__BASE_URL` in every deployed environment.** The issuer is every URL in the discovery
metadata, and MCP clients follow them. It is the server's `baseUrl`, and a deployed environment
without one fails the boot rather than advertising `localhost` — which sends clients to the user's
own machine. Set `ai.mcp.oauthBaseUrl` only when MCP clients reach the server under another URL;
never add a `localhost` fallback of your own.

**Nothing to create for consent.** `/authorize` answers with a built-in consent page: sign-in through
Better-Auth (password + TOTP / backup code), then Allow / Deny with a CSRF token bound to user, client,
redirect URI and PKCE challenge. It needs Better-Auth active (the boot warns otherwise).

**Optional — `ai.mcp.oauthLoginUrl`:** the link for passkey / social login, default `<appUrl>/auth/login`.
Put `{returnTo}` into it only if that login page can send the user back to the API's `/authorize` URL
(the nuxt-base-starter login accepts same-origin targets only, so leave it out there).

**Multi-tenant projects — tenant binding (12.17.0, on with `multiTenancy`):** the consent page binds a
connection for `/ai/mcp` to a tenant the user chooses among their own active memberships (the only one without
asking; "no tenant" for users with a global role). Such a token works in that tenant without a header and refuses a
header naming another one (403). Existing tokens stay valid; a single-membership grant is bound at its next refresh.
`ai.mcp.tenantBinding: false` keeps the header-only behaviour. To show tenant names, override
`consentTenantChoices()`. An own `renderConsentPage()` that builds its own HTML must render `view.tenants` as a
required choice (field `lt_mcp_tenant`, `~none` for "no tenant"). Your own `@nestjs/mcp` endpoint
(`createMcpTokenVerifier()`) is not bound — the header decides there. See the README, "Tenant binding".

**Optional — your own consent UI:** a subclass of `CoreAiMcpOAuthService` overriding
`renderConsentPage(view)` (restyle — `renderMcpOAuthConsentPage(view, { texts, styles })` changes wording and
CSS without copying markup, scripts or headers; fill both from code or configuration only) or
`authorizeConsent(client, params, res)` (replace), registered via
`CoreModule.forRoot(envConfig, { ai: { mcpOAuthService: McpOAuthService } })`.

**Optional — only some accounts may use MCP (12.8.6+):** `ai: { mcp: { roles: ['admin'] } }` (or
`NSC__AI__MCP__ROLES=admin`). The framework checks it on every `/ai/mcp` request (session, JWT and OAuth token alike),
on the consent route (refusal notice, 403) and on `/token` — do not build this into an `authorizeConsent()` override:
`/ai/mcp` takes the user's own session or JWT as bearer, which never passes `/authorize`. For a rule roles cannot
express, override `mayUseMcp(user, req)` in the `CoreAiMcpOAuthService` subclass; the refusal's wording comes from
`consentRefusal(req)`, its look from `renderConsentNoticePage(view)`. A project that refused accounts in its own
`authorizeConsent()` moves that rule into `ai.mcp.roles` or `mayUseMcp()` (README, "Who may use MCP").

**Optional — no sticky sessions:** `ai: { mcp: { stateless: true } }` serves `/ai/mcp` without sessions, so any
replica answers any request. Without a session the server cannot ask the user (no MCP elicitation): tools that
need confirmation are refused there unless the user or `ai.mcp.confirmation` switched the question off.

**WHY a POST, never "signed in, so issue":** anybody can register a client with their own redirect
URI and start the flow — PKCE is then theirs too. A GET to `/authorize` is what any link produces,
and it carries the session cookie, so issuing on GET hands a code for whoever clicks to the
attacker. The framework refuses a code saved while answering a GET to `/authorize` (the client gets
`error=server_error`); an own consent UI must show WHICH client is approved and protect the POST
with a CSRF token.

**WHY refuse with `this.loadOAuthErrors()`:** the SDK maps an error to its OAuth code only when it
is one of its own `OAuthError` classes, and turns anything else into `server_error`. A user who
declines consent should send the client back with `access_denied` (`AccessDeniedError`), not with
a server error. Check the CSRF token on Deny as on Allow (12.3.0): the refusal redirects the browser to
the client's registered URI, so an unprotected Deny lets a cross-site POST send a signed-in user there.
An error before your method runs (a malformed request) is answered with 400 by the framework and never
redirected.

### NestJS AI / AI SDK (optional, 12.10.0)

Only when the project wants one of the integrations (README → "NestJS AI and the AI SDK"):

- [ ] Install exactly what the integration needs, in the tested range: `ai` (`>=7.0.0 <8`) for
      `registerAiSdkModel()`; additionally `@nestjs/ai` (`>=0.0.2 <2`) and `@nestjs/resilience`
      (`>=0.0.3 <2`) for `providerType: 'nestjs-ai'` and `ai.agentFunctions`, with `AiModule.forRoot({ models })`
      imported. Outside the range the boot (or the first call) fails with `AiSdkPackageError` naming it.
- [ ] `registerAiSdkModel()`: hand the provider the `fetch` from the builder context — otherwise
      `ai.allowedBaseUrlHosts` does not cover it.
- [ ] `ai.agentFunctions`: put `@Roles()` or `@AiAgentFunction({ roles })` on every agent function that is not for
      every signed-in user, and `mutating` / `destructive` on those that change data. **WHY:** the bridge offers an
      agent function to every user its roles allow, and confirmation applies only to flagged tools.
- [ ] Vendor mode: the core names `ai`, `@nestjs/ai` and `@nestjs/resilience` in literal `import()` calls, so the
      project declares them (the lt CLI adds them when vendoring).

## Verification Checklist

- [ ] Build succeeds (`pnpm run build`)
- [ ] Tests pass (`pnpm test`)
- [ ] `findAiConnections` / `getAiConnection` etc. are admin-only and never return `apiKeyEncrypted`
- [ ] A created connection's `hasApiKey` is `true`, the key is stored encrypted
- [ ] `aiPrompt` works for an authenticated user
- [ ] With multiple connections, resolution honors the chain (default → tenant → user → client → enforced)
- [ ] `aiAvailableConnections` returns a non-sensitive list (no `apiKey`/`baseUrl`) flagging `selected`/`locked`
- [ ] `aiSetUserConnection` rejects a connection not available to the caller's tenant
- [ ] With zero connections, `aiPrompt` returns a denied "unavailable" response (no crash)
- [ ] Your tools appear in `AiToolRegistry.all()` and are role-filtered correctly
- [ ] Tools route through `CrudService` (no raw `.lean()`/aggregate results sent to the LLM)
- [ ] Tools that perform a REST route's action take its roles via `rolesOfRoute()` (no second roles declaration)
- [ ] Multi-tenant with MCP OAuth: the consent page offers the tenant choice (a custom `renderConsentPage()` renders `view.tenants`)

## Common Mistakes

| Mistake                                                    | Symptom                                                                                | Fix                                                                              |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| No `ai` config block                                       | Module not loaded, `aiPrompt` missing from schema                                      | Add an `ai` block (presence implies enabled)                                     |
| No encryption secret in prod                               | **App refuses to boot** (throws); dev/local only warns                                 | Set `NSC__AI__ENCRYPTION_SECRET` (32+ chars)                                     |
| Encryption secret changed after keys stored                | Boot logs "key(s) could not be decrypted"; those prompts fail                          | Re-enter the API key for the listed connections                                  |
| Tool returns `.lean()`/aggregate data                      | `@Restricted` fields leak into the LLM context                                         | Route through `CrudService` with `context.serviceOptions`                        |
| Tool declares its own `roles` next to a REST route         | Tool allows more than the route (the two drift)                                        | `readonly roles = rolesOfRoute(Controller, 'method')`                            |
| Own `renderConsentPage()` without the tenant choice        | Multi-tenant users with several tenants cannot approve; the tenant notice repeats      | Render `view.tenants` (field `lt_mcp_tenant`), or `ai.mcp.tenantBinding: false`  |
| Tool not registered                                        | Tool never offered to the LLM                                                          | Declare it as a provider in a module (extends `AiTool`)                          |
| Overridden resolver method missing decorators              | Method absent from GraphQL schema                                                      | Re-declare `@Mutation`/`@Query`/`@Roles` in the override                         |
| Storing a real API key in `config.env.ts`                  | Secret committed to the repo                                                           | Use `apiKeyEnv` or the runtime connection CRUD                                   |
| `localhost` fallback for the MCP OAuth `baseUrl`           | MCP client fails to register with `ECONNREFUSED`; discovery metadata names `localhost` | Set `NSC__BASE_URL`; no `ai.mcp.oauthBaseUrl` pointing at `localhost`            |
| `mountAiMcpOAuth(app)` after `app.init()` (pre-11.43.0)    | `/.well-known/oauth-*`, `/token`, `/register` answer Nest's 404                        | Upgrade; remove the call — `CoreModule` mounts the endpoints during `app.init()` |
| Own consent issues the code on GET ("signed in = consent") | `/authorize` redirects back with `error=server_error`; the refusal is logged           | Show the consent page on GET, issue only on the approving POST with a CSRF token |
| `ai.mcp.oauth` without Better-Auth                         | Boot warning; the consent page offers no sign-in                                       | Enable `betterAuth`, or register an own `authorizeConsent()`                     |