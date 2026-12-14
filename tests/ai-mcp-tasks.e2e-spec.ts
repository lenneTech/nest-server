/**
 * E2E: the MCP Tasks extension on the 2026-07-28 path (12.19.0, `ai.mcp.tasks`, SEP-2663).
 *
 * A `tools/call` that has not finished after `ai.mcp.tasks.afterMs` is handed over as a task — to a client that
 * declared `io.modelcontextprotocol/tasks` on the request — and the client polls `tasks/get` for the result. Every
 * answer is checked against the generated V2 schemas of `@modelcontextprotocol/ext-tasks`, the extension's reference
 * package: the wire-compatibility proof. The requests are written by hand (JSON-RPC over Streamable HTTP with the 2026
 * envelope and headers), so the test sees exactly what goes over the wire.
 */
import { Injectable, Module } from '@nestjs/common';
import { NestExpressApplication } from '@nestjs/platform-express';
import { isCreateTaskResultV2, isDetailedTaskV2 } from '@modelcontextprotocol/ext-tasks/core/v2';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { CoreBetterAuthModule, RoleEnum, TestHelper } from '../src';
import envConfig from '../src/config.env';
import { ConfigService } from '../src/core/common/services/config.service';
import { AiTool } from '../src/core/modules/ai/tools/ai-tool.base';
import { AiToolRegistry } from '../src/core/modules/ai/tools/ai-tool.registry';
import {
  apiTokenIamConfig,
  ApiTokenTestUser,
  bootApiTokenIamApp,
  signUpAndSignIn,
} from './helpers/api-token-e2e.helpers';
import { type IamTestDb, openIamTestDb } from './helpers/iam-test-db';

const TASKS = 'io.modelcontextprotocol/tasks';
const events: string[] = [];

/** Takes `ms` milliseconds; stops when the run is cancelled */
@Injectable()
class SlowReportTool extends AiTool {
  readonly description = 'Builds a report slowly.';
  readonly name = 'e2e_slow_report';
  readonly parameters = {
    properties: { ms: { type: 'number' }, tag: { type: 'string' } },
    required: ['ms', 'tag'],
    type: 'object',
  };
  readonly readOnly = true;
  readonly roles = [RoleEnum.S_USER];

  // oxlint-disable-next-line no-useless-constructor -- Nest reads the injected registry from this class's parameter types
  constructor(registry: AiToolRegistry) {
    super(registry);
  }

  async execute(args: Record<string, any>, context: { signal?: AbortSignal }) {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, Number(args.ms));
      context.signal?.addEventListener('abort', () => {
        clearTimeout(timer);
        events.push(`aborted:${args.tag}`);
        reject(new Error('aborted'));
      });
    });
    events.push(`finished:${args.tag}`);
    return { report: `report-${args.tag}` };
  }
}

@Module({ providers: [SlowReportTool] })
class TaskToolsModule {}

