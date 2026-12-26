import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';

import { describeSendError, maskEmail, toSendError } from '../helpers/logging.helper.js';
import { ConfigService } from './config.service.js';

/**
 * The SDK as the lazy `import()` in {@link BrevoService.getClient} resolves it.
 *
 * Derived from the import EXPRESSION on purpose: TypeScript types an `import()` the way it is emitted —
 * the ESM build under `module: nodenext` (this repo; a native `import()`), the CJS build under
 * `module: commonjs` (a vendor project's tsconfig; rewritten to `require()`). A plain `import type`
 * resolves this file's own format instead, and `BrevoClient` has private members, so one build's class
 * is not assignable to the other's: whichever fixed choice is written breaks the other configuration.
 */
const loadBrevoSdk = () => import('@getbrevo/brevo');
type BrevoClient = InstanceType<Awaited<ReturnType<typeof loadBrevoSdk>>['BrevoClient']>;
type SendTransacEmailRequest = Parameters<BrevoClient['transactionalEmails']['sendTransacEmail']>[0];

/**
 * The part of the Brevo SDK client `BrevoService` calls — the return type of the overridable
 * {@link BrevoService.getClient}.
 *
 * Structural on purpose. The SDK's `BrevoClient` class differs between its CJS and ESM builds, and
 * which one the lazy import loads depends on the consumer's `module` setting, so neither can be named
 * in this package's declarations (TS2883 under `module: commonjs`). Either build's client satisfies
 * this, and so does a test double.
 */
export interface IBrevoSdkClient {
  transactionalEmails: {
    sendTransacEmail(request: object): Promise<unknown>;
  };
}

/**
 * Brevo service to send transactional emails
 *
 * ## Return contract
 *
 * Both send methods resolve to one of four things, and callers on security-critical paths
 * (verification, password reset, magic link) MUST distinguish them:
 *
 * | Value | Meaning |
 * |-------|---------|
 * | `false` | Rejected before sending — a required argument was missing |
 * | `'TEST_USER!'` | Recipient matched `brevo.exclude`, nothing was sent (by design) |
 * | `null` | The send FAILED. The error was logged, not thrown |
 * | otherwise | The Brevo `SendTransacEmailResponse` (`{ messageId?, messageIds? }`) |
 *
 * A `null` is the one that bites: treating "did not throw" as "was delivered" silently drops mail.
 * Set `brevo.throwOnError: true` if you would rather have the exception propagate.
 */
@Injectable()
export class BrevoService {
  brevoConfig: ConfigService['configFastButReadOnly']['brevo'];
  protected readonly logger = new Logger(BrevoService.name);
  private client: BrevoClient | undefined;

  constructor(protected configService: ConfigService) {
    this.brevoConfig = configService.configFastButReadOnly.brevo;
    if (!this.brevoConfig) {
      throw new Error('Brevo configuration not set!');
    }
  }

  /**
   * Send a transactional email via Brevo
   *
   * @param to - Recipient email address
   * @param templateId - Brevo template id
   * @param params - Template parameters. These are rendered SERVER-SIDE by the Brevo template
   *   engine, so any user-controlled value placed here is content-injection surface owned by
   *   whoever wrote the template — escape it there, or do not pass it.
   * @returns The Brevo response, `false` on missing input, `'TEST_USER!'` when excluded, `null` on failure
   */
  async sendMail(to: string, templateId: number, params?: object): Promise<unknown> {
    try {
      // Check input
      if (!to || !templateId) {
        return false;
      }

      // Exclude (test) users
      if (this.isExcluded(to)) {
        return 'TEST_USER!';
      }

      // Prepare data
      const request: SendTransacEmailRequest = {
        headers: this.buildIdempotencyHeaders(),
        // The public signature keeps the wider `object` so existing callers stay source-compatible;
        // the SDK narrowed its own field to an index-signature type in v6.
        params: params as Record<string, unknown>,
        templateId,
        to: [{ email: to }],
      };

      // Send email
      const client = await this.getClient();
      return await client.transactionalEmails.sendTransacEmail(request);
    } catch (error) {
      return this.handleSendError(error, to);
    }
  }

