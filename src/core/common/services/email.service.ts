import { createHash } from 'crypto';
import { Inject, Injectable, Logger, OnModuleDestroy, Optional } from '@nestjs/common';
import { createTransport } from 'nodemailer';
import type { SendMailOptions, Transporter } from 'nodemailer';
import type { Attachment } from 'nodemailer/lib/mailer';

import { isImpossibleSmtpTlsCombination } from '../helpers/config.helper.js';
import { isNonEmptyString, isTrue, returnFalse } from '../helpers/input.helper.js';
import { describeSendError, MailSendError } from '../helpers/logging.helper.js';
import { MailTransportOptions } from '../interfaces/server-options.interface.js';
import { HUB_EMAIL_CAPTURE } from '../../modules/hub/hub.constants.js';
import { ConfigService } from './config.service.js';
import { getMailOutbox, type QueuedMailAttachment, type QueuedSmtpMail } from './mail-outbox.registry.js';
import { TemplateService } from './template.service.js';
import type { IHubEmailCapture } from '../../modules/hub/interfaces/hub-config.interface.js';

/**
 * The From header of a name and an address. The name is quoted, so a comma or an umlaut in it is no problem; a quote
 * or a backslash inside it is escaped and a line break becomes a space — nodemailer 11 refuses a sender it cannot read
 * as one address, where earlier versions guessed.
 */
function formatSender(name: string, email: string): string {
  return `"${name.replace(/[\r\n]+/g, ' ').replace(/["\\]/g, '\\$&')}" <${email}>`;
}

/**
 * Email service
 */
@Injectable()
export class EmailService implements OnModuleDestroy {
  /**
   * Cached transporter to avoid creating new SMTP connections per email.
   * Reused as long as the SMTP config hasn't changed.
   */
  private cachedTransporter: Transporter | null = null;
  private cachedSmtpConfig: string | null = null;

  protected readonly emailServiceLogger = new Logger(EmailService.name);

  /** Once-per-process latch for the SMTP TLS warning — a per-send warning would be noise. */
  private smtpTlsWarningEmitted = false;

  /** Once-per-process latch for a Reply-To that is not a string. */
  private replyToWarningEmitted = false;

  /**
   * Inject services
   */
  constructor(
    protected configService: ConfigService,
    protected templateService: TemplateService,
    // Optional Hub mailbox hook. When the Hub mailbox is enabled it captures outgoing mail (and, in
    // capture mode, suppresses the actual send). Undefined otherwise — zero cost.
    @Optional() @Inject(HUB_EMAIL_CAPTURE) protected readonly emailCapture?: IHubEmailCapture,
  ) {}

  /**
   * Warn once when the SMTP port and TLS mode describe a connection that cannot be established.
   *
   * `secure: true` means implicit TLS, which only port 465 speaks. On 587 — the submission port,
   * which upgrades through STARTTLS — nodemailer sends a TLS ClientHello, the server answers with
   * an SMTP greeting, and OpenSSL reports `wrong version number`. This package's own `production`
   * profile shipped that pair, and because authentication mail is deliberately not awaited, the
   * API answered 200 while every message died in transport. It was found in production.
   *
   * Reported rather than corrected: a deployment may legitimately run submission on a non-standard
   * port, and silently overriding an explicit setting is how the original defect stayed invisible.
   * A warning names the problem without deciding it.
   */
  protected warnOnImpossibleSmtpTlsCombination(smtp: unknown): void {
    if (this.smtpTlsWarningEmitted || typeof smtp !== 'object' || smtp === null) {
      return;
    }

    const { port, secure } = smtp as { port?: unknown; secure?: unknown };
    if (typeof port !== 'number' || typeof secure !== 'boolean') {
      return;
    }

    if (!isImpossibleSmtpTlsCombination(port, secure)) {
      return;
    }

    this.smtpTlsWarningEmitted = true;
    this.emailServiceLogger.warn(
      `SMTP is configured with port ${port} and secure: ${secure}, a combination that cannot connect. ` +
        '`secure: true` starts TLS immediately, which only port 465 supports; port 587 and friends open in ' +
        'plaintext and upgrade via STARTTLS, which needs `secure: false`. Expect ' +
        '"wrong version number" from OpenSSL and NO outgoing mail — silently, because authentication mail ' +
        'is not awaited. Set SMTP_SECURE=false for port 587, or SMTP_PORT=465 to keep implicit TLS.',
    );
  }

