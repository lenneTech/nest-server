import { createHash } from 'crypto';
import { Inject, Injectable, Logger, OnModuleDestroy, Optional } from '@nestjs/common';
import nodemailer = require('nodemailer');
import { Attachment } from 'nodemailer/lib/mailer';

import { isImpossibleSmtpTlsCombination } from '../helpers/config.helper';
import { isNonEmptyString, isTrue, returnFalse } from '../helpers/input.helper';
import { describeSendError, MailSendError } from '../helpers/logging.helper';
import { MailTransportOptions } from '../interfaces/server-options.interface';
import { HUB_EMAIL_CAPTURE } from '../../modules/hub/hub.constants';
import { ConfigService } from './config.service';
import { TemplateService } from './template.service';
import type { IHubEmailCapture } from '../../modules/hub/interfaces/hub-config.interface';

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
  private cachedTransporter: nodemailer.Transporter | null = null;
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
   * The Reply-To of one mail (11.43.6+): the call's `replyTo`, else `email.defaultReplyTo`, else none. `false` (or an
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
      /** Reply-To of this mail; overrides `email.defaultReplyTo`, `false` sends it without one (11.43.6+) */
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

    // Reuse transporter if SMTP config hasn't changed (avoids creating new connections per email)
    // Use hash instead of raw JSON to avoid keeping credentials as a string in memory
    const smtpKey = createHash('sha256').update(JSON.stringify(smtp)).digest('hex');
    if (!this.cachedTransporter || this.cachedSmtpConfig !== smtpKey) {
      this.cachedTransporter = nodemailer.createTransport(smtp);
      this.cachedSmtpConfig = smtpKey;
    }

    // Send mail; without a Reply-To the header is left out entirely
    const replyTo = this.resolveReplyTo(config.replyTo);
    return this.transport(this.cachedTransporter, {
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
   * Hand a mail to the transport. A failure is thrown without the recipient: a mail server quotes the address in its
   * answer, and a caller that only awaits the send leaves the error to the exception handler, which logs its message.
   * `code` and `responseCode` stay on the error ({@link MailSendError}).
   */
  protected async transport(transporter: nodemailer.Transporter, mail: nodemailer.SendMailOptions): Promise<any> {
    try {
      const info = await transporter.sendMail(mail);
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
}