  /**
   * Send HTML mail
   *
   * @param to - Recipient email address
   * @param subject - Email subject
   * @param html - HTML body
   * @param options - Optional template parameters
   * @returns The Brevo response, `false` on missing input, `'TEST_USER!'` when excluded, `null` on failure
   */
  async sendHtmlMail(
    to: string,
    subject: string,
    html: string,
    options?: { params?: Record<string, string> },
  ): Promise<unknown> {
    try {
      // Check input
      if (!to || !subject || !html) {
        return false;
      }

      // Exclude (test) users
      if (this.isExcluded(to)) {
        return 'TEST_USER!';
      }

      // Prepare data
      const request: SendTransacEmailRequest = {
        headers: this.buildIdempotencyHeaders(),
        htmlContent: html,
        params: options?.params,
        sender: this.brevoConfig.sender,
        subject,
        to: [{ email: to }],
      };

      // Send email
      const client = await this.getClient();
      return await client.transactionalEmails.sendTransacEmail(request);
    } catch (error) {
      return this.handleSendError(error, to);
    }
  }

  /**
   * Builds the per-send idempotency header.
   *
   * The SDK retries POSTs on 408/429/5xx. Without a key, a retry issued after a response that was
   * actually delivered (but whose reply was lost) sends the mail twice. Brevo deduplicates on
   * `Idempotency-Key`.
   *
   * @returns Custom headers for the send request
   */
  protected buildIdempotencyHeaders(): Record<string, unknown> {
    return { 'Idempotency-Key': randomUUID() };
  }

  /**
   * Checks a recipient against `brevo.exclude` without inheriting the pattern's match state.
   *
   * Two traps live in this one line, and both have bitten:
   *
   * 1. `RegExp.prototype.test` ADVANCES `lastIndex` on a pattern carrying `g` or `y`. The config
   *    holds a single shared instance and projects declare it as `/…/gi`, so calling `.test()` on
   *    it directly answers true, false, true, … for the very same address — every second excluded
   *    recipient receives a real mail. Matching against a flagless copy keeps each call
   *    independent and leaves the configured pattern untouched.
   * 2. It must be read from `config`, never from `configFastButReadOnly`: assigning `lastIndex` on
   *    the frozen copy throws `TypeError: Cannot assign to read only property 'lastIndex'`.
   *    Point 1 removes the assignment, but the frozen object may still be a `deepFreeze`d clone
   *    whose flags differ, so the mutable side stays the source of truth.
   *
   * @param to - Recipient email address
   * @returns `true` when the recipient matches the configured exclude pattern
   */
  protected isExcluded(to: string): boolean {
    const exclude = this.configService.config?.brevo?.exclude;
    if (typeof exclude?.test !== 'function') {
      return false;
    }

    const stateless =
      exclude.global || exclude.sticky ? new RegExp(exclude.source, exclude.flags.replace(/[gy]/g, '')) : exclude;

    return stateless.test(to);
  }

  /**
   * Lazily constructs (and memoises) the Brevo SDK client.
   *
   * The import is dynamic on purpose: `@getbrevo/brevo` pulls in ~580 CommonJS modules, and
   * `BrevoService` is re-exported from the package barrel. A static import would put that cost on
   * every consumer's cold start, including the majority that never configure Brevo at all.
   *
   * @returns The memoised SDK client
   */
  protected async getClient(): Promise<IBrevoSdkClient> {
    if (!this.client) {
      const { BrevoClient: BrevoClientCtor } = await loadBrevoSdk();
      this.client = new BrevoClientCtor({
        apiKey: this.brevoConfig.apiKey,
        // The SDK defaults to 2 retries honouring `Retry-After` with a 60 s cap PER attempt, and to
        // no timeout at all. Both send methods are awaited inside request handlers, so those
        // defaults let a rate-limited Brevo park a user-facing request for roughly two minutes.
        maxRetries: this.brevoConfig.maxRetries ?? 0,
        timeoutInSeconds: this.brevoConfig.timeoutInSeconds ?? 10,
      });
    }
    return this.client;
  }

  /**
   * Logs a failed send through the Nest logger and applies the configured failure policy.
   *
   * @param error - The thrown SDK error
   * @param to - Recipient, logged masked
   * @returns `null` (the historical contract) unless `brevo.throwOnError` is set
   * @throws When `brevo.throwOnError` is `true`: a `MailSendError` with the codes of the SDK error, without its message
   */
  protected handleSendError(error: unknown, to: string): null {
    this.logger.error(`Brevo sendTransacEmail failed for ${maskEmail(to)}: ${describeSendError(error)}`);
    if (this.brevoConfig.throwOnError) {
      throw toSendError(error);
    }
    // Return null if error
    return null;
  }
}
