/**
 * Constants of the mail outbox (`mailOutbox` config, DEV-4433). Import-free leaf.
 */

/** The framework model of the stored mails */
export const MAIL_OUTBOX_MODEL = 'CoreMailOutboxEntry';

/** Its collection on MongoDB; a SQL source keeps it as the table `mail_outbox` */
export const MAIL_OUTBOX_COLLECTION = 'mailOutbox';

/** The states of a stored mail */
export const MAIL_OUTBOX_STATUS = {
  /** Gave up after `maxAttempts`; stays visible until the retention removes it */
  failed: 'failed',
  /** Waiting for its (next) attempt at `nextAttemptAt` */
  pending: 'pending',
  /** Claimed by one replica until `lockedUntil` */
  sending: 'sending',
  /** Delivered; its content was removed */
  sent: 'sent',
} as const;

/** Defaults of `mailOutbox` */
export const MAIL_OUTBOX_DEFAULTS = {
  failedDays: 30,
  lockSeconds: 900,
  maxAttempts: 10,
  maxRetryDelaySeconds: 3600,
  path: 'mail-outbox',
  pollIntervalSeconds: 10,
  /** How often the retention purge runs (one replica per run) */
  purgeIntervalMs: 60 * 60_000,
  retryDelaySeconds: 30,
  sentDays: 7,
};

/** Mails claimed per delivery run, and entries removed per purge statement */
export const MAIL_OUTBOX_BATCH = 50;
export const MAIL_OUTBOX_PURGE_BATCH = 1000;

/** Longest error message stored with a failed attempt */
export const MAIL_OUTBOX_ERROR_LENGTH = 500;
