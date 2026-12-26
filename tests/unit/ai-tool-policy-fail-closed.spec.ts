import { BadRequestException, Injectable } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { describe, expect, it, vi } from 'vitest';

import { AiToolRegistry } from '../../src/core/modules/ai/tools/ai-tool.registry';
import { RoleEnum } from '../../src/core/common/enums/role.enum';
import type { ILlmProvider } from '../../src/core/modules/ai/interfaces/llm-provider.interface';
import { LlmProviderFactory } from '../../src/core/modules/ai/providers/llm-provider.factory';
import { CoreAiPromptBuilderService } from '../../src/core/modules/ai/services/core-ai-prompt-builder.service';
import { CoreAiToolPolicy } from '../../src/core/modules/ai/models/core-ai-tool-policy.model';
import { CoreAiMcpService } from '../../src/core/modules/ai/services/core-ai-mcp.service';
import { CoreAiService } from '../../src/core/modules/ai/services/core-ai.service';
import {
  type AiToolPolicyDecision,
  CoreAiToolPolicyService,
} from '../../src/core/modules/ai/services/core-ai-tool-policy.service';

/** The service on a model that answers with the given policies, or fails with the given error */
function serviceWith(policies: Error | { rules: Record<string, string>[] }[]): CoreAiToolPolicyService {
  const service = Object.create(CoreAiToolPolicyService.prototype) as CoreAiToolPolicyService;
  const exec = async () => {
    if (policies instanceof Error) {
      throw policies;
    }
    return policies;
  };
  Object.defineProperty(service, 'mainDbModel', { value: { find: () => ({ lean: () => ({ exec }) }) } });
  Object.defineProperty(service, 'logger', { value: { error: vi.fn(), warn: vi.fn() } });
  return service;
}

const context = { roles: ['admin'], userId: 'user' };
const rule = (action: string, pattern: string) => ({ action, argument: 'sql', pattern });

