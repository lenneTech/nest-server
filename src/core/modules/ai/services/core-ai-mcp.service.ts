import { Injectable, Logger, Optional } from '@nestjs/common';

import { RequestContext } from '../../../common/services/request-context.service.js';
import {
  authorizeToolCall,
  effectiveMcpConfirmation,
  mcpConfirmationPolicy,
  toolRequiresConfirmation,
} from '../helpers/ai-tool-authorization.helper.js';
import { AiToolContext, type AiToolResult, IAiTool } from '../interfaces/ai-tool.interface.js';
import { AiToolRegistry, AiToolUser } from '../tools/ai-tool.registry.js';
import type { AiToolPolicyDecision } from './core-ai-tool-policy.service.js';
import { AI_TOOL_POLICY_UNAVAILABLE_REASON } from '../core-ai.constants.js';
import { CoreAiToolPolicyService } from './core-ai-tool-policy.service.js';
import { CoreAiUserSettingService } from './core-ai-user-setting.service.js';
import { sanitizeToolResultForModel } from '../tools/ai-tool-result.helper.js';
import {
  type AiMcpExtraContent,
  allowedMcpResultTypes,
  isAllowedMcpContent,
  MCP_APP_MIME_TYPE,
  MCP_APPS_EXTENSION_ID,
  mcpExtraContentOf,
} from '../helpers/ai-mcp-result.helper.js';
import { mcpToolAnnotations, mcpToolTitle } from '../helpers/ai-mcp-tool-annotations.helper.js';
import type { McpToolAnnotations } from '../helpers/ai-mcp-tool-annotations.helper.js';

/**
 * MCP tool descriptor (name + description + JSON-schema input + behaviour hints).
 */
export interface McpToolDescriptor {
  /**
   * MCP tool annotations, on every tool since 12.17.2 (`mcpToolAnnotations()`): `title`, and `readOnlyHint: true` only
   * for a tool declared `readOnly` without `mutating` / `destructive`. Any other tool says `readOnlyHint: false` — it
   * may write (the flags used to matter for the chat only) — plus `destructiveHint: true` for `destructive`, `false`
   * for `mutating`, and nothing for an unflagged tool, which leaves the spec's cautious default (destructive).
   * Hints for the client's own confirmation UI, never a security boundary — the server enforces `authorize()` and its
   * confirmation gate itself.
   */
  annotations: McpToolAnnotations;
  /** MCP App of the tool (`IAiTool.ui`, with `ai.mcp.resultTypes` containing `'ui'`, 12.17.0) */
  _meta?: Record<string, unknown>;
  description: string;
  inputSchema: Record<string, any>;
  name: string;
  /** The human-readable name (12.17.2), the same as `annotations.title` for clients that read only that one */
  title: string;
}

/**
 * MCP tool-call result in the SDK content shape.
 */
export interface McpCallResult {
  /** The JSON text of the sanitized result first, then what `ai.mcp.resultTypes` lets through (12.17.0) */
  content: [{ text: string; type: 'text' }, ...AiMcpExtraContent[]];
  isError?: boolean;
  /** The sanitized result as an object, with `ai.mcp.resultTypes` containing `'structuredContent'` (12.17.0) */
  structuredContent?: Record<string, unknown>;
}

/** A resource the MCP server lists: the MCP App of a tool (12.17.0) */
export interface McpResourceDescriptor {
  mimeType: string;
  name: string;
  uri: string;
}

/**
 * The question put to the user before a tool that needs confirmation runs over MCP.
 */
export interface McpConfirmationPrompt {
  /** The arguments the tool will run with. */
  arguments: Record<string, any>;
  /** The text the MCP client shows the user. */
  message: string;
  /** The tool's name. */
  tool: string;
}

/**
 * Options of {@link CoreAiMcpService.mcpCallTool}.
 */
