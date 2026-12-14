import { EventEmitter } from 'node:events';
import { HttpException } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { RoleEnum } from '../../src/core/common/enums/role.enum';
import { ConfigService } from '../../src/core/common/services/config.service';
import { RequestContext } from '../../src/core/common/services/request-context.service';
import type { AiToolContext, IAiTool } from '../../src/core/modules/ai/interfaces/ai-tool.interface';
import type {
  ILlmProvider,
  LlmCompletionOptions,
  LlmMessage,
  LlmResponse,
} from '../../src/core/modules/ai/interfaces/llm-provider.interface';
import { LlmProviderFactory } from '../../src/core/modules/ai/providers/llm-provider.factory';
import { CoreAiPromptBuilderService } from '../../src/core/modules/ai/services/core-ai-prompt-builder.service';
import { CoreAiService } from '../../src/core/modules/ai/services/core-ai.service';
import { AiToolRegistry } from '../../src/core/modules/ai/tools/ai-tool.registry';

/**
 * A run whose client has gone stops (12.17.2).
 *
 * Before, a browser that closed `/ai/stream` or the connection of `/ai/prompt` changed nothing: the agent loop asked
 * the model again, ran the next tool and spent the user's budget for an answer nobody read. The run now carries a
 * signal that fires when the client of its HTTP request has gone (`clientGoneSignal()`), stops the loop before the next
 * iteration and hands the signal to every completion (`abortSignal`) and tool (`AiToolContext.signal`).
 */

const user = { id: 'user-1', roles: [RoleEnum.ADMIN] };

/**
 * An Express-like response whose client can leave: `leave()` closes it the way a dropped connection does, `end()` the
 * way Node closes a response the server answered (finished, then closed and destroyed)
 */
function fakeResponse() {
  const res = new EventEmitter() as EventEmitter & Record<string, any>;
  res.writableEnded = false;
  res.writableFinished = false;
  res.destroyed = false;
  res.req = Object.assign(new EventEmitter(), { destroyed: false, readableEnded: true });
  res.socket = Object.assign(new EventEmitter(), { destroyed: false });
  return Object.assign(res, {
    end: () => {
      res.writableEnded = true;
      res.writableFinished = true;
      res.emit('finish');
      res.closed = true;
      res.destroyed = true;
      res.emit('close');
    },
    leave: () => {
      res.destroyed = true;
      res.emit('close');
    },
  });
}

/** A conversation the run's user owns, recording what the run appends */
function fakeConversations() {
  const appended: { content: string; role: string }[] = [];
  return {
    appended,
    service: {
      appendMessage: async (_id: string, message: { content: string; role: string }) => {
        appended.push(message);
      },
      isOwnedBy: async () => true,
      loadRecentMessages: async () => [],
    },
  };
}

/** Native tool calling: asks for `step` until it was answered `rounds` times, then answers */
class StepProvider implements ILlmProvider {
  readonly capabilities = { jsonResponse: false, nativeTools: true, systemPrompt: true };
  readonly name = 'fake';
  readonly signals: (AbortSignal | undefined)[] = [];
  onChat?: (signal?: AbortSignal) => Promise<void> | void;

  constructor(private readonly rounds: number) {}

  async chat(_messages: LlmMessage[], _tools: unknown[], options?: LlmCompletionOptions): Promise<LlmResponse> {
    this.signals.push(options?.abortSignal);
    await this.onChat?.(options?.abortSignal);
    const usage = { completionTokens: 1, promptTokens: 1, totalTokens: 2 };
    return this.signals.length <= this.rounds
      ? { text: '', toolCalls: [{ arguments: {}, id: `call-${this.signals.length}`, name: 'step' }], usage }
      : { text: 'done', usage };
  }
}

function stepTool(onRun?: (context: AiToolContext) => void): { contexts: AiToolContext[]; tool: IAiTool } {
  const contexts: AiToolContext[] = [];
  return {
    contexts,
    tool: {
      description: 'One step',
      execute: async (_args, context) => {
        contexts.push(context);
        onRun?.(context);
        return { success: true };
      },
      name: 'step',
      parameters: { properties: {}, type: 'object' },
      roles: [RoleEnum.S_USER],
    },
  };
}

function buildService(provider: ILlmProvider, tool: IAiTool): CoreAiService {
  const factory = new LlmProviderFactory();
  factory.registerBuilder('fake', () => provider);
  const registry = new AiToolRegistry();
  registry.register(tool);
  const connectionService = {
    resolve: async () => ({ apiKey: '', baseUrl: 'http://fake', id: 'c', model: 'fake', name: 'Fake', providerType: 'fake' }),
  } as any;
  return new CoreAiService(connectionService, factory, registry, new CoreAiPromptBuilderService());
}

function promptWithin(service: CoreAiService, res: ReturnType<typeof fakeResponse>) {
  return RequestContext.run({ currentUser: user as any, request: { res } }, () =>
    service.prompt({ prompt: 'go' } as any, { currentUser: user } as any),
  );
}

