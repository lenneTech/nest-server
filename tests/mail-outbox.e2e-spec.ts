/**
 * The mail outbox (`mailOutbox`, DEV-4433) on the assembled stack, on MongoDB (`e2e` project) and PostgreSQL
 * (`postgres` project), against a REAL SMTP server (`smtp-server`, in process) that the suite switches off and on:
 *
 * - a mail that could not go out while the server was down is delivered once it is back;
 * - two outbox instances (two replicas) deliver every stored mail exactly once;
 * - Better-Auth's password-reset mail goes through the outbox;
 * - a mail that keeps failing ends `failed`, is listed for admins without its content and can be retried;
 * - without the configuration `EmailService` sends directly, and there is no route.
 *
 * ISOLATION: each describe boots its own application on its own database; the administrator is created through the
 * system setup, which needs an empty user base.
 */
import { createRequire } from 'node:module';
import type { AddressInfo, Server } from 'node:net';

import { Module } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { ScheduleModule } from '@nestjs/schedule';
import { Test, TestingModule } from '@nestjs/testing';
import { PubSub } from 'graphql-subscriptions';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { CoreBetterAuthModule, CoreModule, HttpExceptionLogFilter, TestHelper } from '../src';
import envConfig from '../src/config.env';
import type { IServerOptions } from '../src/core/common/interfaces/server-options.interface';
import { getStoreToken } from '../src/core/common/persistence/persistence.tokens';
import { Any } from '../src/core/common/scalars/any.scalar';
import { DateScalar } from '../src/core/common/scalars/date.scalar';
import { JSON as JSONScalar } from '../src/core/common/scalars/json.scalar';
import { ConfigService } from '../src/core/common/services/config.service';
import { EmailService } from '../src/core/common/services/email.service';
import { getMailOutbox } from '../src/core/common/services/mail-outbox.registry';
import { CoreAuthService } from '../src/core/modules/auth/services/core-auth.service';
import { MAIL_OUTBOX_MODEL } from '../src/core/modules/mail-outbox/core-mail-outbox.constants';
import { CoreMailOutboxService } from '../src/core/modules/mail-outbox/core-mail-outbox.service';
import { CronJobs } from '../src/server/common/services/cron-jobs.service';
import { AuthController } from '../src/server/modules/auth/auth.controller';
import { AuthModule } from '../src/server/modules/auth/auth.module';
import { BetterAuthModule } from '../src/server/modules/better-auth/better-auth.module';
import { FileModule } from '../src/server/modules/file/file.module';
import { deriveTestDbUri } from './db-lifecycle.reporter';
import { signUpAndSignIn } from './helpers/api-token-e2e.helpers';
import { captureExpectedLogs } from './helpers/expected-log-output';
import { type IamTestDb, openIamTestDb } from './helpers/iam-test-db';
import { onOwnPostgresDatabase, ownPostgresDatabase, type PostgresTestDatabase } from './helpers/postgres-test-db';

const PASSWORD = 'TestPassword123!';

interface SmtpServerInstance {
  close(callback: () => void): void;
  listen(port: number, host: string, callback: () => void): void;
  server: Server;
}
const { SMTPServer } = createRequire(__filename)('smtp-server') as {
  SMTPServer: new (options: Record<string, unknown>) => SmtpServerInstance;
};

/** An in-process SMTP server on a fixed port that can be stopped and started again */
class SwitchableSmtp {
  readonly received: string[] = [];
  port = 0;
  protected server?: SmtpServerInstance;

  async start(): Promise<void> {
    const server = new SMTPServer({
      authOptional: true,
      disabledCommands: ['AUTH', 'STARTTLS'],
      logger: false,
      onData: (stream: NodeJS.ReadableStream, _session: unknown, callback: () => void) => {
        const chunks: Buffer[] = [];
        stream.on('data', (chunk: Buffer) => chunks.push(chunk));
        stream.on('end', () => {
          this.received.push(Buffer.concat(chunks).toString('utf8'));
          callback();
        });
      },
    });
    await new Promise<void>((resolve) => server.listen(this.port, '127.0.0.1', resolve));
    this.port = (server.server.address() as AddressInfo).port;
    this.server = server;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    if (server) {
      await new Promise<void>((resolve) => server.close(resolve));
    }
  }

