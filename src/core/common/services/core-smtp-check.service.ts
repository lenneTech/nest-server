import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { Socket } from 'node:net';
import { createTransport } from 'nodemailer';

import { isHubMailboxCapturing } from '../../modules/hub/hub-config.helper.js';
import { resolveAppUrlFromConfig } from '../helpers/cookies.helper.js';
import { ISmtpCheck, MailTransportOptions } from '../interfaces/server-options.interface.js';
import { ConfigService } from './config.service.js';

/** The mail servers the check signs in to unless `email.smtpCheck.hosts` names others */
export const SMTP_CHECK_DEFAULT_HOSTS: readonly string[] = ['smtp-relay.brevo.com'];

const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** How long a finished connection may take to say goodbye before it is cut */
const CLOSE_GRACE_MS = 2000;
const REPORTABLE_HOST = /^[a-z0-9](?:[a-z0-9.-]{0,98}[a-z0-9])?$/;
/** Log collectors drop lines with these words as noise of probes, so a line containing one would only look reported */
const FILTERED_WORDS = /health|ping|favicon/;
const REPORTABLE_CODE = /^[A-Z0-9_]{1,32}$/;

/** The SMTP access of the configuration, as nodemailer reads it */
interface SmtpAccess {
  /** The host as it is compared and reported */
  host: string;
  options: Record<string, unknown>;
}

/**
 * Opt-in (`email.smtpCheck`, off by default): signs in to the configured mail server shortly after the start and then
 * every 24 hours, without sending a mail. A system that rarely sends mail otherwise finds out about a revoked or expired SMTP access when
 * a password reset does not arrive, and a provider may expire an access nobody uses.
 *
 * Every check writes exactly one line in a fixed format, made for monitoring:
 *
 * `mail-check v1 host=smtp-relay.brevo.com login=ok from=ok code=-`
 *
 * - `login`: `ok`, `fail`, or `skipped` for a host outside `email.smtpCheck.hosts` (no connection is made)
 * - `from`: `missing` without the address or name of a sender, or without an address for the links in mails
 * - `code`: the error code of a failed sign-in (`EAUTH`, `ETIMEDOUT`), else `-`
 *
 * The connection is always encrypted: without `secure` the check insists on STARTTLS, also where `requireTLS` is off.
 * Neither the account nor the text of an error is ever logged: a mail server may quote the user name in its answer.
 * Each replica checks for itself. A subclass replaces the service through `ICoreModuleOverrides.smtpCheck`; provided in
 * a module of the project it would run next to this one.
 */
@Injectable()
export class CoreSmtpCheckService implements OnApplicationBootstrap, OnModuleDestroy {
  protected readonly logger = new Logger('MailCheck');
  /** Upper limit of one sign-in, from the name lookup to the answer */
  protected timeoutMs = 30_000;
  protected running?: Promise<void>;
  protected timer?: ReturnType<typeof setTimeout>;
  protected readonly shutdown = new AbortController();

  constructor(protected readonly configService: ConfigService) {}

  onApplicationBootstrap(): void {
    try {
      if (this.isEnabled() && this.smtpAccess()) {
        this.schedule(this.startDelayMs());
      }
    } catch {
      // The check must never stop the start; what is wrong with the configuration shows when a mail is sent
    }
  }

