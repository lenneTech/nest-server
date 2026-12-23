/**
 * The HTML page for an invalid download link (`downloadTickets.invalidLinkPage`, 12.20.0): reading the configuration,
 * the page itself, and the redeem route's choice between page and JSON.
 *
 * The route is driven with real Express request objects (`express.request` as prototype), so `req.accepts()` and
 * `req.acceptsLanguages()` negotiate exactly as in the application — a fake that answers what the test wants would
 * prove nothing about which client gets which answer.
 */
import { EventEmitter } from 'node:events';

import { ForbiddenException, NotFoundException } from '@nestjs/common';
import express from 'express';
import type { Request, Response } from 'express';
import { describe, expect, it } from 'vitest';

import { CoreDownloadTicketController } from '../../src/core/modules/download-ticket/core-download-ticket.controller';
import {
  DOWNLOAD_TICKET_PAGE_TEXTS,
  downloadTicketPageHeaders,
  renderDownloadTicketInvalidPage,
  resolveDownloadTicketInvalidLinkPage,
} from '../../src/core/modules/download-ticket/core-download-ticket-page.helper';
import type { CoreDownloadTicketService } from '../../src/core/modules/download-ticket/core-download-ticket.service';
import { ErrorCode } from '../../src/core/modules/error-code/error-codes';

/** What a browser sends when it opens a link */
const BROWSER_ACCEPT = 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8';

function browserRequest(headers: Record<string, string>): Request {
  return Object.assign(Object.create(express.request), { headers, method: 'GET' }) as Request;
}

interface Captured {
  body?: string;
  headers: Record<string, string>;
  status?: number;
}

function fakeResponse(): { captured: Captured; res: Response } {
  const captured: Captured = { headers: {} };
  // An EventEmitter: the route listens on the response to notice a client that leaves (downloadAbortSignal())
  const res = Object.assign(new EventEmitter(), {
    send(body: string) {
      captured.body = body;
      return res;
    },
    set(headers: Record<string, string>) {
      Object.assign(captured.headers, headers);
      return res;
    },
    status(code: number) {
      captured.status = code;
      return res;
    },
  });
  return { captured, res: res as unknown as Response };
}

/** The route over a service whose redeem() throws `error`, with the page read from `config` */
function routeThatRefuses(error: unknown, config?: unknown) {
  const page = resolveDownloadTicketInvalidLinkPage(config);
  const service = {
    invalidLinkPage: page,
    redeem: async () => {
      throw error;
    },
  } as unknown as CoreDownloadTicketService;
  return new CoreDownloadTicketController(service);
}

const invalid = () => new NotFoundException(ErrorCode.DOWNLOAD_TICKET_INVALID);
const TOKEN = 'a'.repeat(43);

