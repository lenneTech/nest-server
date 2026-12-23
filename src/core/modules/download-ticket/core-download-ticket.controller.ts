import type { Readable } from 'node:stream';

import { Controller, Get, HttpException, Logger, Param, Req, Res } from '@nestjs/common';
import { ApiOperation, ApiParam, ApiProduces, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';

import { Roles } from '../../common/decorators/roles.decorator.js';
import { RoleEnum } from '../../common/enums/role.enum.js';
import { downloadAbortSignal, isResponseGone } from '../../common/helpers/client-gone.helper.js';
import { buildContentDisposition } from '../../common/helpers/content-disposition.helper.js';
import { LtnsErrors } from '../error-code/error-codes.js';
import { SkipTenantCheck } from '../tenant/core-tenant.decorators.js';
import {
  downloadTicketPageHeaders,
  downloadTicketPageNonce,
  renderDownloadTicketInvalidPage,
} from './core-download-ticket-page.helper.js';
import { CoreDownloadTicketService, type ResolvedDownloadContent } from './core-download-ticket.service.js';

const logger = new Logger('CoreDownloadTicketController');

/**
 * The redeem route of the download tickets (`downloadTickets` config): `GET /downloads/<token>` answers the content
 * the ticket's producer builds, once.
 *
 * Public (`S_EVERYONE`): the token is the authorization, and a browser download carries no `Authorization` header.
 * The service claims the ticket, loads its user again and checks its tenant again before the producer runs; a session
 * of another user that came along does not count. `@SkipTenantCheck()`: the tenant comes from the ticket, never from a
 * header. An API token is refused here like on every route without `@ApiTokenScopes()`.
 *
 * `HEAD` is answered 405 without touching the ticket — Express would otherwise run this GET handler for it and a link
 * checker would use the link up.
 *
 * A browser that opens an invalid link gets an HTML page instead of the JSON 404 (`downloadTickets.invalidLinkPage`,
 * 12.20.0): {@link answersWithInvalidLinkPage}, {@link invalidLinkPageLocale}, {@link sendInvalidLinkPage}.
 */
@ApiTags('downloads')
@Controller('downloads')
@Roles(RoleEnum.S_EVERYONE)
@SkipTenantCheck()
export class CoreDownloadTicketController {
  constructor(protected readonly downloadTicketService: CoreDownloadTicketService) {}

  @ApiOperation({
    description:
      'Answers the content of a one-time download link with `Content-Disposition: attachment`. The link works once and ' +
      'expires after a few minutes; an unknown, used or expired link answers 404 (#LTNS_0504), as an HTML page when ' +
      'the request prefers text/html (a browser opening the link).',
    summary: 'Download through a one-time link',
  })
  @ApiParam({ description: 'The token of the link', name: 'token' })
  @ApiProduces('application/octet-stream', 'text/html')
  @ApiResponse({ description: 'The content', status: 200 })
  @ApiResponse({ description: 'Unknown, used or expired link (#LTNS_0504)', status: 404 })
  @Get(':token')
  async redeem(@Param('token') token: string, @Req() req: Request, @Res() res: Response): Promise<void> {
    if (req.method === 'HEAD') {
      res.setHeader('Allow', 'GET');
      res.status(405).end();
      return;
    }
    let content: ResolvedDownloadContent;
    try {
      content = await this.downloadTicketService.redeem(token, { request: req, signal: downloadAbortSignal(res) });
    } catch (error) {
      if (this.answersWithInvalidLinkPage(error, req)) {
        await this.sendInvalidLinkPage(req, res);
        return;
      }
      throw error;
    }
    this.send(content, res);
  }

  /**
   * Whether a refusal is answered with the HTML page instead of the JSON 404: the link is invalid (`#LTNS_0504`, one
   * answer for unknown, used, expired and no longer authorized), the page is on (`downloadTickets.invalidLinkPage`), and
   * the request prefers HTML over JSON. A browser that opens the link does; `fetch()`, curl and apps send `Accept: *` +
   * `/*` and keep the JSON. Any other error (a producer's own `HttpException`) keeps its answer
   */
  protected answersWithInvalidLinkPage(error: unknown, req: Request): boolean {
    if (!this.downloadTicketService.invalidLinkPage.enabled || !isInvalidLinkRefusal(error)) {
      return false;
    }
    return typeof req.accepts === 'function' && req.accepts(['application/json', 'text/html']) === 'text/html';
  }

  /** The language of the page: the best match for the request's `Accept-Language`, else `defaultLocale` */
  protected invalidLinkPageLocale(req: Request): string {
    const page = this.downloadTicketService.invalidLinkPage;
    const match = typeof req.acceptsLanguages === 'function' ? req.acceptsLanguages(page.locales) : false;
    return typeof match === 'string' && page.texts[match] ? match : page.defaultLocale;
  }

  /**
   * Send the page for an invalid link: 404, never cached, loads nothing. Override it to render a page of your own (a
   * template, your branding, a link back to the app) and keep three things: the status 404, `Cache-Control: no-store`
   * and one page for every refusal — the page must tell nobody more than the JSON answer does. May be async (a
   * rendered template); the route waits for it
   */
  protected sendInvalidLinkPage(req: Request, res: Response): Promise<void> | void {
    const page = this.downloadTicketService.invalidLinkPage;
    const locale = this.invalidLinkPageLocale(req);
    const nonce = downloadTicketPageNonce();
    res
      .status(404)
      .set(downloadTicketPageHeaders(nonce))
      .send(renderDownloadTicketInvalidPage({ locale, nonce, styles: page.styles, texts: page.texts[locale] }));
  }

  /** Send a redeemed download: as an attachment, never cached, never sniffed or rendered by the browser */
  protected send(content: ResolvedDownloadContent, res: Response): void {
    res.setHeader('Content-Type', content.contentType);
    res.setHeader('Content-Disposition', buildContentDisposition(content.filename));
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (content.size !== undefined) {
      res.setHeader('Content-Length', String(content.size));
    }
    if (content.buffer) {
      res.end(content.buffer);
      return;
    }
    if (content.stream) {
      this.pipe(content.stream, res);
      return;
    }
    res.end();
  }

  /**
   * Pipe a producer's stream: released when the client goes, an error before the first byte answered 500, one after
   * it ends the connection (the client sees an incomplete download)
   */
  protected pipe(stream: Readable, res: Response): void {
    const release = () => {
      if (!stream.destroyed) {
        stream.destroy();
      }
    };
    if (isResponseGone(res)) {
      release();
      return;
    }
    const fail = (error: Error | null | undefined) => {
      logger.error(`Download stream failed: ${error?.message ?? 'closed before it was sent'}`);
      if (res.headersSent) {
        res.destroy();
        return;
      }
      for (const header of ['Content-Disposition', 'Content-Length', 'Content-Type']) {
        res.removeHeader(header);
      }
      res.status(500).json({ error: 'Internal Server Error', message: 'The download failed', statusCode: 500 });
    };
    if (stream.errored || stream.destroyed) {
      // Failed (a file that is gone) or closed before the route got to it: piping it would never end the response
      release();
      fail(stream.errored);
      return;
    }
    res.on('close', release);
    stream.on('error', (error: Error) => {
      if (!isResponseGone(res)) {
        fail(error);
      }
    });
    stream.pipe(res);
  }
}

/** The refusal the service answers for every invalid link: 404 `#LTNS_0504` */
function isInvalidLinkRefusal(error: unknown): boolean {
  return (
    error instanceof HttpException &&
    error.getStatus() === 404 &&
    error.message.includes(LtnsErrors.DOWNLOAD_TICKET_INVALID.code)
  );
}
