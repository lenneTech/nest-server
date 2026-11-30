import { Readable } from 'node:stream';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  auditChangedFields,
  auditFingerprint,
  auditInputFields,
  auditSnapshot,
  getAuditLogListener,
} from '../../src/core/common/persistence/audit-log.registry';
import { ConfigService } from '../../src/core/common/services/config.service';
import { EmailService } from '../../src/core/common/services/email.service';
import { LeasedInterval } from '../../src/core/common/services/leased-interval';
import { getMailOutbox, type QueuedSmtpMail, setMailOutbox } from '../../src/core/common/services/mail-outbox.registry';
import { TemplateService } from '../../src/core/common/services/template.service';
import { MAIL_OUTBOX_BATCH } from '../../src/core/modules/mail-outbox/core-mail-outbox.constants';
import {
  CoreMailOutboxService,
  resolveMailOutboxSettings,
} from '../../src/core/modules/mail-outbox/core-mail-outbox.service';
import type { LockStore } from '../../src/core/common/persistence/lock-store.interface';

/**
 * The parts of the audit log (DEV-4432) and the mail outbox (DEV-4433) that need no database: which field names a
 * write reports, and how `EmailService` hands a mail to the outbox. The stores are tests/audit-log.e2e-spec.ts and
 * tests/mail-outbox.e2e-spec.ts.
 */

describe('audit log field names', () => {
  it('names the fields an input sets, without bookkeeping fields and undefined values', () => {
    expect(
      auditInputFields({ createdBy: 'u', email: 'a@b.c', id: 'x', name: 'N', note: undefined, updatedAt: new Date() }),
    ).toEqual(['email', 'name']);
    expect(auditInputFields(undefined)).toEqual([]);
  });

  it('reports a field as changed only when its value changed', () => {
    const id = { toHexString: () => '507f1f77bcf86cd799439011' };
    const stored = {
      address: { city: 'A', zip: '1' },
      ownerId: id,
      since: new Date('2026-01-01T00:00:00Z'),
      tags: ['a', 'b'],
      title: 'Old',
    };
    const input = {
      address: { zip: '1', city: 'A' },
      ownerId: '507f1f77bcf86cd799439011',
      since: new Date('2026-01-01T00:00:00Z'),
      tags: ['a', 'c'],
      title: 'New',
      updatedBy: 'someone',
    };
    const snapshot = auditSnapshot(stored, input);
    // What mergePlain() produces: the input merged into the stored record
    const written = { ...stored, ...input };
    expect(auditChangedFields(snapshot, written)).toEqual(['tags', 'title']);
  });

  it('compares dates by instant and ids by hex, and is never stored', () => {
    expect(auditFingerprint(new Date('2026-01-01T00:00:00.000Z'))).toBe(auditFingerprint(new Date(1767225600000)));
    expect(auditFingerprint({ toHexString: () => 'abc' })).toBe(auditFingerprint('abc'));
    expect(auditFingerprint({ a: 1, b: 2 })).toBe(auditFingerprint({ b: 2, a: 1 }));
  });

  /**
   * @regression   12.12.0 release review — a SQL `bigint` column reads as a BigInt, and the fingerprint's
   *   JSON.stringify threw on it: every update naming such a field of an audited model failed with 500 on SQL, and on
   *   MongoDB an update with a BigInt input rejected after it had been written.
   * @seen-failing Drop the BigInt branch of normalize() in src/core/common/persistence/audit-log.registry.ts —
   *   registered as mutation `audit-fingerprint-bigint-unhandled` in tests/regression-mutations.json.
   */
  it('compares BigInt values by their digits', () => {
    const snapshot = auditSnapshot({ counter: 5n, title: 'A' }, { counter: 5n, title: 'B' });
    expect(auditChangedFields(snapshot, { counter: 5n, title: 'B' })).toEqual(['title']);
    expect(auditChangedFields(snapshot, { counter: 6n, title: 'A' })).toEqual(['counter']);
    expect(auditFingerprint({ nested: [7n] })).toBe(auditFingerprint({ nested: [7n] }));
  });

  /**
   * @regression   12.12.0 release review — the fingerprint runs inside the write it reports on, so a value it cannot
   *   read must not fail the write: it counts as changed.
   * @seen-failing Let auditFingerprint() in src/core/common/persistence/audit-log.registry.ts rethrow — registered as
   *   mutation `audit-fingerprint-throws` in tests/regression-mutations.json.
   */
  it('never throws, and counts a value it cannot read as changed', () => {
    const unreadable = {
      get secret(): string {
        throw new Error('not readable');
      },
    };
    const snapshot = auditSnapshot({ extra: unreadable }, { extra: unreadable });
    expect(auditChangedFields(snapshot, { extra: unreadable })).toEqual(['extra']);
  });

  it('registers no listener without the module', () => {
    expect(getAuditLogListener()).toBeUndefined();
  });
});

