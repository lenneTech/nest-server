import { Inject, Injectable, Logger, Optional } from '@nestjs/common';

import { RequestContext } from '../../../common/services/request-context.service';
import { AI_TOOL_POLICY_UNAVAILABLE_REASON } from '../core-ai.constants';
import { McpToolAnnotations, mcpToolAnnotations, mcpToolTitle } from '../helpers/ai-mcp-tool-annotations.helper';
import { AiToolContext, IAiTool } from '../interfaces/ai-tool.interface';
import { AiToolRegistry, AiToolUser } from '../tools/ai-tool.registry';
import { AiToolPolicyDecision, CoreAiToolPolicyService } from './core-ai-tool-policy.service';

/**
 * MCP tool descriptor (name + description + JSON-schema input + behaviour hints).
 */
export interface McpToolDescriptor {
  /**
   * MCP tool annotations, on every tool since 11.48.2 (`mcpToolAnnotations()`): `title`, and `readOnlyHint: true` only
   * for a tool declared `readOnly` without `mutating` / `destructive`. Any other tool says `readOnlyHint: false`, plus
   * `destructiveHint: true` for `destructive` and `false` for `mutating`. Hints for the client's own confirmation UI —
   * on this line MCP runs a tool without the server's confirmation gate, so a client that asks before a destructive
   * tool is the only question the user gets. A tool policy (`aiToolPolicies`) applies in any case.
   */
  annotations: McpToolAnnotations;
  description: string;
  inputSchema: Record<string, any>;
  name: string;
  /** The human-readable name (11.48.2), the same as `annotations.title` for clients that read only that one */
  title: string;
}

/**
 * MCP tool-call result in the SDK content shape.
 */
export interface McpCallResult {
  content: { text: string; type: 'text' }[];
  isError?: boolean;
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
 * The `@modelcontextprotocol/sdk` is imported lazily in {@link createServer} so it
 * is only loaded when MCP is actually enabled — keeping the core lean.
 */
@Injectable()
export class CoreAiMcpService {
  protected readonly logger = new Logger(CoreAiMcpService.name);

  /** A property, not a constructor parameter: a subclass with a constructor of its own gets the policies as well */
  @Optional()
  @Inject(CoreAiToolPolicyService)
  protected readonly toolPolicyService?: CoreAiToolPolicyService;

  constructor(protected readonly toolRegistry: AiToolRegistry) {}

  /**
   * List the MCP tool descriptors the user is allowed to use.
   */
  mcpListTools(user: AiToolUser | null | undefined): McpToolDescriptor[] {
    return this.toolRegistry.forUser(user).map((tool) => ({
      annotations: mcpToolAnnotations(tool),
      description: tool.description,
      inputSchema: tool.parameters,
      name: tool.name,
      title: mcpToolTitle(tool),
    }));
  }

  /**
   * Execute an MCP tool call with the user's permissions. Returns an MCP content
   * result; unknown/forbidden tools and execution errors yield `isError: true`.
   *
   * The admin's tool policies apply as in the chat (11.51.0). An `ask` rule refuses the call, because MCP on this line
   * has no way to ask the user.
   */
  async mcpCallTool(
    user: AiToolUser | null | undefined,
    name: string,
    args: Record<string, any>,
    options: { signal?: AbortSignal } = {},
  ): Promise<McpCallResult> {
    const tool = this.toolRegistry.forUser(user).find((t) => t.name === name);
    if (!tool) {
      return { content: [{ text: `Unknown or not permitted tool: ${name}`, type: 'text' }], isError: true };
    }
    const policy = await this.evaluateToolPolicy(tool, args ?? {}, user);
    if (policy?.decision === 'deny') {
      return {
        content: [{ text: policy.reason || `"${name}" is not permitted by policy.`, type: 'text' }],
        isError: true,
      };
    }
    if (policy?.decision === 'ask') {
      const text = `"${name}" needs the user's confirmation, and this MCP client cannot ask for it. Nothing was run.`;
      return { content: [{ text, type: 'text' }], isError: true };
    }
    const context: AiToolContext = {
      currentUser: (user ?? undefined) as AiToolContext['currentUser'],
      serviceOptions: { currentUser: (user ?? undefined) as AiToolContext['currentUser'] },
      ...(options.signal ? { signal: options.signal } : {}),
    };
    try {
      const result = await tool.execute(args ?? {}, context);
      return { content: [{ text: JSON.stringify(result), type: 'text' }] };
    } catch (err) {
      this.logger.warn(`MCP tool "${name}" failed: ${(err as Error).message}`);
      return { content: [{ text: (err as Error).message, type: 'text' }], isError: true };
    }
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
    const { CallToolRequestSchema, ListToolsRequestSchema } = await import('@modelcontextprotocol/sdk/types.js');

    // Loosely typed to decouple from the SDK's strict request/result types.
    const server: any = new Server({ name: 'lt-nest-server-ai', version: '1.0.0' }, { capabilities: { tools: {} } });

    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: this.mcpListTools(currentUser()) }));
    server.setRequestHandler(CallToolRequestSchema, async (request: any, extra: any) =>
      // The SDK's request signal (11.48.2): fires when the client cancels the call or its connection closes
      this.mcpCallTool(
        currentUser(),
        request.params.name,
        request.params.arguments ?? {},
        extra?.signal instanceof AbortSignal ? { signal: extra.signal } : {},
      ),
    );

    return server;
  }
}
