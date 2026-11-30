/**
 * Constants of the audit log (`auditLog` config, DEV-4432). Import-free leaf.
 */

/** The framework model of the entries */
export const AUDIT_LOG_MODEL = 'CoreAuditLogEntry';

/** Its collection on MongoDB; a SQL source keeps it as the table `audit_log_entries` */
export const AUDIT_LOG_COLLECTION = 'auditLogEntries';

/** Metadata key of `@Audited()` on a model class */
export const AUDITED_METADATA = 'lt:audit-log:audited';

/** Defaults of `auditLog` */
export const AUDIT_LOG_DEFAULTS = {
  /** Route prefix of the read endpoint */
  path: 'audit-log',
  /** How often expired entries are removed (one replica per run) */
  purgeIntervalMs: 60 * 60_000,
  /** Days an entry is kept */
  retentionDays: 365,
};

/** Entries removed per statement by the purge — one `DELETE … WHERE at < ?` would lock every row it passes */
export const AUDIT_LOG_PURGE_BATCH = 1000;

/** Page size of the read endpoint: default and upper bound */
export const AUDIT_LOG_PAGE = { default: 50, max: 500 };