  /** Mails received whose raw text contains `marker` */
  matching(marker: string): string[] {
    return this.received.filter((raw) => raw.includes(marker));
  }
}

interface IOutboxApp {
  app: any;
  close(): Promise<void>;
  iamDb: IamTestDb;
  testHelper: TestHelper;
  /** A session token of an administrator */
  token: string;
}

async function bootOutboxApp(suffix: string, extra: Partial<IServerOptions>): Promise<IOutboxApp> {
  CoreBetterAuthModule.reset();
  const sql: PostgresTestDatabase | undefined = await ownPostgresDatabase(`outbox-${suffix}`);
  const config = onOwnPostgresDatabase(
    {
      ...envConfig,
      hub: false,
      mongoose: { ...envConfig.mongoose, uri: deriveTestDbUri(`outbox-${suffix}`) },
      ...extra,
    },
    sql,
  ) as IServerOptions;
  ConfigService.setConfig(config as any, { reInit: true });

  @Module({
    controllers: [AuthController],
    exports: [CoreModule, AuthModule, BetterAuthModule, FileModule],
    imports: [
      CoreModule.forRoot(CoreAuthService, AuthModule.forRoot(config.jwt), config),
      ScheduleModule.forRoot(),
      AuthModule.forRoot(config.jwt),
      BetterAuthModule.forRoot({}),
      FileModule,
    ],
    providers: [Any, CronJobs, DateScalar, JSONScalar, { provide: 'PUB_SUB', useValue: new PubSub() }],
  })
  class OutboxTestModule {}

  const fixture: TestingModule = await Test.createTestingModule({ imports: [OutboxTestModule] }).compile();
  const app = fixture.createNestApplication<NestExpressApplication>();
  app.useGlobalFilters(new HttpExceptionLogFilter());
  app.setBaseViewsDir(config.templates.path);
  app.setViewEngine(config.templates.engine);
  await app.init();

  const testHelper = new TestHelper(app);
  const iamDb: IamTestDb = await openIamTestDb(config.mongoose.uri, { ownerUrl: sql?.ownerUrl });
  const email = `outbox-admin-${suffix}-${Date.now()}@test.com`;
  await testHelper.rest('/system-setup/init', {
    method: 'POST',
    payload: { email, password: PASSWORD },
    statusCode: 201,
  });
  const signIn: any = await testHelper.rest('/iam/sign-in/email', {
    method: 'POST',
    payload: { email, password: PASSWORD },
    statusCode: 200,
  });
  const token = signIn.token || signIn.session?.token;
  expect(typeof token, 'precondition: the sign-in returns a token').toBe('string');

  return {
    app,
    async close() {
      await app.close();
      try {
        await iamDb.mongo.dropDatabase();
      } catch {
        // Ignore cleanup errors
      }
      await iamDb.close();
      await sql?.drop();
      CoreBetterAuthModule.reset();
    },
    iamDb,
    testHelper,
    token,
  };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Poll until `check` answers a value, at most `ms` */
async function eventually<T>(check: () => Promise<null | T | undefined>, ms = 10_000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) {
      return value;
    }
    if (Date.now() > until) {
      throw new Error('condition not reached in time');
    }
    await wait(100);
  }
}