  /**
   * The Reply-To of one mail (12.3.2+): the call's `replyTo`, else `email.defaultReplyTo`, else none. `false` (or an
   * empty string) sends this mail without one. A value that is not a string is dropped with a warning instead of
   * failing the mail: a misconfigured default must not stop password-reset or verification mail.
   */
  protected resolveReplyTo(replyTo: false | string | undefined): string | undefined {
    if (replyTo === false) {
      return undefined;
    }
    const value: unknown = replyTo ?? this.configService.getFastButReadOnly('email.defaultReplyTo');
    if (value === undefined || value === null) {
      return undefined;
    }
    if (typeof value === 'string') {
      return value.trim() || undefined;
    }
    if (!this.replyToWarningEmitted) {
      this.replyToWarningEmitted = true;
      this.emailServiceLogger.warn(
        `Reply-To ignored: expected an address string (email.defaultReplyTo / replyTo), got ${typeof value}.`,
      );
    }
    return undefined;
  }

  /**
   * Whether a mail sent with this transport configuration actually leaves the process (12.7.2, DEV-4131).
   *
   * nodemailer's `jsonTransport` and `streamTransport` only RENDER a mail: `sendMail()` resolves like a delivery, and
   * nothing is sent. A starter-based project uses `jsonTransport` locally whenever no `SMTP_HOST` is set, so a caller
   * that logs "sent" after `sendMail()` tells a developer a mail is on its way that never will be. Ask this before
   * claiming a delivery. A send the Hub mailbox captured answers `captured: true` instead — see `sendMail()`.
   *
   * @param smtp - The transport options to judge; defaults to `email.smtp` from the configuration.
   */
  public deliversMail(smtp: MailTransportOptions = this.configService.get('email.smtp')): boolean {
    if (typeof smtp !== 'object' || smtp === null) {
      return true;
    }
    const options = smtp as Record<string, unknown>;
    return !options.jsonTransport && !options.streamTransport;
  }

  onModuleDestroy(): void {
    if (this.cachedTransporter) {
      this.cachedTransporter.close();
      this.cachedTransporter = null;
      this.cachedSmtpConfig = null;
    }
  }

