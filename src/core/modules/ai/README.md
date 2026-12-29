# AI Module

An extensible AI-assistant layer for `@lenne.tech/nest-server`. Users send prompts
from the frontend; the API optimizes/enriches the prompt, talks to a configurable
LLM (local or external), and lets the model call **backend tools** to read and
manipulate data — MCP-style — before returning a structured answer.

## Highlights

- **Database-backed LLM connections** (`CoreAiConnection`) — endpoints, models and
  **encrypted API keys** are managed at runtime (admin CRUD; later a frontend
  settings area), not in `config.env.ts`.
- **Vendor-agnostic provider abstraction** (`ILlmProvider`) — swap local runtimes
  and hosted backends via config. Ships with a dependency-free `fetch`-based
  provider for the OpenAI-compatible chat API (a de-facto standard, not a vendor).
- **Capability gradations** — each backend declares its `capabilities`
  (`nativeTools`, `jsonResponse`, `systemPrompt`); the orchestrator compensates
  across the whole spectrum (full native → none = emulated). No backend is special-cased.
- **Tool registry** (`AiToolRegistry`) — a global registry of backend capabilities
  the LLM may call. Tools self-register from any module and are filtered by the
  caller's roles.
- **Emulated tool calling** — for backends without native function calling, the
  tool catalog is injected into the system prompt and tool calls are parsed from
  the model's JSON output. Native tool calling is used transparently when supported.
- **Security first** — tools execute through `CrudService` with the caller's
  permissions, so `@Restricted`, `securityCheck()` and tenant context all apply.
  The LLM can never escalate beyond what the user is allowed to do.

## Architecture

```
Frontend prompt
   │  aiPrompt (GraphQL) / POST /ai/prompt (REST)   @Roles(S_USER)
   ▼
CoreAiService (orchestrator / agent loop)
   │  1. rate-limit → resolve connection (DB) → build provider
   │  2. filter tools by the user's roles
   │  3. loop: LLM call → execute tool calls (CrudService, user perms) → feed back
   ▼
ILlmProvider ── OpenAiCompatibleProvider (any OpenAI-compatible endpoint) / custom providers
   ▼
CoreAiResponse { text, actions[], data, usage, iterations }
```

## Configuration

Presence of the `ai` block enables the module (omit to disable, `{ enabled: false }`
to keep config but disable). See `IAi` in `server-options.interface.ts`.

```typescript
// config.env.ts
ai: {
  encryptionSecret: process.env.NSC__AI__ENCRYPTION_SECRET, // 32+ chars in prod
  maxIterations: 5,
  rateLimit: { max: 20, windowSeconds: 60 },
  systemPrompt: 'You are a helpful assistant for …',
  contextWindow: 8192,            // fallback when a connection has no detected window
  maxToolResultChars: 12000,      // cap a tool-results payload fed back to the model
  deferToolSchemas: false,        // catalog lists names + descriptions only; schemas via search_tools
  deferToolSummaryChars: 0,       // 0 = full descriptions; set ~200-400 together with deferToolSchemas
  promptLearning: { autoApply: false }, // governed self-improvement (admin approves hints)
  // Optional one-time seed of a default connection (DB is the source of truth):
  defaultConnection: {
    name: 'Default LLM',
    baseUrl: process.env.AI_BASE_URL,    // any OpenAI-compatible endpoint
    model: process.env.AI_MODEL,
    apiKeyEnv: 'AI_API_KEY',             // prefer env over an inline apiKey
    supportsNativeTools: false,          // set per the backend's actual support
    supportsJsonResponse: false,
  },
}
```

### Capabilities (vendor-agnostic)

The module makes no assumptions about a specific vendor. Each connection declares
what its backend supports via `supportsNativeTools` and `supportsJsonResponse`:

- Both **true** → native function calling + JSON mode are used directly.
- **false** → the module compensates: tool calling is emulated via the system
  prompt and JSON is requested in-prompt and parsed defensively.
- **undefined** (omitted) → **auto-detected** by probing the endpoint (see below).

This covers the full spectrum — from feature-rich hosted models with native tools
to minimal local runtimes or gateways with no native tool/JSON support — without
naming or special-casing any provider. Add entirely different backends/protocols by
registering a builder on `LlmProviderFactory`.

> **Emulated-mode limitation (weak models):** In emulated tool calling the model
> is _asked_ (via the system prompt) to emit a `tool_calls` request before acting.
> Weaker models sometimes ignore this and reply with a natural-language "done"
> message **without** actually emitting the tool call. This is a _false positive_
> (the tool never ran — no `actions` are recorded and no confirmation gate is
> shown), **not** a security issue: a tool can only execute by going through the
> backend's `executeToolCall()` + confirmation gate, so the model can never trigger
> a real (or unconfirmed) side-effect by merely claiming success. For workflows
> that depend on reliable, action-heavy tool use, prefer a connection whose backend
> supports **native** tool calling (`supportsNativeTools: true`).

#### Capability auto-detection

Leave `supportsJsonResponse` / `supportsNativeTools` **undefined** to let the module
detect them automatically (explicit `true`/`false` is always authoritative and is
never probed). Detection runs in two complementary ways:

- **Eager (on create):** when a connection is created with an undefined flag, the
  endpoint is probed once and the result is persisted. Best-effort — a probe failure
  never blocks the create.
- **Lazy (on first prompt):** if a flag is still undefined at prompt time (e.g. the
  eager probe was not possible, or the connection was seeded), the orchestrator probes
  once, persists, and uses the result. Until then the safe emulated baseline applies.
- **On demand:** admins can re-probe via `detectAiConnectionCapabilities` /
  `POST /ai/connections/:id/detect-capabilities` (e.g. after changing `baseUrl`/`model`).
- **Boot drift check (opt-in):** set `ai.capabilityDriftCheck: true` to probe every enabled
  connection that has an EXPLICIT flag once at startup and log a warning when the declared
  value contradicts what the endpoint reports (a wrong explicit flag otherwise degrades the
  assistant silently, e.g. forcing emulated tool-calling on a native-capable backend). It only
  warns — the stored value is never changed. OFF by default because it makes outbound calls to
  the LLM endpoints on every boot; also skipped in the ci/e2e runners.

The probe is provider-agnostic best effort, and a 2xx alone is never the verdict —
a backend that does not implement a parameter typically ignores it and answers
normally, which would persist a `true` it never earns:

- **JSON:** `response_format: json_object` is sent and the CONTENT must actually
  parse. A response truncated by the output budget (`finish_reason: 'length'`, empty
  OR partial) proves nothing and is retried once with a larger budget before the
  probe settles on `false`.
- **Native tools:** a trivial tool with `tool_choice: 'required'` is sent; a
  `tool_calls` result → supported, a `4xx` or a complete answer without tool calls →
  unsupported, a truncation → the same one retry.

Both probes run concurrently. Override `OpenAiCompatibleProvider.detectCapabilities()`
for custom backends, or implement the optional `ILlmProvider.detectCapabilities()` in
your own provider.

> **`supportsJsonResponse` is a CONNECTION flag, but whether an answer must be JSON is
> a property of the PROMPT.** The JSON output contract is carried only by the
> `output_contract` / `tool_protocol_emulated` fragments (both `capability: 'emulated'`)
> and by `plan_protocol`. A **native**-tools run receives none of them and is asked for
> prose — attaching `response_format` on top is a contradiction the model can only
> resolve by inventing a shape of its own, which then reaches the user as the answer.
> The orchestrator therefore decides JSON mode per CALL, not per connection: pass
> `jsonResponse: false` in `LlmCompletionOptions` from any call whose prompt asks for
> prose. The option only ever NARROWS — it can never assert JSON mode for a connection
> whose endpoint was not probed for it.

### Backend examples (external, local, CLI)

The same module connects to all of these — the only differences are the connection's
`providerType`, `baseUrl`/`model` and which provider builder is registered:

| Backend                 | How to connect                                                                                                                                                                                                                                               | Tools                                   |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------- |
| **External** (hosted)   | Built-in `openai-compatible` provider. `baseUrl` = the vendor's OpenAI-compatible endpoint, `apiKey` set.                                                                                                                                                    | native or emulated (auto-detected)      |
| **Local** (e.g. Ollama) | Built-in `openai-compatible` provider. `baseUrl: 'http://localhost:11434/v1'`, any `apiKey` (Ollama ignores it). A tool-capable model (e.g. `qwen2.5`) supports native tools — set `supportsNativeTools: true` explicitly if the auto-probe is conservative. | native or emulated                      |
| **Claude Code CLI**     | Opt-in `ClaudeCliProvider` (shells out to the local `claude` CLI). `providerType: 'claude-cli'`, `model` = a Claude alias (`opus`/`sonnet`/`haiku`).                                                                                                         | emulated (the CLI is run **tool-free**) |