describe('mail outbox, configured', () => {
  const smtp = new SwitchableSmtp();
  let setup: IOutboxApp;
  let outbox: CoreMailOutboxService;
  let emailService: EmailService;
  let store: any;

  beforeAll(async () => {
    // Reserve a port, then take the server down: the first mails meet a refused connection
    await smtp.start();
    await smtp.stop();
    setup = await bootOutboxApp('on', {
      email: {
        ...envConfig.email,
        smtp: {
          connectionTimeout: 3000,
          greetingTimeout: 3000,
          host: '127.0.0.1',
          ignoreTLS: true,
          port: smtp.port,
          secure: false,
          socketTimeout: 5000,
        },
      },
      mailOutbox: { maxAttempts: 2, maxRetryDelaySeconds: 1, pollIntervalSeconds: 3600, retryDelaySeconds: 1 },
    });
    outbox = setup.app.get(CoreMailOutboxService);
    emailService = setup.app.get(EmailService);
    store = setup.app.get(getStoreToken(MAIL_OUTBOX_MODEL), { strict: false });
    await outbox.whenIdle();
  });

  afterAll(async () => {
    await setup?.close();
    await smtp.stop();
  });

  /**
   * @regression   DEV-4433 — a mail the SMTP server refused was only logged and lost; with the outbox it is stored and
   *   delivered once the server is back.
   * @seen-failing Mark the mail `failed` on the first failed attempt in CoreMailOutboxService.recordFailure() in
   *   src/core/modules/mail-outbox/core-mail-outbox.service.ts — registered as mutation `mail-outbox-no-retry` in
   *   tests/regression-mutations.json.
   */
  it('delivers a mail that failed while the SMTP server was down once it is back', async () => {
    const result = await emailService.sendMail('recipient-1@outbox.test', 'Outbox recovery', { html: '<p>Hello</p>' });
    expect(result).toMatchObject({ accepted: ['recipient-1@outbox.test'], queued: true });
    await outbox.whenIdle();

    const failed = await store.findById(result.outboxId);
    expect(failed).toMatchObject({ attempts: 1, status: 'pending' });
    expect(failed.lastError).toBeTruthy();
    // On the database the run routes the models to: PostgreSQL in the `postgres` project, MongoDB otherwise
    expect(store.driver).toBe(process.env.NSC__DATABASE__URL ? 'postgres' : 'mongodb');

    await smtp.start();
    await wait(1100);
    await outbox.deliverDue();

    const sent = await store.findById(result.outboxId);
    expect(sent).toMatchObject({ attempts: 2, status: 'sent' });
    expect(sent.mail ?? null).toBeNull();
    const received = smtp.matching('Outbox recovery');
    expect(received).toHaveLength(1);
    expect(received[0]).toContain(`<${result.outboxId}.outbox@`);
  });

  /**
   * @regression   DEV-4433 — with several replicas each stored mail must be delivered by exactly one; a claim that is
   *   a read followed by a write lets two replicas send the same mail.
   * @seen-failing Replace the atomic claim in CoreMailOutboxService.claimNext() in
   *   src/core/modules/mail-outbox/core-mail-outbox.service.ts by a read and a write — registered as mutation
   *   `mail-outbox-claim-read-then-write` in tests/regression-mutations.json.
   */
  it('delivers every stored mail exactly once with two instances', async () => {
    const marker = `Replica mail ${Date.now()}`;
    const now = new Date(Date.now() - 1000);
    for (let i = 0; i < 6; i++) {
      await store.insert({
        attempts: 0,
        mail: {
          from: '"Test" <noreply@outbox.test>',
          html: `<p>${i}</p>`,
          subject: `${marker} ${i}`,
          to: ['r@outbox.test'],
        },
        nextAttemptAt: now,
        queuedAt: now,
        status: 'pending',
        subject: `${marker} ${i}`,
        to: ['r@outbox.test'],
      });
    }
    const first = new CoreMailOutboxService(store, emailService);
    const second = new CoreMailOutboxService(store, emailService);
    await Promise.all([first.deliverDue(), second.deliverDue(), first.deliverDue(), second.deliverDue()]);

    expect(smtp.matching(marker)).toHaveLength(6);
    const entries = await store.find({ subject: { $regex: `^${marker}` } });
    expect(entries.map((entry: any) => entry.status)).toEqual(Array(6).fill('sent'));
  });

  it("stores Better-Auth's password-reset mail and delivers it", async () => {
    const email = `outbox-reset-${Date.now()}@test.com`;
    await setup.testHelper.rest('/iam/sign-up/email', {
      method: 'POST',
      payload: { email, name: 'Reset', password: PASSWORD, termsAndPrivacyAccepted: true },
      statusCode: 201,
    });
    await setup.testHelper.rest('/iam/request-password-reset', { method: 'POST', payload: { email }, statusCode: 200 });

    const entry: any = await eventually(async () => {
      const sent = await store.find({ status: 'sent' });
      return sent.find((candidate: any) => candidate.to?.includes(email) && /reset/i.test(candidate.subject));
    });
    expect(entry.mail ?? null).toBeNull();
    expect(smtp.matching(email).some((raw) => /reset/i.test(raw))).toBe(true);
  });

  /**
   * @regression   DEV-4433 review — the admin endpoints list the recipients and subjects of every stored mail across
   *   tenants (who asked for a password reset) and resend mails; only the anonymous refusal was tested, so the routes
   *   opening to every signed-in user stayed green.
   * @seen-failing Let CoreMailOutboxModule.forRoot() in src/core/modules/mail-outbox/core-mail-outbox.module.ts put
   *   S_USER on the controller — registered as mutation `mail-outbox-routes-open-to-users` in
   *   tests/regression-mutations.json.
   */
  it('refuses the admin endpoints to a signed-in user who is not an administrator', async () => {
    const reader = await signUpAndSignIn(setup.testHelper, setup.iamDb, 'outbox-reader');
    await setup.testHelper.rest('/mail-outbox', { statusCode: 403, token: reader.token });
    await setup.testHelper.rest('/mail-outbox/000000000000000000000000/retry', {
      method: 'POST',
      statusCode: 403,
      token: reader.token,
    });
    await setup.testHelper.rest('/mail-outbox', { statusCode: 200, token: setup.token });
    await outbox.whenIdle();
  });

  it('marks a mail failed after the last attempt, lists it for admins without content and retries it', async () => {
    let outboxId = '';
    await smtp.stop();
    const errors = captureExpectedLogs();
    try {
      const result = await emailService.sendMail('recipient-2@outbox.test', 'Outbox give up', {
        html: '<p>reset link https://app.test/reset?token=secret-token</p>',
      });
      await outbox.whenIdle();
      await wait(1100);
      await outbox.deliverDue();
      expect(await store.findById(result.outboxId)).toMatchObject({ attempts: 2, status: 'failed' });
      // Logged as an error with the masked recipient — never the content
      expect(errors.join('\n')).toMatch(/Mail "Outbox give up" to re\*+@outbox\.test failed for good after 2/);
      expect(errors.join('\n')).not.toContain('secret-token');
      outboxId = result.outboxId;
    } finally {
      vi.restoreAllMocks();
    }
    const result = { outboxId };

    await setup.testHelper.rest('/mail-outbox?status=failed', { statusCode: 401 });
    const listed: any = await setup.testHelper.rest('/mail-outbox?status=failed', { token: setup.token });
    const item = listed.items.find((candidate: any) => candidate.id === result.outboxId);
    expect(item).toMatchObject({ status: 'failed', subject: 'Outbox give up', to: ['recipient-2@outbox.test'] });
    expect(JSON.stringify(listed)).not.toContain('secret-token');

    await smtp.start();
    await setup.testHelper.rest(`/mail-outbox/${result.outboxId}/retry`, {
      method: 'POST',
      statusCode: 201,
      token: setup.token,
    });
    await outbox.whenIdle();
    expect(await store.findById(result.outboxId)).toMatchObject({ status: 'sent' });
    expect(smtp.matching('Outbox give up')).toHaveLength(1);
  });

  it('removes delivered and failed mails past their retention', async () => {
    const later = new Date(Date.now() + 40 * 86_400_000);
    expect(await outbox.purgeExpired(later)).toBeGreaterThan(0);
    expect(await store.count({ status: 'sent' })).toBe(0);
  });
});

describe('mail outbox, not configured', () => {
  let setup: IOutboxApp;

  beforeAll(async () => {
    setup = await bootOutboxApp('off', {});
  });

  afterAll(async () => {
    await setup?.close();
  });

  it('sends directly and registers no route and no model', async () => {
    expect(getMailOutbox()).toBeUndefined();
    const result = await setup.app.get(EmailService).sendMail('direct@outbox.test', 'Direct', { html: '<p>x</p>' });
    expect(result?.queued).toBeUndefined();
    await setup.testHelper.rest('/mail-outbox', { statusCode: 404, token: setup.token });
    expect(() => setup.app.get(getStoreToken(MAIL_OUTBOX_MODEL), { strict: false })).toThrow();
  });
});
