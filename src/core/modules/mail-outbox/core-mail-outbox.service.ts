import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';

import { describeSendError, maskEmail } from '../../common/helpers/logging.helper.js';
import type { IMailOutbox } from '../../common/interfaces/server-options.interface.js';
import type { DataStore, Where } from '../../common/persistence/data-store.interface.js';
import { InjectStore } from '../../common/persistence/inject-store.decorator.js';
import { ConfigService } from '../../common/services/config.service.js';
import { CoreRedisService } from '../../common/services/core-redis.service.js';
import { EmailService } from '../../common/services/email.service.js';
import { frameworkJobLeaseStore, LeasedInterval } from '../../common/services/leased-interval.js';
import {
  getMailOutbox,
  type MailOutbox,
  type QueuedMailReceipt,
  type QueuedSmtpMail,
  setMailOutbox,
} from '../../common/services/mail-outbox.registry.js';
import {
  MAIL_OUTBOX_BATCH,
  MAIL_OUTBOX_DEFAULTS,
  MAIL_OUTBOX_ERROR_LENGTH,
  MAIL_OUTBOX_MODEL,
  MAIL_OUTBOX_PURGE_BATCH,
  MAIL_OUTBOX_STATUS,
} from './core-mail-outbox.constants.js';
import type { CoreMailOutboxEntry } from './core-mail-outbox.models.js';

/** The numbers of `mailOutbox`, each an invalid value replaced by its default */
export interface ResolvedMailOutboxSettings {
  failedDays: false | number;
  lockSeconds: number;
  maxAttempts: number;
  maxRetryDelaySeconds: number;
  pollIntervalSeconds: number;
  retryDelaySeconds: number;
  sentDays: false | number;
}

function positiveOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

function daysOr(value: unknown, fallback: number): false | number {
  return value === false ? false : positiveOr(value, fallback);
}

/** `mailOutbox` with every default applied. An invalid number falls back to its default, never to "for good" */
export function resolveMailOutboxSettings(config: IMailOutbox = {}): ResolvedMailOutboxSettings {
  return {
    failedDays: daysOr(config.retention?.failedDays, MAIL_OUTBOX_DEFAULTS.failedDays),
    lockSeconds: positiveOr(config.lockSeconds, MAIL_OUTBOX_DEFAULTS.lockSeconds),
    maxAttempts: Math.floor(positiveOr(config.maxAttempts, MAIL_OUTBOX_DEFAULTS.maxAttempts)) || 1,
    maxRetryDelaySeconds: positiveOr(config.maxRetryDelaySeconds, MAIL_OUTBOX_DEFAULTS.maxRetryDelaySeconds),
    pollIntervalSeconds: positiveOr(config.pollIntervalSeconds, MAIL_OUTBOX_DEFAULTS.pollIntervalSeconds),
    retryDelaySeconds: positiveOr(config.retryDelaySeconds, MAIL_OUTBOX_DEFAULTS.retryDelaySeconds),
    sentDays: daysOr(config.retention?.sentDays, MAIL_OUTBOX_DEFAULTS.sentDays),
  };
}

/** A filter of {@link CoreMailOutboxService.list} */
export interface MailOutboxQuery {
  /** Page size, at most 500 @default 50 */
  limit?: number;
  offset?: number;
  status?: CoreMailOutboxEntry['status'];
}

/** An entry as the overview shows it: everything but the mail's content */
export type MailOutboxOverview = Omit<CoreMailOutboxEntry, 'mail'>;

/**
 * The mail outbox (`mailOutbox` config, DEV-4433): every mail of `EmailService` — the framework's auth mails included
 * — is stored first and delivered from the store.
 *
 * - **Delivery:** a new mail is delivered at once; every replica also looks for due mails every `pollIntervalSeconds`.
 *   A mail is CLAIMED with one atomic statement (`updateOne`, MongoDB's `findOneAndUpdate`, SQL's
 *   `UPDATE … RETURNING`) before it is sent, so with several replicas exactly one delivers it. A claim held longer than
 *   `lockSeconds` (a replica died mid-send) is taken over. Every attempt uses the same Message-ID.
 * - **Retries:** a failed attempt is retried after `retryDelaySeconds`, doubled per attempt up to
 *   `maxRetryDelaySeconds`; after `maxAttempts` the mail is `failed`, logged as an error and listed for admins
 *   (`GET /mail-outbox?status=failed`, `POST /mail-outbox/:id/retry`).
 * - **Retention:** a delivered mail loses its content at once (it may carry a reset link) and its metadata after
 *   `retention.sentDays`; a failed one stays `retention.failedDays`. The purge runs hourly on one replica.
 *
 * At least once, not exactly once: a replica that dies after the server accepted the mail and before it recorded the
 * delivery leaves a claim another replica takes over and sends again — with the same Message-ID.
 *
 * Extend it and register the subclass with `CoreModule.forRoot(env, { mailOutbox: { service } })` — e.g. override
 * `retryDelayMs()` for another backoff.
 */
