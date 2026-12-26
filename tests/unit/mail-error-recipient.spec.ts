import { Logger } from '@nestjs/common';
import { createRequire } from 'node:module';
import type { AddressInfo, Server } from 'node:net';
import { inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  describeSendError,
  MailSendError,
  maskEmail,
  maskEmailsInText,
  redactSensitiveText,
  toSendError,
} from '../../src/core/common/helpers/logging.helper';
import { BrevoService } from '../../src/core/common/services/brevo.service';
import { EmailService } from '../../src/core/common/services/email.service';
import { sendAuthEmailSafely } from '../../src/core/modules/better-auth/better-auth.config';
import { CoreBetterAuthEmailVerificationService } from '../../src/core/modules/better-auth/core-better-auth-email-verification.service';
import { CoreMailOutboxService } from '../../src/core/modules/mail-outbox/core-mail-outbox.service';

/**
 * A failed mail must not write the recipient's full address into the log. A mail server and Brevo quote it in their
 * answer, nodemailer and the SDK put the answer into the error message, and every place that logged `error.message`
 * wrote the address next to the masked one.
 *
 * The SMTP cases run against a REAL server that refuses the recipient the way one does (`550 5.1.1 <address>`), so they
 * see what nodemailer makes of it, not what a stub assumes.
 */
const { SMTPServer } = createRequire(__filename)('smtp-server') as {
  SMTPServer: new (options: Record<string, unknown>) => {
    close(callback: () => void): void;
    listen(port: number, host: string, callback: () => void): void;
    server: Server;
  };
};

const ADDRESS = 'firstname.lastname@customer.example';
const MASKED = 'fi***@customer.example';
const USER = { email: ADDRESS, id: 'u1', name: 'Some One' };

/** Everything any Nest logger of the process was handed, whatever the level: message, stack and context */
let output: string[];

/** What the SDK throws when Brevo refuses a recipient (`BrevoError`: status, body, and both in the message) */
function brevoError() {
  const body = { code: 'invalid_parameter', message: `email ${ADDRESS} is not valid` };
  return Object.assign(new Error(`BadRequestError\nStatus code: 400\nBody: ${JSON.stringify(body)}`), {
    body,
    statusCode: 400,
  });
}

function brevoService(throwOnError: boolean): BrevoService {
  const brevo = { apiKey: 'k', sender: { email: 'noreply@nest-server.test', name: 'T' }, throwOnError };
  const service = new BrevoService({ config: { brevo }, configFastButReadOnly: { brevo } } as any);
  vi.spyOn(service as any, 'getClient').mockResolvedValue({
    transactionalEmails: { sendTransacEmail: () => Promise.reject(brevoError()) },
  });
  return service;
}

