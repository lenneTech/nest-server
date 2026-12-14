import { randomBytes } from 'node:crypto';

/** The MCP Tasks extension (SEP-2663, `io.modelcontextprotocol/tasks`, 2026-07-28 revision). */
export const MCP_TASKS_EXTENSION_ID = 'io.modelcontextprotocol/tasks';

/** Status of an MCP task, as the extension defines it. `input_required` is never used here (see the README). */
export type McpTaskStatus = 'cancelled' | 'completed' | 'failed' | 'input_required' | 'working';

/** What the framework keeps of one task. Never sent as it is: {@link publicMcpTask} builds the wire shape. */
export interface McpTaskRecord {
  createdAt: number;
  /** The JSON-RPC error of a `failed` task: code and message only */
  error?: { code: number; message: string };
  lastUpdatedAt: number;
  /** Id of the user whose request created the task — the only user who may read or cancel it */
  owner: string;
  pollIntervalMs: number;
  /** The `CallToolResult` of a `completed` task, as the synchronous call would have returned it */
  result?: Record<string, unknown>;
  status: McpTaskStatus;
  statusMessage?: string;
  taskId: string;
  /** Tenant of the creating request (`''` for none) — a request in another tenant does not see the task */
  tenant: string;
  /** Name of the tool the task runs */
  tool: string;
  ttlMs: number;
}

/** `ai.mcp.tasks` resolved (12.19.0). */
export interface McpTasksOptions {
  /** How long a `tools/call` may take before it is handed over as a task, in ms */
  afterMs: number;
  /** Polling interval suggested to the client, in ms */
  pollIntervalMs: number;
  /** How long a task is kept after its creation, in ms */
  ttlMs: number;
}

/** Defaults of `ai.mcp.tasks` */
export const MCP_TASKS_DEFAULTS: Readonly<McpTasksOptions> = Object.freeze({
  afterMs: 10_000,
  pollIntervalMs: 2_000,
  ttlMs: 60 * 60 * 1000,
});

/**
 * Resolves `ai.mcp.tasks` (12.19.0) — Boolean shorthand plus "presence implies enabled": absent, `false` or
 * `{ enabled: false }` → off (`undefined`); `true` or an object → on with {@link MCP_TASKS_DEFAULTS} for whatever is not
 * set. A number that is not a positive finite value (or `NaN`, a word) takes its default — never 0, which would hand
 * every call over at once (`afterMs`), delete a task the moment it is created (`ttlMs`) or invite polling in a loop.
 */