  /**
   * Send a mail
   */
  public async sendMail(
    recipients: string | string[],
    subject: string,
    config: {
      attachments?: Attachment[];
      html?: string;
      htmlTemplate?: string;
      /** Reply-To of this mail; overrides `email.defaultReplyTo`, `false` sends it without one (12.3.2+) */
      replyTo?: false | string;
      senderEmail?: string;
      senderName?: string;
      smtp?: MailTransportOptions;
      templateData?: { [key: string]: any };
      text?: string;
      textTemplate?: string;
    },
  ): Promise<any> {
    // Process config
    const { attachments, htmlTemplate, senderEmail, senderName, smtp, templateData, textTemplate } = {
      senderEmail: this.configService.getFastButReadOnly('email.defaultSender.email'),
      senderName: this.configService.getFastButReadOnly('email.defaultSender.name'),
      smtp: config.smtp || this.configService.get('email.smtp'),
      ...config,
    };

    let html = config.html;
    let text = config.text;

    // Check parameter
    isTrue(recipients);
    isNonEmptyString(subject);
    isNonEmptyString(senderName);
    isNonEmptyString(senderEmail);

    // Process text template
    if (htmlTemplate) {
      html = await this.templateService.renderTemplate(htmlTemplate, templateData);
    }

    // Process text template
    if (textTemplate) {
      text = await this.templateService.renderTemplate(textTemplate, templateData);
    }

    // Check if at lest one of text or html is set
    if (!isNonEmptyString(html, returnFalse)) {
      isNonEmptyString(text);
    }
    if (!isNonEmptyString(text, returnFalse)) {
      isNonEmptyString(html);
    }

    // Guard: JSONTransport silently discards all mail — block in production / staging
    // to prevent accidental misconfiguration that causes password-reset, 2FA, and
    // verification emails to vanish without error.
    // Uses truthy check (not strict === true) because nodemailer activates
    // JSONTransport for any truthy value of options.jsonTransport.
    const env = this.configService.getFastButReadOnly<string>('env');
    if (env === 'production' || env === 'staging') {
      if (typeof smtp === 'object' && smtp !== null && !!(smtp as Record<string, unknown>).jsonTransport) {
        throw new Error(
          'JSONTransport (jsonTransport: true) is not permitted in production/staging environments. ' +
            'It silently discards all outgoing email. Check email.smtp in your config.',
        );
      }
    }

    this.warnOnImpossibleSmtpTlsCombination(smtp);

    // Hub mailbox capture (Mailpit-style). Runs after templates are rendered, before the transport.
    // In capture mode it records the mail and suppresses the send (returns a jsonTransport-like ack).
    // Fully guarded: a broken mailbox hook must never break (or crash) the mail path.
    if (this.emailCapture) {
      let skipTransport = false;
      try {
        skipTransport = this.emailCapture.capture({
          from: formatSender(senderName, senderEmail),
          html,
          subject,
          templateName: htmlTemplate ?? textTemplate,
          text,
          to: Array.isArray(recipients) ? recipients.join(', ') : recipients,
        });
      } catch {
        /* mailbox capture must never break mail sending */
      }
      if (skipTransport) {
        return {
          accepted: Array.isArray(recipients) ? recipients : [recipients],
          captured: true,
          messageId: 'hub-mailbox',
          rejected: [],
        };
      }
    }

    // Send mail; without a Reply-To the header is left out entirely
    const replyTo = this.resolveReplyTo(config.replyTo);
    const to = Array.isArray(recipients) ? recipients : [recipients];

    // Mail outbox (`mailOutbox`, DEV-4433): stored first, delivered from the store and retried on a failure. A call with
    // a transport of its own (`config.smtp`) is sent directly: the outbox delivers with the configured transport and
    // never stores credentials.
    const outbox = config.smtp === undefined ? getMailOutbox() : undefined;
    if (outbox) {
      const receipt = await outbox.enqueue({
        ...(attachments?.length ? { attachments: await this.serializeAttachments(attachments) } : {}),
        from: formatSender(senderName, senderEmail),
        ...(html === undefined ? {} : { html }),
        ...(replyTo ? { replyTo } : {}),
        subject,
        ...(text === undefined ? {} : { text }),
        to,
      });
      return { accepted: to, messageId: receipt.messageId, outboxId: receipt.id, queued: true, rejected: [] };
    }

    return this.transport(smtp, {
      attachments,
      from: formatSender(senderName, senderEmail),
      html,
      ...(replyTo ? { replyTo } : {}),
      subject,
      text,
      to: recipients,
    });
  }

