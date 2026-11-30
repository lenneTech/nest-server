import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';

import type { IAuditLog } from '../../common/interfaces/server-options.interface.js';
import {
  type AuditAction,
  type AuditLogListener,
  type AuditWrite,
  getAuditLogListener,
  setAuditLogListener,
} from '../../common/persistence/audit-log.registry.js';
import type { DataStore, Where } from '../../common/persistence/data-store.interface.js';
import { InjectStore } from '../../common/persistence/inject-store.decorator.js';
import { resolveAuditActorId } from '../../common/persistence/policies/audit.policy.js';
import { ConfigService } from '../../common/services/config.service.js';
import { CoreRedisService } from '../../common/services/core-redis.service.js';
import { frameworkJobLeaseStore, LeasedInterval } from '../../common/services/leased-interval.js';
import { isAuditedModelClass } from './audited.decorator.js';
import {
  AUDIT_LOG_DEFAULTS,
  AUDIT_LOG_MODEL,
  AUDIT_LOG_PAGE,
  AUDIT_LOG_PURGE_BATCH,
} from './core-audit-log.constants.js';
import type { CoreAuditLogEntry } from './core-audit-log.models.js';

/** A filter of {@link CoreAuditLogService.find} */
export interface AuditLogQuery {
  action?: string;
  /** Entries at or after this time */
  from?: Date;
  /** Page size, at most 500 @default 50 */
  limit?: number;
  model?: string;
  /** Entries skipped (paging) */
  offset?: number;
  recordId?: string;
  /** Entries before this time */
  to?: Date;
  userId?: string;
}

/** An entry of a project's own (`record()`) or of an import (`importEntries()`) */
export interface AuditLogEntryInput {
  action: AuditAction;
  /** When it happened — for `importEntries()`; `record()` uses the current time @default now */
  at?: Date | number | string;
  /** Names of the fields the action touched @default [] */
  fields?: string[];
  model: string;
  recordId: string;
  /** Who acted; `record()` takes the current user when not given */
  userId?: string;
}