export interface McpCallToolOptions {
  /**
   * Asks the user to confirm the call; resolves `true` only when they did. `createServer()` passes one that uses MCP
   * elicitation when the client supports it. Absent: the client cannot ask, so a call that needs confirmation is
   * refused.
   */
  confirm?: (prompt: McpConfirmationPrompt) => Promise<boolean>;
  /**
   * The user confirmed exactly this call (12.18.0): set by the MCP 2026-07-28 path after it verified the signed answer
   * to its confirmation question. Never set it from anything the client sends unverified.
   */
  confirmed?: boolean;
  /** The user answered the confirmation question of this call with no (12.18.0, 2026-07-28 path). */
  declined?: boolean;
  /**
   * Asks the user without waiting (12.18.0, MCP 2026-07-28 multi-round-trip requests): returns the answer of this call
   * — an `inputRequired` result carrying the question — which the client answers by calling again. Preferred over
   * {@link confirm} when both are given.
   */
  requestInput?: (prompt: McpConfirmationPrompt) => Promise<McpCallResult>;
  /**
   * Fires when the client cancels the call or its connection closes (12.17.2); the tool gets it as
   * `AiToolContext.signal`. `createServer()` passes the SDK's request signal.
   */
  signal?: AbortSignal;
}

/**
 * Exposes the {@link AiToolRegistry} as a Model Context Protocol (MCP) server so
 * external MCP clients (e.g. desktop MCP clients) can use the same backend tools with
 * the same role gating as the internal orchestrator.
 *
 * The MCP server is created per session and bound to the authenticating user, so
 * `tools/list` and `tools/call` are filtered to that user's permitted tools and
 * executed with their permissions (via each tool's `execute()` → CrudService).
 *
 * Since 12.3.0 `tools/call` also applies the gates of the chat orchestrator: the admin's tool policies (`deny`
 * refuses, `ask` asks), the tool's `authorize()`, and the confirmation of a `destructive` tool (or a `mutating` one
 * under `ai.confirmation.mutating`) through MCP elicitation. Whether MCP asks is `ai.mcp.confirmation` (on by default),
 * which each user may switch for themselves (`PUT /ai/settings`) unless the server enforces it.
 *
 * The `@modelcontextprotocol/sdk` is imported lazily in {@link createServer} so it
 * is only loaded when MCP is actually enabled — keeping the core lean.
 */
@Injectable()
export class CoreAiMcpService {
  protected readonly logger = new Logger(CoreAiMcpService.name);

  /** How long the server waits for the user's answer to a confirmation request. */
  protected readonly confirmationTimeoutMs = 5 * 60_000;

  constructor(
    protected readonly toolRegistry: AiToolRegistry,
    @Optional() protected readonly userSettingService?: CoreAiUserSettingService,
    @Optional() protected readonly toolPolicyService?: CoreAiToolPolicyService,
  ) {}

  /**
   * List the MCP tool descriptors the user is allowed to use.
   */
  mcpListTools(user: AiToolUser | null | undefined): McpToolDescriptor[] {
    const apps = allowedMcpResultTypes().has('ui');
    return this.toolRegistry.forUser(user).map((tool) => ({
      // Both keys, as the MCP Apps extension writes them: `ui.resourceUri` and the older `ui/resourceUri`
      ...(apps && tool.ui?.uri?.startsWith('ui://')
        ? { _meta: { ui: { resourceUri: tool.ui.uri }, 'ui/resourceUri': tool.ui.uri } }
        : {}),
      annotations: mcpToolAnnotations(tool),
      description: tool.description,
      inputSchema: tool.parameters,
      name: tool.name,
      title: mcpToolTitle(tool),
    }));
  }

  /**
   * The MCP Apps of the tools this user may use (12.17.0) — empty unless `ai.mcp.resultTypes` contains `'ui'`.
   */
  mcpListResources(user: AiToolUser | null | undefined): McpResourceDescriptor[] {
    if (!allowedMcpResultTypes().has('ui')) {
      return [];
    }
    return this.toolRegistry
      .forUser(user)
      .filter((tool) => tool.ui?.uri?.startsWith('ui://'))
      .map((tool) => ({ mimeType: MCP_APP_MIME_TYPE, name: tool.name, uri: tool.ui!.uri }));
  }