  /**
   * Deliver a mail the outbox stored, with the configured transport (`email.smtp`) — no template, no Hub capture, no
   * outbox. Throws what the transport throws; the outbox retries. `messageId` is the same on every attempt, so a mail
   * delivered twice after a takeover can be recognised as one.
   */
  public async deliverQueuedMail(mail: QueuedSmtpMail, messageId: string): Promise<any> {
    const smtp = this.configService.get('email.smtp');
    const env = this.configService.getFastButReadOnly<string>('env');
    if (
      (env === 'production' || env === 'staging') &&
      typeof smtp === 'object' &&
      smtp &&
      (smtp as any).jsonTransport
    ) {
      throw new Error('JSONTransport (jsonTransport: true) is not permitted in production/staging environments.');
    }
    this.warnOnImpossibleSmtpTlsCombination(smtp);
    return this.transport(smtp, {
      ...(mail.attachments?.length ? { attachments: mail.attachments as Attachment[] } : {}),
      from: mail.from,
      ...(mail.html === undefined ? {} : { html: mail.html }),
      messageId,
      ...(mail.replyTo ? { replyTo: mail.replyTo } : {}),
      subject: mail.subject,
      ...(mail.text === undefined ? {} : { text: mail.text }),
      to: mail.to,
    });
  }

  /**
   * Hand a mail to the transport. A failure is thrown without the recipient: a mail server quotes the address in its
   * answer, and a caller that only awaits the send leaves the error to the exception handler, which logs its message.
   * `code` and `responseCode` stay on the error ({@link MailSendError}).
   */
  protected async transport(smtp: MailTransportOptions, mail: SendMailOptions): Promise<any> {
    try {
      const info = await this.transporterFor(smtp).sendMail(mail);
      // A mail to several recipients succeeds as soon as one is accepted; the others are named in the result only
      if (info?.rejected?.length) {
        this.emailServiceLogger.warn(
          `${info.rejected.length} recipient(s) of a mail were refused, the others were accepted: ` +
            [...new Set((info.rejectedErrors ?? []).map(describeSendError))].join('; '),
        );
      }
      return info;
    } catch (error) {
      // Always a MailSendError: Node's error for a missing sendmail binary carries the recipient in `spawnargs`
      throw error instanceof MailSendError ? error : new MailSendError(error);
    }
  }

  /**
   * The transporter for a transport configuration, reused as long as the configuration does not change (no new SMTP
   * connection per mail). Keyed by a hash, so the credentials are not kept as a string in memory.
   */
  protected transporterFor(smtp: MailTransportOptions): Transporter {
    const smtpKey = createHash('sha256').update(JSON.stringify(smtp)).digest('hex');
    if (!this.cachedTransporter || this.cachedSmtpConfig !== smtpKey) {
      this.cachedTransporter = createTransport(smtp);
      this.cachedSmtpConfig = smtpKey;
    }
    return this.cachedTransporter;
  }

  /**
   * Attachments in a form the outbox can store: binary and streamed content as base64, text as it is, a `path` /
   * `href` kept (nodemailer reads it at delivery, so the file must still exist then).
   */
  protected async serializeAttachments(attachments: Attachment[]): Promise<QueuedMailAttachment[]> {
    const serialized: QueuedMailAttachment[] = [];
    for (const attachment of attachments) {
      const entry: QueuedMailAttachment = {
        ...(attachment.cid ? { cid: attachment.cid } : {}),
        ...(attachment.contentType ? { contentType: attachment.contentType } : {}),
        ...(attachment.filename !== undefined ? { filename: attachment.filename } : {}),
      };
      const content = attachment.content as unknown;
      if (Buffer.isBuffer(content)) {
        entry.content = content.toString('base64');
        entry.encoding = 'base64';
      } else if (typeof content === 'string') {
        entry.content = content;
        if (attachment.encoding) {
          entry.encoding = attachment.encoding;
        }
      } else if (content && typeof (content as any)[Symbol.asyncIterator] === 'function') {
        const chunks: Buffer[] = [];
        for await (const chunk of content as AsyncIterable<Buffer | string>) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        entry.content = Buffer.concat(chunks).toString('base64');
        entry.encoding = 'base64';
      } else if (typeof attachment.path === 'string') {
        entry.path = attachment.path;
      } else if (typeof (attachment as any).href === 'string') {
        entry.path = (attachment as any).href;
      }
      serialized.push(entry);
    }
    return serialized;
  }
}