export function resolveMcpTasksOptions(value: unknown): McpTasksOptions | undefined {
  if (value === true) {
    return { ...MCP_TASKS_DEFAULTS };
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const config = value as Record<string, unknown>;
  if (config.enabled === false) {
    return undefined;
  }
  const positive = (raw: unknown, fallback: number): number => {
    const parsed = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
    return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : fallback;
  };
  return {
    afterMs: positive(config.afterMs, MCP_TASKS_DEFAULTS.afterMs),
    pollIntervalMs: positive(config.pollIntervalMs, MCP_TASKS_DEFAULTS.pollIntervalMs),
    ttlMs: positive(config.ttlMs, MCP_TASKS_DEFAULTS.ttlMs),
  };
}

/** A task id that cannot be guessed or enumerated: 192 random bits, base64url (the spec's security considerations). */
export function newMcpTaskId(): string {
  return randomBytes(24).toString('base64url');
}

/** Whether a request's envelope declares the tasks extension in its client capabilities. */
export function clientDeclaresMcpTasks(envelope: unknown): boolean {
  const capabilities = (envelope as Record<string, unknown> | undefined)?.[
    'io.modelcontextprotocol/clientCapabilities'
  ];
  const extensions = (capabilities as { extensions?: unknown } | undefined)?.extensions;
  const declared = (extensions as Record<string, unknown> | undefined)?.[MCP_TASKS_EXTENSION_ID];
  return !!declared && typeof declared === 'object' && !Array.isArray(declared);
}

/** The wire `Task` of a record — with `result` for `completed` and `error` for `failed`, as `tasks/get` answers it. */
export function publicMcpTask(record: McpTaskRecord): Record<string, unknown> {
  return {
    createdAt: new Date(record.createdAt).toISOString(),
    lastUpdatedAt: new Date(record.lastUpdatedAt).toISOString(),
    pollIntervalMs: record.pollIntervalMs,
    status: record.status,
    ...(record.statusMessage ? { statusMessage: record.statusMessage } : {}),
    taskId: record.taskId,
    ttlMs: record.ttlMs,
    ...(record.status === 'completed' ? { result: record.result ?? {} } : {}),
    ...(record.status === 'failed' ? { error: record.error ?? { code: -32603, message: 'Internal error' } } : {}),
  };
}

/** Whether a record has passed its time to live. */
export function isMcpTaskExpired(record: McpTaskRecord, now = Date.now()): boolean {
  return now >= record.createdAt + record.ttlMs;
}

/** The Redis access {@link McpTaskStore} needs, structurally (ioredis is an optional peer). */
export interface McpTaskRedis {
  del(...keys: string[]): Promise<unknown>;
  get(key: string): Promise<null | string>;
  set(key: string, value: string, mode: 'PX', ttl: number): Promise<unknown>;
}

/**
 * Where MCP tasks live (12.19.0): in Redis when it is configured and up (the `CoreRedisService` client that
 * `CoreAiMcpModernService.tasks()` hands in), so every replica answers `tasks/get`; else in this process, at most
 * `maxLocalTasks` (1,000) at once. Only the process that runs a task writes its record; a cancellation from another
 * replica sets a flag under a key of its own, so it can never overwrite a result written meanwhile.
 */
export class McpTaskStore {
  /** Tasks kept in this process when Redis is not used */
  protected readonly local = new Map<string, McpTaskRecord>();
  /** Cancellation flags kept in this process when Redis is not used */
  protected readonly localCancels = new Set<string>();

  constructor(
    protected readonly options: {
      /** The Redis client and key builder, or `undefined` when Redis is not configured or not up */
      redis?: () => undefined | { client: McpTaskRedis; key: (...parts: string[]) => string };
      /** Called when a Redis operation failed and the process store was used instead */
      onRedisError?: (error: Error) => void;
      maxLocalTasks?: number;
    } = {},
  ) {}

  /** Stores a new task; `false` when this process holds the maximum of unfinished tasks already. */
  async create(record: McpTaskRecord): Promise<boolean> {
    if (await this.writeRedis(record)) {
      return true;
    }
    this.evictLocal();
    if (this.local.size >= (this.options.maxLocalTasks ?? 1000)) {
      return false;
    }
    this.local.set(record.taskId, { ...record });
    return true;
  }

  /** The task, or `undefined` when it is unknown or expired. */
  async get(taskId: string): Promise<McpTaskRecord | undefined> {
    const redis = this.redis();
    if (redis) {
      try {
        const raw = await redis.client.get(redis.key('task', taskId));
        if (raw !== null) {
          const record = JSON.parse(raw) as McpTaskRecord;
          return record && typeof record === 'object' && !isMcpTaskExpired(record) ? record : undefined;
        }
      } catch (error) {
        this.options.onRedisError?.(error as Error);
      }
    }
    const record = this.local.get(taskId);
    if (record && isMcpTaskExpired(record)) {
      this.local.delete(taskId);
      this.localCancels.delete(taskId);
      return undefined;
    }
    return record ? { ...record } : undefined;
  }

  /** Writes the new state of a task this process runs; `undefined` when it expired meanwhile. */
  async update(taskId: string, patch: Partial<McpTaskRecord>): Promise<McpTaskRecord | undefined> {
    const current = await this.get(taskId);
    if (!current) {
      return undefined;
    }
    const next: McpTaskRecord = { ...current, ...patch, lastUpdatedAt: Date.now(), taskId };
    if (this.local.has(taskId)) {
      this.local.set(taskId, next);
      return next;
    }
    return (await this.writeRedis(next)) ? next : undefined;
  }

  /** Records that the client asked to cancel the task. */
  async requestCancel(record: McpTaskRecord): Promise<void> {
    const redis = this.redis();
    const remaining = record.createdAt + record.ttlMs - Date.now();
    if (redis && !this.local.has(record.taskId) && remaining > 0) {
      try {
        await redis.client.set(redis.key('task', record.taskId, 'cancel'), '1', 'PX', remaining);
        return;
      } catch (error) {
        this.options.onRedisError?.(error as Error);
      }
    }
    this.localCancels.add(record.taskId);
  }

  /** Whether the client asked to cancel the task. */
  async cancelRequested(taskId: string): Promise<boolean> {
    if (this.localCancels.has(taskId)) {
      return true;
    }
    const redis = this.redis();
    if (!redis || this.local.has(taskId)) {
      return false;
    }
    try {
      return (await redis.client.get(redis.key('task', taskId, 'cancel'))) !== null;
    } catch (error) {
      this.options.onRedisError?.(error as Error);
      return false;
    }
  }

  protected redis() {
    try {
      return this.options.redis?.();
    } catch {
      return undefined;
    }
  }

  /** Writes a record to Redis with its remaining lifetime; `false` when Redis is not used or failed. */
  protected async writeRedis(record: McpTaskRecord): Promise<boolean> {
    const redis = this.redis();
    if (!redis) {
      return false;
    }
    const remaining = record.createdAt + record.ttlMs - Date.now();
    if (remaining <= 0) {
      return false;
    }
    try {
      await redis.client.set(redis.key('task', record.taskId), JSON.stringify(record), 'PX', remaining);
      return true;
    } catch (error) {
      this.options.onRedisError?.(error as Error);
      return false;
    }
  }

  /** Drops expired tasks; when still full, the oldest finished ones. Unfinished tasks are never dropped. */
  protected evictLocal(): void {
    const now = Date.now();
    for (const [taskId, record] of this.local) {
      if (isMcpTaskExpired(record, now)) {
        this.local.delete(taskId);
        this.localCancels.delete(taskId);
      }
    }
    const max = this.options.maxLocalTasks ?? 1000;
    if (this.local.size < max) {
      return;
    }
    const finished = [...this.local.values()]
      .filter((record) => record.status !== 'working' && record.status !== 'input_required')
      .sort((a, b) => a.lastUpdatedAt - b.lastUpdatedAt);
    for (const record of finished) {
      if (this.local.size < max) {
        break;
      }
      this.local.delete(record.taskId);
      this.localCancels.delete(record.taskId);
    }
  }
}

/**
 * The params schema of `tasks/get`, `tasks/update` and `tasks/cancel` as a Standard Schema — what the SDK's
 * `setRequestHandler()` takes for a method outside the core specification. A refusal answers -32602. The SDK lifts the
 * `inputResponses` of `tasks/update` (multi round-trip material) onto `ctx.mcpReq` before the params reach it.
 */
export function mcpTaskParamsSchema() {
  return {
    '~standard': {
      validate: (value: unknown) => {
        const params = value as Record<string, unknown> | undefined;
        // The ids this server issues are base64url: anything else is no task here, and cannot reach another key
        if (!params || typeof params.taskId !== 'string' || !/^[\w-]{1,128}$/.test(params.taskId)) {
          return { issues: [{ message: 'taskId must be a task id this server issued' }] };
        }
        return { value: params as { taskId: string } };
      },
      vendor: 'lenne.tech-nest-server',
      version: 1 as const,
    },
  };
}