`openai-compatible` is registered out of the box. For the CLI, register the provider
once (e.g. in a consumer module's `onModuleInit`) — it is **not** auto-registered:

```typescript
import { ClaudeCliProvider, LlmProviderFactory } from '@lenne.tech/nest-server';

@Module({ providers: [] })
export class AiProvidersModule implements OnModuleInit {
  constructor(private readonly factory: LlmProviderFactory) {}
  onModuleInit() {
    this.factory.registerBuilder('claude-cli', (conn) => new ClaudeCliProvider(conn));
  }
}
```

Then create a connection with `providerType: 'claude-cli'`. The provider invokes
`claude -p --output-format json --tools "" --system-prompt <orchestrator-prompt>`:
Claude Code runs **with all of its own tools disabled**, so it cannot run shell
commands — it is a pure text generator and the orchestrator emulates tool calling and
executes tools itself through `CrudService` with the caller's permissions. The CLI
still replaces `@path` in a prompt with the content of that file, so the provider sends
every `@` as `＠` (U+FF20) and turns it back in the answer.
`spawn` uses an argument array (no shell), the conversation is piped via stdin, and
the child runs in a temp dir so no `CLAUDE.md`/settings leak into the context. See
`ClaudeCliProvider` for the full security model and the optional `ai.claudeCli` config.

## NestJS AI and the AI SDK (12.10.0)

Three opt-in integrations with `@nestjs/ai` / the AI SDK (`ai`). All three packages — `ai`, `@nestjs/ai`,
`@nestjs/resilience` — are **optional peers**: a project that installs none of them loads nothing new. Each is loaded
lazily on first use and checked against the range this release was tested with (`AI_SDK_TESTED_RANGES`:
`ai >=7.0.0 <8`, `@nestjs/ai >=0.0.2 <2`, `@nestjs/resilience >=0.0.3 <2`) and for the members the framework
calls; outside it the call (or the boot, for `ai.agentFunctions` and `registerAiSdkModel()`) fails with
`AiSdkPackageError` naming the range — never a quiet misbehaviour of a 0.x release.

**A model registered in `@nestjs/ai`** — a connection with `providerType: 'nestjs-ai'` and `model` = the name in
`AiModule.forRoot({ models })` (`baseUrl` is informative only, e.g. `nestjs-ai:default`). The call runs through the AI
SDK with `@nestjs/resilience` retries (3 attempts on what the provider marks retryable) and the connection's timeout.
Why not `AiService.generateText()`: it offers only `@AgentFunction()` methods as tools and runs them itself, and the
method that returns tool calls unrun (`callModel()`) is `@internal` — the module's own gates must decide every call.
The model comes from `AiModels.get()` as it is: the settings `AiModule.forRoot({ models })` gives a model there —
fallback models, `pricing`, `timeout` / `retry`, `maxOutputTokens`, `providerOptions`, `headers`, `onUsage` — apply to
`AiService` calls only, not to this connection, whose timeout and retries are the connection's own.

**An AI SDK provider for database-managed connections** (encrypted keys, per tenant):

```typescript
import { createAnthropic } from '@ai-sdk/anthropic';

// Add it to ServerModule.imports — CoreAiModule is global and exports LlmProviderFactory. Never import
// CoreModule.forRoot() here: that would start the whole framework a second time.
@Module({})
export class AiProvidersModule implements OnModuleInit {
  constructor(private readonly factory: LlmProviderFactory) {}
  async onModuleInit() {
    await this.factory.registerAiSdkModel('anthropic', (connection, { fetch }) =>
      createAnthropic({ apiKey: connection.apiKey, fetch })(connection.model),
    );
  }
}
```

Pass the `fetch` you are given: it refuses hosts outside `ai.allowedBaseUrlHosts`, so the egress allowlist covers the
provider's requests. Native tools reach the model **without `execute`**: the AI SDK returns the tool calls, and the
module runs them through its gates (role filter, policies and grants, `authorize()`, confirmation, plan mode, budgets).
An attachment URL the model cannot read itself is downloaded through `outboundFetch()` (private addresses refused;
streamed, 20 MB each, 50 MB and 10 downloads per call), never by the AI SDK's own fetch. Usage feeds budgets and audit.

Tool results — chat and `/ai/mcp` alike — pass `sanitizeToolResultForModel()`: `securityCheck(user)` on every model
instance at any depth (also inside `{ success, data }`), then every secret field leaves the result, Mongoose documents
included.

**`@AgentFunction()` methods as tools** — `ai.agentFunctions: true` (or `{ include, exclude }`) offers the application's
agent functions to the chat and to `/ai/mcp`. The module's gates run first; `execute()` then calls `@nestjs/ai`'s own
pipeline (`AiTools.call()`: input validation, scopes, the application's guards with context type `'ai'`) with the run's
HTTP request as the caller, so the method's `@Roles()` is decided on the user exactly as over HTTP. The framework's extras
go on the method:

```typescript
@AgentFunction({ name: 'cancel_booking', description: 'Cancel a booking', inputSchema: z.object({ id: z.string() }) })
@AiAgentFunction({ destructive: true, authorize: (args) => args.id !== 'locked' })
@Roles(RoleEnum.S_USER)
cancel({ id }: { id: string }) { ... }
```

Roles default to the method's `@Roles()`, else `S_USER` (never open). An agent function that requires `scopes` is not
offered — the assistant calls without scopes. A name that is already a registered tool stops the boot.

**Standard Schema parameters** — `IAiTool.parameters` may be a Zod 4.2+ / ArkType / Valibot (`toStandardJsonSchema()`)
schema. The registry stores its JSON Schema and validates the arguments before `authorize()` and `execute()`; invalid
arguments are reported back to the model as a failed call.

**Your own `@nestjs/mcp` endpoint with this module's OAuth server** — `CoreAiMcpOAuthService.createMcpTokenVerifier()`
(see "OAuth 2.1" below).

**Global enhancers on `'ai'` / `'mcp'` calls** — in any project that installs `@nestjs/ai` or `@nestjs/mcp`, the
framework's guards decide on the request the call runs in, never on the tool arguments; a request-less caller is
anonymous; results are filtered for the request's user. See `docs/REQUEST-LIFECYCLE.md` → "Agent function and MCP calls".

## Egress allowlist (`ai.allowedBaseUrlHosts`)

A connection's `baseUrl` decides where the server sends outbound HTTP. It is admin-set, so the
threat model is a compromised or mistyped admin rather than end-user input — but the request still
leaves from inside your network, which is what makes it an SSRF surface.

**Unset (the default) means no restriction**, so a local provider works out of the box. When set,
only the listed hosts are reachable and everything else is refused with
`ServiceUnavailableException` plus a WARN naming the host:

```typescript
ai: {
  allowedBaseUrlHosts: ['llm.example.com', 'localhost:11434'],
}
```

```bash
# Same setting via the canonical env spelling — a comma-separated string is understood
NSC__AI__ALLOWED_BASE_URL_HOSTS=llm.example.com,localhost:11434
```

Matching details worth knowing before you debug a refusal:

- A bare hostname entry matches **any port** on that host. An entry that names the scheme's default
  port (`example.com:443` for https) also matches the portless URL.
- Entries and URLs are both trimmed, lowercased, and stripped of a fully-qualifying trailing dot, so
  `LLM.Example.com`, `llm.example.com` and `llm.example.com.` are one host.
- The check covers **all three** outbound paths: chat completions, the capability probe, and the
  Ollama context-window probe.
- A value that is neither a list nor a string carries no hostnames. The allowlist is then inactive
  and the framework logs an error — from the outside that state is indistinguishable from
  "correctly unset", which is exactly why it is not silent.

## Where the data lives

The module's eleven models (connections, preferences, conversations, interactions, budget limits,
prompts, prompt hints, slots, modes, tool grants, tool policies) are registered through
`CorePersistenceModule.forFeature()` and every service works on its model's data store, so `database`
routes them like any model — MongoDB or a SQL source, one code path. Budget sums run in the store
(`sum()`), across tenants as before; an expired tool grant is refused on read, and on SQL the expiry
sweep removes it. Code of your own that reads these models goes through the store
(`@InjectStore('<model>')`), not through `connection.collection()`.

## Connections (DB configuration)

Connections live in the `aiConnections` collection and are managed by admins via
GraphQL (`findAiConnections`, `getAiConnection`, `createAiConnection`,
`updateAiConnection`, `deleteAiConnection`) or REST (`/ai/connections*`).

- The API key is **AES-256-GCM encrypted at rest** (`AiCryptoService`) and **never
  returned** — responses expose only `hasApiKey: boolean`.
- Patch semantics for `apiKey`: a value sets it, `''` clears it, omitting it leaves
  it untouched.
- `resolve(id?)` returns a runtime `ResolvedAiConnection` (with the decrypted key)
  for the orchestrator — system-internal, never sent to clients.
- One connection can be `isDefault`; the service keeps it unique.
- Each connection declares its capabilities (`supportsJsonResponse`,
  `supportsNativeTools`) so the orchestrator compensates for backends without
  native tool calling / JSON output (emulated tool calling via the system prompt).

## Connection selection (resolution chain)

When several connections exist the system picks one via a **prioritized, fully
overridable chain** (`CoreAiConnectionResolverService`). No connections at all →
AI handling is effectively disabled (the orchestrator returns a translated
"unavailable" response). Exactly one connection → it is the implicit default.

Availability can be **restricted per tenant** (`tenantIds` on the connection; empty
= available to all). A connection's availability is the gate for the "soft" layers;
the mandatory ("hard") layers win regardless.

Resolution order (ascending priority — a later layer overrides an earlier one):

| #   | Layer                     | Source                                       | Type |
| --- | ------------------------- | -------------------------------------------- | ---- |
| 1   | Global default            | connection `isDefault`                       | soft |
| 2   | Tenant default            | preference `scope:'tenant'`, not enforced    | soft |
| 3   | User default              | preference `scope:'user'`                    | soft |
| 4   | Client selection          | `input.connectionId`                         | soft |
| 5   | Tenant-enforced           | preference `scope:'tenant'`, `enforced:true` | hard |
| 6   | Admin-enforced global     | connection `enforced`                        | hard |
| 7   | Admin-enforced per tenant | connection `enforcedTenantIds`               | hard |
| 8   | Code override             | `serviceOptions._aiConnectionId`             | hard |

- **Tenant/user defaults & tenant-enforced** live in the `aiConnectionPreferences`
  collection (`CoreAiConnectionPreferenceService`), keyed uniquely by `(scope, refId)`.
- **Self-service:** users set their own default via `aiSetUserConnection` /
  `POST /ai/connections/select` (validated against availability). They list what they
  may use via `aiAvailableConnections` / `GET /ai/connections/available` — a
  non-sensitive list flagging the currently `selected` one and whether the choice is
  `locked` by a mandatory layer.
- **Admins** manage tenant/user preferences via `setAiConnectionPreference` /
  `findAiConnectionPreferences` / `deleteAiConnectionPreference` (REST under
  `/ai/connections/preferences`).
- **Code override** (`serviceOptions._aiConnectionId`) is the deliberate, trusted
  top layer. Projects that need admin/tenant mandates to be absolute can reorder the
  chain — every layer is an overridable `protected` method and `resolutionLayers()`
  can be replaced wholesale (pass a subclass via `ai: { connectionResolver }`).
- **Robustness:** a selection that points to a deleted/disabled connection (e.g. an
  orphaned enforced preference or a stale code override) is dropped with a `warn` log
  and the chain degrades to the fallback instead of throwing mid-prompt. Admin
  `setAiConnectionPreference` validates that the connection exists before saving, and
  deleting a connection automatically removes preferences pointing to it.

## Tools

> **⚠️ Read this before integrating the AI module into a project — also for AI agents
> assisting with that integration.**
>
> The AI module **does NOT have any automatic access to your domain models** (users,
> orders, files, …). This is intentional: the LLM is treated as untrusted, so it can
> only call tools that a developer has **explicitly registered**. A freshly added AI
> module on a new project will answer "I cannot find a tool to do that" for every
> domain question — that's correct behaviour, **not** a misconfiguration.
>
> **What a project must do** for the assistant to be useful:
>
> 1. For every domain operation that should be reachable from chat (read a list,
>    fetch a record, create / update / delete something, kick off a workflow), write
>    a small `AiTool` subclass that delegates to your existing `*Service` (NEVER
>    directly to the Mongoose Model — see the security contract below).
> 2. Group them in a project module (e.g. `AiToolsModule`) and import it from
>    `ServerModule.imports`.
> 3. Mark mutating tools `mutating: true` (confirmation prompt) and irreversible
>    ones `destructive: true` (always confirmed regardless of admin override).
>
> The framework ships reference tools in
> `node_modules/@lenne.tech/nest-server/src/server/modules/ai/tools/` —
> **`find-users.tool.ts`**, **`get-user.tool.ts`**, **`delete-user.tool.ts`**,
> **`update-user-job-title.tool.ts`** — that demonstrate read / restricted-read /
> destructive-write / mutating-write patterns. They are **NOT auto-registered in
> consumer projects** (they live in the framework's own test fixtures and aren't
> exported); copy them to `<api>/src/server/modules/ai/tools/`, replace the relative
> `'../../../../core/...'` imports with `'@lenne.tech/nest-server'`, and register
> them via a project `AiToolsModule`.
>
> **Security contract:** every tool MUST go through a service that uses `CrudService`
>
> - `serviceOptions.currentUser`, so `@Restricted` field filtering, `securityCheck()`
>   and tenant context still apply. Direct `Model.find()` etc. bypasses the framework's
>   permission layer — see `.claude/rules/security-rules.md` in this repo for the
>   complete rules.

A tool implements `IAiTool` (or extends the `AiTool` base class) and self-registers
in the global `AiToolRegistry`:

```typescript
@Injectable()
export class FindUsersAiTool extends AiTool {
  readonly name = 'find_users';
  readonly description = 'Search users by email or username. Admin only.';
  readonly parameters = { properties: { search: { type: 'string' } }, type: 'object' };
  readonly roles = [RoleEnum.ADMIN];

  constructor(
    registry: AiToolRegistry,
    private readonly userService: UserService,
  ) {
    super(registry);
  }

  async execute(args, context) {
    // Routes through CrudService with the caller's serviceOptions → permissions apply.
    const users = await this.userService.find(
      {
        filterQuery: {/* … */},
      },
      context.serviceOptions,
    );
    return { data: users, success: true };
  }
}
```

Declare the tool as a provider in any module (see `src/server/modules/ai/` for the
reference implementation). Registering a tool with an existing name overrides it —
the supported way to customize a core tool.

**Security rule:** always route data access through `CrudService` using
`context.serviceOptions`. Returning raw `.lean()`/aggregate data bypasses
`@Restricted` field filtering and may leak data into the LLM context.

### Roles from the route (`rolesOfRoute()`, 12.17.0)

A tool usually performs an action that also has a REST route. Declare its rights there, once, and let the tool read
them — two declarations drift apart, and a tool that allows more than its route is a hole the route's tests never see:

```typescript
export class GetOfferTool extends AiTool {
  readonly name = 'get_offer';
  readonly roles = rolesOfRoute(OfferController, 'findOne'); // the route's @Roles(), as strictly as the guards decide
}
```

The real roles of handler and controller count together; a system role of the controller (`S_USER`, `S_VERIFIED`,
`S_EVERYONE`) counts only while the handler declares no roles of its own. That is how `CoreTenantGuard` decides under
multi-tenancy — `@Roles(S_USER)` on the class and `@Roles('manager')` on the method need `manager` there. Without
multi-tenancy the role guards also let the class's system role through, so the tool can be stricter than its route,
never more open. `S_NO_ONE` on either locks the tool.

`rolesOfRoute()` throws when the method does not exist or carries no `@Roles()` (on the handler or the controller):
a route without roles is open, and a tool must not inherit that by accident. A rule in the handler body (owner or
creator, a tenant role checked in the service) is no role — keep it in the service or the tool's `authorize()`.

To make sure every action is reachable through the assistant or explicitly left out, a project test can list the
routes no tool covers:

```typescript
expect(
  listRoutesWithoutAiTool(app, app.get(AiToolRegistry).all(), {
    except: [[AuthController, 'signIn'], 'HealthController.*'],
  }),
).toEqual([]);
```

## Extending / overriding

Every collaborator can be replaced with a project subclass via
`CoreModule.forRoot(envConfig, { ai: { … } })`:

| Override              | Base class                                                        |
| --------------------- | ----------------------------------------------------------------- |
| `service`             | `CoreAiService` (orchestrator, prompt loop, rate-limit, audit)    |
| `promptBuilder`       | `CoreAiPromptBuilderService` (system prompt, RAG)                 |
| `connectionService`   | `CoreAiConnectionService`                                         |
| `connectionResolver`  | `CoreAiConnectionResolverService` (resolution chain)              |
| `preferenceService`   | `CoreAiConnectionPreferenceService` (tenant/user preferences)     |
| `budgetService`       | `CoreAiBudgetService` (token/prompt budgets + usage)              |
| `conversationService` | `CoreAiConversationService` (multi-turn history)                  |
| `interactionService`  | `CoreAiInteractionService` (audit records)                        |
| `slotService`         | `CoreAiSlotService` (admin slots — system-prompt building blocks) |
| `promptService`       | `CoreAiPromptService` (user re-usable prompts / "Vorlagen")       |
| `promptHintService`   | `CoreAiPromptHintService` (governed learning loop)                |
| `placeholderRegistry` | `CoreAiPlaceholderRegistry` (runtime `{{placeholder}}` registry)  |
| `resolver`            | `CoreAiResolver` (re-declare GraphQL decorators when overriding)  |
| `controller`          | `CoreAiController`                                                |

Add a new LLM backend by registering a builder on `LlmProviderFactory`:

```typescript
factory.registerBuilder('my-provider', (conn) => new MyProvider(conn));
```

## Conversations, audit & streaming

- **Multi-turn conversations** (`aiConversations`, owner-scoped): pass
  `conversationId` to `aiPrompt` to load prior turns and append the new ones.
  Manage via `createAiConversation` / `findAiConversations` / `getAiConversation`
  / `deleteAiConversation`.
  A prompt only continues the caller's OWN conversation, on REST, the stream and
  GraphQL alike. An id the caller did not create — another user's, or one that does
  not exist — counts as no conversation: the run reads no history, writes nothing,
  uses no conversation-scoped tool grants, and its response carries no
  `conversationId` (12.3.0; before, the turns were written into the other user's
  conversation). Admins are no exception here: they may READ every conversation
  (`getAiConversation`, `findAiConversations` with `all`), never continue one.
  `CoreAiConversationService.appendMessage(id, message, ownerId)` checks the owner
  itself and writes nothing for anyone else; a project that calls it directly passes
  the id of the user the turn belongs to.
- **Audit** (`ai.audit: true`): every run is persisted to `aiInteractions`
  (admin-readable via `findAiInteractions` / `getAiInteraction`).
- **Streaming**: `POST /ai/stream` returns Server-Sent Events (`action`, `token`,
  `final`, `error`). `CoreAiService.promptStream()` powers it.
- **Chat endpoint for the AI SDK** (`POST /ai/chat`, 12.19.0): streams a turn in the AI SDK
  UI message stream protocol (v1), so `useChat()` from `@ai-sdk/vue` / `@ai-sdk/react` works
  against it with `new DefaultChatTransport({ api: '<api>/ai/chat', body: () => ({ conversationId }) })`.
  The server needs no `ai` package. It runs the same turn as `POST /ai/stream` — role filter,
  tool policies, confirmation, budgets, rate limit, audit, abort when the client leaves —
  only the framing differs.
  - **Prompt:** the text of the last `user` message. Earlier messages, assistant and system
    messages, tool parts and `providerMetadata` are written by the client and never reach
    the model or the conversation; the history comes from the server-side conversation.
  - **Conversation:** without `conversationId` the turn starts a conversation of the
    caller's; its id arrives in `message.metadata.conversationId` (the `finish` chunk) —
    send it back through the transport `body` to continue. Other `CoreAiPromptInput` fields
    (`mode`, `connectionId`, `confirm`, …) also go into `body`, validated like `/ai/prompt`.
  - **Tools:** executed tools arrive as `dynamic-tool` parts (`toolName`, `input`, `output`
    or `errorText`).
  - **Metadata:** `message.metadata` also carries `budget`, and for a turn that stopped for
    the user `requiresConfirmation` with `pendingActions` (resend with `confirm: true`) or
    `pendingQuestion`.
  - **Errors:** a refused request (401, 400 without user text, invalid prompt fields) is
    answered with its status; a failure during the run arrives as an `error` chunk, which
    `useChat` reports through `onError`.
  - **Overrides:** `chatPromptInput()`, `createChatConversation()` (return `undefined` for
    turns without a conversation) and `chatMessageMetadata()` on `CoreAiController`.
- **A client that leaves ends the run** (12.17.2): a run that belongs to an HTTP request
  (`/ai/prompt`, `/ai/stream`, GraphQL over HTTP) carries a signal that fires once the
  client has gone (`clientGoneSignal()`). The agent loop asks the model nothing more and
  runs no further tool; the completion in flight is cancelled (`abortSignal`, honoured by
  the OpenAI-compatible and the AI SDK transport) and every tool gets it as
  `AiToolContext.signal` — agent functions as `AgentFunctionContext.signal`, MCP tools from
  the client's cancellation. The run is still recorded with what it used (audit and
  budget count its tool calls and tokens, plus the estimated input of the cancelled call)
  and then ends with status 499 — closing the connection never takes a run out of the
  budget or the audit (`completeInRun()`). Such a run is not stored in the conversation:
  its text is a fallback, not an answer. Only a response the server has not ended can lose
  its client — a run that outlives its response on purpose (started from a listener of the
  request, or after a `202`) keeps going. A tool that changes data decides itself whether
  to stop half-way; pass the signal to `fetch()` and long database work.