@Injectable()
export class CoreMailOutboxService implements MailOutbox, OnApplicationBootstrap, OnModuleDestroy, OnModuleInit {
  protected readonly logger = new Logger(CoreMailOutboxService.name);
  /** The claim owner of this replica */
  protected readonly owner = `${process.pid}:${Math.random().toString(36).slice(2)}`;
  protected readonly settings: ResolvedMailOutboxSettings;
  protected delivering?: Promise<number>;
  /** A mail arrived while a run was busy: run once more afterwards */
  protected deliverAgain = false;
  protected pollTimer?: ReturnType<typeof setInterval>;
  protected purge?: LeasedInterval;
  protected stopped = false;
  /** How often the retention purge runs; a subclass may change it */
  protected purgeIntervalMs = MAIL_OUTBOX_DEFAULTS.purgeIntervalMs;

  constructor(
    @InjectStore(MAIL_OUTBOX_MODEL) protected readonly store: DataStore<CoreMailOutboxEntry>,
    protected readonly emailService: EmailService,
    @Optional() protected readonly redisService?: CoreRedisService,
  ) {
    this.settings = resolveMailOutboxSettings(this.config);
  }

  /** The `mailOutbox` configuration (an object; `true` reads as `{}`) */
  protected get config(): IMailOutbox {
    const value = ConfigService.configFastButReadOnly?.mailOutbox;
    return value && typeof value === 'object' ? value : {};
  }

  onModuleInit(): void {
    // In module init: a mail another module's bootstrap sends (the initial admin, a seed) goes through the outbox too
    setMailOutbox(this);
  }

  onApplicationBootstrap(): void {
    this.logger.log(
      `Mail outbox active: up to ${this.settings.maxAttempts} attempts, retries from ${this.settings.retryDelaySeconds} s`,
    );
    this.pollTimer = setInterval(() => this.kick(), this.settings.pollIntervalSeconds * 1000);
    this.pollTimer.unref?.();
    // Mails left over from a previous run (a restart, an outage) go out now, not at the first poll
    this.kick();
    if (this.settings.sentDays !== false || this.settings.failedDays !== false) {
      this.purge = new LeasedInterval({
        intervalMs: this.purgeIntervalMs,
        lease: () => frameworkJobLeaseStore(this.redisService, 'mail-outbox'),
        name: 'MailOutboxPurge',
        run: () => this.purgeExpired(),
      });
      this.purge.start();
    }
  }

