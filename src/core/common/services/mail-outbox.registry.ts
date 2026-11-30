/**
 * How `EmailService` hands a mail to the outbox (`mailOutbox` config, DEV-4433) without importing the module: the
 * module registers itself here when it starts. Nothing is registered without a `mailOutbox` configuration, and
 * `EmailService` then sends directly, as before.
 *
 * Import-free leaf (types only).
 */

/** An attachment as stored: serializable, its content base64 when it was binary */
export interface QueuedMailAttachment {
  cid?: string;
  content?: string;
  contentType?: string;
  encoding?: string;
  filename?: string | false;
  /** A file path or URL nodemailer reads at delivery — it must still exist then */
  path?: string;
}

/** A rendered SMTP mail as the outbox stores it — everything nodemailer needs except the transport */
export interface QueuedSmtpMail {
  attachments?: QueuedMailAttachment[];
  from: string;
  html?: string;
  replyTo?: string;
  subject: string;
  text?: string;
  to: string[];
}

/** What the outbox answers for a stored mail */
export interface QueuedMailReceipt {
  /** The outbox entry */
  id: string;
  /** The Message-ID the mail is delivered with — the same on every attempt */
  messageId: string;
}

export interface MailOutbox {
  /** Store a rendered mail for delivery; resolves once it is stored, not once it is delivered */
  enqueue(mail: QueuedSmtpMail): Promise<QueuedMailReceipt>;
}

let outbox: MailOutbox | undefined;

/** Set by the mail outbox module when it starts, cleared when it stops */
export function setMailOutbox(value: MailOutbox | undefined): void {
  outbox = value;
}

export function getMailOutbox(): MailOutbox | undefined {
  return outbox;
}