/** A non-empty trimmed string, or `undefined` */
function text(value: unknown): string | undefined {
  if (
    typeof value === 'number' ||
    (typeof value === 'object' && value && typeof (value as any).toHexString === 'function')
  ) {
    return String(typeof value === 'number' ? value : (value as any).toHexString());
  }
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/**
 * The audit log (`auditLog` config, DEV-4432): who created, changed, deleted or restored which record, and which
 * fields a change touched — names only, never values.
 *
 * Registered by `CoreModule` when `auditLog` is configured. It registers itself as the listener `CrudService` reports
 * its writes to (`audit-log.registry.ts`), so without the configuration nothing is reported and nothing is stored.
 * Logged are the models whose class carries `@Audited()` and those named in `auditLog.models`.
 *
 * Extend it and register the subclass with `CoreModule.forRoot(env, { auditLog: { service } })` — e.g. override
 * `isAudited()` to decide per model at runtime.
 */
@Injectable()
export class CoreAuditLogService implements AuditLogListener, OnApplicationBootstrap, OnModuleDestroy, OnModuleInit {
  protected readonly logger = new Logger(CoreAuditLogService.name);
  /** Model names from `auditLog.models` */
  protected readonly auditedNames: ReadonlySet<string>;
  protected purge?: LeasedInterval;
  /** How often the retention purge runs; a subclass may change it */
  protected purgeIntervalMs = AUDIT_LOG_DEFAULTS.purgeIntervalMs;

  constructor(
    @InjectStore(AUDIT_LOG_MODEL) protected readonly store: DataStore<CoreAuditLogEntry>,
    @Optional() protected readonly redisService?: CoreRedisService,
  ) {
    const models = this.config.models;
    this.auditedNames = new Set(
      (Array.isArray(models) ? models : []).filter((name): name is string => typeof name === 'string' && !!name.trim()),
    );
  }

  /** The `auditLog` configuration (an object; `true` reads as `{}`) */
  protected get config(): IAuditLog {
    const value = ConfigService.configFastButReadOnly?.auditLog;
    return value && typeof value === 'object' ? value : {};
  }

  onModuleInit(): void {
    // In module init, not at bootstrap: a write another module's bootstrap makes (a seed, the initial admin) is logged
    setAuditLogListener(this);
  }

  onApplicationBootstrap(): void {
    const days = this.retentionDays();
    this.logger.log(
      `Audit log for ${this.auditedNames.size ? [...this.auditedNames].join(', ') : 'no configured model'} and every ` +
        `model with @Audited(); entries kept ${days === false ? 'for good' : `${days} days`}`,
    );
    if (days !== false) {
      this.purge = new LeasedInterval({
        intervalMs: this.purgeIntervalMs,
        lease: () => frameworkJobLeaseStore(this.redisService, 'audit-log'),
        name: 'AuditLogPurge',
        run: () => this.purgeExpired(),
      });
      this.purge.start();
    }
  }

  async onModuleDestroy(): Promise<void> {
    if (getAuditLogListener() === this) {
      setAuditLogListener(undefined);
    }
    await this.purge?.stop();
  }

  // ===================================================================================================================
  // Writing
  // ===================================================================================================================

  /** Whether writes of the model are logged: named in `auditLog.models`, or its class carries `@Audited()` */
  isAudited(model: string, modelClass?: Function): boolean {
    return this.auditedNames.has(model) || isAuditedModelClass(modelClass);
  }

  /** Store one write reported by `CrudService` */
  async recordWrite(write: AuditWrite): Promise<void> {
    await this.store.insert(this.toEntry({ ...write, at: new Date() }, false));
  }

  /**
   * Log an action of a project's own — a restore, an export, a status change made past `CrudService`. The user is
   * the current one unless given; the time is now.
   *
   * @example
   * ```typescript
   * await this.auditLogService?.record({ action: 'restore', model: 'Institution', recordId: id });
   * ```
   */
  async record(entry: Omit<AuditLogEntryInput, 'at'>): Promise<CoreAuditLogEntry> {
    return (await this.store.insert(
      this.toEntry({ ...entry, at: new Date(), userId: entry.userId ?? resolveAuditActorId() }, false),
    )) as CoreAuditLogEntry;
  }

  /**
   * Import existing entries (a migration from another system): each keeps its `at`. Only the entry fields are taken —
   * anything else an entry carries (old or new values) is dropped. An entry without action, model, record id or a
   * valid time is refused with the index it had. Answers how many entries were imported.
   */
  async importEntries(entries: readonly AuditLogEntryInput[]): Promise<number> {
    const prepared = entries.map((entry, index) => {
      try {
        return this.toEntry(entry, true);
      } catch (error) {
        throw new Error(`Audit log import, entry ${index}: ${(error as Error).message}`, { cause: error });
      }
    });
    for (const entry of prepared) {
      await this.store.insert(entry);
    }
    return prepared.length;
  }

  /** An entry as stored — the five fields and the time, nothing else */
  protected toEntry(entry: AuditLogEntryInput, requireTime: boolean): Omit<CoreAuditLogEntry, 'id'> {
    const action = text(entry?.action);
    const model = text(entry?.model);
    const recordId = text(entry?.recordId);
    if (!action || !model || !recordId) {
      throw new Error('action, model and recordId are required');
    }
    const at = entry.at instanceof Date ? entry.at : entry.at === undefined ? undefined : new Date(entry.at);
    if ((requireTime && at === undefined) || (at !== undefined && Number.isNaN(at.getTime()))) {
      throw new Error(`invalid time ${JSON.stringify(entry.at)}`);
    }
    const fields = Array.isArray(entry.fields)
      ? [...new Set(entry.fields.map(text).filter((name): name is string => !!name))].sort()
      : [];
    const userId = text(entry.userId);
    return { action, at: at ?? new Date(), fields, model, recordId, ...(userId ? { userId } : {}) };
  }

  // ===================================================================================================================
  // Reading
  // ===================================================================================================================

  /** Entries matching the filter, newest first, and how many there are in all */
  async find(query: AuditLogQuery = {}): Promise<{ items: CoreAuditLogEntry[]; total: number }> {
    const where: Where<CoreAuditLogEntry> = {};
    for (const field of ['action', 'model', 'recordId', 'userId'] as const) {
      const value = text(query[field]);
      if (value) {
        where[field] = value;
      }
    }
    if (query.from || query.to) {
      where.at = {
        ...(query.from ? { $gte: query.from } : {}),
        ...(query.to ? { $lt: query.to } : {}),
      };
    }
    const limit = Math.min(
      AUDIT_LOG_PAGE.max,
      Number.isInteger(query.limit) && query.limit! > 0 ? query.limit! : AUDIT_LOG_PAGE.default,
    );
    const offset = Number.isInteger(query.offset) && query.offset! > 0 ? query.offset! : 0;
    const [items, total] = await Promise.all([
      this.store.find(where, { limit, skip: offset, sort: { at: -1 } }),
      this.store.count(where),
    ]);
    return { items: items as CoreAuditLogEntry[], total };
  }

  // ===================================================================================================================
  // Retention
  // ===================================================================================================================

  /** `auditLog.retentionDays`: `false` keeps entries for good, an invalid value → the default, never "for good" */
  retentionDays(): false | number {
    const value = this.config.retentionDays;
    if (value === false) {
      return false;
    }
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : AUDIT_LOG_DEFAULTS.retentionDays;
  }

  /**
   * Remove the entries older than `before` (default: `retentionDays` ago), `AUDIT_LOG_PURGE_BATCH` at a time by id.
   * Runs every hour on one replica; answers how many entries were removed.
   */
  async purgeExpired(before?: Date): Promise<number> {
    const days = this.retentionDays();
    if (!before && days === false) {
      return 0;
    }
    const limit = before ?? new Date(Date.now() - (days as number) * 86_400_000);
    let removed = 0;
    for (;;) {
      const batch = await this.store.find({ at: { $lt: limit } }, { limit: AUDIT_LOG_PURGE_BATCH, select: ['id'] });
      if (!batch.length) {
        break;
      }
      removed += await this.store.deleteMany({ at: { $lt: limit }, id: { $in: batch.map((entry) => entry.id) } });
      if (batch.length < AUDIT_LOG_PURGE_BATCH) {
        break;
      }
    }
    if (removed) {
      this.logger.log(
        `Audit log: ${removed} entr${removed === 1 ? 'y' : 'ies'} older than ${limit.toISOString()} removed`,
      );
    }
    return removed;
  }
}