  async onModuleDestroy(): Promise<void> {
    this.stopped = true;
    if (getMailOutbox() === this) {
      setMailOutbox(undefined);
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
    await this.purge?.stop();
    // A send in progress finishes and records its outcome; nothing new is claimed
    await this.delivering?.catch(() => undefined);
  }

  // ===================================================================================================================
  // Storing
  // ===================================================================================================================

  /** Store a rendered mail and start its delivery; resolves once it is stored */
  async enqueue(mail: QueuedSmtpMail): Promise<QueuedMailReceipt> {
    const now = new Date();
    const entry = await this.store.insert({
      attempts: 0,
      mail,
      nextAttemptAt: now,
      queuedAt: now,
      status: MAIL_OUTBOX_STATUS.pending,
      subject: mail.subject,
      to: mail.to,
    });
    this.kick();
    return { id: entry.id, messageId: this.messageIdOf(entry.id, mail.from) };
  }

  /** The Message-ID of a stored mail — the same on every attempt */
  protected messageIdOf(id: string, from: string): string {
    const domain = /@([^>\s]+)>?\s*$/.exec(from ?? '')?.[1] || 'localhost';
    return `<${id}.outbox@${domain}>`;
  }

  // ===================================================================================================================
  // Delivering
  // ===================================================================================================================

  /** Start a delivery run unless one is running (then it runs once more afterwards). Never rejects. */
  kick(): void {
    if (this.stopped) {
      return;
    }
    if (this.delivering) {
      this.deliverAgain = true;
      return;
    }
    this.delivering = this.deliverDue()
      .then((attempted) => {
        // A full batch leaves due mails behind: deliver them now instead of at the next poll
        if (attempted >= MAIL_OUTBOX_BATCH) {
          this.deliverAgain = true;
        }
        return attempted;
      })
      .catch((error) => {
        this.logger.warn(`Mail outbox delivery failed, trying again later: ${(error as Error)?.message ?? error}`);
        return 0;
      })
      .finally(() => {
        this.delivering = undefined;
        if (this.deliverAgain) {
          this.deliverAgain = false;
          this.kick();
        }
      });
  }

  /** Resolves once no delivery run of this replica is busy (tests, shutdown) */
  async whenIdle(): Promise<void> {
    while (this.delivering) {
      await this.delivering.catch(() => undefined);
    }
  }

  /** Deliver the due mails this replica can claim, up to a batch; answers how many were attempted */
  async deliverDue(): Promise<number> {
    let attempted = 0;
    while (attempted < MAIL_OUTBOX_BATCH && !this.stopped) {
      const entry = await this.claimNext();
      if (!entry) {
        break;
      }
      attempted++;
      await this.deliver(entry);
    }
    return attempted;
  }

  /**
   * Claim the next due mail — one atomic statement, so of two replicas exactly one gets it: a pending mail whose time
   * has come, or one whose claim expired (its replica died mid-send)
   */
  protected async claimNext(): Promise<CoreMailOutboxEntry | null> {
    const now = new Date();
    return (await this.store.updateOne(
      {
        $or: [
          { nextAttemptAt: { $lte: now }, status: MAIL_OUTBOX_STATUS.pending },
          { lockedUntil: { $lte: now }, status: MAIL_OUTBOX_STATUS.sending },
        ],
      } as Where<CoreMailOutboxEntry>,
      {
        $inc: { attempts: 1 },
        $set: {
          lastAttemptAt: now,
          lockedBy: this.owner,
          lockedUntil: new Date(now.getTime() + this.settings.lockSeconds * 1000),
          status: MAIL_OUTBOX_STATUS.sending,
        },
      },
    )) as CoreMailOutboxEntry | null;
  }

  /** Send one claimed mail and record the outcome */
  protected async deliver(entry: CoreMailOutboxEntry): Promise<void> {
    try {
      if (!entry.mail) {
        throw new Error('the stored mail has no content');
      }
      await this.emailService.deliverQueuedMail(entry.mail, this.messageIdOf(entry.id, entry.mail.from));
    } catch (error) {
      await this.recordFailure(entry, error);
      return;
    }
    const recorded = await this.store.updateOne(
      { id: entry.id, lockedBy: this.owner, status: MAIL_OUTBOX_STATUS.sending } as Where<CoreMailOutboxEntry>,
      {
        $set: { lastError: '', mail: null, sentAt: new Date(), status: MAIL_OUTBOX_STATUS.sent },
        $unset: { lockedBy: '', lockedUntil: '' },
      },
    );
    if (!recorded) {
      this.logger.warn(
        `Mail "${entry.subject}" was delivered after its claim expired — another replica may deliver it again ` +
          '(raise mailOutbox.lockSeconds above the SMTP timeouts)',
      );
    }
  }

  /** A failed attempt: another one after the backoff, or `failed` after the last */
  protected async recordFailure(entry: CoreMailOutboxEntry, error: unknown): Promise<void> {
    const message = describeSendError(error).slice(0, MAIL_OUTBOX_ERROR_LENGTH);
    const recipients = (entry.to ?? []).map(maskEmail).join(', ');
    const final = entry.attempts >= this.settings.maxAttempts;
    const nextAttemptAt = new Date(Date.now() + this.retryDelayMs(entry.attempts));
    await this.store.updateOne({ id: entry.id, lockedBy: this.owner } as Where<CoreMailOutboxEntry>, {
      $set: final
        ? { lastError: message, status: MAIL_OUTBOX_STATUS.failed }
        : { lastError: message, nextAttemptAt, status: MAIL_OUTBOX_STATUS.pending },
      $unset: { lockedBy: '', lockedUntil: '' },
    });
    if (final) {
      this.logger.error(
        `Mail "${entry.subject}" to ${recipients} failed for good after ${entry.attempts} attempt(s): ${message}`,
      );
    } else {
      this.logger.warn(
        `Mail "${entry.subject}" to ${recipients}: attempt ${entry.attempts} of ${this.settings.maxAttempts} failed ` +
          `(${message}), next at ${nextAttemptAt.toISOString()}`,
      );
    }
  }

  /** Delay before the attempt after `attempts` failed ones: `retryDelaySeconds` doubled per attempt, capped */
  protected retryDelayMs(attempts: number): number {
    const seconds = this.settings.retryDelaySeconds * 2 ** Math.max(0, attempts - 1);
    return Math.min(seconds, this.settings.maxRetryDelaySeconds) * 1000;
  }

  // ===================================================================================================================
  // Administration
  // ===================================================================================================================

  /** Stored mails without their content, newest first, and how many there are in all */
  async list(query: MailOutboxQuery = {}): Promise<{ items: MailOutboxOverview[]; total: number }> {
    const where: Where<CoreMailOutboxEntry> =
      query.status && (Object.values(MAIL_OUTBOX_STATUS) as string[]).includes(query.status)
        ? { status: query.status }
        : {};
    const limit = Math.min(500, Number.isInteger(query.limit) && query.limit! > 0 ? query.limit! : 50);
    const offset = Number.isInteger(query.offset) && query.offset! > 0 ? query.offset! : 0;
    const [items, total] = await Promise.all([
      this.store.find(where, { exclude: ['mail'], limit, skip: offset, sort: { queuedAt: -1 } }),
      this.store.count(where),
    ]);
    return { items: items as MailOutboxOverview[], total };
  }

  /** Give a failed mail a new round of attempts; `null` when there is no failed mail with this id */
  async retry(id: string): Promise<MailOutboxOverview | null> {
    const entry = await this.store.updateOne({ id, status: MAIL_OUTBOX_STATUS.failed } as Where<CoreMailOutboxEntry>, {
      $set: { attempts: 0, nextAttemptAt: new Date(), status: MAIL_OUTBOX_STATUS.pending },
    });
    if (!entry) {
      return null;
    }
    this.kick();
    const { mail: _content, ...overview } = entry as CoreMailOutboxEntry;
    return overview;
  }

  /**
   * Remove delivered mails older than `retention.sentDays` and failed ones older than `retention.failedDays`, in
   * batches by id. Runs hourly on one replica; answers how many entries were removed.
   */
  async purgeExpired(now = new Date()): Promise<number> {
    let removed = 0;
    const { failedDays, sentDays } = this.settings;
    if (sentDays !== false) {
      removed += await this.purgeWhere({
        sentAt: { $lt: new Date(now.getTime() - sentDays * 86_400_000) },
        status: MAIL_OUTBOX_STATUS.sent,
      });
    }
    if (failedDays !== false) {
      removed += await this.purgeWhere({
        lastAttemptAt: { $lt: new Date(now.getTime() - failedDays * 86_400_000) },
        status: MAIL_OUTBOX_STATUS.failed,
      });
    }
    if (removed) {
      this.logger.log(`Mail outbox: ${removed} entr${removed === 1 ? 'y' : 'ies'} past the retention removed`);
    }
    return removed;
  }

  protected async purgeWhere(where: Where<CoreMailOutboxEntry>): Promise<number> {
    let removed = 0;
    for (;;) {
      const batch = await this.store.find(where, { limit: MAIL_OUTBOX_PURGE_BATCH, select: ['id'] });
      if (!batch.length) {
        return removed;
      }
      removed += await this.store.deleteMany({ ...where, id: { $in: batch.map((entry) => entry.id) } });
      if (batch.length < MAIL_OUTBOX_PURGE_BATCH) {
        return removed;
      }
    }
  }
}