  /**
   * The HTML of an MCP App, for a user who may use its tool (12.17.0); `undefined` for any other URI — an App of a tool
   * the user may not use is answered like one that does not exist.
   */
  async mcpReadResource(
    user: AiToolUser | null | undefined,
    uri: string,
  ): Promise<{ contents: { mimeType: string; text: string; uri: string }[] } | undefined> {
    if (!allowedMcpResultTypes().has('ui') || typeof uri !== 'string' || !uri.startsWith('ui://')) {
      return undefined;
    }
    const tool = this.toolRegistry.forUser(user).find((candidate) => candidate.ui?.uri === uri);
    if (!tool?.ui) {
      return undefined;
    }
    return { contents: [{ mimeType: MCP_APP_MIME_TYPE, text: String(await tool.ui.html()), uri }] };
  }

  /**
   * Execute an MCP tool call with the user's permissions. Returns an MCP content
   * result; unknown/forbidden tools, a refused `authorize()`, a missing confirmation,
   * execution errors and a tool that reports a failure (`success: false`) yield `isError: true`.
   */
  async mcpCallTool(
    user: AiToolUser | null | undefined,
    name: string,
    args: Record<string, any>,
    options: McpCallToolOptions = {},
  ): Promise<McpCallResult> {
    const tool = this.toolRegistry.forUser(user).find((t) => t.name === name);
    if (!tool) {
      return this.errorResult(`Unknown or not permitted tool: ${name}`);
    }
    const callArgs = args ?? {};
    const context: AiToolContext = {
      currentUser: (user ?? undefined) as AiToolContext['currentUser'],
      serviceOptions: { currentUser: (user ?? undefined) as AiToolContext['currentUser'] },
      ...(options.signal ? { signal: options.signal } : {}),
    };

    const policy = await this.evaluateToolPolicy(tool, callArgs, user);
    if (policy?.decision === 'deny') {
      return this.errorResult(policy.reason || `"${name}" is not permitted by policy.`);
    }
    const authorization = await authorizeToolCall(tool, callArgs, context);
    if (!authorization.allowed) {
      return this.errorResult(authorization.reason || `Not permitted: ${name}`);
    }
    if (policy?.decision === 'ask' || (await this.confirmationRequired(tool, user))) {
      if (options.confirmed !== true) {
        if (options.declined) {
          return this.errorResult(`"${name}" was not run: the user did not confirm it.`);
        }
        if (options.requestInput) {
          return options.requestInput(this.confirmationPrompt(tool, callArgs));
        }
        if (!options.confirm) {
          return this.errorResult(
            `"${name}" needs the user's confirmation, and this MCP client cannot ask for it (elicitation). Nothing was run.`,
          );
        }
        if (!(await this.askForConfirmation(tool, callArgs, options.confirm))) {
          return this.errorResult(`"${name}" was not run: the user did not confirm it.`);
        }
      }
    }

    try {
      const result = await tool.execute(callArgs, tool.authorize ? { ...context, authorization } : context);
      // A tool that reports a failure — `AiToolResult.success === false`, also the answer to arguments its schema refuses
      // — is a failed call here too, as in the chat loop (12.19.3); before, the client read it as a successful result
      if (result && typeof result === 'object' && (result as AiToolResult).success === false) {
        const message = (result as AiToolResult).message;
        return this.errorResult(typeof message === 'string' && message ? message : `"${name}" reported a failure.`);
      }
      // The same filtering the chat loop applies: securityCheck() and no secret field reaches the client (12.10.0)
      return this.mcpResult(result, sanitizeToolResultForModel(result, user));
    } catch (err) {
      this.logger.warn(`MCP tool "${name}" failed: ${(err as Error).message}`);
      return this.errorResult((err as Error).message);
    }
  }

