/**
 * MCP Tasks (12.19.0): `ai.mcp.tasks` resolution and the task store behind `tasks/get` — the parts the e2e suite
 * (`tests/ai-mcp-tasks.e2e-spec.ts`) cannot reach without Redis or a thousand tasks.
 */
import { describe, expect, it } from 'vitest';

import {
  clientDeclaresMcpTasks,
  MCP_TASKS_DEFAULTS,
  type McpTaskRecord,
  McpTaskStore,
  mcpTaskParamsSchema,
  newMcpTaskId,
  publicMcpTask,
  resolveMcpTasksOptions,
} from '../../src/core/modules/ai/helpers/ai-mcp-tasks.helper';

function record(overrides: Partial<McpTaskRecord> = {}): McpTaskRecord {
  const now = Date.now();
  return {
    createdAt: now,
    lastUpdatedAt: now,
    owner: 'user-1',
    pollIntervalMs: 2000,
    status: 'working',
    taskId: newMcpTaskId(),
    tenant: '',
    tool: 'slow',
    ttlMs: 60_000,
    ...overrides,
  };
}

/** A Redis that keeps values in a map and records the commands */
function fakeRedis() {
  const values = new Map<string, string>();
  const commands: string[] = [];
  return {
    client: {
      del: async (...keys: string[]) => keys.forEach((key) => values.delete(key)),
      get: async (key: string) => values.get(key) ?? null,
      set: async (key: string, value: string, mode: string, ttl: number) => {
        commands.push(`set ${key} ${mode} ${ttl > 0 ? 'positive' : ttl}`);
        values.set(key, value);
        return 'OK';
      },
    },
    commands,
    key: (...parts: string[]) => ['app', ...parts].join(':'),
    values,
  };
}

describe('ai.mcp.tasks — resolution', () => {
  it('is off unless configured, and on with defaults for true or an object', () => {
    for (const off of [undefined, null, false, 0, '', 'true', [], { enabled: false }]) {
      expect(resolveMcpTasksOptions(off), JSON.stringify(off)).toBeUndefined();
    }
    expect(resolveMcpTasksOptions(true)).toEqual(MCP_TASKS_DEFAULTS);
    expect(resolveMcpTasksOptions({})).toEqual(MCP_TASKS_DEFAULTS);
    expect(resolveMcpTasksOptions({ afterMs: 500, pollIntervalMs: '250', ttlMs: 9000 })).toEqual({
      afterMs: 500,
      pollIntervalMs: 250,
      ttlMs: 9000,
    });
  });

  /**
   * @regression   12.19.0 — `afterMs: 0` would hand every call over at once, `ttlMs: 0` delete a task the moment it is
   *   created, `pollIntervalMs: 0` invite polling in a loop: a number that is not positive takes its default.
   * @seen-failing Accept any finite number in resolveMcpTasksOptions() in
   *   src/core/modules/ai/helpers/ai-mcp-tasks.helper.ts — registered as mutation `mcp-tasks-options-accept-zero` in
   *   tests/regression-mutations.json.
   */
  it('takes the default for a number that is not positive or not a number', () => {
    for (const invalid of [0, -1, Number.NaN, 'soon', '', null]) {
      expect(resolveMcpTasksOptions({ afterMs: invalid, pollIntervalMs: invalid, ttlMs: invalid })).toEqual(
        MCP_TASKS_DEFAULTS,
      );
    }
  });
});