describe('download tickets: page for an invalid link', () => {
  describe('resolveDownloadTicketInvalidLinkPage()', () => {
    it('is on by default with German and English, English as default language', () => {
      const page = resolveDownloadTicketInvalidLinkPage(undefined);
      expect(page).toMatchObject({ defaultLocale: 'en', enabled: true, locales: ['en', 'de'], problems: [] });
      expect(page.texts.de).toEqual(DOWNLOAD_TICKET_PAGE_TEXTS.de);
      expect(page.texts.en.message).toBe('The download link is invalid, was already used or has expired.');
      expect(resolveDownloadTicketInvalidLinkPage(true).enabled).toBe(true);
      expect(resolveDownloadTicketInvalidLinkPage({}).enabled).toBe(true);
    });

    it('is off with false or enabled: false', () => {
      expect(resolveDownloadTicketInvalidLinkPage(false).enabled).toBe(false);
      expect(resolveDownloadTicketInvalidLinkPage({ enabled: false, texts: { de: { title: 'x' } } }).enabled).toBe(
        false,
      );
    });

    it('merges project texts over the built-in ones and adds languages', () => {
      const page = resolveDownloadTicketInvalidLinkPage({
        defaultLocale: 'DE',
        texts: {
          de: { hint: 'Bitte fordern Sie den Download im Portal neu an.' },
          fr: { message: 'Ce lien ne fonctionne plus.', title: 'Lien expiré' },
          'PT-BR': { hint: 'Peça o download novamente.', message: 'O link expirou.', title: 'Link expirado' },
        },
      });
      expect(page.problems).toEqual([]);
      expect(page.defaultLocale).toBe('de');
      expect(page.locales).toEqual(['de', 'en', 'fr', 'pt-br']);
      expect(page.texts.de).toEqual({
        ...DOWNLOAD_TICKET_PAGE_TEXTS.de,
        hint: 'Bitte fordern Sie den Download im Portal neu an.',
      });
      // A new language takes what it leaves out from the default language
      expect(page.texts.fr).toEqual({
        hint: 'Bitte fordern Sie den Download im Portal neu an.',
        message: 'Ce lien ne fonctionne plus.',
        title: 'Lien expiré',
      });
      expect(page.texts['pt-br'].title).toBe('Link expirado');
    });

    it('ignores what it cannot read and names it, without switching the page off', () => {
      const page = resolveDownloadTicketInvalidLinkPage({
        defaultLocale: 'ja',
        styles: 42,
        texts: { 'not a tag': { title: 'x' }, de: { color: 'red', title: '' }, en: 'Expired', fr: { title: 7 } },
      });
      expect(page.enabled).toBe(true);
      expect(page.defaultLocale).toBe('en');
      expect(page.styles).toBe('');
      expect(page.texts.de).toEqual(DOWNLOAD_TICKET_PAGE_TEXTS.de);
      expect(page.texts.en).toEqual(DOWNLOAD_TICKET_PAGE_TEXTS.en);
      expect(page.problems).toHaveLength(7);
      expect(page.problems.join('\n')).toMatch(/"not a tag" is no language tag/);
      expect(page.problems.join('\n')).toMatch(/texts\.de\.color is not a text/);
      expect(page.problems.join('\n')).toMatch(/defaultLocale must name a language/);
      expect(resolveDownloadTicketInvalidLinkPage({ texts: ['x'] }).problems).toHaveLength(1);
      expect(resolveDownloadTicketInvalidLinkPage('yes').problems).toHaveLength(1);
    });
  });

  describe('the page', () => {
    /**
     * @regression   12.20.0 — the page shows texts from configuration; unescaped, a text with markup (a translation
     *   tool's output, an environment variable) would put HTML into a page on the API's origin.
     * @seen-failing Return the value unchanged from escapeHtml() in
     *   src/core/modules/download-ticket/core-download-ticket-page.helper.ts — registered as mutation
     *   `download-page-texts-unescaped` in tests/regression-mutations.json.
     */
    it('escapes every text and keeps the CSS inside its style element', () => {
      const html = renderDownloadTicketInvalidPage({
        locale: 'de"><script>',
        nonce: 'n0nce',
        styles: 'body{color:red}</style><script>alert(1)</script>',
        texts: { hint: '<b>bold</b>', message: 'a & b', title: '<script>alert(1)</script>' },
      });
      expect(html).not.toContain('<script>');
      expect(html).toContain('<h1>&lt;script&gt;alert(1)&lt;/script&gt;</h1>');
      expect(html).toContain('<p>a &amp; b</p>');
      expect(html).toContain('<html lang="de&quot;&gt;&lt;script&gt;">');
      expect(html).toContain('<style nonce="n0nce">');
      expect(html.match(/<\/style>/g)).toHaveLength(1);
    });

    it('is never cached, never framed and loads nothing but its own style element', () => {
      const headers = downloadTicketPageHeaders('n0nce');
      expect(headers['Cache-Control']).toBe('no-store');
      expect(headers['Content-Security-Policy']).toMatch(/^default-src 'none'; style-src 'nonce-n0nce';/);
      expect(headers['Content-Security-Policy']).toContain("frame-ancestors 'none'");
      expect(headers.Vary).toBe('Accept, Accept-Language');
      expect(headers['Content-Type']).toBe('text/html; charset=utf-8');
    });
  });

  describe('the redeem route', () => {
    it('answers a browser 404 with the page in its language', async () => {
      const { captured, res } = fakeResponse();
      await routeThatRefuses(invalid()).redeem(
        TOKEN,
        browserRequest({ accept: BROWSER_ACCEPT, 'accept-language': 'de-DE,de;q=0.9,en;q=0.8' }),
        res,
      );
      expect(captured.status).toBe(404);
      expect(captured.headers['Content-Type']).toBe('text/html; charset=utf-8');
      expect(captured.body).toContain('<html lang="de">');
      expect(captured.body).toContain(`<h1>${DOWNLOAD_TICKET_PAGE_TEXTS.de.title}</h1>`);
      expect(captured.headers['Content-Security-Policy']).toContain(
        captured.body!.match(/<style nonce="([^"]+)">/)![1],
      );
    });

    it('picks the best configured language and falls back to the default one', async () => {
      const route = routeThatRefuses(invalid(), { texts: { fr: { title: 'Lien expiré' } } });
      for (const [language, lang] of [
        ['fr-CH,fr;q=0.9', 'fr'],
        ['ja,ko;q=0.5', 'en'],
        ['', 'en'],
      ] as const) {
        const { captured, res } = fakeResponse();
        await route.redeem(TOKEN, browserRequest({ accept: BROWSER_ACCEPT, 'accept-language': language }), res);
        expect(captured.body, `Accept-Language "${language}"`).toContain(`<html lang="${lang}">`);
      }
    });

    /**
     * @regression   12.20.0 — only a request that prefers HTML gets the page; an app, `fetch()` or curl (`Accept: *` +
     *   `/*`) parses the JSON `#LTNS_0504` and would get a document it cannot read.
     * @seen-failing Answer every invalid link with the page in answersWithInvalidLinkPage() in
     *   src/core/modules/download-ticket/core-download-ticket.controller.ts — registered as mutation
     *   `download-page-for-json-clients` in tests/regression-mutations.json.
     */
    it('keeps the JSON answer for clients that do not prefer HTML', async () => {
      for (const accept of ['*/*', 'application/json', 'application/json, text/plain, */*', undefined]) {
        const { captured, res } = fakeResponse();
        const route = routeThatRefuses(invalid());
        await expect(
          route.redeem(TOKEN, browserRequest(accept ? { accept } : {}), res),
          `Accept: ${accept}`,
        ).rejects.toBeInstanceOf(NotFoundException);
        expect(captured.body).toBeUndefined();
      }
    });

    it('keeps the JSON answer when the page is off, and for every other error', async () => {
      const browser = () => browserRequest({ accept: BROWSER_ACCEPT });
      await expect(
        routeThatRefuses(invalid(), false).redeem(TOKEN, browser(), fakeResponse().res),
      ).rejects.toBeInstanceOf(NotFoundException);
      // A producer's own refusals are its answer, not "invalid link"
      for (const error of [
        new ForbiddenException('not yours'),
        new NotFoundException('report gone'),
        new Error('boom'),
      ]) {
        await expect(routeThatRefuses(error).redeem(TOKEN, browser(), fakeResponse().res)).rejects.toBe(error);
      }
    });

    it('lets a project controller render its own page', async () => {
      class ProjectController extends CoreDownloadTicketController {
        // Async, like a rendered template: the route waits for it
        protected override async sendInvalidLinkPage(req: Request, res: Response): Promise<void> {
          const html = await Promise.resolve(`own page in ${this.invalidLinkPageLocale(req)}`);
          res.status(404).set({ 'Content-Type': 'text/html' }).send(html);
        }
      }
      const page = resolveDownloadTicketInvalidLinkPage(undefined);
      const service = { invalidLinkPage: page, redeem: async () => Promise.reject(invalid()) };
      const { captured, res } = fakeResponse();
      await new ProjectController(service as unknown as CoreDownloadTicketService).redeem(
        TOKEN,
        browserRequest({ accept: BROWSER_ACCEPT, 'accept-language': 'de' }),
        res,
      );
      expect(captured).toMatchObject({ body: 'own page in de', status: 404 });
    });
  });
});