describe('a run whose client has gone', () => {
  afterEach(() => ConfigService.setConfig({ ai: {} } as any, { reInit: true }));

  /**
   * @regression   12.17.2 — the agent loop went on after the client of the run had gone: another completion and
   *   another tool call, paid from the user's budget for an answer nobody read.
   * @seen-failing Leave the signal out of the tool context in prepareRun() in
   *   src/core/modules/ai/services/core-ai.service.ts — registered as mutation `ai-run-signal-not-in-tool-context` in
   *   tests/regression-mutations.json.
   */
  it('stops before the next completion and hands every completion and tool the run signal', async () => {
    const res = fakeResponse();
    const provider = new StepProvider(3);
    const { contexts, tool } = stepTool(() => res.leave());

    const failure = await promptWithin(buildService(provider, tool), res).catch((error) => error);

    expect((failure as HttpException).getStatus?.()).toBe(499);
    // One completion asked for the step, the step ran, the client left: nothing after that
    expect(provider.signals).toHaveLength(1);
    expect(contexts).toHaveLength(1);
    expect(provider.signals[0]).toBeInstanceOf(AbortSignal);
    expect(contexts[0].signal).toBe(provider.signals[0]);
    expect(contexts[0].signal?.aborted).toBe(true);
  });

  /**
   * @regression   12.17.2 (pre-release review) — a completion cancelled because the client left threw out of the run,
   *   past the audit: the run's tool calls and tokens were never recorded, so closing the connection mid-call ran tools
   *   without an `aiInteractions` record and outside the token budget.
   * @seen-failing Let a cancelled completion throw in completeInRun() in
   *   src/core/modules/ai/services/core-ai.service.ts — registered as mutation `ai-run-cancelled-skips-audit` in
   *   tests/regression-mutations.json.
   */
  it('records a run whose completion was cancelled, with the tokens it used, before it ends with 499', async () => {
    const res = fakeResponse();
    const provider = new StepProvider(1);
    // The second completion is the one the client walks away from
    provider.onChat = (signal) => {
      if (provider.signals.length < 2) {
        return;
      }
      res.leave();
      if (signal?.aborted) {
        throw Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
      }
    };
    const service = buildService(provider, stepTool().tool);
    const audit = vi.spyOn(service as any, 'audit');

    const failure = await promptWithin(service, res).catch((error) => error);

    expect(failure).toBeInstanceOf(HttpException);
    expect((failure as HttpException).getStatus()).toBe(499);
    expect(audit).toHaveBeenCalledTimes(1);
    const record = audit.mock.calls[0][0] as any;
    expect(record.actions).toEqual([{ name: 'step', success: true }]);
    // The finished completion (2) plus the estimated input of the cancelled one
    expect(record.usage.totalTokens).toBeGreaterThan(2);
  });

  /**
   * @regression   12.17.2 — a run went on after its client had gone; in plan mode the summary completion was still
   *   requested after the steps ran, for an answer nobody read.
   * @seen-failing Request the completion although the run's signal fired, in completeInRun() in
   *   src/core/modules/ai/services/core-ai.service.ts — registered as mutation `ai-run-continues-after-client-left` in
   *   tests/regression-mutations.json.
   */
  it('plan mode: asks for no summary once the client left during the steps, and still records the run', async () => {
    const res = fakeResponse();
    const signals: (AbortSignal | undefined)[] = [];
    const provider: ILlmProvider = {
      capabilities: { jsonResponse: false, nativeTools: false, systemPrompt: true },
      chat: async (_messages, _tools, options) => {
        signals.push(options?.abortSignal);
        return {
          text: JSON.stringify({ plan: [{ arguments: {}, name: 'step' }], summary: 'planned' }),
          usage: { completionTokens: 1, promptTokens: 1, totalTokens: 2 },
        };
      },
      name: 'fake',
    } as ILlmProvider;
    const { contexts, tool } = stepTool(() => res.leave());
    const service = buildService(provider, tool);
    const audit = vi.spyOn(service as any, 'audit');

    const failure = await RequestContext.run({ currentUser: user as any, request: { res } }, () =>
      service.prompt({ mode: 'plan', prompt: 'go' } as any, { currentUser: user } as any),
    ).catch((error) => error);

    expect((failure as HttpException).getStatus?.()).toBe(499);
    expect(contexts).toHaveLength(1);
    // The plan call only: no summary completion after the client left
    expect(signals).toHaveLength(1);
    expect(audit).toHaveBeenCalledTimes(1);
  });

  /**
   * @regression   12.17.2 (pre-release review) — a run whose client left was stored in the conversation with its
   *   fallback text: "Done." for a plan that ran nothing, which the user's history and the model's next turn read as
   *   an answer.
   * @seen-failing Store the turn although the run's signal fired, in persistTurn() (plan mode) or in runAuto() in
   *   src/core/modules/ai/services/core-ai.service.ts — registered as mutations `ai-run-cancelled-turn-persisted` and
   *   `ai-run-cancelled-auto-turn-persisted` in tests/regression-mutations.json.
   */
  it('stores no conversation turn for a run whose client left, in plan mode and in auto mode', async () => {
    const planRes = fakeResponse();
    const planProvider: ILlmProvider = {
      capabilities: { jsonResponse: false, nativeTools: false, systemPrompt: true },
      chat: async (_messages, _tools, options) => {
        planRes.leave();
        if (options?.abortSignal?.aborted) {
          throw Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
        }
        return { text: '{}', usage: { completionTokens: 1, promptTokens: 1, totalTokens: 2 } };
      },
      name: 'fake',
    } as ILlmProvider;
    const plan = fakeConversations();
    const planService = buildService(planProvider, stepTool().tool);
    (planService as any).conversationService = plan.service;

    const planFailure = await RequestContext.run({ currentUser: user as any, request: { res: planRes } }, () =>
      planService.prompt(
        { conversationId: 'conv-1', mode: 'plan', prompt: 'Delete all invoices from 2019' } as any,
        { currentUser: user } as any,
      ),
    ).catch((error) => error);

    expect((planFailure as HttpException).getStatus?.()).toBe(499);
    expect(plan.appended).toEqual([]);

    const autoRes = fakeResponse();
    const auto = fakeConversations();
    const autoService = buildService(new StepProvider(3), stepTool(() => autoRes.leave()).tool);
    (autoService as any).conversationService = auto.service;

    const autoFailure = await RequestContext.run({ currentUser: user as any, request: { res: autoRes } }, () =>
      autoService.prompt({ conversationId: 'conv-2', prompt: 'go' } as any, { currentUser: user } as any),
    ).catch((error) => error);

    expect((autoFailure as HttpException).getStatus?.()).toBe(499);
    expect(auto.appended).toEqual([]);
  });

  /**
   * @regression   12.17.2 (pre-release review) — a run that outlives its HTTP response on purpose (started from a
   *   listener of the request, or after a `202`) was cancelled: Node closes a response after a normal end too, and the
   *   signal read that close as the client leaving — a run started after the end never asked the model at all.
   * @seen-failing Hand clientGoneSignal() the download signal unchanged in src/core/common/helpers/client-gone.helper.ts
   *   — registered as mutation `ai-run-aborted-by-finished-response` in tests/regression-mutations.json.
   */
  it('keeps going when the server ended the response before or during the run', async () => {
    const before = fakeResponse();
    before.end();
    const beforeProvider = new StepProvider(2);
    const beforeTool = stepTool();
    const conversations = fakeConversations();
    const beforeService = buildService(beforeProvider, beforeTool.tool);
    (beforeService as any).conversationService = conversations.service;

    const beforeResponse = await RequestContext.run({ currentUser: user as any, request: { res: before } }, () =>
      beforeService.prompt({ conversationId: 'conv-3', prompt: 'go' } as any, { currentUser: user } as any),
    );

    expect(beforeProvider.signals).toHaveLength(3);
    expect(beforeTool.contexts).toHaveLength(2);
    expect(beforeProvider.signals.every((signal) => signal && !signal.aborted)).toBe(true);
    expect(beforeResponse.text).toBe('done');
    expect(conversations.appended.map((m) => m.role)).toEqual(['user', 'assistant']);

    const during = fakeResponse();
    const duringProvider = new StepProvider(2);
    const duringTool = stepTool(() => during.end());

    const duringResponse = await promptWithin(buildService(duringProvider, duringTool.tool), during);

    expect(duringProvider.signals).toHaveLength(3);
    expect(duringTool.contexts).toHaveLength(2);
    expect(duringProvider.signals.every((signal) => signal && !signal.aborted)).toBe(true);
    expect(duringResponse.text).toBe('done');
  });

  it('paired control: a client that stays gets every round, and the signal never fires', async () => {
    const res = fakeResponse();
    const provider = new StepProvider(2);
    const { contexts, tool } = stepTool();

    const response = await promptWithin(buildService(provider, tool), res);

    expect(provider.signals).toHaveLength(3);
    expect(contexts).toHaveLength(2);
    expect(provider.signals.every((signal) => signal && !signal.aborted)).toBe(true);
    expect((response as any).text ?? (response as any).message ?? response).toBeTruthy();
  });

  it('runs without a signal where no HTTP request carries the run (a job, a WebSocket)', async () => {
    const provider = new StepProvider(1);
    const { contexts, tool } = stepTool();

    await buildService(provider, tool).prompt({ prompt: 'go' } as any, { currentUser: user } as any);

    expect(provider.signals).toEqual([undefined, undefined]);
    expect(contexts[0].signal).toBeUndefined();
  });
});