## Plan mode (pre-flight permission validation, all-or-nothing)

Send `input.mode: 'plan'` (or set `ai.defaultMode: 'plan'`). The model first
produces a complete plan; the backend then **authorizes every step up front**
(registry role filter + each tool's optional `authorize()` data-level check). If
ANY step is not permitted, **nothing executes** and a translated (de/en) error with
`deniedActions` is returned. Otherwise all steps run in order, feeding results
forward. This is the strongest fit for "do several connected actions automatically,
but only if the user may perform all of them".

```typescript
@Injectable()
export class TransferFundsTool extends AiTool {
  readonly name = 'transfer_funds';
  readonly mutating = true; // governed by the confirmation policy
  readonly destructive = true; // always requires confirmation

  // Runs before EVERY execution (12.3.0+): auto mode, plan mode (for the whole plan
  // before any step runs, and again per step) and MCP — on the arguments that will
  // run, after the PreToolUse hooks. Never mutates. A throw counts as a refusal.
  async authorize(args, context) {
    const account = await this.accountService.get(args.fromId, context.serviceOptions).catch(() => null);
    return account
      ? { allowed: true, data: account } // reaches execute() as context.authorization.data
      : { allowed: false, reason: 'No access to source account' };
  }

  async execute(args, context) {
    // Still route the write through the service with the caller's serviceOptions, so
    // `@Restricted`, `securityCheck()` and tenant scoping apply: authorize() decides
    // whether to try, the service decides what the user may change.
    const account =
      context.authorization?.data ?? (await this.accountService.getForUser(args.fromId, context.serviceOptions));
    return this.accountService.transfer(account, args.toId, args.amount, context.serviceOptions);
  }
}
```

> **`authorize()` runs on every path since 12.3.0.** Until 12.2 it ran in plan mode
> only — auto mode (the default) and MCP went straight to `execute()`. A refusal skips
> the call: the model receives `TOOL_NOT_AVAILABLE` with the `reason` (keep it free of
> anything the user may not know), an MCP client an error result. The refusal is not
> recorded as a learning signal.

## Confirmation for changes

- `destructive` tools always require confirmation.
- `mutating` tools follow `ai.confirmation.mutating: { default, enforced }`: the admin
  default can be overridden per request via `input.requireConfirmation` — unless the
  admin set `enforced: true`.
- When confirmation is needed the response has `requiresConfirmation: true` +
  `pendingActions`; re-send the prompt with `confirm: true` to proceed.
- Over MCP the same flags apply through MCP elicitation (12.3.0+) — see
  [Authorization and confirmation over MCP](#authorization-and-confirmation-over-mcp-1230).

## Client metadata & prompt enrichment

- `input.metadata` (current URL, navigation steps, console logs, …) is injected as a
  clearly-delimited, size-capped, **untrusted** context block.
- The system prompt is enriched with the user's roles + available tools and optional
  `ai.documentation` (override `CoreAiPromptBuilderService.getDocumentation()` for RAG).

**What bounds the size.** `input.context` and `input.metadata` are capped at 4000 characters
each for the prompt — that cap protects the context window, not the CPU. The work is bounded
earlier, by the body parser: a request over `bodyParser.json.limit` (100 kB unless configured)
is refused with 413 before it is parsed. A project that raises the limit for `dataUrl`
attachments should raise it only as far as its images need; serializing a client block for the
cap then costs about half of what parsing the same body already did (measured 2026-11-03:
2 MB → ~10 ms parse, ~5 ms serialize). The same holds for tool results: `ai.maxToolResultChars`
keeps them out of the context window, while a tool's own query decides how much data it loads —
page large result sets in the tool rather than relying on the cap.

## Self-optimizing prompts (editable templates + governed learning)

The system prompt is assembled from **keyed fragments** by `CoreAiPromptBuilderService`,
so non-technical users only enter their domain prompt while the backend keeps the model
optimally informed (capabilities, available tools + catalog, the user's roles, an
anti-hallucination + output contract, and the emulated tool protocol when needed). Every
prompt text is **transparent and editable** — there are no hard-coded, inaccessible
prompt strings.

**Editable slots (`aiSlots`, admin CRUD, tenant-scoped).** The builder ships sensible
built-in defaults for every slot (`getSystemDefaultSlots()`), so the module works with
zero rows. A row here **overrides** the default for its `key` (logical slot, e.g. `base`,
`permissions`, `anti_hallucination`, `output_contract`, `tool_protocol_emulated`),
optionally scoped by `locale` and `capability` (`all` / `native` / `emulated`). When
multi-tenancy is active, overrides apply only to the admin's tenant; without multi-tenancy
they are effectively system-wide. `create()` is idempotent on `(tenantId, key)` — a second
"override" of the same system slot UPDATES the existing row instead of inserting a
duplicate. Content may use `{{placeholders}}` (resolved via the placeholder registry —
see below) rendered at build time. Manage via `createAiSlot` / `findAiSlots` / … (GraphQL)
or `/ai/slots` (REST), with admin-friendly extras: `GET /ai/slots/effective` returns the
combined view (framework defaults + tenant overrides + custom slots with `isSystem` /
`isOverride` flags) and `POST /ai/slots/:id/reset` deletes an override → the framework
default applies again.

**Placeholder registry (`CoreAiPlaceholderRegistry`).** Tokens like `{{userId}}`,
`{{roles}}`, `{{tools}}`, `{{toolCatalog}}`, `{{documentation}}`, `{{learnedHints}}` are
resolved at run time by a registry. The framework registers six defaults at boot; projects
add their own via `register({ name, description, resolve })` from any provider. The
current list is served via `GET /ai/placeholders` (S*USER), so any admin/editor UI can
render an up-to-date sidebar without hard-coded names in the frontend. **User-prompt
placeholders** (in user prompts coming from `aiPrompt` / SSE) are ALSO resolved before
the LLM sees them — a stored user prompt template like *"Erkläre dem Nutzer mit ID
`{{userId}}` …"\_ gets the real value substituted at run time. Unknown tokens are left
untouched so plain text with curly braces survives.

**User-facing prompts (`aiPrompts`).** Re-usable short user prompts ("Vorlagen") that
each user authors for themselves (`scope: 'user'` — private) or for the whole tenant
(`scope: 'tenant'` — public). Inserted into the chat input by a picker. Mutations are
owner-only.

**Governed learning loop (`aiPromptHints`, admin CRUD).** When the orchestrator hits a
recurring failure (tool not available, tool error/exception), it records a learned
**hint** scoped to the tool. A hint names the tool and the kind of failure, never the error
message: hints serve every user and tenant. Keep it that way when you record signals of your
own. Hints are `suggested` by default and only reach the prompt
once an admin **approves** them; set `ai.promptLearning.autoApply: true` to auto-approve.
Review/approve/reject via `updateAiPromptHint` (GraphQL) or `/ai/prompt-hints` (REST).
The model also receives **structured tool errors** (`{ error: { code, message, hint } }`)
so it can recover within the run.

> **Security:** learned hints and template overrides only ever **add textual guidance** —
> they can never relax the permission model. Tool role-filtering,
> `CrudService`/`@Restricted` and `secretFields` are enforced backend-side regardless of
> the prompt. Since 12.3.0 a tool's `authorize()` belongs to that set too: it runs before
> every execution, in every mode and over MCP.

```typescript
ai: {
  promptLearning: {
    enabled: true,      // record + apply learned hints (default true)
    autoApply: false,   // false = admin approves each hint (governed); true = auto-approve
  },
}
```

All stores are fully overridable per project via `CoreModule.forRoot(env, { ai: {
slotService, promptService, promptHintService, promptBuilder, placeholderRegistry } })`.

## Context window (per user/session, auto-detected)

The assembled session conversation is budgeted against the model's **context window**.
The window is determined automatically per connection (`ILlmProvider.detectContextWindow()`
— e.g. a local Ollama `/api/show` probe, a known-model table, or the Claude alias) and
persisted on the connection alongside the capability flags; set `connection.contextWindow`
explicitly to override, or `ai.contextWindow` (default `8192`) as the global fallback.
When a user's session history would overflow, the **oldest non-system turns are dropped**
(the latest turn is truncated if still too large) and oversized tool-results are capped to
`ai.maxToolResultChars` (default `12000`) — so long-running conversations never exceed the
model's limit.

**Native tool definitions count against the budget** (12.3.0+): a connection with
`supportsNativeTools: true` carries every description and schema in the `tools` payload, beside
the messages, and that payload occupies the same window. **A crowded window is reported**: when
the system prompt and the tool definitions take more than half of the input budget, the
framework warns once per connection and process, naming the connection, the numbers and whether
the window is the connection's own or the `ai.contextWindow` fallback. Before, the only trace was
a debug line, and the visible symptom was an assistant that answered generically because the
user's message had been cut.

**Guarding the prompt size in a project test:** measure against `ai.contextWindow` (the
fallback) and say so in the test — it guards the connections without a window of their own,
the worst case, not the window a pinned or detected connection has. Raising its limit removes
that guard; shrink the catalog instead (`deferToolSchemas`, `deferToolSummaryChars`, fewer
tools per role).

## Tool catalog for native connections (12.3.0+)

A connection with native tool calling receives every tool's description and parameter schema
in the `tools` payload. Its system-prompt catalog therefore lists **names only** — repeating
the descriptions (and, without `deferToolSchemas`, the schemas) paid for every tool twice.
Emulated connections and plan mode keep the full catalog: there it is the model's only source.

```typescript
ai: {
  nativeToolCatalog: 'full', // restores descriptions (and schemas) in the native catalog; default 'names'
}
```

Use `'full'` only for a model that demonstrably picks tools better with the descriptions in the
prompt; the cost is the duplicated text on every call.

## Deferred tool schemas (large registries)

The system prompt normally carries every tool's full JSON parameter schema. With a large
registry that catalog can dominate a small context window. Set `ai.deferToolSchemas: true`
and the catalog lists only tool **names + descriptions**; the model fetches a specific
schema on demand through the built-in `search_tools` meta-tool.

With many tools the **descriptions alone** can then re-inflate the prompt the deferral was
meant to shrink. `ai.deferToolSummaryChars` caps each description in that deferred catalog:
whole sentences up to the cap (always at least the first one), a word-boundary cut when the
first sentence already exceeds it, and a `…` marker appended **on top of** the cap.

```typescript
ai: {
  deferToolSchemas: true,
  deferToolSummaryChars: 300,  // 0 (default) = keep descriptions untruncated
}
```

The default of `0` is deliberate: enabling `deferToolSchemas` alone never changes what a
tool description _says_. The saving is therefore opt-in — when you defer schemas to reclaim
context, set `deferToolSummaryChars` alongside it (roughly 200–400 works well).

> **Scoped to the emulated tool protocol, not to the provider.** In auto mode a connection
> with `supportsNativeTools: true` receives every full description and JSON schema through
> the native `tools` payload anyway, and its catalog lists names only (see above), so
> `deferToolSummaryChars` has no effect there and no `search_tools` banner is emitted —
> telling the model a description was cut while handing it the full text in the same request
> would only buy a wasted round-trip against `maxIterations`.
>
> **Plan mode always uses the emulated protocol**, so a native connection IS truncated there.
> Because plan mode returns a complete plan in one call without executing anything, the model
> cannot act on a `search_tools` hint before committing — the catalog therefore carries a
> different banner there ("descriptions are abbreviated, plan conservatively") instead of
> promising a lookup that would arrive too late. The dropped tail stays unrecoverable for
> planning, so keep the cap generous if you rely on plan mode.

> **The truncated tail is where preconditions and role restrictions usually live.** The
> catalog banner instructs the model to fetch the full text via `search_tools` before
> calling a `…`-marked tool. This is model **guidance only** — it never affects
> authorization. Which tools a user sees and may run is decided server-side by the registry's
> role filter (`AiToolRegistry.forUser()`), re-checked when the call executes; and the
> confirmation gate reads a tool's `mutating`/`destructive` **flags**, never its description
> — so a truncated "requires confirmation" sentence cannot disable it.
>
> `AiTool.authorize()` is part of that chain on every path since 12.3.0 (auto mode, plan
> mode, MCP), and it reads the call's arguments, never the description.

## Token budgets & usage

Token/prompt limits are **per user AND per tenant**, with **config defaults** so you
need not configure each one individually. Limits are **optional** — a missing or `0`
limit means unlimited (only the LLM's own limit then applies). Requires `audit`.

```typescript
ai: {
  audit: true,
  budget: {
    period: 'day',                         // 'day' | 'month' | 'none'
    user: { maxTokens: 50000 },            // default per user
    tenant: { maxTokens: 2000000 },        // default per whole tenant
  },
}
```

- Admins override per user/tenant at runtime (`aiBudgetLimits`, admin CRUD via
  `createAiBudgetLimit` / REST `/ai/budget-limits`): `{ scope: 'user'|'tenant', refId, maxTokens?, maxPrompts?, period? }`.
- Resolution per scope: persisted override → config default → unlimited.
- Enforced before the run (user OR tenant limit) → HTTP 429 + translated message.

**Usage reported to the client:** every prompt response carries a compact
`budget` summary — `promptTokens` (this prompt), `usedTokens`, `remainingTokens`
(null = unlimited) and `resetAt`. The full breakdown (user + tenant scopes, prompts

- tokens, limits, reset) is available via the `aiUsage` query / `GET /ai/usage`.

## Tool access is the user's access

An AI client — the chat's agent loop or an MCP client — acts **on behalf of the signed-in user and
never beyond that user's rights**. Three things make that hold, and a project's tools must not undo
them:

- **Visibility and execution** are decided by `AiToolRegistry.userCanAccess()`, evaluated per request —
  over MCP with the user as of THAT request, not as of the session's `initialize` (11.42.0+), so a
  revoked role stops working without a reconnect.
  Under multi-tenancy (11.42.0+) it resolves a tool's `roles` like `CoreTenantGuard` resolves
  `@Roles()`: a global role (`RoleEnum.ADMIN`, `multiTenancy.globalOnlyRoles`) against `user.roles`, a
  tenant role against the **membership role in the request's tenant** (by hierarchy), and the ADMIN
  bypass only where `multiTenancy.adminBypass` grants it. Before, every role was compared with the
  global `user.roles` — a tool requiring the tenant role `owner` was offered to nobody who held it as
  a membership, and to anyone holding a global role of that name.
- **Data** is scoped by the request context: a tool runs inside the HTTP request (chat or `/ai/mcp`),
  so `mongooseTenantPlugin` filters by the tenant the guard validated. Without a tenant header there
  is no tenant scope on these routes and tenant-scoped reads are refused (403) — an AI client is
  never broader than its user, at worst narrower.
  An **MCP OAuth access token** is accepted only by the MCP controller, after the guards ran without a
  user. Since 11.43.3 the controller gives such a request what the guard gives a user it saw: the user
  on the request (so `RequestContext.currentUser`, the audit fields and `mongooseRoleGuardPlugin` see
  it), and the tenant the header names — only when the user is an ACTIVE member of it, through the
  guard's own check (`CoreTenantGuard.resolveMembershipContext()`). Before, every tenant-scoped tool
  answered "Tenant context required" to an OAuth client, even for a member.
  A connection made through the consent page is **bound to a tenant** (12.17.0, `ai.mcp.tenantBinding`, see
  "Tenant binding" below), so a remote connector that cannot send a header works in its tenant.
- **Service-level rules** apply on every entry point when the service enforces them itself —
  `assertTenantRole()` (see the tenant module README) — instead of relying on a controller's
  `@Roles()`, which a tool calling the service never passes through.

Without multi-tenancy, tool roles are compared with `user.roles` exactly as before.

## Is the assistant available? (`GET /ai/status`, 12.3.1+)

A frontend asks before anybody signs in, to decide whether it shows the assistant at all:

| Server                        | Answer                           |
| ----------------------------- | -------------------------------- |
| `ai` configured, `ai.mcp` off | `200 { "mcp": false }`           |
| `ai` configured, `ai.mcp` on  | `200 { "mcp": true }`            |
| no `ai` (or `enabled: false`) | `404` — the route does not exist |

The route is public (`@Roles(S_EVERYONE)`): no session, token or cookie is needed, and the body names no user data.
`404` is the signal "AI is off" on purpose — a server without the module, also one older than 12.3.1, answers it the
same way, so a client needs no second rule. Every other `/ai` route keeps its roles. A project controller extending
`CoreAiController` inherits the route; `mcp` comes from what `CoreAiModule.forRoot()` registered (`AI_MCP_ENABLED`).

## MCP server (`ai.mcp: true`)

The `AiToolRegistry` also feeds a real **MCP server** (Streamable HTTP), so external MCP clients use the same backend
tools with the same role gating. Enable with `ai: { mcp: true }`. Since 12.18.0 it answers at `ai.mcp.path` (default
**`/mcp`**) and at **`/ai/mcp`**, the route of every earlier version, as an alias that answers identically — no
redirect, and an OAuth token issued for either URL works at both. `ai.mcp.path: 'ai/mcp'` serves the old route only.
It speaks **MCP 2026-07-28** and every 2025 revision on that one URL (see below).

**No install step needed.** `@modelcontextprotocol/sdk` ships as a regular
dependency of `@lenne.tech/nest-server` and reaches both consumption modes:
npm-mode projects resolve it transitively, and CLI-vendored projects get it
merged into their own `package.json`. The controller still `import()`s it
lazily, so a project that never enables MCP does not pay the startup cost.

If `/ai/mcp` nevertheless returns **503 Service Unavailable**, the module could
not be _resolved_ — a bundler or test runner with its own module resolution can
fail on the subpath export while plain Node succeeds. The underlying error is in
the server log; the response carries only a stable `#LTNS_0901` code.

- Auth: the request must carry a valid Bearer token/session (resolved by the
  framework's existing auth) — the MCP session is bound to that user, and
  `tools/list` / `tools/call` are filtered to and executed with their permissions.
- Unauthenticated requests get `401` with a `WWW-Authenticate` header. A request whose credential could not be
  checked because the database was unreachable gets `503` (`#LTNS_0903`, since 12.17.0), never `401`: a client
  answers 401 by asking the user to connect again.
- A session id the server does not know — which every restart produces, because the
  transport map is process memory — gets **`404`**, and so does another user's id. 404
  is the status the MCP spec has a client react to by sending a fresh `initialize`, so
  clients recover from a deploy on their own rather than sitting dead until someone
  reconnects by hand. A request with **no** session id and no `initialize` body still
  gets `400`: there is nothing to recover, and a 404 would start a reconnect loop.
- Answering a foreign id `404` rather than `403` is deliberate — a 403 would confirm
  that the id exists, and the id travels in a response header and through client logs.

### MCP 2026-07-28 next to 2025 (12.18.0)

One URL, two paths. The controller authenticates every request first — the bearer credential, `ai.mcp.roles`, the
tenant — and then routes it by revision (`isLegacyRequest()` of `@modelcontextprotocol/server`):

| Request                                                                | Served by                                                                                       |
| ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| 2026-07-28 (`server/discover`, a `_meta` envelope on every request)    | `@nestjs/mcp` 1.x: stateless, no sessions, any replica answers                                  |
| 2025 (`initialize`, `mcp-session-id`)                                  | the SDK v1 transport as before: sessions (or `ai.mcp.stateless`), elicitation                   |
| 2024-11-05 HTTP+SSE (`GET <endpoint>/sse`, `POST <endpoint>/messages`) | only with `ai.mcp.sse: true`; sessions in the process (sticky sessions behind several replicas) |

A 2026 client that finds no 2026 path (the packages could not be loaded — logged at boot) falls back to 2025 on its
own, as the specification asks. Both paths apply the same gates: `tools/list` filtered by `AiToolRegistry.forUser()`,
and every call through `CoreAiMcpService.mcpCallTool()` — tool policies, `authorize()`, confirmation, sanitizing,
`ai.mcp.resultTypes`, MCP Apps. Every framework tool is registered with `@nestjs/mcp` under `CoreAiMcpModernService`
(`@Roles(S_USER)`), so the global guards run on each call as well.

- **Confirmation on 2026-07-28** uses a multi-round-trip request (MRTR): the call answers `input_required` with a
  yes/no form; the client asks the user and calls again with the answer and the server's `requestState`. That state is
  signed (HMAC, from `ai.mcp.oauthSecret`, else the AI encryption secret — on a deployed stage without either,
  confirmations are refused), valid five minutes, bound to the user, the tenant, the tool and the exact arguments, and
  used once (Redis when configured, else per process). Another argument, another user, a replay or a missing state
  asks again; nothing runs on an unverified answer.
- **Arguments are validated** against the tool's `parameters` JSON Schema on the 2026 path before the tool runs (the
  2025 path never did): a schema that does not describe what callers send now yields a validation error there.
- **A project's own `@Tool()`, `@Resource()` and `@Prompt()` methods** (`@nestjs/mcp` decorators on any provider) are
  served by the same endpoint, after the same authentication, and guarded by their own `@Roles()` through the global
  guards. They are listed to every MCP user; `@Roles()` decides each call. Not served, each named at boot: a primitive
  without `@Roles()` on its method or class (written for stdio or another endpoint, it would otherwise be open to every
  signed-in MCP user — `@Roles(RoleEnum.S_EVERYONE)` opens one deliberately), and a primitive that declares `scopes`
  (the endpoint's credentials carry no scopes). Do not import `McpModule.forRoot()` yourself any more — the framework
  owns it and uses only its own instance; while a project `McpModule` is still imported, the framework's endpoint serves
  only its own tools and leaves every project primitive to the project's endpoint, whose `include`, `filter` and `auth`
  protect them.
- **Server Card** (SEP-2127) at `<endpoint>/server-card`: public metadata for discovery — name, version, description,
  the endpoint URL (from `ai.mcp.oauthBaseUrl` / `baseUrl`, never the `Host` header) and the protocol versions. No tools,
  no capabilities. Configure with `ai.mcp.serverCard: { name, title, description, version, websiteUrl, repository }`,
  switch off with `false`.
- Override the 2026 path with `CoreModule.forRoot(env, { ai: { mcpModernService } })` (extends
  `CoreAiMcpModernService`).

### MCP Tasks (`ai.mcp.tasks`, 12.19.0)

MCP 2026-07-28 clients may declare the Tasks extension (`io.modelcontextprotocol/tasks`, SEP-2663). With `ai.mcp.tasks`
on, a `tools/call` that has not finished after `afterMs` is answered with a task handle (`resultType: "task"`) instead of
holding the request open, and the client polls `tasks/get` until the task is `completed` (with exactly the result the
call would have returned), `failed` or `cancelled` — what keeps long tools inside clients' tool timeouts (Claude:
240 s).

```typescript
// config.env.ts — defaults: afterMs 10 s, pollIntervalMs 2 s, ttlMs 1 h; or { afterMs, pollIntervalMs, ttlMs }
const config = { ai: { mcp: { tasks: true } } };
```

- **Only for a client that declared the extension on the request.** Every other client gets the synchronous answer, as
  the extension requires; the 2025 path is unchanged.
- **Every task request is checked:** `tasks/get`, `tasks/update` and `tasks/cancel` pass the endpoint's authentication,
  `ai.mcp.roles` and tenant checks, and a task is visible only to the user AND tenant that created it. Any other task
  id — another user's, another tenant's, an expired one — is answered `-32602 Task not found`. A client without the
  extension gets `-32021`. Task ids carry 192 random bits.
- **Confirmation comes first:** a tool that needs the user's yes asks before it runs (the multi-round-trip question
  above), so a task never waits for input; `tasks/update` is acknowledged and its responses ignored.
- **`tasks/cancel` stops the run** through the tool's `context.signal` (cooperative). A project `@Tool()` method can be
  handed over too, but keeps the request's signal, so a cancellation does not reach it.
- **Storage:** Redis when `redis` is configured (every replica answers `tasks/get`; a cancellation from another replica
  is a flag the running process polls). Without Redis a task lives in the process that runs it, at most 1,000 at once;
  a poll that reaches another replica gets `Task not found`, so more than one replica serving `/mcp` needs `redis`
  (routing by the `Mcp-Name` header does not help: it carries the tool name on `tools/call`, the task id on `tasks/get`).

### MCP Skills (`ai.mcp.skills`, 12.19.4)

Agent Skills over MCP (`io.modelcontextprotocol/skills`, SEP-2640): the server publishes the project's skills next to
its tools — workflows, checklists, playbooks that tell the model how to use them. A client lists them (`skills/list`),
loads one only when it needs it (`skills/get`, then `resources/read` of `SKILL.md` and its supporting files) and checks
every file against the size and SHA-256 digest the manifest publishes. Claude supports it as a public beta. The 2025 path
has no skills.

```text
skills/                          ← ai.mcp.skills.dir (default 'skills', relative to the working directory)
  offer-review/
    SKILL.md                     ← frontmatter: name (= folder name), description; optional metadata.roles
    references/checklist.md      ← supporting files, read only when the skill asks for them
  tenant-restore/
    SKILL.md
```

```markdown
---
name: tenant-restore
description: Restore a tenant from a backup, step by step.
metadata:
  roles: admin, support
---
```

```typescript
// config.env.ts — true: the folder 'skills', every user who may use MCP sees every skill without its own roles
const config = { ai: { mcp: { skills: { dir: 'skills', prefix: 'acme', roles: ['s_user'] } } } };
```

- **Rights per skill:** `metadata.roles` in the frontmatter (comma-separated, because the Agent Skills format allows
  only strings under `metadata`), else `ai.mcp.skills.roles` (default `s_user`). The roles are resolved like a tool's
  roles (`AiToolRegistry.userHasRoles()`): global roles against `user.roles`, tenant roles against the membership of the
  request's tenant, the ADMIN bypass only where `multiTenancy.adminBypass` grants it. A user sees only the skills they
  may use — in `skills/list`, `skills/get` and `resources/read` alike; any other skill and its files are answered like
  an unknown URI (`-32602`, resource not found). Give a skill the roles of the tools it describes: a skill is not a
  permission, the tools keep their own checks, but its text tells how your service works.
- **Loaded once, at boot:** the SDK builds the catalog strictly (frontmatter, name = folder name, no symlinks, at most
  512 files and 16 MiB per skill), every file is read into memory and checked against the manifest (at most 64 MiB in
  all). A missing folder, an invalid skill or a role list that names no role stops the boot, and so does a skill
  inside another skill's folder with other roles: its files are part of the outer skill's manifest and would reach
  the outer skill's users. A changed skill needs a
  restart.
- **Ship the folder:** `dist/` does not contain it. Copy it into the production image next to `dist`
  (`COPY --chown=nodejs:nodejs ./${API_DIR}/skills ./skills` in the runtime stage of the starter's Dockerfile, or set
  an absolute `dir`).
- **Serve skills from elsewhere** (a database, per tenant): override `skillSource(serving)` in a
  `CoreAiMcpModernService` subclass (`CoreModule.forRoot(env, { ai: { mcpModernService } })`) and return an
  `McpSkillSourceLike`; keep the user's rights in `list`, `get` and `read`, the SDK serves whatever the source returns.
  `maySeeSkill(roles, user)` is the role check to override for a different rule.

### Authorization and confirmation over MCP (12.3.0+)

`tools/call` applies the same gates as the chat orchestrator, in this order:

1. **Role filter** — the tool must be in the user's set (`AiToolRegistry.forUser()`).
2. **Tool policies** — the admin's `aiToolPolicies` rules for this call: `deny` answers an
   error result, `ask` asks in step 4 whatever else is configured.
3. **`authorize()`** — the tool's data-level check on the call's arguments. A refusal, a
   thrown error or an `allowed` that is not `true` answers an error result; nothing runs.
4. **Confirmation** — a `destructive` tool always, a `mutating` tool when
   `ai.confirmation.mutating` says so (`enforced`, else `default`; MCP has no per-request
   `requireConfirmation`), as long as MCP asks this user (below). The server asks through
   **MCP elicitation** (a yes/no form the client shows) and runs the tool only on an
   explicit yes. A no, a cancelled dialog, an error or a timeout (5 minutes) means "not
   run". A client without the `elicitation` capability gets an error result instead of an
   unconfirmed run.
5. **`execute()`** — with `context.authorization` from step 3. A tool that reports a failure
   (`AiToolResult.success === false` — also the answer to arguments its Standard Schema `parameters` refuse) is an
   error result with the tool's `message`, as the chat orchestrator treats it as a failed call (12.19.3; before, MCP
   sent it as a successful result).

**Whether MCP asks** is a server default each user may switch for themselves, like a
"bypass permissions" mode:

| `ai.mcp.confirmation`                | Asks a user who has not chosen | A user's own switch                          |
| ------------------------------------ | ------------------------------ | -------------------------------------------- |
| unset, `true`, `{}`                  | yes                            | may switch it off                            |
| `false`                              | no                             | may switch it on                             |
| `{ default: true, enforced: true }`  | yes                            | ignored; a change answers 403 (`#LTNS_0609`) |
| `{ default: false, enforced: true }` | no                             | ignored; a change answers 403                |

The user's switch is `PUT /ai/settings` with `{ mcpConfirmation: false }` (GraphQL
`updateAiSettings`), read back with `GET /ai/settings` (`aiSettings`), which answers the
effective value and `mcpConfirmationEnforced` so a UI can show the switch disabled. It is
stored per user (`aiUserSettings`, one record per user) and touches nobody else's calls.
Only `false` switches the default off and only `enforced: true` enforces — a misspelt value
never relaxes the gate. `authorize()` and the admin's `deny` / `ask` rules apply whatever
the switch says.