describe('a failed mail and the recipient address', () => {
  let port: number;
  let close: () => Promise<void>;
  let emailService: EmailService;

  const configService = (extra: Record<string, unknown> = {}) => {
    const config: Record<string, unknown> = {
      'betterAuth.emailVerification': { locale: 'en', resendCooldownSeconds: 0 },
      'email.defaultSender.email': 'noreply@nest-server.test',
      'email.defaultSender.name': 'nest-server tests',
      'email.smtp': { host: '127.0.0.1', port, secure: false, tls: { rejectUnauthorized: false } },
      env: 'production',
      ...extra,
    };
    const get = (key: string) => config[key];
    return { get, getFastButReadOnly: get } as any;
  };

  beforeEach(async () => {
    output = [];
    for (const level of ['debug', 'error', 'fatal', 'log', 'verbose', 'warn'] as const) {
      vi.spyOn(Logger.prototype, level).mockImplementation(((...args: unknown[]) => {
        output.push(args.map(String).join(' '));
      }) as never);
    }
    const server = new SMTPServer({
      authOptional: true,
      logger: false,
      onRcptTo(address: { address: string }, _session: unknown, callback: (error: Error) => void) {
        callback(Object.assign(new Error(`5.1.1 <${address.address}>: user unknown`), { responseCode: 550 }));
      },
    });
    server.server.on('error', () => undefined);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.server.address() as AddressInfo).port;
    close = () => new Promise<void>((resolve) => server.close(resolve));
    emailService = new EmailService(configService(), {} as any);
  });

  afterEach(async () => {
    emailService.onModuleDestroy();
    await close();
  });

  /**
   * @regression   Until 12.23.0 / 11.50.0 EmailService.sendMail() threw nodemailer's error as it was, so a caller that
   *   only awaits the send left the recipient's full address to the exception handler's log line.
   * @seen-failing Rethrow the raw error in EmailService.transport() in src/core/common/services/email.service.ts —
   *   registered as mutation `email-service-rethrows-recipient` in tests/regression-mutations.json.
   */
  it('EmailService throws the codes, not the answer that quotes the address', async () => {
    const error: any = await emailService.sendMail(ADDRESS, 'Hi', { text: 'x' }).catch((e) => e);
    expect(error).toBeInstanceOf(MailSendError);
    expect(error).toMatchObject({ code: 'EENVELOPE', responseCode: 550 });
    expect(error.cause).toBeUndefined();
    expect(`${error.message}\n${error.stack}\n${JSON.stringify(error)}`).not.toContain(ADDRESS);
  });

  /**
   * @regression   Release review — Node's error for a sendmail binary that is not installed has no code of the mail
   *   library and no address in its text, but `spawnargs` with the recipient, which the exception handler prints.
   * @seen-failing Rethrow the raw error in EmailService.transport() — registered as mutation
   *   `email-service-rethrows-recipient` in tests/regression-mutations.json.
   */
  it('a missing sendmail binary leaves no recipient on the error', async () => {
    const service = new EmailService(
      configService({ 'email.smtp': { path: '/nonexistent/sendmail', sendmail: true } }),
      {} as any,
    );
    const error: any = await service.sendMail(ADDRESS, 'Hi', { text: 'x' }).catch((e) => e);
    expect(error).toBeInstanceOf(MailSendError);
    expect(error.message).toContain('ENOENT');
    expect(inspect(error, { depth: 9, showHidden: true })).not.toContain(ADDRESS);
  });

  /**
   * @regression   The verification, password-reset and two-factor mails logged `error.message` next to the masked
   *   address, and Better-Auth's wrapper logged message and stack once more.
   * @seen-failing Answer the raw message from describeSendError() in src/core/common/helpers/logging.helper.ts —
   *   registered as mutation `send-error-names-recipient` in tests/regression-mutations.json.
   */
  it.each([
    [
      'verification',
      (s: any) => s.sendVerificationEmail({ token: 't', url: 'https://a.example/x?token=t', user: USER }),
    ],
    ['password reset', (s: any) => s.sendPasswordResetEmail({ token: 't', url: 'https://a.example/x/t', user: USER })],
    ['two-factor code', (s: any) => s.sendTwoFactorOtpEmail({ expiresInMinutes: 3, otp: '123456', user: USER })],
  ])('the %s mail logs the masked address and the codes only', async (_name, send) => {
    // The transport's own protection is taken away: a project may override `EmailService.sendMail()`
    const raw = { sendMail: () => Promise.reject(smtpRefusal()) } as any;
    for (const mailer of [emailService, raw]) {
      output.length = 0;
      const service = new CoreBetterAuthEmailVerificationService(configService(), mailer);
      const error: any = await send(service).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(MailSendError);
      expect(String(error.stack)).not.toContain(ADDRESS);
      const log = output.join('\n');
      expect(log).toContain(MASKED);
      expect(log).toContain('responseCode 550');
      expect(log).not.toContain(ADDRESS);
    }
  });

  /**
   * @regression   BrevoService logged the full recipient on every failed send, and with `brevo.throwOnError` handed the
   *   SDK error on, whose body quotes it.
   * @seen-failing Log `to` unmasked in BrevoService.handleSendError() in src/core/common/services/brevo.service.ts —
   *   registered as mutation `brevo-failure-logs-recipient` in tests/regression-mutations.json.
   */
  it("BrevoService logs the masked address and Brevo's reason", async () => {
    await expect(brevoService(false).sendMail(ADDRESS, 1)).resolves.toBeNull();
    expect(output.join('\n')).toContain(`${MASKED}: code invalid_parameter, statusCode 400`);

    const error: any = await brevoService(true)
      .sendMail(ADDRESS, 1)
      .catch((e) => e);
    expect(error).toBeInstanceOf(MailSendError);
    expect(error.statusCode).toBe(400);
    expect(output.join('\n') + error.stack).not.toContain(ADDRESS);
  });

  it.each([1, 10])('the outbox stores and logs attempt %i without the address', async (attempts) => {
    const updates: any[] = [];
    const store = { updateOne: async (_where: unknown, update: unknown) => updates.push(update) } as any;
    const raw = { deliverQueuedMail: () => Promise.reject(smtpRefusal()) } as any;
    for (const mailer of [emailService, raw]) {
      const outbox = new CoreMailOutboxService(store, mailer) as any;
      const mail = { from: 'noreply@nest-server.test', subject: 'S', text: 'x', to: [ADDRESS] };
      await outbox.deliver({ attempts, id: 'm1', mail, subject: 'S', to: [ADDRESS] });
    }
    expect(updates).toHaveLength(2);
    expect(updates[0].$set.status).toBe(attempts === 10 ? 'failed' : 'pending');
    expect(updates[0].$set.lastError).toContain('responseCode 550');
    expect(JSON.stringify(updates)).not.toContain(ADDRESS);
    expect(output.join('\n')).toContain(MASKED);
    expect(output.join('\n')).not.toContain(ADDRESS);
  });

  it('a detached auth mail hands its error handler nothing that names the address', async () => {
    const service = new CoreBetterAuthEmailVerificationService(configService(), emailService);
    const seen = await new Promise<unknown>((resolve) =>
      sendAuthEmailSafely(
        () => service.sendVerificationEmail({ token: 't', url: 'https://a.example/x?token=t', user: USER }),
        resolve,
      ),
    );
    expect(String((seen as Error).stack)).not.toContain(ADDRESS);
  });
});