describe('AI tool policies fail closed', () => {
  /**
   * @regression   11.51.0 — a tool call ran without its policies when these could not be read.
   * @seen-failing Return `undefined` from the catch around `mainDbModel.find()` in evaluate()
   *   (src/core/modules/ai/services/core-ai-tool-policy.service.ts) — registered as mutation
   *   `ai-tool-policy-unreadable-allows` in tests/regression-mutations.json.
   */
  it('denies the call when the policies cannot be read', async () => {
    const outcome = await serviceWith(new Error('store down')).evaluate('query', { sql: 'x' }, context);

    expect(outcome?.decision).toBe('deny');
    expect(outcome?.reason).not.toContain('store down');
  });

  /**
   * @regression   11.51.0 — a `deny` or `ask` rule with a pattern that does not compile was skipped.
   * @seen-failing Return `false` for a pattern that does not compile in ruleMatches()
   *   (src/core/modules/ai/services/core-ai-tool-policy.service.ts) — registered as mutation
   *   `ai-tool-policy-invalid-pattern-skipped` in tests/regression-mutations.json.
   */
  it('counts a deny or ask rule with an invalid pattern as matching, and ignores such an allow rule', async () => {
    const decide = async (action: string) =>
      (await serviceWith([{ rules: [rule(action, '(')] }]).evaluate('query', { sql: 'x' }, context))?.decision;

    expect(await decide('deny')).toBe('deny');
    expect(await decide('ask')).toBe('ask');
    expect(await decide('allow')).toBeUndefined();
  });

  it('evaluates valid rules as before: deny over ask over allow, nothing without a match', async () => {
    const service = serviceWith([{ rules: [rule('allow', '^SELECT'), rule('ask', 'users'), rule('deny', 'DROP')] }]);
    const decide = async (sql: string) => (await service.evaluate('query', { sql }, context))?.decision;

    expect(await decide('SELECT 1')).toBe('allow');
    expect(await decide('SELECT users')).toBe('ask');
    expect(await decide('SELECT users; DROP')).toBe('deny');
    expect(await decide('UPDATE x')).toBeUndefined();
    expect(await serviceWith([]).evaluate('query', { sql: 'x' }, context)).toBeUndefined();
  });

  it('refuses to save a rule whose pattern does not compile', async () => {
    const service = serviceWith([]);
    const input = { rules: [rule('deny', '(')], scope: 'tool', tool: 'query' } as CoreAiToolPolicy;

    await expect(service.create(input)).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.update('id', input)).rejects.toBeInstanceOf(BadRequestException);
  });

  /**
   * @regression   11.51.0 — over MCP a tool ran without asking the admin's tool policies.
   * @seen-failing Replace the call of evaluateToolPolicy() in mcpCallTool() by `undefined`
   *   (src/core/modules/ai/services/core-ai-mcp.service.ts) — registered as mutation
   *   `ai-mcp-ignores-tool-policies` in tests/regression-mutations.json.
   */
  it('applies deny, ask and a failed evaluation to an MCP call', async () => {
    const run = async (
      evaluate?: (...args: unknown[]) => Promise<AiToolPolicyDecision | undefined>,
      serviceClass: typeof CoreAiMcpService = CoreAiMcpService,
    ) => {
      const registry = new AiToolRegistry();
      const execute = vi.fn(async () => ({ success: true }));
      registry.register({
        description: 'Query',
        execute,
        name: 'query',
        parameters: { properties: {}, type: 'object' },
        roles: [RoleEnum.S_USER],
      });
      // Through Nest, because an optional dependency that is not wired would go unnoticed
      const module = await Test.createTestingModule({
        providers: [
          { provide: CoreAiMcpService, useClass: serviceClass },
          { provide: AiToolRegistry, useValue: registry },
          ...(evaluate ? [{ provide: CoreAiToolPolicyService, useValue: { evaluate } }] : []),
        ],
      }).compile();
      const user = { id: 'user', roles: ['editor'] };
      const result = await module.get(CoreAiMcpService).mcpCallTool(user as any, 'query', { sql: 'x' });
      return { calls: execute.mock.calls.length, isError: !!result.isError, text: result.content[0].text };
    };

    const denied = await run(async () => ({ decision: 'deny', reason: 'blocked by the admin' }));
    expect(denied).toEqual({ calls: 0, isError: true, text: 'blocked by the admin' });

    // A project's subclass with a constructor of its own, written before the policies applied here
    @Injectable()
    class ProjectMcpService extends CoreAiMcpService {
      constructor(toolRegistry: AiToolRegistry) {
        super(toolRegistry);
      }
    }
    expect(await run(async () => ({ decision: 'deny' }), ProjectMcpService)).toMatchObject({ calls: 0, isError: true });

    const asked = await run(async () => ({ decision: 'ask' }));
    expect(asked).toMatchObject({ calls: 0, isError: true });
    expect(asked.text).toContain("needs the user's confirmation, and this MCP client cannot ask for it");

    const failed = await run(async () => {
      throw new Error('broken');
    });
    expect(failed).toMatchObject({ calls: 0, isError: true });
    expect(failed.text).not.toContain('broken');

    const evaluate = vi.fn(async () => undefined);
    expect(await run(evaluate)).toMatchObject({ calls: 1, isError: false });
    expect(evaluate).toHaveBeenCalledWith(
      'query',
      { sql: 'x' },
      { roles: ['editor'], tenantId: undefined, userId: 'user' },
    );
    expect(await run(async () => ({ decision: 'allow' }))).toMatchObject({ calls: 1, isError: false });
    expect(await run()).toMatchObject({ calls: 1, isError: false });
  });

  /**
   * @regression   11.51.0 — in the chat a tool ran when a policy service threw, as if no policy existed.
   * @seen-failing Leave the call out of `denied` in the catch of evaluateToolPolicies()
   *   (src/core/modules/ai/services/core-ai.service.ts) — registered as mutation
   *   `ai-chat-policy-error-allows` in tests/regression-mutations.json.
   */
  it('denies a chat call when a policy service throws', async () => {
    const service = Object.assign(Object.create(CoreAiService.prototype), {
      logger: { warn: vi.fn() },
      toolPolicyService: {
        evaluate: async () => {
          throw new Error('broken');
        },
      },
    });
    const call = { arguments: {}, id: '1', name: 'read_record' };

    const { asked, denied } = await service.evaluateToolPolicies([call], [{ name: 'read_record' }], {});

    expect(asked).toEqual([]);
    expect(denied.map((entry: { call: unknown }) => entry.call)).toEqual([call]);
  });

  /**
   * @regression   11.51.0 — plan mode ran a plan without asking the admin's tool policies.
   * @seen-failing Replace the call of evaluateToolPolicies() in runPlan() by empty outcomes
   *   (src/core/modules/ai/services/core-ai.service.ts) — registered as mutation
   *   `ai-plan-mode-skips-policy` in tests/regression-mutations.json.
   */
  it('applies deny, ask and a failed evaluation to a plan', async () => {
    const run = async (evaluate: () => Promise<AiToolPolicyDecision | undefined>, confirm?: boolean) => {
      const execute = vi.fn(async () => ({ success: true }));
      const registry = new AiToolRegistry();
      registry.register({
        description: 'Query',
        execute,
        name: 'query',
        parameters: { properties: {}, type: 'object' },
        roles: [RoleEnum.S_USER],
      });
      const provider = {
        capabilities: { jsonResponse: false, nativeTools: false, systemPrompt: true },
        chat: async () => ({ text: JSON.stringify({ plan: [{ arguments: { sql: 'x' }, name: 'query' }] }) }),
        name: 'fake',
      } as unknown as ILlmProvider;
      const factory = new LlmProviderFactory();
      factory.registerBuilder('fake', () => provider);
      const connections = {
        resolve: async () => ({ apiKey: '', baseUrl: 'http://fake', id: 'c', model: 'fake', providerType: 'fake' }),
      };
      const service = new CoreAiService(connections as any, factory, registry, new CoreAiPromptBuilderService());
      Object.assign(service, { toolPolicyService: { evaluate } });
      const response = await service.prompt({ confirm, mode: 'plan', prompt: 'go' } as any, {
        currentUser: { id: 'user', roles: [] },
      });
      return { calls: execute.mock.calls.length, response };
    };

    const denied = await run(async () => ({ decision: 'deny', reason: 'blocked by the admin' }), true);
    expect(denied.calls).toBe(0);
    expect(denied.response.denied).toBe(true);
    expect(denied.response.deniedActions?.[0].result).toEqual({ reason: 'blocked by the admin' });

    const failed = await run(async () => {
      throw new Error('broken');
    }, true);
    expect(failed.calls).toBe(0);
    expect(failed.response.denied).toBe(true);

    const asked = await run(async () => ({ decision: 'ask' }));
    expect(asked.calls).toBe(0);
    expect(asked.response.requiresConfirmation).toBe(true);
    expect((await run(async () => ({ decision: 'ask' }), true)).calls).toBe(1);

    expect((await run(async () => undefined)).calls).toBe(1);
  });
});
