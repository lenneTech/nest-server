import { createSchema } from '../../common/persistence/mongo/mongoose-compat.js';
import type { QueuedSmtpMail } from '../../common/services/mail-outbox.registry.js';
import { MAIL_OUTBOX_COLLECTION } from './core-mail-outbox.constants.js';

/**
 * The mails of the outbox as a framework model: registered with `CorePersistenceModule.forFeature()` only when
 * `mailOutbox` is configured, it follows `database` like every other model — a collection on MongoDB, the table
 * `mail_outbox` on SQL.
 *
 * `mail` is the rendered mail (until it was delivered — then it is removed, it may carry a reset link); `to` and
 * `subject` stay for the overview. `lockedBy` / `lockedUntil` are the claim of the replica delivering it.
 */
export const MailOutboxEntrySchema = createSchema(
  {
    attempts: { default: 0, type: Number },
    lastAttemptAt: { type: Date },
    lastError: { type: String },
    lockedBy: { type: String },
    lockedUntil: { type: Date },
    mail: { type: Object },
    nextAttemptAt: { index: true, type: Date },
    queuedAt: { index: true, type: Date },
    sentAt: { index: true, type: Date },
    status: { index: true, type: String },
    subject: { type: String },
    to: { default: [], type: [String] },
  },
  { collection: MAIL_OUTBOX_COLLECTION, versionKey: false },
);

/** A stored mail */
export interface CoreMailOutboxEntry {
  attempts: number;
  id: string;
  lastAttemptAt?: Date;
  lastError?: string;
  lockedBy?: string;
  lockedUntil?: Date;
  mail?: QueuedSmtpMail | null;
  nextAttemptAt?: Date;
  queuedAt: Date;
  sentAt?: Date;
  status: 'failed' | 'pending' | 'sending' | 'sent';
  subject: string;
  to: string[];
}