/** nodemailer's error for a refused recipient, with every field that quotes it */
function smtpRefusal() {
  const response = `550 5.1.1 <${ADDRESS}>: user unknown`;
  return Object.assign(new Error(`Can't send mail - all recipients were rejected: ${response}`), {
    code: 'EENVELOPE',
    command: 'RCPT TO',
    rejected: [ADDRESS],
    response,
    responseCode: 550,
  });
}

describe('describeSendError() and toSendError()', () => {
  it('keeps the message of an error before the server answered — it names the cause', () => {
    const tls = Object.assign(new Error('wrong version number'), { code: 'ESOCKET', command: 'CONN' });
    expect(describeSendError(tls)).toBe('code ESOCKET: wrong version number');
  });

  it('names a refused sender — it is configuration, not a recipient', () => {
    const sender = Object.assign(new Error('Invalid sender "mailer@"'), { code: 'EENVELOPE' });
    expect(describeSendError(sender)).toBe('code EENVELOPE: Invalid sender "mailer@"');
  });

  it('keeps every other error: its message masked in the log, its type for the caller', () => {
    const missing = Object.assign(new Error('ENOENT: no such file, open welcome.ejs'), { code: 'ENOENT' });
    expect(describeSendError(missing)).toBe(missing.message);
    expect(toSendError(missing)).toBe(missing);

    const naming = new Error(`template failed for ${ADDRESS}`);
    expect(describeSendError(naming)).toBe(`template failed for ${MASKED}`);
    expect((toSendError(naming) as Error).stack).not.toContain(ADDRESS);
  });

  it('is applied once: a wrapped error keeps message and codes', () => {
    const once = toSendError(smtpRefusal());
    expect(toSendError(once)).toBe(once);
    expect(describeSendError(once)).toBe('Mail could not be sent (code EENVELOPE, responseCode 550)');
  });
});

describe('addresses in free text', () => {
  /**
   * @regression   redactSensitiveText() — the Hub log panel and the process diagnostics — let e-mail addresses through.
   * @seen-failing Answer the text unchanged from maskEmailsInText() in src/core/common/helpers/logging.helper.ts —
   *   registered as mutation `log-redaction-keeps-addresses` in tests/regression-mutations.json.
   */
  it.each([
    [`to <${ADDRESS}> failed`, `to <${MASKED}> failed`],
    ['"john doe"@example.com', '***@example.com'],
    ['email=john.doe%40example.com&x=1', 'email=jo***@example.com&x=1'],
    ["jörg@müller.example, o'brien@example.co.uk", "jö***@müller.example, o'***@example.co.uk"],
    ['dup key: { email: "a.b+c@example.com" }', 'dup key: { email: "a.***@example.com" }'],
  ])('masks %s', (text, expected) => {
    expect(maskEmailsInText(text)).toBe(expected);
    expect(redactSensitiveText(text)).toBe(expected);
  });

  /**
   * @regression   Release review — several recipients in one string: only the first was masked, the others followed in
   *   full after its domain.
   * @seen-failing Treat a list as one address in maskEmail() in src/core/common/helpers/logging.helper.ts —
   *   registered as mutation `mask-email-first-recipient-only` in tests/regression-mutations.json.
   */
  it.each([', ', ',', '; '])('masks every recipient of a list separated by %j', (separator) => {
    expect(maskEmail(['anna.first@example.com', 'bob.second@example.org'].join(separator))).toBe(
      'an***@example.com, bo***@example.org',
    );
  });

  it('leaves package versions, decorators and scopes alone', () => {
    const text = 'node_modules/.pnpm/express@5.1.0/x.js @nestjs/core @Roles() pnpm@11.13.1 user@localhost';
    expect(redactSensitiveText(text)).toBe(text);
  });

  it('hides the whole password of a connection URL, not all but its first characters', () => {
    expect(redactSensitiveText('mongodb://app:hunter2secret@db.example.com:27017/x')).toBe(
      'mongodb://***@db.example.com:27017/x',
    );
  });

  it('stays fast on a long line without an address', () => {
    const start = performance.now();
    maskEmailsInText('a.'.repeat(50_000));
    maskEmailsInText(`a@${'b.'.repeat(50_000)}`);
    expect(performance.now() - start).toBeLessThan(1000);
  });
});