`tools/list` gives every tool a `title` and `annotations` (12.17.2) — hints for the client's own UI,
not a security boundary:

| Tool declares                             | `annotations`                                                                                                                                |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `readOnly: true` (and neither write flag) | `{ readOnlyHint: true, title }` — the client may run it without asking                                                                       |
| `destructive: true`                       | `{ destructiveHint: true, readOnlyHint: false, title }`                                                                                      |
| `mutating: true`                          | `{ destructiveHint: false, readOnlyHint: false, title }`                                                                                     |
| none of them                              | `{ readOnlyHint: false, title }` — it may write, so it is never advertised as read-only, and the spec's cautious default (destructive) stays |

`title` is `IAiTool.title`, else the name in words (`find_users` → "Find users"); `idempotent` and
`openWorld` add `idempotentHint` / `openWorldHint`. `readOnly` next to a write flag counts as writing
and is warned about at registration. Claude's connector directory requires the title and the hint on
every tool, so set `readOnly: true` on every tool that only reads.

The confirmation keeps the model from acting without the user; it cannot stop a hostile
client, which holds the user's credential and could call the API directly. The boundary
against that stays the role filter, `authorize()` and the `CrudService` inside `execute()`.
The question is English (an MCP request carries no language); override
`CoreAiMcpService.confirmationPrompt()` to localize it.

