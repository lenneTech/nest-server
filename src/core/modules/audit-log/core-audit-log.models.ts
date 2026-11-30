import { createSchema } from '../../common/persistence/mongo/mongoose-compat.js';
import { AUDIT_LOG_COLLECTION } from './core-audit-log.constants.js';

/**
 * The entries of the audit log as a framework model: registered with `CorePersistenceModule.forFeature()` only when
 * `auditLog` is configured, it follows `database` like every other model — a collection on MongoDB, the table
 * `audit_log_entries` on SQL.
 *
 * An entry says who (`userId`) did what (`action`) to which record (`model`, `recordId`) when (`at`), and which fields
 * the write set or changed — by NAME. There is deliberately no field for a value: nothing a value carries can reach
 * the log.
 */
export const AuditLogEntrySchema = createSchema(
  {
    action: { index: true, type: String },
    at: { index: true, type: Date },
    fields: { default: [], type: [String] },
    model: { index: true, type: String },
    recordId: { index: true, type: String },
    userId: { index: true, type: String },
  },
  { collection: AUDIT_LOG_COLLECTION, versionKey: false },
);

/** A stored entry */
export interface CoreAuditLogEntry {
  action: string;
  at: Date;
  fields: string[];
  id: string;
  model: string;
  recordId: string;
  userId?: string;
}