describe('mail outbox settings', () => {
  it('applies the defaults and replaces invalid numbers, never with "for good"', () => {
    expect(resolveMailOutboxSettings({})).toEqual({
      failedDays: 30,
      lockSeconds: 900,
      maxAttempts: 10,
      maxRetryDelaySeconds: 3600,
      pollIntervalSeconds: 10,
      retryDelaySeconds: 30,
      sentDays: 7,
    });
    const settings = resolveMailOutboxSettings({
      maxAttempts: -1,
      retention: { failedDays: false, sentDays: 'x' as any },
      retryDelaySeconds: Number.NaN,
    });
    expect(settings).toMatchObject({ failedDays: false, maxAttempts: 10, retryDelaySeconds: 30, sentDays: 7 });
  });
});

describe('EmailService with a mail outbox', () => {
  const sent: any[] = [];
  const queued: QueuedSmtpMail[] = [];

  function emailService(): EmailService {
    const config: Record<string, unknown> = {
      'email.defaultSender.email': 'noreply@outbox.test',
      'email.defaultSender.name': 'Outbox tests',
      'email.smtp': { jsonTransport: true },
      env: 'local',
    };
    const configService = {
      get: (key: string) => config[key],
      getFastButReadOnly: (key: string) => config[key],
    } as unknown as ConfigService;
    const service = new EmailService(configService, {} as TemplateService);
    (service as any).transporterFor = () => ({ sendMail: async (mail: any) => (sent.push(mail), { messageId: 'x' }) });
    return service;
  }

  afterEach(() => {
    setMailOutbox(undefined);
    sent.length = 0;
    queued.length = 0;
  });

  it('stores the rendered mail with its attachments instead of sending it', async () => {
    setMailOutbox({
      enqueue: async (mail) => {
        queued.push(mail);
        return { id: 'entry-1', messageId: '<entry-1.outbox@outbox.test>' };
      },
    });
    const result = await emailService().sendMail(['a@outbox.test'], 'Subject', {
      attachments: [
        { content: Buffer.from('binary'), filename: 'a.bin' },
        { content: 'text', filename: 'b.txt' },
        { content: Readable.from([Buffer.from('stre'), Buffer.from('am')]), filename: 'c.txt' },
        { filename: 'd.pdf', path: '/tmp/d.pdf' },
      ],
      html: '<p>Hi</p>',
      replyTo: 'reply@outbox.test',
    });

    expect(result).toEqual({
      accepted: ['a@outbox.test'],
      messageId: '<entry-1.outbox@outbox.test>',
      outboxId: 'entry-1',
      queued: true,
      rejected: [],
    });
    expect(sent).toHaveLength(0);
    expect(queued).toEqual([
      {
        attachments: [
          { content: Buffer.from('binary').toString('base64'), encoding: 'base64', filename: 'a.bin' },
          { content: 'text', filename: 'b.txt' },
          { content: Buffer.from('stream').toString('base64'), encoding: 'base64', filename: 'c.txt' },
          { filename: 'd.pdf', path: '/tmp/d.pdf' },
        ],
        from: '"Outbox tests" <noreply@outbox.test>',
        html: '<p>Hi</p>',
        replyTo: 'reply@outbox.test',
        subject: 'Subject',
        to: ['a@outbox.test'],
      },
    ]);
  });

  it('sends directly without an outbox, and for a call with a transport of its own', async () => {
    expect(getMailOutbox()).toBeUndefined();
    await emailService().sendMail('a@outbox.test', 'Direct', { html: '<p>x</p>' });
    setMailOutbox({ enqueue: async (mail) => (queued.push(mail), { id: 'x', messageId: 'x' }) });
    await emailService().sendMail('a@outbox.test', 'Own transport', {
      html: '<p>x</p>',
      smtp: { jsonTransport: true },
    });
    expect(sent.map((mail) => mail.subject)).toEqual(['Direct', 'Own transport']);
    expect(queued).toHaveLength(0);
  });

  it('delivers a stored mail with its Message-ID', async () => {
    await emailService().deliverQueuedMail(
      { from: '"T" <t@outbox.test>', html: '<p>x</p>', subject: 'Stored', to: ['a@outbox.test'] },
      '<id.outbox@outbox.test>',
    );
    expect(sent[0]).toMatchObject({ messageId: '<id.outbox@outbox.test>', subject: 'Stored', to: ['a@outbox.test'] });
  });
});

// =====================================================================================================================
// The timers that do the work in production: the outbox poll and the leased framework jobs
// =====================================================================================================================

/** A lease store in memory with the contract of the real ones: one holder per key until the lease expires */
function memoryLeases(): LockStore {
  const leases = new Map<string, { owner: string; until: number }>();
  return {
    release: async (key, owner) => leases.get(key)?.owner === owner && leases.delete(key),
    renew: async (key, owner, ttlSeconds) => {
      const lease = leases.get(key);
      if (lease?.owner !== owner || lease.until <= Date.now()) {
        return false;
      }
      lease.until = Date.now() + ttlSeconds * 1000;
      return true;
    },
    tryAcquire: async (key, owner, ttlSeconds) => {
      const lease = leases.get(key);
      if (lease && lease.until > Date.now()) {
        return false;
      }
      leases.set(key, { owner, until: Date.now() + ttlSeconds * 1000 });
      return true;
    },
  };
}