### Multi-replica / sticky sessions

An MCP session owns a **live Streamable-HTTP transport** — an open response stream
held in process memory. It cannot be serialized, so it cannot be moved to another
replica. **`/ai/mcp` therefore requires sticky sessions** behind a load balancer:
every request carrying the same `mcp-session-id` must reach the replica that
created it.

When [Redis](../../common/services/core-redis.service.ts) is configured
(`ServerOptions.redis`), the controller additionally registers each session id in a
shared registry (`<keyPrefix>:ai-mcp-session:<id>` → `<hostname>:<pid>`, 1h TTL,
refreshed on every request, deleted on close/eviction). That does **not** make
sessions portable; it makes the failure legible: a request that lands on the wrong
replica gets

```
409 Conflict — MCP session belongs to another server instance (api-7f4d:31);
this instance is api-9b2c:29. … /ai/mcp requires sticky sessions …
```

instead of a `404 Unknown or expired MCP session`, which reads like an expiry bug
and sends operators looking in the wrong place.

Without Redis nothing changes: unknown ids answer `404` exactly as before.

**No sticky sessions available?** Set `ai.mcp.stateless: true` (12.3.0+). Every POST then builds its own
server and transport for the authenticated user (the SDK's stateless mode, `sessionIdGenerator: undefined`),
no `mcp-session-id` is issued, a session id a client still sends is ignored, and GET / DELETE answer `405`
with `Allow: POST`. Any replica can answer any request, and the user's rights and tenant are read per request
by construction. What is lost is what a session carries: server-initiated messages, the SSE stream, and
server-initiated requests — **MCP elicitation among them**. A tool that needs confirmation (above) is
therefore refused in this mode unless the user switched the question off (`PUT /ai/settings`) or
`ai.mcp.confirmation` is `false`. A server that only offers read tools is not affected.
`testHelper.mcpSession()` follows the setting (no session id expected or sent; `sessionId` is `''`).

### OAuth 2.1 (`ai.mcp.oauth: true`)

For generic MCP clients that auto-discover + register:
`CoreAiMcpOAuthService` provides HMAC-signed access tokens (constant-time verify),
PKCE S256, and client/code/refresh stores; the MCP controller then also accepts OAuth access
tokens. The stores live wherever `database` routes the models `AiMcpOAuthClient`, `AiMcpOAuthCode`
and `AiMcpOAuthRefreshToken` (MongoDB collections, or SQL tables). An authorization code is refused
on read once it is older than ten minutes, on both databases — never only by a TTL index, which
deletes late; on SQL the expiry sweep removes old codes, on MongoDB the TTL index does.

Since 12.17.2 every authorization response — the code and every refusal — names the issuer (`iss`, RFC 9207), and
the metadata says so (`authorization_response_iss_parameter_supported: true`); a client that talks to several
authorization servers compares it with the issuer it started at (MCP 2026-07-28 requires that). Client registrations
that never led to a grant — older than a day, without a refresh token or a pending code — are removed in the
background, at most once an hour, when a new client registers (`pruneAbandonedClients()`, also callable): Dynamic
Client Registration makes a client register anew for every fresh connection, and abandoned sign-ins left one record
each for good.

**Refresh tokens end after 30 days without use (12.19.0, `ai.mcp.refreshTokenIdleDays`).** Every refresh issues a new
token, so the clock restarts with each use; a token nobody presented for longer is refused with `invalid_grant`, deleted,
and the client asks its user to sign in again. Before 12.19.0 a refresh token never expired. `0` or `false` switch the
limit off; any other value that is not a positive number of days takes the default (30) with a warning — never "no
limit". Expired tokens are also removed in the background, together with the registrations they kept.

```typescript
// config.env.ts — that is all: endpoints, consent page and sign-in come with it
ai: { mcp: { oauth: true, oauthSecret: process.env.NSC__AI__ENCRYPTION_SECRET } }
```

**Mounted by `CoreModule` (11.43.0).** `CoreAiMcpOAuthInitializer` mounts the discovery and token
endpoints (`/.well-known/oauth-authorization-server`, `/.well-known/oauth-protected-resource<mcp path>`,
`/authorize`, `/token`, `/register`) during `app.init()` — no `main.ts` code, and the same under
`Test.createTestingModule()`. The position is the point: the endpoints are an Express router, and Nest
registers its not-found handler inside `app.init()`. The call this replaces — `mountAiMcpOAuth(app)` after
`app.init()`, as this README used to say — sat behind that handler, so every OAuth endpoint answered 404.
Mounted during init, the router sits behind every Nest middleware (security headers, request context,
CORS) and the Nest routes, and ahead of the not-found handler. Guards and interceptors do not run for it;
the SDK's handlers authenticate the client and rate-limit per IP themselves (so `trustProxy` matters
behind a proxy). A `mountAiMcpOAuth()` call left in `main.ts` is a no-op and logs that it can go; options
it passes that differ from the mount (`baseUrl`, `mcpPath`) are named in a warning.