  async onModuleDestroy(): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.shutdown.abort();
    await this.running;
  }

  /** One check now; joins the one that is running. Never rejects. */
  check(): Promise<void> {
    this.running ??= this.runCheck().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  /** 10 to 70 seconds, so replicas started together do not sign in at the same moment */
  protected startDelayMs(): number {
    return 10_000 + Math.floor(Math.random() * 60_000);
  }

  protected schedule(delayMs: number): void {
    this.timer = setTimeout(() => {
      this.schedule(CHECK_INTERVAL_MS);
      void this.check();
    }, delayMs);
    this.timer.unref();
  }

  /** Off unless `email.smtpCheck` is `true` or an object; `enabled` in the object must then be `true` or left out */
  protected isEnabled(): boolean {
    const config = this.configService.getFastButReadOnly<boolean | ISmtpCheck>('email.smtpCheck');
    if (typeof config !== 'object' || config === null) {
      return config === true;
    }
    return config.enabled === undefined || config.enabled === true;
  }

  /**
   * The SMTP access mails are sent with. `undefined` when no mail leaves over SMTP (nothing configured, another
   * transport, the Hub mailbox capturing every mail) or when the host cannot be written into the line.
   */
  protected smtpAccess(): SmtpAccess | undefined {
    const smtp = this.configService.get<MailTransportOptions>('email.smtp');
    if (!smtp || isHubMailboxCapturing(this.configService.getFastButReadOnly('hub'))) {
      return undefined;
    }
    // nodemailer resolves a connection URL and a `service` name; creating a transport opens no connection
    const quiet = typeof smtp === 'object' ? { ...smtp, logger: false } : smtp;
    const { name, options } = createTransport(quiet as MailTransportOptions).transporter as unknown as {
      name: string;
      options: Record<string, unknown>;
    };
    if ((name !== 'SMTP' && name !== 'SMTP (pool)') || typeof options.host !== 'string') {
      return undefined;
    }
    const host = normalizeHost(options.host);
    return REPORTABLE_HOST.test(host) && !FILTERED_WORDS.test(host) ? { host, options } : undefined;
  }

  protected allowedHosts(): string[] {
    const config = this.configService.getFastButReadOnly<boolean | ISmtpCheck>('email.smtpCheck');
    const hosts: unknown = typeof config === 'object' ? config?.hosts : undefined;
    // One environment variable carries the list as text
    const list = typeof hosts === 'string' ? hosts.split(',') : Array.isArray(hosts) ? hosts : SMTP_CHECK_DEFAULT_HOSTS;
    return list.map((host) => normalizeHost(String(host)));
  }

  /** Whether a mail would have a sender and its links an address to point to */
  protected hasSenderAndLink(): boolean {
    const isSet = (value: unknown) => typeof value === 'string' && !!value.trim();
    return (
      isSet(this.configService.getFastButReadOnly('email.defaultSender.email')) &&
      // sendMail() refuses a mail without a sender name
      isSet(this.configService.getFastButReadOnly('email.defaultSender.name')) &&
      (isSet(resolveAppUrlFromConfig(this.configService)) ||
        ['betterAuth.emailVerification.passwordResetLink', 'email.passwordResetLink'].some((key) =>
          /^\s*https?:\/\//i.test(String(this.configService.getFastButReadOnly(key) ?? '')),
        ))
    );
  }

  protected async runCheck(): Promise<void> {
    try {
      const access = this.shutdown.signal.aborted ? undefined : this.smtpAccess();
      if (!access) {
        return;
      }
      let login = 'skipped';
      let code = '-';
      if (this.allowedHosts().includes(access.host)) {
        try {
          await this.signIn(access.options);
          login = 'ok';
        } catch (error) {
          login = 'fail';
          const errorCode = (error as { code?: unknown } | undefined)?.code;
          code = typeof errorCode === 'string' && REPORTABLE_CODE.test(errorCode) ? errorCode : '-';
        }
      }
      // A sign-in the shutdown cut off says nothing about the access
      if (!this.shutdown.signal.aborted) {
        const from = this.hasSenderAndLink() ? 'ok' : 'missing';
        this.logger.log(`mail-check v1 host=${access.host} login=${login} from=${from} code=${code}`);
      }
    } catch {
      // Never the error itself: it may quote the configuration
    }
  }

  /** Signs in and leaves again. Rejects with nodemailer's error, at the latest after `timeoutMs` or at the shutdown. */
  protected async signIn(options: Record<string, unknown>): Promise<void> {
    const stepTimeout = Math.min(10_000, this.timeoutMs);
    const socket = checkSocket(options.localAddress as string | undefined, stepTimeout);

    const transporter = createTransport({
      ...options,
      connectionTimeout: stepTimeout,
      // Protocol logging of the mail transport would write the account into the log
      debug: false,
      dnsTimeout: stepTimeout,
      // Without it a server that offers no AUTH, or a configuration without an account, counts as signed in
      forceAuth: true,
      greetingTimeout: stepTimeout,
      // Encrypted or not at all, whatever the configuration says: this sign-in repeats every day on its own. A server
      // without STARTTLS fails before the credentials are sent; `secure` connections are encrypted from the start.
      ignoreTLS: false,
      logger: false,
      opportunisticTLS: false,
      pool: false,
      requireTLS: true,
      secured: undefined,
      service: undefined,
      socket,
      socketTimeout: stepTimeout,
      transactionLog: false,
      url: undefined,
    } as MailTransportOptions);
    // An error event without a listener would end the process
    transporter.on('error', () => undefined);

    let deadline: ReturnType<typeof setTimeout> | undefined;
    let onShutdown: (() => void) | undefined;
    let signedIn = false;
    try {
      await Promise.race([
        transporter.verify(),
        new Promise<never>((_resolve, reject) => {
          const giveUp = () => reject(Object.assign(new Error('SMTP check timed out'), { code: 'ETIMEDOUT' }));
          deadline = setTimeout(giveUp, this.timeoutMs);
          onShutdown = giveUp;
          this.shutdown.signal.addEventListener('abort', giveUp, { once: true });
        }),
      ]);
      signedIn = true;
    } finally {
      clearTimeout(deadline);
      this.shutdown.signal.removeEventListener('abort', onShutdown);
      transporter.close();
      if (signedIn) {
        // verify() has sent QUIT; let the server answer it
        const cut = setTimeout(() => socket.destroy(), CLOSE_GRACE_MS);
        cut.unref();
        socket.unref();
        socket.once('close', () => clearTimeout(cut));
      } else {
        socket.destroy();
      }
    }
  }
}

/**
 * A socket of our own, so a server that never finishes can be cut off: nodemailer hands out none. It opens the
 * connection as nodemailer does without one, from `localAddress` and with more than Node's 250 ms for each address of
 * a name.
 */
function checkSocket(localAddress: string | undefined, timeoutMs: number): Socket {
  const socket = new Socket();
  const connect = socket.connect.bind(socket);
  socket.connect = ((port: number, host: string, connected: () => void) =>
    connect(
      { autoSelectFamilyAttemptTimeout: Math.max(10, Math.floor(timeoutMs / 4)), host, localAddress, port },
      connected,
    )) as Socket['connect'];
  socket.on('error', () => undefined);
  return socket;
}

function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/\.$/, '');
}