describe('LeasedInterval', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('runs at once and then every interval, and stops', async () => {
    vi.useFakeTimers();
    let runs = 0;
    const job = new LeasedInterval({
      intervalMs: 60_000,
      lease: async () => undefined,
      name: 'TestJob',
      run: async () => runs++,
    });
    job.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(runs).toBe(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(runs).toBe(2);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(runs).toBe(4);
    await job.stop();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(runs).toBe(4);
  });

  /**
   * @regression   DEV-4432 / DEV-4433 review — the retention purges of the audit log and the mail outbox run on one
   *   replica per interval through LeasedInterval, which no test exercised: a lease that is not checked runs every
   *   purge on every replica, a run that is never called removes nothing.
   * @seen-failing Ignore the answer of tryAcquire() in LeasedInterval.leasedRun() in
   *   src/core/common/services/leased-interval.ts — registered as mutation `leased-interval-ignores-lease` in
   *   tests/regression-mutations.json.
   */
  it('runs once per interval across two replicas sharing a lease store, on every replica without one', async () => {
    vi.useFakeTimers();
    const shared = memoryLeases();
    let leasedRuns = 0;
    const leased = [1, 2].map(
      () =>
        new LeasedInterval({
          intervalMs: 60_000,
          lease: async () => shared,
          name: 'Purge',
          run: async () => leasedRuns++,
        }),
    );
    let freeRuns = 0;
    const free = [1, 2].map(
      () =>
        new LeasedInterval({
          intervalMs: 60_000,
          lease: async () => undefined,
          name: 'Purge',
          run: async () => freeRuns++,
        }),
    );
    for (const job of [...leased, ...free]) {
      job.start();
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(leasedRuns).toBe(1);
    expect(freeRuns).toBe(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(leasedRuns).toBe(2);
    expect(freeRuns).toBe(4);
    await Promise.all([...leased, ...free].map((job) => job.stop()));
  });

  it('logs a failing run and tries again at the next interval', async () => {
    vi.useFakeTimers();
    let attempts = 0;
    const job = new LeasedInterval({
      intervalMs: 1000,
      lease: async () => undefined,
      name: 'Failing',
      run: async () => {
        attempts++;
        throw new Error('store unreachable');
      },
    });
    const warn = vi.spyOn((job as any).logger, 'warn').mockImplementation(() => undefined);
    job.start();
    await vi.advanceTimersByTimeAsync(1000);
    expect(attempts).toBe(2);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('store unreachable'));
    await job.stop();
  });
});

describe('CoreMailOutboxService poll', () => {
  afterEach(() => {
    vi.useRealTimers();
    setMailOutbox(undefined);
  });

  /**
   * @regression   DEV-4433 review — after a failed attempt only the poll retries a mail; the tests drove delivery by
   *   hand, so a poll timer that never starts a run left a password-reset mail pending for good on a quiet system.
   * @seen-failing Let the poll timer in CoreMailOutboxService.onApplicationBootstrap() in
   *   src/core/modules/mail-outbox/core-mail-outbox.service.ts start no delivery run — registered as mutation
   *   `mail-outbox-poll-starts-nothing` in tests/regression-mutations.json.
   */
  it('starts a delivery run at bootstrap and every pollIntervalSeconds', async () => {
    vi.useFakeTimers();
    const store = { deleteMany: async () => 0, find: async () => [] } as any;
    const service = new CoreMailOutboxService(store, {} as EmailService);
    const deliverDue = vi.spyOn(service, 'deliverDue').mockResolvedValue(0);
    vi.spyOn((service as any).logger, 'log').mockImplementation(() => undefined);
    service.onApplicationBootstrap();
    await vi.advanceTimersByTimeAsync(0);
    expect(deliverDue).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(deliverDue).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(deliverDue).toHaveBeenCalledTimes(4);
    await service.onModuleDestroy();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(deliverDue).toHaveBeenCalledTimes(4);
  });

  /**
   * @regression   12.12.0 release review — a delivery run stops after one batch (MAIL_OUTBOX_BATCH), and only a mail
   *   stored during the run started the next one. A backlog without new mails therefore drained one batch per poll
   *   interval (measured: 50 mails per 10 s with a 5 ms transport), and a password-reset mail queued behind it waited
   *   minutes.
   * @seen-failing Let kick() in src/core/modules/mail-outbox/core-mail-outbox.service.ts ignore a full batch —
   *   registered as mutation `mail-outbox-full-batch-waits-for-poll` in tests/regression-mutations.json.
   */
  it('runs again at once after a full batch, until a run comes back short', async () => {
    const store = { deleteMany: async () => 0, find: async () => [] } as any;
    const service = new CoreMailOutboxService(store, {} as EmailService);
    const deliverDue = vi
      .spyOn(service, 'deliverDue')
      .mockResolvedValueOnce(MAIL_OUTBOX_BATCH)
      .mockResolvedValueOnce(MAIL_OUTBOX_BATCH)
      .mockResolvedValueOnce(3)
      .mockResolvedValue(0);
    service.kick();
    await service.whenIdle();
    expect(deliverDue).toHaveBeenCalledTimes(3);
  });
});