The protected MCP resource is described at the path Nest registered the endpoint at — global prefix and
its exclusions, URI versioning and a `RouterModule` path included — and the endpoint's `401` names that
metadata document in `WWW-Authenticate: Bearer resource_metadata="…"` (RFC 9728 §5.1). Without OAuth the
challenge is a plain `Bearer`: there is no metadata to point at. CORS: a project's `enableCors()` runs
first, so a browser-based MCP client on an origin it does not allow is refused at the preflight; native
clients (Claude Code, Claude Desktop) send none.

**Swagger (11.42.9):** `setupSwagger()` documents `/ai/mcp` (POST/GET/DELETE, with the bearer
requirement the endpoint enforces itself) whenever the MCP server is registered, and — because the
OAuth endpoints are an Express router, invisible to `@nestjs/swagger` — exactly the OAuth endpoints that
are mounted (`/revoke` only for a provider with `revokeToken`). Without `ai.mcp.oauth` they are not
documented, because they do not exist.

The issuer — and with it every endpoint URL in the discovery metadata, which MCP clients follow —
is the server's `baseUrl` (`NSC__BASE_URL` when deployed), resolved the same way BetterAuth and
CORS resolve it. `local` / `ci` / `e2e` fall back to `http://localhost:3000`; any other environment
without a `baseUrl` fails the boot instead of guessing, because a deployed API that advertised
`http://localhost:3000` sent Claude Code off to register the client on the user's own machine.
Set `ai.mcp.oauthBaseUrl` only when MCP clients reach the server under another URL than `baseUrl` (its
origin is then trusted by Better-Auth automatically, because the consent page signs users in there),
and do not add a `localhost` fallback of your own. Issuer and resource are logged once at boot.
Set `ai.mcp.oauthSecret` (or reuse `ai.encryptionSecret`) to a random 32+ char value.

