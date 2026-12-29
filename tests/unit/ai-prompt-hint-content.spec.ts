/**
 * What a learned prompt hint may say. A hint is stored once per (trigger, tool) and serves every user and tenant, so
 * it names the tool and the kind of failure and nothing of the run that failed.
 */
import { describe, expect, it, vi } from 'vitest';

import { CoreAiPromptBuilderService } from '../../src/core/modules/ai/services/core-ai-prompt-builder.service';
import { CoreAiPromptHintService } from '../../src/core/modules/ai/services/core-ai-prompt-hint.service';
import { CoreAiService } from '../../src/core/modules/ai/services/core-ai.service';
import { AiToolRegistry } from '../../src/core/modules/ai/tools/ai-tool.registry';

const DETAIL = 'Customer Jane Roe (jane@example.com) has no open order';

/** The signals one call of the tool records */
async function signalsOf(execute: () => Promise<unknown>, available = true) {
  const service = new CoreAiService(
    {} as any,
    {} as any,
    new AiToolRegistry(),
    new CoreAiPromptBuilderService(),
  ) as any;
  service.recordSignal = vi.fn(async () => undefined);
  const tool = { description: 'Finds an order', execute, name: 'find_order', parameters: { type: 'object' } };
  const action = await service.executeToolCall({ arguments: {}, name: 'find_order' }, available ? [tool] : [], {
    currentUser: { id: 'u1', roles: [] },
  });
  return { action, signals: service.recordSignal.mock.calls.map(([signal]: any[]) => signal) };
}

/** A hint service whose store answers these rows */
function hintServiceWith(rows: Record<string, unknown>[]): CoreAiPromptHintService {
  const service = Object.create(CoreAiPromptHintService.prototype);
  const query = { exec: async () => rows, lean: () => query, sort: () => query };
  Object.defineProperty(service, 'mainDbModel', { value: { find: () => query } });
  service.config = () => ({ autoApply: true, enabled: true, minOccurrences: 1 });
  return service;
}

describe('learned prompt hints', () => {
  /**
   * @regression   11.52.2 — the hint carried the message of the failed call, although one hint serves every run.
   * @seen-failing Record `err.message` as the content of the `tool_exception` signal in
   *   src/core/modules/ai/services/core-ai.service.ts — registered as mutation `prompt-hint-keeps-error-text` in
   *   tests/regression-mutations.json.
   */
  it('records a thrown error without its message, while the run itself still sees it', async () => {
    const { action, signals } = await signalsOf(async () => {
      throw new Error(DETAIL);
    });

    expect(action.result.error.message).toBe(DETAIL);
    expect(signals).toEqual([
      {
        content: expect.stringContaining('"find_order" threw an error'),
        scope: 'find_order',
        trigger: 'tool_exception',
      },
    ]);
    expect(signals[0].content).not.toContain('Jane');
  });

  it('records a reported failure without its message', async () => {
    const { action, signals } = await signalsOf(async () => ({ message: DETAIL, success: false }));

    expect(action.result.error.message).toBe(DETAIL);
    expect(signals).toEqual([
      { content: expect.stringContaining('"find_order" failed'), scope: 'find_order', trigger: 'tool_error' },
    ]);
    expect(signals[0].content).not.toContain('Jane');
  });

  it('does not tell everyone that a tool one user may not use is unavailable', async () => {
    const { signals } = await signalsOf(async () => undefined, false);

    expect(signals[0].content).toBe('Call "find_order" only when it is in the list of available tools.');
  });

  /**
   * @regression   11.52.2 — hints stored before the update keep the message in the database.
   * @seen-failing Return the stored content in approvedHints() in
   *   src/core/modules/ai/services/core-ai-prompt-hint.service.ts — registered as mutation
   *   `prompt-hint-former-text-served` in tests/regression-mutations.json.
   */
  it('replaces a stored hint in the former wording, and keeps what an admin wrote', async () => {
    const hints = await hintServiceWith([
      {
        content: `Calling "find_order" threw: ${DETAIL}.\nValidate arguments against the tool's parameter schema before retrying.`,
        scope: 'find_order',
        trigger: 'tool_exception',
      },
      {
        content: `When calling "find_order", a previous attempt failed (${DETAIL}). Verify the arguments before retrying.`,
        scope: 'find_order',
        trigger: 'tool_error',
      },
      {
        content: `Calling "find "any" order" threw: ${DETAIL}. Validate arguments before retrying.`,
        scope: 'find "any" order',
        trigger: 'tool_exception',
      },
      { content: 'Ask for the order number first.', scope: 'find_order', trigger: 'tool_error' },
      { content: 'Always answer briefly.', scope: '', trigger: 'manual' },
    ]).approvedHints(['find_order', 'find "any" order']);

    expect(hints).toHaveLength(5);
    expect(hints.join('\n')).not.toContain('Jane');
    expect(hints[0]).toContain('"find_order" threw an error');
    expect(hints.slice(3)).toEqual(['Ask for the order number first.', 'Always answer briefly.']);
  });
});