  /**
   * The MCP answer of a tool call (12.17.0): the JSON text of the sanitized result, then — each only while
   * `ai.mcp.resultTypes` allows it — the images and resources the tool attached (`withMcpContent()`) and the sanitized
   * result as `structuredContent`. Anything not allowed, or not well-formed, is left out.
   */
  protected mcpResult(result: unknown, sanitized: unknown): McpCallResult {
    const allowed = allowedMcpResultTypes();
    const content: McpCallResult['content'] = [{ text: JSON.stringify(sanitized), type: 'text' }];
    for (const item of mcpExtraContentOf(result)) {
      if (isAllowedMcpContent(item, allowed)) {
        content.push(item);
      }
    }
    const structured =
      allowed.has('structuredContent') && sanitized && typeof sanitized === 'object' && !Array.isArray(sanitized)
        ? { structuredContent: sanitized as Record<string, unknown> }
        : {};
    return { content, ...structured };
  }

  /**
   * Create a low-level MCP server bound to a user. Uses the JSON-schema tool
   * definitions directly (no zod conversion needed). The SDK is imported lazily.
   *
   * Pass a GETTER rather than a user object: an MCP session stays open for hours, and every
   * `tools/list` / `tools/call` must use the user's CURRENT rights — a role revoked after
   * `initialize` must not survive in the session. `CoreAiMcpController` passes a getter it refreshes
   * on every request (11.42.0+). A plain object is still accepted and is then fixed for the session.
   */
  async createServer(user: AiToolUser | (() => AiToolUser)): Promise<any> {
    const currentUser = (): AiToolUser => (typeof user === 'function' ? user() : user);
    const { Server } = await import('@modelcontextprotocol/sdk/server/index.js');
    const { CallToolRequestSchema, ListResourcesRequestSchema, ListToolsRequestSchema, ReadResourceRequestSchema } =
      await import('@modelcontextprotocol/sdk/types.js');
    // MCP Apps need the resources capability (12.17.0) and announce the extension (12.17.2: `extensions`, which
    // clients read in the `initialize` result as well); without them the server answers as before
    const apps = allowedMcpResultTypes().has('ui');

    // Loosely typed to decouple from the SDK's strict request/result types.
    const server: any = new Server(
      { name: 'lt-nest-server-ai', version: '1.0.0' },
      {
        capabilities: apps ? { extensions: { [MCP_APPS_EXTENSION_ID]: {} }, resources: {}, tools: {} } : { tools: {} },
      },
    );
    if (apps) {
      server.setRequestHandler(ListResourcesRequestSchema, async () => ({
        resources: this.mcpListResources(currentUser()),
      }));
      server.setRequestHandler(ReadResourceRequestSchema, async (request: { params?: { uri?: string } }) => {
        const read = await this.mcpReadResource(currentUser(), request.params?.uri);
        if (!read) {
          throw new Error(`Unknown resource: ${String(request.params?.uri ?? '')}`);
        }
        return read;
      });
    }

    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: this.mcpListTools(currentUser()) }));
    server.setRequestHandler(CallToolRequestSchema, async (request: any, extra: any) =>
      this.mcpCallTool(currentUser(), request.params.name, request.params.arguments ?? {}, {
        // The SDK reads an empty `elicitation: {}` as form elicitation, the kind a yes/no question needs.
        confirm: server.getClientCapabilities()?.elicitation?.form
          ? (prompt: McpConfirmationPrompt) => this.elicitConfirmation(server, prompt, extra?.requestId)
          : undefined,
        ...(extra?.signal instanceof AbortSignal ? { signal: extra.signal } : {}),
      }),
    );

    return server;
  }

  /**
   * Whether this call must be confirmed by the user: a tool that needs confirmation ({@link toolRequiresConfirmation},
   * with `ai.confirmation.mutating`'s default for `mutating`), while MCP asks this user — `ai.mcp.confirmation`, or the
   * user's own choice where the server allows one. An admin's `ask` policy is decided before and asks regardless.
   */
  protected async confirmationRequired(tool: IAiTool, user: AiToolUser | null | undefined): Promise<boolean> {
    if (!toolRequiresConfirmation(tool)) {
      return false;
    }
    if (this.userSettingService) {
      return this.userSettingService.mcpConfirmationFor(user?.id);
    }
    return effectiveMcpConfirmation(mcpConfirmationPolicy());
  }

  /**
   * The admin's tool policy for this call (`aiToolPolicies`), as the chat orchestrator evaluates it. `undefined`
   * without the policy service or without a matching rule; a failed evaluation denies the call (logged).
   */
  protected async evaluateToolPolicy(
    tool: IAiTool,
    args: Record<string, any>,
    user: AiToolUser | null | undefined,
  ): Promise<AiToolPolicyDecision | undefined> {
    if (!this.toolPolicyService) {
      return undefined;
    }
    try {
      return await this.toolPolicyService.evaluate(tool.name, args, {
        roles: (user?.roles as string[]) ?? [],
        tenantId: RequestContext.getTenantId(),
        userId: user?.id,
      });
    } catch (err) {
      this.logger.warn(`AI tool-policy evaluation for "${tool.name}" failed: ${(err as Error).message}`);
      return { decision: 'deny', reason: AI_TOOL_POLICY_UNAVAILABLE_REASON };
    }
  }

  /**
   * The question shown to the user. English, because an MCP request carries no language; override to localize.
   *
   * Every argument gets a line of its own and only its value is shortened: the arguments come from the model, and
   * a cut over the whole text would let a long first value push the one that decides the outcome (the target id)
   * out of the question the user approves.
   */
  protected confirmationPrompt(tool: IAiTool, args: Record<string, any>): McpConfirmationPrompt {
    const maxValueLength = 200;
    const lines = Object.entries(args).map(([key, value]) => {
      const text = typeof value === 'string' ? value : (JSON.stringify(value) ?? String(value));
      const shown =
        text.length > maxValueLength ? `${text.slice(0, maxValueLength)}… (${text.length} characters)` : text;
      return `- ${key}: ${shown}`;
    });
    const consequence = tool.destructive ? 'This cannot be undone.' : 'This changes data.';
    const argumentsText = lines.length ? `\nArguments:\n${lines.join('\n')}` : '';
    return {
      arguments: args,
      message: `Allow the AI assistant to run "${tool.name}"? ${consequence}${argumentsText}`,
      tool: tool.name,
    };
  }

  /**
   * Puts the question to the user. Anything but an explicit yes — a no, a cancelled dialog, an error, a timeout —
   * counts as "not confirmed".
   */
  protected async askForConfirmation(
    tool: IAiTool,
    args: Record<string, any>,
    confirm: NonNullable<McpCallToolOptions['confirm']>,
  ): Promise<boolean> {
    try {
      return (await confirm(this.confirmationPrompt(tool, args))) === true;
    } catch (err) {
      this.logger.warn(`Confirmation of MCP tool "${tool.name}" failed, not run: ${(err as Error).message}`);
      return false;
    }
  }

  /**
   * Asks through MCP form elicitation, as part of the running `tools/call` request (`relatedRequestId`), so a
   * Streamable HTTP client receives the question on that request's stream.
   */
  protected async elicitConfirmation(server: any, prompt: McpConfirmationPrompt, requestId: unknown): Promise<boolean> {
    const result = await server.elicitInput(
      {
        message: prompt.message,
        requestedSchema: {
          properties: {
            confirm: { description: `Run "${prompt.tool}" now`, title: 'Confirm', type: 'boolean' },
          },
          required: ['confirm'],
          type: 'object',
        },
      },
      { relatedRequestId: requestId, timeout: this.confirmationTimeoutMs },
    );
    return result?.action === 'accept' && result.content?.confirm === true;
  }

  /** An MCP error result with one text block. */
  protected errorResult(text: string): McpCallResult {
    return { content: [{ text, type: 'text' }], isError: true };
  }
}