describe('MCP task helpers', () => {
  it('reads the extension from the client capabilities of the request envelope only', () => {
    const envelope = (extensions: unknown) => ({ 'io.modelcontextprotocol/clientCapabilities': { extensions } });
    expect(clientDeclaresMcpTasks(envelope({ 'io.modelcontextprotocol/tasks': {} }))).toBe(true);
    expect(clientDeclaresMcpTasks(envelope({ 'io.modelcontextprotocol/tasks': true }))).toBe(false);
    expect(clientDeclaresMcpTasks(envelope({}))).toBe(false);
    expect(clientDeclaresMcpTasks(undefined)).toBe(false);
  });

  it('accepts only task ids of the form this server issues', () => {
    const validate = (taskId: unknown) => mcpTaskParamsSchema()['~standard'].validate({ taskId });
    expect(validate(newMcpTaskId())).toHaveProperty('value');
    for (const invalid of ['', 'x:cancel', 'a b', '../task', 'x'.repeat(129), 42, undefined]) {
      expect(validate(invalid), String(invalid)).toHaveProperty('issues');
    }
  });

  it('builds task ids that cannot be guessed, and a wire task without the owner', () => {
    const ids = new Set(Array.from({ length: 200 }, () => newMcpTaskId()));
    expect(ids.size).toBe(200);
    for (const id of ids) {
      expect(id).toMatch(/^[\w-]{32}$/);
    }
    const wire = publicMcpTask(record({ owner: 'secret-user', result: { content: [] }, status: 'completed' }));
    expect(wire).toMatchObject({ result: { content: [] }, status: 'completed' });
    expect(JSON.stringify(wire)).not.toContain('secret-user');
    expect(wire).not.toHaveProperty('tenant');
    expect(wire).not.toHaveProperty('tool');
  });
});

describe('McpTaskStore', () => {
  it('forgets a task after its time to live', async () => {
    const store = new McpTaskStore();
    const expired = record({ createdAt: Date.now() - 61_000 });
    expect(await store.create(expired)).toBe(true);
    expect(await store.get(expired.taskId)).toBeUndefined();
  });

  /**
   * @regression   12.19.0 — the process store is bounded; making room must never drop a task that is still running,
   *   or its client polls for a result that can no longer arrive.
   * @seen-failing Evict any task in McpTaskStore.evictLocal() in src/core/modules/ai/helpers/ai-mcp-tasks.helper.ts —
   *   registered as mutation `mcp-task-store-evicts-running` in tests/regression-mutations.json.
   */
  it('stays bounded without ever dropping a running task', async () => {
    const store = new McpTaskStore({ maxLocalTasks: 3 });
    const running = record({ lastUpdatedAt: Date.now() - 10_000 });
    const finished = record({ status: 'completed' });
    expect(await store.create(running)).toBe(true);
    expect(await store.create(finished)).toBe(true);
    expect(await store.create(record())).toBe(true);
    // Full: the finished task makes room, the running ones stay
    expect(await store.create(record())).toBe(true);
    expect(await store.get(finished.taskId)).toBeUndefined();
    expect(await store.get(running.taskId)).toBeDefined();
    // Full of running tasks: no new task, the call stays synchronous
    expect(await store.create(record())).toBe(false);
    expect(await store.get(running.taskId)).toBeDefined();
  });

  it('keeps tasks in Redis with their remaining lifetime, and a cancellation under its own key', async () => {
    const redis = fakeRedis();
    const store = new McpTaskStore({ redis: () => redis });
    const task = record();
    expect(await store.create(task)).toBe(true);
    expect(redis.commands).toEqual([`set app:task:${task.taskId} PX positive`]);

    // Another replica asks to cancel: a flag next to the record, never a rewrite of it
    const other = new McpTaskStore({ redis: () => redis });
    await other.requestCancel(task);
    expect(redis.values.has(`app:task:${task.taskId}:cancel`)).toBe(true);
    expect(await store.cancelRequested(task.taskId)).toBe(true);

    // The running replica writes the result; the flag did not touch it
    await store.update(task.taskId, { result: { content: [{ text: 'done', type: 'text' }] }, status: 'completed' });
    expect(await other.get(task.taskId)).toMatchObject({ status: 'completed' });
  });

  it('falls back to this process when Redis fails', async () => {
    const errors: string[] = [];
    const store = new McpTaskStore({
      onRedisError: (error) => errors.push(error.message),
      redis: () => ({
        client: {
          del: async () => undefined,
          get: async () => {
            throw new Error('down');
          },
          set: async () => {
            throw new Error('down');
          },
        },
        key: (...parts: string[]) => parts.join(':'),
      }),
    });
    const task = record();
    expect(await store.create(task)).toBe(true);
    expect(await store.get(task.taskId)).toMatchObject({ taskId: task.taskId });
    expect(errors.length).toBeGreaterThan(0);
  });
});