**Consent page (11.43.0).** `/authorize` answers with a built-in, build-free page — the step where the
user decides whether an MCP client may act for them:

- **Nobody signed in** → the sign-in view: e-mail + password and the two-factor step (TOTP or backup
  code) against Better-Auth's own endpoints on this origin (`<basePath>/sign-in/email`,
  `/two-factor/verify-totp`, `/two-factor/verify-backup-code`), then a reload of the same `/authorize`
  request. Passkey and social login go through the app's login page: `ai.mcp.oauthLoginUrl`, else
  `<appUrl>/auth/login`, opened next to the consent page, which then offers "continue". A `{returnTo}`
  in `oauthLoginUrl` is replaced by the pending request's URL, for a login page that sends the user
  back by itself. A user already signed in to the API origin (session cookie) skips this view.
- **Signed in** → the consent view: the signed-in account first (with "use another account", which signs
  out and shows the sign-in view), the client's name, the host the code goes to (a loopback host is
  named "an application on this computer"), Allow / Deny as a form POST. Allow is rendered `disabled`;
  a nonce'd script enables it, and a click counts only after intent on this page — visible, focused,
  and a pointer move / key / touch at least 600 ms after it got there. That defeats
  double-clickjacking (a hostile page sends this window to `/authorize` behind a popup and lets the
  second click of a "double-click" land on Allow). Without JavaScript nothing can be approved, and the
  sign-in forms are hidden and `method="post"`, so a password never lands in a URL.
- **Allow** issues the code only with the page's CSRF token, signed with the OAuth secret and bound to
  the user, the client, the redirect URI and the PKCE challenge (10 minutes); a stale token shows the
  form again, a forged or tampered one too, and nothing is issued. **Deny** sends the client back with
  `access_denied` — with the same token since 12.3.0; without it the form is shown again.
- **A malformed request** (a missing `code_challenge`, a wrong `response_type`, …) is answered with `400`
  and `{ error, error_description }`, never redirected to the client (12.3.0). The redirect URI is whatever
  the client's registrant wrote, so the SDK's error redirect made `/authorize` an open redirect on this
  domain (RFC 9700 §4.11.2). Registration itself stays open — claude.ai, ChatGPT, Cursor and Claude Code
  register their own URIs. Only what happens once the request reached the provider (the user's Allow or
  Deny, and refusals raised in `authorizeConsent()`) still redirects.

The page carries its own `Content-Security-Policy` (script and style by nonce, `frame-ancestors 'none'`,
no `form-action`, which browsers would apply to the redirect to the client), `X-Frame-Options: DENY`,
`Cache-Control: no-store` and `Referrer-Policy: no-referrer`, independent of `security.headers`. Every
value from outside is escaped — the client's name is chosen by whoever registered the client. German
for a German `Accept-Language`, English otherwise.

Why Allow is a deliberate step: dynamic registration is open by design, so anybody can register a
client with their own redirect URI and start the flow — PKCE is then theirs too. A GET to `/authorize`
is what any link produces, and it carries the session cookie, so a page that issued on GET would let any
link a signed-in user opens authorize an attacker's client. The framework refuses a code saved while
answering a GET to `/authorize` (logged; the client gets `error=server_error`) — for the built-in page
and for one of your own alike.

**Global prefix.** Nest registers the Better-Auth middleware below a global prefix while the OAuth router sits at the
root, so the page resolves the session itself when the middleware did not run, and signs in at the prefixed IAM path
(`/api/iam/sign-in/email`). Better-Auth's own routes are not forwarded below a global prefix (see `setupSwagger()`), so
the two-factor step does not work there; users with 2FA sign in through the app.

**Needs Better-Auth.** The page signs users in through it; without Better-Auth active the boot warns and
the page offers no sign-in. Its sign-in goes through the IAM sign-in controller, which (since 11.43.0)
hands Better-Auth the request so Better-Auth's own login-CSRF protection runs — otherwise a hostile page
could sign the visitor in to the attacker's account before they approve a client.

**Your own wording and look (12.3.0+).** Override `renderConsentPage(view)` and call
`renderMcpOAuthConsentPage(view, { texts, styles })`: `texts` replaces single texts per locale (merged over
the built-in ones, still escaped), `styles` is CSS appended inside the page's nonce'd `<style>` element. The
markup, the scripts and the security headers stay the framework's, so the page keeps receiving their fixes.
Fill both from code or configuration only, never from user or tenant input: a `<` in `styles` is neutralized
so it cannot end the `<style>` element, and the page's CSP blocks what CSS could load from elsewhere, but CSS
still decides what the page shows.

```typescript
protected override renderConsentPage(view: IMcpOAuthConsentView): string {
  return renderMcpOAuthConsentPage(view, {
    styles: ':root{--accent:#0b5}',
    texts: { de: { intro: '{client} möchte in Ihrem Namen auf {app} zugreifen.' } },
  });
}
```

**Who may use MCP (12.8.6+).** `ai.mcp.roles` limits MCP to accounts holding one of the listed roles — an array, or a
comma-separated string (`NSC__AI__MCP__ROLES=admin,support`). Unset, every signed-in user may use MCP, as before.

```typescript
ai: { mcp: { oauth: true, roles: ['admin'] } }
```

The framework checks the rule wherever a credential arrives, so it cannot be walked around:

| Where                                          | Credential                                                           | A refused user gets                                               |
| ---------------------------------------------- | -------------------------------------------------------------------- | ----------------------------------------------------------------- |
| every request to `/ai/mcp` (POST, GET, DELETE) | the user's session token or JWT as bearer, an MCP OAuth access token | 403 — an open session ends with its next request                  |
| the consent route `/authorize`                 | the signed-in session                                                | the refusal notice (403) instead of the consent form              |
| `/token`                                       | an authorization code, a refresh token                               | `invalid_grant`; the refresh token the rotation issued is revoked |

The roles are compared with the user's own (global) roles, never a tenant membership role — list every role that may
use MCP, `admin` included if administrators should. A value that names no role (`[]`, `''`, an empty entry, a
non-string) or a system role (`s_…`) fails the boot: a misconfigured access rule must never read as "everyone may".

**Any other rule** (a flag in the database, a tenant rule): override `mayUseMcp(user, req)` in the
`CoreAiMcpOAuthService` subclass registered via `CoreModule.forRoot(env, { ai: { mcpOAuthService } })`. The framework
calls it at every point in the table above — `user` carries `id` and `roles` (on `/token` the roles `loadUser()`
reads), and it runs per MCP request, so keep it fast. Only an explicit `true` admits; a throw refuses and is logged.

```typescript
@Injectable()
export class McpOAuthService extends CoreAiMcpOAuthService {
  constructor(
    @InjectConnection() connection: Connection,
    private readonly mcpAccounts: McpAccountService,
  ) {
    super(connection);
  }

  // A rule roles cannot express, e.g. a switch the project keeps per account
  override async mayUseMcp(user: { id: string; roles?: string[] }): Promise<boolean> {
    return this.mcpAccounts.isEnabled(user.id);
  }
}
```

**The refusal notice.** Its wording comes from `consentRefusal(req)` (German or English by `Accept-Language`),
its look from `renderConsentNoticePage(view)` — override them to change it:

```typescript
protected override consentRefusal(req: any): IMcpOAuthConsentNotice {
  return { locale: 'de', message: 'Nur Administratoren dürfen MCP-Clients verbinden.', title: 'Zugriff nicht möglich' };
}

protected override renderConsentNoticePage(view: IMcpOAuthConsentNoticeView): string {
  return renderMcpOAuthConsentNoticePage(view, { styles: ':root{--primary:#0b5}' });
}
```

**A notice of your own on the consent route** — for any other case where a project answers `/authorize` itself:
`this.sendConsentNotice(res, { title, message })` from an overridden `authorizeConsent()`. The framework sets the
status (default 403, any 400–599), a fresh nonce and the consent page's security headers (CSP with nonce,
`frame-ancestors 'none'`, `X-Frame-Options: DENY`, `no-store`), so the page keeps receiving their fixes. It shows title
and message as plain text (an array renders one paragraph per entry), the signed-in account with "use another
account" (`switchAccount: false` leaves it out) and optionally a link (`link: { href, label }`, an absolute `http(s)`
URL or a path; anything else is dropped with a warning). It issues nothing: no code, no redirect. `locale` fixes the
language of the built-in labels; default from `Accept-Language`. The security headers themselves are not exported
(`mcpOAuthConsentHeaders()` stays internal): a project that copied them into its own response would stop receiving
their fixes. Such a notice refuses a new grant only — who may use MCP at all belongs in `ai.mcp.roles` /
`mayUseMcp()`, which `/ai/mcp` and `/token` check too.