describe('MCP Tasks extension on the 2026-07-28 path (e2e)', () => {
  let app: NestExpressApplication;
  let baseUrl: string;
  let iamDb: IamTestDb;
  let previousConfig: any;
  let member: ApiTokenTestUser;
  let other: ApiTokenTestUser;
  let nextId = 1;

  /** One 2026-07-28 request as a client sends it; answers the JSON-RPC `result` or `error` */
  async function rpc(
    token: string,
    method: string,
    params: Record<string, unknown>,
    { tasks = true, name }: { name?: string; tasks?: boolean } = {},
  ): Promise<{ error?: { code: number; data?: any; message: string }; result?: any }> {
    const response = await fetch(`${baseUrl}/mcp`, {
      body: JSON.stringify({
        id: nextId++,
        jsonrpc: '2.0',
        method,
        params: {
          ...params,
          _meta: {
            'io.modelcontextprotocol/clientCapabilities': tasks ? { extensions: { [TASKS]: {} } } : {},
            'io.modelcontextprotocol/clientInfo': { name: 'e2e-tasks', version: '1.0.0' },
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          },
        },
      }),
      headers: {
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'mcp-method': method,
        ...(name ? { 'mcp-name': name } : {}),
        'mcp-protocol-version': '2026-07-28',
      },
      method: 'POST',
    });
    const text = await response.text();
    const json = response.headers.get('content-type')?.includes('text/event-stream')
      ? JSON.parse(
          text
            .split('\n')
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5).trim())
            .pop() ?? '{}',
        )
      : JSON.parse(text);
    return json;
  }

  const callReport = (token: string, ms: number, tag: string, tasks = true) =>
    rpc(token, 'tools/call', { arguments: { ms, tag }, name: 'e2e_slow_report' }, { name: 'e2e_slow_report', tasks });
  const getTask = (token: string, taskId: string, tasks = true) =>
    rpc(token, 'tasks/get', { taskId }, { name: taskId, tasks });
  const cancelTask = (token: string, taskId: string) => rpc(token, 'tasks/cancel', { taskId }, { name: taskId });

  /** Polls tasks/get until the task is no longer working */
  async function settle(token: string, taskId: string): Promise<any> {
    for (let attempt = 0; attempt < 100; attempt++) {
      const { result } = await getTask(token, taskId);
      if (result?.status !== 'working') {
        return result;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error('task did not settle');
  }

  beforeAll(async () => {
    previousConfig = ConfigService.configFastButReadOnly;
    const config = apiTokenIamConfig('mcp-tasks', {
      ai: { ...(envConfig as any).ai, mcp: { tasks: { afterMs: 300, pollIntervalMs: 50 } } },
    });
    app = await bootApiTokenIamApp(config, { imports: [TaskToolsModule] });
    const server = app.getHttpServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const helper = new TestHelper(app);
    iamDb = await openIamTestDb(config.mongoose.uri, { users: 'mongodb' });
    member = await signUpAndSignIn(helper, iamDb, 'mcp-tasks-member');
    other = await signUpAndSignIn(helper, iamDb, 'mcp-tasks-other');
  });

  afterAll(async () => {
    const server = app?.getHttpServer();
    if (server?.listening) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await app?.close();
    await iamDb?.close();
    CoreBetterAuthModule.reset();
    if (previousConfig) {
      ConfigService.setConfig(previousConfig, { reInit: true, warn: false });
    }
  });

  it('advertises the extension in server/discover', async () => {
    const { result } = await rpc(member.token, 'server/discover', {});
    expect(result?.capabilities?.extensions?.[TASKS]).toEqual({});
  });

  it('answers a quick call synchronously, also to a client that declared the extension', async () => {
    const { result } = await callReport(member.token, 10, 'quick');
    expect(result?.resultType ?? 'complete').toBe('complete');
    expect(result?.content?.[0]?.text).toContain('report-quick');
  });

  it('hands a slow call over as a task, and tasks/get returns what the call would have returned', async () => {
    const { result: created } = await callReport(member.token, 900, 'slow');
    expect(isCreateTaskResultV2(created)).toBe(true);
    expect(created).toMatchObject({ pollIntervalMs: 50, resultType: 'task', status: 'working', ttlMs: 3_600_000 });
    // An id that cannot be guessed: 192 random bits
    expect(created.taskId).toMatch(/^[\w-]{32}$/);

    // Durably created: the id resolves at once
    const { result: first } = await getTask(member.token, created.taskId);
    expect(isDetailedTaskV2(first)).toBe(true);
    expect(first).toMatchObject({ resultType: 'complete', status: 'working', taskId: created.taskId });

    const done = await settle(member.token, created.taskId);
    expect(isDetailedTaskV2(done)).toBe(true);
    expect(done.status).toBe('completed');
    expect(done.result?.content?.[0]?.text).toContain('report-slow');
    expect(events).toContain('finished:slow');
  });

  /**
   * @regression   12.19.0 — the extension forbids a task for a client that did not declare it on the request: such a
   *   client reads `resultType: "task"` as an invalid answer and loses the call; and the task methods answer it -32021.
   * @seen-failing Hand over without checking the request's capabilities in callAsTask() in
   *   src/core/modules/ai/services/core-ai-mcp-modern.service.ts — registered as mutation
   *   `mcp-task-for-undeclared-client` in tests/regression-mutations.json; and serve the task methods without the
   *   capability check in ownTask() — mutation `mcp-task-methods-ignore-capability`.
   */
  it('never hands a task to a client that did not declare the extension, and refuses it the task methods', async () => {
    const { result } = await callReport(member.token, 500, 'no-extension', false);
    expect(result?.resultType ?? 'complete').toBe('complete');
    expect(result?.content?.[0]?.text).toContain('report-no-extension');

    const { result: created } = await callReport(member.token, 600, 'for-capability-check');
    const refused = await getTask(member.token, created.taskId, false);
    expect(refused.error?.code).toBe(-32021);
    expect(refused.error?.data?.requiredCapabilities?.extensions?.[TASKS]).toEqual({});
    await settle(member.token, created.taskId);
  });

  /**
   * @regression   12.19.0 — a task id reaches a client in plain text and lives for an hour: every task request must check
   *   that the task belongs to the caller (the extension's auth binding), or a leaked id hands one user's tool result
   *   to another and lets them cancel it.
   * @seen-failing Skip the owner check in ownTask() in src/core/modules/ai/services/core-ai-mcp-modern.service.ts —
   *   registered as mutation `mcp-task-owner-unchecked` in tests/regression-mutations.json.
   */
  it("answers another user's task like an unknown one: no result, no cancellation", async () => {
    const { result: created } = await callReport(member.token, 700, 'private');
    expect(created?.resultType).toBe('task');

    const foreignGet = await getTask(other.token, created.taskId);
    expect(foreignGet.error?.code).toBe(-32602);
    expect(foreignGet.result).toBeUndefined();
    const unknown = await getTask(other.token, 'no-such-task-id-0000000000000000');
    expect(foreignGet.error?.message).toBe(unknown.error?.message);

    const foreignCancel = await cancelTask(other.token, created.taskId);
    expect(foreignCancel.error?.code).toBe(-32602);

    const done = await settle(member.token, created.taskId);
    expect(done.status).toBe('completed');
    expect(events).not.toContain('aborted:private');
  });

  /**
   * @regression   12.19.0 — tasks/cancel must reach the run: a tool that is never told keeps working (and spending) for a
   *   client that has left.
   * @seen-failing Do not abort the run in cancelTask() in src/core/modules/ai/services/core-ai-mcp-modern.service.ts —
   *   registered as mutation `mcp-task-cancel-ignored` in tests/regression-mutations.json; and hand the tool the
   *   request's signal instead of the task's in callTool() — mutation `mcp-task-tool-ignores-cancel`.
   */
  it('cancels a running task: the tool is told to stop and the task ends cancelled', async () => {
    const { result: created } = await callReport(member.token, 5_000, 'cancel-me');
    expect(created?.resultType).toBe('task');

    const ack = await cancelTask(member.token, created.taskId);
    expect(ack.error).toBeUndefined();
    expect(ack.result).toMatchObject({ resultType: 'complete' });

    const done = await settle(member.token, created.taskId);
    expect(isDetailedTaskV2(done)).toBe(true);
    expect(done.status).toBe('cancelled');
    expect(events).toContain('aborted:cancel-me');
    expect(events).not.toContain('finished:cancel-me');
  });

  it('acknowledges tasks/update for its own task and refuses an unknown one', async () => {
    const { result: created } = await callReport(member.token, 600, 'update');
    const ack = await rpc(
      member.token,
      'tasks/update',
      { inputResponses: {}, taskId: created.taskId },
      { name: created.taskId },
    );
    expect(ack.error, JSON.stringify(ack.error)).toBeUndefined();
    const foreign = await rpc(
      other.token,
      'tasks/update',
      { inputResponses: {}, taskId: created.taskId },
      { name: created.taskId },
    );
    expect(foreign.error?.code).toBe(-32602);
    await settle(member.token, created.taskId);
  });
});
