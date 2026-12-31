/**
 * The daily check of the SMTP access (`email.smtpCheck`): it signs in, sends nothing and writes one fixed line.
 *
 * Every sign-in here goes to a server on 127.0.0.1 with a free port. A real mail host appears only where the assertion is
 * that NO transport is created for it, and `createTransport` is watched in every case.
 */
import type { AddressInfo, Socket } from 'node:net';

import { ConsoleLogger, Logger } from '@nestjs/common';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CoreModule } from '../../src/core.module';
import { ConfigService } from '../../src/core/common/services/config.service';
import { CoreSmtpCheckService } from '../../src/core/common/services/core-smtp-check.service';

const { SMTPServer } = createRequire(__filename)('smtp-server') as { SMTPServer: new (options: any) => any };

const USER = 'mailer-account@nest-server.test';
const PASS = 'correct-horse-battery-staple';
const DAY = 24 * 60 * 60 * 1000;
const OK = 'mail-check v1 host=127.0.0.1 login=ok from=ok code=-';

type Values = Record<string, unknown>;

/** The service with short time limits and the internals a test looks at */
class TestCheck extends CoreSmtpCheckService {
  override timeoutMs = 2000;
  override startDelayMs = () => 1000;
}

describe('CoreSmtpCheckService', () => {
  const cleanups: (() => Promise<unknown> | unknown)[] = [];
  let lines: string[];

  beforeEach(() => {
    lines = [];
    for (const level of ['debug', 'error', 'fatal', 'log', 'verbose', 'warn'] as const) {
      vi.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => {
        lines.push(args.map(String).join(' '));
      });
    }
  });

  afterEach(async () => {
    vi.useRealTimers();
    while (cleanups.length) {
      await cleanups.pop()!();
    }
  });

  /** An SMTP server that counts connections, sign-ins and mails */
  async function smtpServer(options: Values = {}) {
    const seen = { closed: 0, connections: 0, logins: 0, mails: 0 };
    const server = new SMTPServer({
      authMethods: ['PLAIN', 'LOGIN'],
      logger: false,
      onAuth(auth: any, _session: unknown, callback: (e?: Error | null, r?: unknown) => void) {
        seen.logins++;
        if (auth.username === USER && auth.password === PASS) {
          callback(null, { user: USER });
        } else {
          callback(new Error(`Refused ${auth.username} with ${auth.password}`));
        }
      },
      onClose: () => seen.closed++,
      onConnect(_session: unknown, callback: () => void) {
        seen.connections++;
        callback();
      },
      onMailFrom(_address: unknown, _session: unknown, callback: () => void) {
        seen.mails++;
        callback();
      },
      ...options,
    });
    server.on('error', () => undefined);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(resolve)));
    return { port: (server.server.address() as AddressInfo).port, seen };
  }

  /** A server that accepts connections and never says anything */
  async function silentServer() {
    const sockets: Socket[] = [];
    const closed: Socket[] = [];
    const server = createServer((socket) => {
      sockets.push(socket);
      socket.on('error', () => undefined).on('close', () => closed.push(socket));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => {
      sockets.forEach((socket) => socket.destroy());
      return new Promise((resolve) => server.close(resolve));
    });
    return { closed, port: (server.address() as AddressInfo).port, sockets };
  }

  function smtp(port: number, overrides: Values = {}) {
    return {
      auth: { pass: PASS, user: USER },
      host: '127.0.0.1',
      port,
      requireTLS: true,
      secure: false,
      tls: { rejectUnauthorized: false },
      ...overrides,
    };
  }

  /** `email` is merged over a complete configuration of a deployed stage; the check knows 127.0.0.1 */
  function service(email: Values, root: Values = {}): TestCheck {
    const config: any = {
      appUrl: 'https://app.nest-server.test',
      email: {
        defaultSender: { email: 'noreply@nest-server.test', name: 'Tests' },
        smtpCheck: { enabled: true, hosts: ['127.0.0.1'] },
        ...email,
      },
      env: 'production',
      ...root,
    };
    const read = (key: string) => key.split('.').reduce((value, part) => value?.[part], config);
    const check = new TestCheck({ get: read, getFastButReadOnly: read } as unknown as ConfigService);
    cleanups.push(() => check.onModuleDestroy());
    return check;
  }

  describe('the line', () => {
    it('reports a sign-in, sends no mail and closes the connection', async () => {
      const { port, seen } = await smtpServer();

      await service({ smtp: smtp(port) }).check();

      expect(lines).toEqual([OK]);
      expect(seen).toMatchObject({ connections: 1, logins: 1, mails: 0 });
      await vi.waitFor(() => expect(seen.closed).toBe(1));
    });

    it('writes one line per check', async () => {
      const { port } = await smtpServer();
      const check = service({ smtp: smtp(port) });
      await check.check();
      await check.check();
      expect(lines).toEqual([OK, OK]);
    });

    it('signs in with a connection URL, a pool and logging switched on, without logging anything else', async () => {
      const { port } = await smtpServer();
      const written = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
      const url = `smtp://${encodeURIComponent(USER)}:${PASS}@127.0.0.1:${port}/?tls.rejectUnauthorized=false`;

      await service({ smtp: url }).check();
      await service({ smtp: smtp(port, { debug: true, logger: true, pool: true }) }).check();

      const output = written.mock.calls.map(([text]) => String(text)).join('');
      written.mockRestore();
      expect(lines).toEqual([OK, OK]);
      expect(output).not.toContain('AUTH');
      expect(output).not.toContain('Creating transport');
      expect(output).not.toContain(USER);
    });

    it.each<[string, Values, Values]>([
      ['implicit TLS', { secure: true }, { requireTLS: false, secure: true }],
      ['a local address', {}, { localAddress: '127.0.0.1' }],
      ['a name with several addresses', {}, { host: 'localhost' }],
    ])('signs in over %s', async (_what, serverOptions, overrides) => {
      const { port, seen } = await smtpServer(serverOptions);
      await service({
        smtp: smtp(port, overrides),
        smtpCheck: { enabled: true, hosts: ['127.0.0.1', 'localhost'] },
      }).check();
      expect(seen.logins).toBe(1);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('login=ok');
    });

    it.each([
      ['EAUTH', 'EAUTH'],
      ['ERR_TLS_CERT_ALTNAME_INVALID', 'ERR_TLS_CERT_ALTNAME_INVALID'],
      ['A'.repeat(32), 'A'.repeat(32)],
      ['A'.repeat(33), '-'],
      ['eauth', '-'],
      ['EAUTH user@nest-server.test', '-'],
      ['EAUTH\nmail-check v1', '-'],
      ['', '-'],
      [535, '-'],
      [undefined, '-'],
    ])('turns the error code %j into %s', async (code, expected) => {
      const check = service({ smtp: smtp(1) });
      vi.spyOn(check as any, 'signIn').mockRejectedValue(Object.assign(new Error(PASS), { code }));
      await check.check();
      expect(lines).toEqual([`mail-check v1 host=127.0.0.1 login=fail from=ok code=${expected}`]);
    });

    it.each([
      [' SMTP.Example.COM. ', 'smtp.example.com'],
      [`${'a'.repeat(96)}.com`, `${'a'.repeat(96)}.com`],
    ])('normalises the host %j', async (host, expected) => {
      await service({ smtp: { auth: { pass: PASS, user: USER }, host } }).check();
      expect(lines).toEqual([`mail-check v1 host=${expected} login=skipped from=ok code=-`]);
    });

    it.each([
      `${'a'.repeat(97)}.com`,
      'smtp example.com',
      'user:secret@smtp.example.com',
      'smtp.example.com\nmail-check',
      'smtp_relay.example.com',
      '::1',
      // Words a log collector filters lines by
      'smtp.health.example.com',
      'mail.shipping.example.com',
      'favicon.example.com',
    ])('writes nothing for the host %j', async (host) => {
      await service({
        smtp: { auth: { pass: PASS, user: USER }, host },
        smtpCheck: { enabled: true, hosts: [host] },
      }).check();
      expect(lines).toEqual([]);
    });

    it('comes out of the Nest logger unchanged, in text and as JSON', async () => {
      const { port } = await smtpServer();
      vi.restoreAllMocks();
      const original = (Logger as any).staticInstanceRef;
      const levels = (Logger as any).logLevels;
      const written: string[] = [];
      vi.spyOn(process.stdout, 'write').mockImplementation((text: any) => !!written.push(String(text)));
      try {
        for (const logger of [
          new ConsoleLogger({ colors: true }),
          new ConsoleLogger({ colors: false }),
          new ConsoleLogger({ json: true }),
        ]) {
          (Logger as any).logLevels = undefined;
          Logger.overrideLogger(logger);
          await service({ smtp: smtp(port) }).check();
        }
      } finally {
        vi.restoreAllMocks();
        (Logger as any).staticInstanceRef = original;
        (Logger as any).logLevels = levels;
      }
      const output = written.filter((text) => text.includes('mail-check'));
      expect(output).toHaveLength(3);
      for (const text of output) {
        expect(text.trimEnd().split('\n')).toHaveLength(1);
        expect(text).toContain(OK);
        expect(text).not.toMatch(/health|ping|favicon/i);
      }
      expect(JSON.parse(output[2]).message).toBe(OK);
    });
  });

  describe('a failing sign-in', () => {
    it('reports the code and never the credentials the server quotes', async () => {
      const { port, seen } = await smtpServer();
      const written = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
      const errors = vi.spyOn(process.stderr, 'write').mockReturnValue(true);

      await service({ smtp: smtp(port, { auth: { pass: 'wrong-secret', user: USER } }) }).check();

      const output = [...written.mock.calls, ...errors.mock.calls].map(([text]) => String(text)).join('');
      written.mockRestore();
      errors.mockRestore();
      expect(seen.logins).toBe(1);
      expect(lines).toEqual(['mail-check v1 host=127.0.0.1 login=fail from=ok code=EAUTH']);
      expect(output).not.toContain(USER);
      expect(output).not.toContain('wrong-secret');
    });

    it.each([
      ['no credentials', { auth: undefined }, 'ENOAUTH'],
      ['no password', { auth: { pass: undefined, user: USER } }, 'EAUTH'],
    ])('does not count a connection with %s as a sign-in', async (_what, overrides, code) => {
      const { port, seen } = await smtpServer();
      await service({ smtp: smtp(port, overrides) }).check();
      expect(seen.logins).toBe(0);
      expect(lines).toEqual([`mail-check v1 host=127.0.0.1 login=fail from=ok code=${code}`]);
    });

    it('does not count a server without AUTH as a sign-in', async () => {
      const { port } = await smtpServer({ disabledCommands: ['AUTH'] });
      await service({ smtp: smtp(port) }).check();
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('login=fail');
    });

    describe('without encryption', () => {
      /** A server without STARTTLS that keeps every byte it receives and accepts any sign-in */
      async function plaintextServer(capabilities: string[]) {
        const received: string[] = [];
        const server = createServer((socket) => {
          socket.on('error', () => undefined);
          socket.write('220 plaintext.test ESMTP\r\n');
          socket.on('data', (chunk) => {
            const text = chunk.toString('latin1');
            received.push(text);
            if (/^EHLO/i.test(text)) {
              const answer = ['plaintext.test', ...capabilities];
              socket.write(answer.map((line, i) => `250${i < answer.length - 1 ? '-' : ' '}${line}\r\n`).join(''));
            } else {
              socket.write(/^AUTH/i.test(text) ? '235 accepted\r\n' : '502 not implemented\r\n');
            }
          });
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        cleanups.push(() => new Promise((resolve) => server.close(resolve)));
        return { port: (server.address() as AddressInfo).port, received };
      }

      it.each<[string, string[], Values]>([
        ['without AUTH', ['SIZE 1000'], {}],
        ['with AUTH', ['SIZE 1000', 'AUTH PLAIN LOGIN'], {}],
        ['with AUTH, unencrypted by configuration', ['AUTH PLAIN LOGIN'], { ignoreTLS: true, requireTLS: false }],
        ['with AUTH, encryption optional', ['AUTH PLAIN LOGIN'], { opportunisticTLS: true, requireTLS: undefined }],
        ['with AUTH and a preset method', ['AUTH PLAIN LOGIN'], { authMethod: 'PLAIN', requireTLS: false }],
        ['with AUTH, claimed to be secured', ['AUTH PLAIN'], { requireTLS: false, secure: true, secured: true }],
      ])('sends no credentials to a server %s', async (_what, capabilities, overrides) => {
        const { port, received } = await plaintextServer(capabilities);

        await service({ smtp: smtp(port, overrides) }).check();

        expect(lines).toHaveLength(1);
        expect(lines[0]).toMatch(/^mail-check v1 host=127\.0\.0\.1 login=fail from=ok code=(ETLS|ESOCKET)$/);
        const wire = received.join('');
        expect(wire).not.toMatch(/^AUTH/im);
        for (const secret of [USER, PASS, `\0${USER}\0${PASS}`]) {
          expect(wire).not.toContain(secret);
          expect(wire).not.toContain(Buffer.from(secret).toString('base64').replace(/=+$/, ''));
        }
      });
    });

    it('gives up after the time limit and closes the connection', async () => {
      const { closed, port, sockets } = await silentServer();
      const check = service({ smtp: smtp(port) });
      check.timeoutMs = 200;
      const started = Date.now();

      await check.check();

      expect(Date.now() - started).toBeLessThan(1500);
      expect(lines).toEqual(['mail-check v1 host=127.0.0.1 login=fail from=ok code=ETIMEDOUT']);
      expect(sockets).toHaveLength(1);
      await vi.waitFor(() => expect(closed).toHaveLength(1));
    });

    it('gives up on a server that keeps the connection busy without finishing', async () => {
      const closed: boolean[] = [];
      const server = createServer((socket) => {
        const drip = setInterval(() => socket.write('220-wait\r\n'), 50);
        socket
          .on('error', () => undefined)
          .on('close', () => {
            clearInterval(drip);
            closed.push(true);
          });
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      cleanups.push(() => new Promise((resolve) => server.close(resolve)));
      const check = service({ smtp: smtp((server.address() as AddressInfo).port) });
      check.timeoutMs = 300;

      await check.check();

      expect(lines).toEqual(['mail-check v1 host=127.0.0.1 login=fail from=ok code=ETIMEDOUT']);
      await vi.waitFor(() => expect(closed).toHaveLength(1));
    });
  });

  describe('hosts', () => {
    it.each([
      ['the default list', { enabled: true }],
      ['a list without the host', { enabled: true, hosts: ['smtp-relay.brevo.com'] }],
      ['an empty list', { enabled: true, hosts: [] }],
    ])('does not connect to a host outside %s', async (_what, smtpCheck) => {
      const { port, seen } = await smtpServer();
      await service({ smtp: smtp(port), smtpCheck }).check();
      expect(seen.connections).toBe(0);
      expect(lines).toEqual(['mail-check v1 host=127.0.0.1 login=skipped from=ok code=-']);
    });

    it('knows smtp-relay.brevo.com by default and takes no other spelling for it', async () => {
      const signIn = vi.fn().mockResolvedValue(undefined);
      for (const host of ['SMTP-Relay.Brevo.com', 'evil.smtp-relay.brevo.com', 'smtp-relay.brevo.com.evil.test']) {
        const check = service({ smtp: { auth: { pass: PASS, user: USER }, host }, smtpCheck: true });
        vi.spyOn(check as any, 'signIn').mockImplementation(signIn);
        await check.check();
      }
      expect(signIn).toHaveBeenCalledTimes(1);
      expect(lines.map((line) => line.split(' ')[3])).toEqual(['login=ok', 'login=skipped', 'login=skipped']);
    });

    it('reads the list from one environment variable', async () => {
      const { port, seen } = await smtpServer();
      await service({
        smtp: smtp(port),
        smtpCheck: { enabled: true, hosts: 'smtp-relay.brevo.com, 127.0.0.1' },
      }).check();
      expect(seen.logins).toBe(1);
    });
  });

  describe('sender and link address', () => {
    const relative = { passwordResetLink: '/auth/reset-password' };
    it.each<[string, string, Values, Values]>([
      ['missing', 'no sender', { defaultSender: undefined }, {}],
      ['missing', 'an empty sender address', { defaultSender: { email: ' ', name: 'Tests' } }, {}],
      ['missing', 'no sender name, which every mail needs', { defaultSender: { email: 'app@example.com' } }, {}],
      ['missing', 'no app URL', {}, { appUrl: undefined }],
      ['missing', 'a relative reset link without an app URL', relative, { appUrl: undefined }],
      [
        'ok',
        'an app URL derived from the base URL',
        {},
        { appUrl: undefined, baseUrl: 'https://api.nest-server.test' },
      ],
      ['ok', 'an absolute reset link', { passwordResetLink: 'https://a.test/reset' }, { appUrl: undefined }],
      [
        'ok',
        'an absolute reset link of Better-Auth',
        {},
        { appUrl: undefined, betterAuth: { emailVerification: { passwordResetLink: 'https://a.test/reset' } } },
      ],
    ])('from=%s with %s', async (expected, _what, email, root) => {
      await service({ smtp: { host: 'smtp.example.com' }, ...email }, root).check();
      expect(lines).toEqual([`mail-check v1 host=smtp.example.com login=skipped from=${expected} code=-`]);
    });
  });

  describe('when it runs', () => {
    const access = { auth: { pass: PASS, user: USER }, host: 'smtp.example.com' };

    /** Whether the application start schedules a check */
    function scheduled(email: Values, root: Values = {}): boolean {
      const check = service({ smtp: access, smtpCheck: undefined, ...email }, root);
      check.onApplicationBootstrap();
      return (check as any).timer !== undefined;
    }

    it.each(['production', 'staging', 'develop', 'test', 'local', 'ci', 'e2e'])('is off by default in %s', (env) => {
      expect(scheduled({}, { env })).toBe(false);
    });

    it.each([[true], [{}], [{ enabled: true }], [{ hosts: ['smtp.example.com'] }]])(
      'is switched on by %j',
      (smtpCheck) => {
        expect(scheduled({ smtpCheck })).toBe(true);
      },
    );

    it.each([[null], [false], [0], ['true'], [{ enabled: false }], [{ enabled: 'false' }], [{ enabled: null }]])(
      'stays off with %j',
      (smtpCheck) => {
        expect(scheduled({ smtpCheck })).toBe(false);
      },
    );

    it.each<[string, Values, Values]>([
      ['no SMTP configuration', { smtp: undefined }, {}],
      ['an SMTP configuration without a host', { smtp: { port: 587, secure: false } }, {}],
      ['the JSON transport', { smtp: { ...access, jsonTransport: true } }, {}],
      ['the stream transport', { smtp: { ...access, streamTransport: true } }, {}],
      ['sendmail', { smtp: { sendmail: true } }, {}],
      ['a URL that is none', { smtp: 'smtp.example.com' }, {}],
      ['the Hub mailbox capturing every mail', {}, { hub: { mailbox: true } }],
    ])('does nothing with %s, even when switched on', async (_what, email, root) => {
      const settings = { smtpCheck: { enabled: true }, ...email };
      expect(scheduled(settings, root)).toBe(false);
      await service(settings, root).check();
      expect(lines).toEqual([]);
    });

    it('runs with a Hub mailbox that only keeps copies', () => {
      expect(scheduled({ smtpCheck: true }, { hub: { mailbox: { mode: 'copy' } } })).toBe(true);
    });

    it('starts between 10 and 70 seconds after the application', () => {
      const delay = (CoreSmtpCheckService.prototype as any).startDelayMs;
      vi.spyOn(Math, 'random').mockReturnValueOnce(0).mockReturnValueOnce(0.999999);
      expect(delay()).toBe(10_000);
      expect(delay()).toBeLessThanOrEqual(70_000);
    });

    it('checks after the start delay and then every 24 hours, without keeping the process alive', () => {
      vi.useFakeTimers();
      const check = service({ smtp: access });
      const run = vi.spyOn(check, 'check').mockResolvedValue(undefined);
      check.onApplicationBootstrap();
      expect((check as any).timer.hasRef()).toBe(false);
      expect(run).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1000);
      expect(run).toHaveBeenCalledTimes(1);
      expect((check as any).timer.hasRef()).toBe(false);
      vi.advanceTimersByTime(DAY - 1);
      expect(run).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(1);
      expect(run).toHaveBeenCalledTimes(2);
      vi.advanceTimersByTime(DAY);
      expect(run).toHaveBeenCalledTimes(3);
    });

    it('never runs twice at the same time', async () => {
      const { port, seen } = await smtpServer();
      const check = service({ smtp: smtp(port) });
      await Promise.all([check.check(), check.check()]);
      expect(seen.connections).toBe(1);
      expect(lines).toEqual([OK]);
    });

    it('never throws, neither at the start nor in a check', async () => {
      const check = service({});
      vi.spyOn(check as any, 'smtpAccess').mockImplementation(() => {
        throw new Error(PASS);
      });
      expect(() => check.onApplicationBootstrap()).not.toThrow();
      await expect(check.check()).resolves.toBeUndefined();
      expect(lines).toEqual([]);
    });
  });

  describe('shutdown', () => {
    it('stops the timer', () => {
      vi.useFakeTimers();
      const check = service({ smtp: { host: 'smtp.example.com' } });
      check.onApplicationBootstrap();
      expect(vi.getTimerCount()).toBe(1);
      void check.onModuleDestroy();
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(3 * DAY);
      expect(lines).toEqual([]);
    });

    it('ends a running check at once, without a line, and starts no other', async () => {
      const { closed, port, sockets } = await silentServer();
      const check = service({ smtp: smtp(port) });
      check.timeoutMs = 60_000;
      const running = check.check();
      await vi.waitFor(() => expect(sockets).toHaveLength(1));

      await check.onModuleDestroy();
      await running;

      await vi.waitFor(() => expect(closed).toHaveLength(1));
      await check.check();
      expect(sockets).toHaveLength(1);
      expect(lines).toEqual([]);
    });
  });

  const options = { betterAuth: false, env: 'local', graphQl: false } as const;

  it('is registered and exported by CoreModule', () => {
    const module = CoreModule.forRoot(options);
    expect(module.providers).toContainEqual({ provide: CoreSmtpCheckService, useClass: CoreSmtpCheckService });
    expect(module.exports).toContain(CoreSmtpCheckService);
  });

  it('is replaced, not joined, by a subclass passed as override', () => {
    const { providers } = CoreModule.forRoot(options, { smtpCheck: { service: TestCheck } });
    expect(providers.filter((entry: any) => (entry.provide ?? entry) === CoreSmtpCheckService)).toEqual([
      { provide: CoreSmtpCheckService, useClass: TestCheck },
    ]);
  });
});