**Your own page.** Override `renderConsentPage(view)` in a subclass to restyle it beyond that (keep every
value escaped), or `authorizeConsent(client, params, res)` for a consent UI of your own — same shape: no session
→ sign in, GET → show which client, POST with a CSRF token → `saveAuthorizationCode()` and redirect;
refuse with `AccessDeniedError` from `this.loadOAuthErrors()`. Register the subclass via
`CoreModule.forRoot(env, { ai: { mcpOAuthService } })`, so the MCP controller and the endpoints share it.
Two checks stay outside the overridable methods: an API token can never approve a consent, and the
production secret check runs again before the endpoints are mounted (without a signing secret, a
environment outside `local` / `ci` / `e2e` refuses to boot and to sign tokens at all — deployed `develop` and `test`
stages included).

Until 12.3.0 the SDK's error redirect made `/authorize` an open redirect in the sense of RFC 9700
§4.11.2, since any client may register any https URI; the framework now answers those errors itself
(see "A malformed request" under the consent page above).

**Refusals are OAuth errors (11.43.0).** The SDK's handlers answer an error with its OAuth code only
when it is one of the SDK's own `OAuthError` classes; anything else becomes `500 server_error`. The
built-in provider refuses an unknown, rotated or foreign refresh token or authorization code with
`400 invalid_grant` (until 11.43.0 these were plain `Error`s and answered 500). That matters beyond the
status: an MCP client discards its stored tokens only on `invalid_grant`, so on a 500 it kept a dead
token, retried, and never asked the user to sign in again. A refusal in your own `authorizeConsent()`
needs the same: take the class from `this.loadOAuthErrors()` (e.g. `AccessDeniedError` when the user
declines), never a plain `Error`.

**Client ID Metadata Documents (12.18.0).** With `ai.mcp.oauth`, an MCP client may use the HTTPS URL of a JSON
document describing it as its `client_id` instead of registering — how Claude's connectors connect, and what MCP
2025-11-25+ prefers over dynamic client registration, which stays available. The authorization server fetches the
document through the outbound guard (internal targets refused outside local / ci / e2e), follows no redirect, and gives
up after 5 s or 5 KiB. It accepts the document only when its `client_id` equals the URL, it describes a public client
(`token_endpoint_auth_method: none`, no secret), and its `redirect_uris` are https or loopback http. The answer is
cached per `Cache-Control: max-age`, held to 60 s – 24 h (300 s without the header); a refusal is cached for 60 s.
Such clients are never stored. The consent page names the URL's domain next to the client's self-chosen name, and the
authorization server metadata advertises `client_id_metadata_document_supported`. `ai.mcp.clientMetadataDocuments:
false` switches it off. Override `resolveClientMetadataDocument()` in the `mcpOAuthService` subclass to admit only
known clients.

### Result types and MCP Apps (`ai.mcp.resultTypes`, 12.17.0)

A `tools/call` answer carries the JSON text of the sanitized result — always, and by default nothing else. Each
further kind is opt-in:

| Value                 | What it adds                                                                                                      |
| --------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `'image'`             | images the tool attached with `withMcpContent()` (`image/*`, base64)                                              |
| `'resource'`          | resources the tool attached: embedded (`text` / base64 `blob`) or as a link (`resource_link`)                     |
| `'structuredContent'` | the sanitized result as `structuredContent` (an object result only)                                               |
| `'ui'`                | MCP Apps: a tool's `ui` is announced on `tools/list` (`_meta.ui.resourceUri`) and served through `resources/read` |

```typescript
// config.env.ts
ai: { mcp: { resultTypes: ['image', 'ui'] } },  // or NSC__AI__MCP__RESULT_TYPES=image,ui

// a tool
export class RevenueChartTool extends AiTool {
  readonly name = 'revenue_chart';
  readonly roles = rolesOfRoute(ReportController, 'revenue');
  readonly ui = { html: () => REVENUE_APP_HTML, uri: 'ui://revenue-chart/app.html' };

  async execute(args, context) {
    const report = await this.reportService.revenue(args, context.serviceOptions);
    return withMcpContent(report, [{ data: chartPng.toString('base64'), mimeType: 'image/png', type: 'image' }]);
  }
}
```

The JSON text and `structuredContent` pass `sanitizeToolResultForModel()` (no secret field, `securityCheck()`); the
attachments do NOT — they are bytes or text the tool chose to send, so attach only what the user may see. An
attachment of a kind not allowed, or not well-formed, is left out. An App is served only to a user who may use its
tool (another URI answers like one that does not exist), and its HTML comes from the server: keep it self-contained,
it gets no external sources. The chat loop is unaffected: it sees the result without attachments.

### Tenant binding (`ai.mcp.tenantBinding`, 12.17.0)

Remote connectors — claude.ai, Claude Desktop — cannot send a tenant header. Under multi-tenancy every
tenant-scoped tool therefore answered "Tenant context required" there. With `multiTenancy` the consent page now binds
the connection to a tenant (on unless `ai.mcp.tenantBinding: false`):

| Step          | What happens                                                                                                                                                                                                                                                                                                                                                      |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Consent       | The page offers the user's own ACTIVE memberships in active tenants — nothing else, a list naming another tenant would disclose it. Exactly one: bound without asking (shown). A user with a global role may also choose "no tenant" and then reaches the tools of the global roles only. The choice is checked against the offered list when the form comes back |
| Tokens        | The authorization code, the access token (claim `tid`, `''` for "no tenant") and the refresh token carry the tenant; a rotation keeps it                                                                                                                                                                                                                          |
| Every request | The membership and the tenant's status are checked again (`CoreTenantGuard.resolveMembershipContext()`): a removed member or a deactivated tenant loses access with the next request, 403. A tenant header naming another tenant: 403                                                                                                                             |
| Refresh       | A refresh whose tenant the user can no longer enter fails with `invalid_grant` — the client asks the user to connect again and choose anew                                                                                                                                                                                                                        |

A token issued before 12.17.0 (or with the binding off) is not bound and keeps the tenant header, exactly as a
Better-Auth JWT does. Its next refresh binds it where the consent page would bind without asking — the only active
membership of a user without a global role (`tenantForUnboundGrant()`; override it to return `undefined` to switch only
this off) —, so most existing connections reach their tenant without connecting again. A user with several memberships
or a global role keeps the unbound grant and chooses by connecting again. A Better-Auth session token or JWT used as
bearer (Claude Code) is not affected: the header decides, as for every other route — switching tenants per request
stays possible there. A bound OAuth token confines an administrator under `adminBypass` as well; one who switches
tenants with the header uses a session token or JWT as bearer, or sets `ai.mcp.tenantBinding: false`.

Only a grant for `/ai/mcp` is bound. A project's own `@nestjs/mcp` endpoint (`createMcpTokenVerifier()`) decides the
tenant by the header, as before, so the consent page asks for no tenant when a client requests a token for it, and a
refresh binds none.

A global role is one the framework resolves against `user.roles` in every tenant (`RoleScope.GLOBAL`): `RoleEnum.ADMIN`
and the roles declared in `multiTenancy.globalOnlyRoles` (`hasGlobalRole()`, overridable). The ordinary `user` role most
accounts carry is none — until 12.19.2 every role without the `s_` prefix counted, so every such user was offered "no
tenant" and had to choose although they belonged to one tenant only. Declare a platform-wide role of your own in
`globalOnlyRoles` to keep "no tenant" for its holders.

A `renderConsentPage()` that builds its own HTML instead of calling `renderMcpOAuthConsentPage(view, …)` must render
`view.tenants` (`IMcpOAuthConsentTenantChoice[]`) as a required choice (form field `MCP_OAUTH_CONSENT_TENANT_FIELD`,
`lt_mcp_tenant`; value `MCP_OAUTH_CONSENT_NO_TENANT`, `~none`, for "no tenant" — all three exported since 12.19.3) and
`view.notice`; otherwise a user with several choices cannot approve.

The page names a tenant by its id. To show names, override `consentTenantChoices()` in the subclass registered via
`CoreModule.forRoot(env, { ai: { mcpOAuthService } })` and keep the ids `super.consentTenantChoices()` returns — the
choice is checked against that list, so an id added there becomes bindable:

```typescript
protected override async consentTenantChoices(user, req) {
  const choices = await super.consentTenantChoices(user, req);
  const names = await this.tenantNames(choices.map((choice) => choice.id).filter(Boolean));
  return choices.map((choice) => ({ ...choice, name: names.get(choice.id) ?? choice.name }));
}
```

### Your own `@nestjs/mcp` endpoint (12.10.0 – 12.17.x)

**Since 12.18.0 the framework owns the application's `McpModule`**: put `@Tool()` methods on providers and they are
served at the framework's endpoint, with its authentication, `ai.mcp.roles` and tenant checks, when they declare
`@Roles()` — remove your own `McpModule.forRoot()` (the boot reports it). While it is imported, the framework's endpoint
serves none of your primitives: they stay on your endpoint. `createMcpTokenVerifier()` keeps working for an endpoint you still run
yourself during the move — on another route than `/mcp`, and with its OAuth `resource` on that route too: a resource
`…/mcp` now names the framework's endpoint, whose tokens would then work at yours and bind a tenant yours never reads.
Clients of your endpoint reconnect once after the move. The rest of this section describes that setup.

`@nestjs/mcp` is a resource server only. This module's authorization server can be its identity provider:

```typescript
McpModule.forRootAsync({
  // Route and resource move together (12.18.0: `/mcp` is the framework's endpoint)
  path: 'project-mcp',
  inject: [CoreAiMcpOAuthService],
  useFactory: (oauth: CoreAiMcpOAuthService) => ({
    name: 'my-api',
    version: '1.0.0',
    auth: {
      authorizationServers: ['https://api.example.com'],
      resource: 'https://api.example.com/project-mcp',
      verifier: oauth.createMcpTokenVerifier({ resource: 'https://api.example.com/project-mcp' }),
    },
  }),
});
```

The verifier accepts a token when its signature and expiry hold, its audience is `resource`, and its user exists and
may use MCP (`ai.mcp.roles` / `mayUseMcp()`, on every request); the user reaches the tool's guards as `request.user`.

**Audience binding (RFC 8707, 12.10.0).** Creating the verifier registers `resource` with the authorization server. A
client names the endpoint as `resource` at `/authorize` and `/token` (the MCP authorization spec requires it); the code,
the refresh token and the access token are bound to it, and a token is accepted only where it was issued for: `/ai/mcp`
refuses a token for the project endpoint and the verifier one for `/ai/mcp`. A `resource` this server does not serve is
`invalid_target`. A client that names none gets a token for `/ai/mcp`. Tokens and refresh tokens from before 12.10.0
carry no audience and stay valid at `/ai/mcp` only; a refresh binds them to `/ai/mcp`. `/ai/mcp` stays on
`@modelcontextprotocol/sdk` 1.x: the v2 SDK ships no authorization-server router, and `@nestjs/mcp` serves every request
statelessly (no sessions, no server-initiated elicitation for 2025 clients) — see the migration guide 12.9.x → 12.10.x.

## Tests

- `tests/unit/ai.spec.ts` — crypto, registry role filtering, orchestrator loop,
  streaming, destructive confirmation, MCP role gating (fakes)
- `tests/ai.e2e-spec.ts` — full DI graph: connection CRUD + encryption, prompt
  flow, multi-turn conversation, audit persistence, MCP 401