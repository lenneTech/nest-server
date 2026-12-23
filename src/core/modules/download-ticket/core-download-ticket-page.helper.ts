/**
 * The HTML page a browser gets for a download link that does not work (any more): unknown, used, expired or no longer
 * authorized (`downloadTickets.invalidLinkPage`, 12.20.0). The redeem route answers it instead of the JSON 404
 * `#LTNS_0504` when the request prefers HTML over JSON — a person who opened the link. `fetch()`, curl and apps send
 * `Accept: *` + `/*` and keep the JSON.
 *
 * One page for every refusal, with the status of the JSON answer (404): the page tells nobody more than the JSON does.
 * Every text is escaped, the project's CSS cannot leave its `<style>` element, and the page loads nothing (CSP
 * `default-src 'none'`).
 */
import { randomBytes } from 'node:crypto';

import { LtnsErrors } from '../error-code/error-codes.js';

/** The texts of the page in one language */
export interface DownloadTicketPageTexts {
  /** What the person can do now */
  hint: string;
  /** What happened */
  message: string;
  /** Heading and `<title>` */
  title: string;
}

/** The built-in texts. The message is the translation of `#LTNS_0504`, so page and JSON say the same */
export const DOWNLOAD_TICKET_PAGE_TEXTS: Readonly<Record<'de' | 'en', DownloadTicketPageTexts>> = {
  de: {
    hint: 'Fordere den Download in der Anwendung neu an.',
    message: LtnsErrors.DOWNLOAD_TICKET_INVALID.translations.de,
    title: 'Link nicht mehr gültig',
  },
  en: {
    hint: 'Request the download again in the application.',
    message: LtnsErrors.DOWNLOAD_TICKET_INVALID.translations.en,
    title: 'Link no longer valid',
  },
};

/** The page as `resolveDownloadTicketInvalidLinkPage()` reads the configuration */
export interface ResolvedDownloadTicketInvalidLinkPage {
  /** The language when the request's `Accept-Language` matches none of `locales` */
  defaultLocale: string;
  enabled: boolean;
  /** Every language the page has texts for, `defaultLocale` first (it answers `Accept-Language: *`) */
  locales: string[];
  /** What the configuration got wrong; each entry was ignored. The service logs them once at boot */
  problems: string[];
  /** CSS appended after the built-in styles */
  styles: string;
  /** Complete texts per language */
  texts: Record<string, DownloadTicketPageTexts>;
}

/** A language tag as `Accept-Language` names it: `de`, `en`, `de-at`, `pt-br` */
const LOCALE_PATTERN = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/;

const TEXT_KEYS: readonly (keyof DownloadTicketPageTexts)[] = ['hint', 'message', 'title'];

/**
 * Read `downloadTickets.invalidLinkPage` (Boolean Shorthand, on by default). Never throws: a value it cannot read is
 * ignored and named in `problems` — a misconfigured text must not stop a download.
 *
 * - `false` / `{ enabled: false }`: off, the route answers JSON.
 * - `texts`: per language, merged over the built-in German and English texts; a new language takes what it leaves out
 *   from `defaultLocale`.
 * - `defaultLocale`: the language for a request whose `Accept-Language` matches none (default `en`).
 * - `styles`: CSS appended after the built-in styles.
 */
export function resolveDownloadTicketInvalidLinkPage(value: unknown): ResolvedDownloadTicketInvalidLinkPage {
  const problems: string[] = [];
  const config = value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  if (value !== undefined && value !== null && typeof value !== 'boolean' && typeof value !== 'object') {
    problems.push('downloadTickets.invalidLinkPage must be a boolean or an object; the page stays on');
  }
  const enabled = value !== false && config.enabled !== false;

  // Texts per language: the built-in ones, then the project's over them
  const own: Record<string, Partial<DownloadTicketPageTexts>> = {};
  if (config.texts !== undefined) {
    if (config.texts && typeof config.texts === 'object' && !Array.isArray(config.texts)) {
      for (const [key, entry] of Object.entries(config.texts as Record<string, unknown>)) {
        const locale = key.trim().toLowerCase();
        if (!LOCALE_PATTERN.test(locale)) {
          problems.push(`downloadTickets.invalidLinkPage.texts: "${key}" is no language tag (like de or pt-br)`);
          continue;
        }
        if (!entry || typeof entry !== 'object') {
          problems.push(`downloadTickets.invalidLinkPage.texts.${key} must be an object with title, message and hint`);
          continue;
        }
        const texts: Partial<DownloadTicketPageTexts> = { ...own[locale] };
        for (const [name, text] of Object.entries(entry as Record<string, unknown>)) {
          if (!TEXT_KEYS.includes(name as keyof DownloadTicketPageTexts)) {
            problems.push(`downloadTickets.invalidLinkPage.texts.${key}.${name} is not a text of the page`);
          } else if (typeof text !== 'string' || !text.trim()) {
            problems.push(`downloadTickets.invalidLinkPage.texts.${key}.${name} must be a non-empty string`);
          } else {
            texts[name as keyof DownloadTicketPageTexts] = text;
          }
        }
        own[locale] = texts;
      }
    } else {
      problems.push('downloadTickets.invalidLinkPage.texts must be an object with one entry per language');
    }
  }

  const merged: Record<string, Partial<DownloadTicketPageTexts>> = {};
  for (const locale of new Set([...Object.keys(DOWNLOAD_TICKET_PAGE_TEXTS), ...Object.keys(own)])) {
    merged[locale] = { ...DOWNLOAD_TICKET_PAGE_TEXTS[locale as 'de' | 'en'], ...own[locale] };
  }

  let defaultLocale = 'en';
  if (config.defaultLocale !== undefined) {
    const wanted = typeof config.defaultLocale === 'string' ? config.defaultLocale.trim().toLowerCase() : '';
    if (wanted && merged[wanted]) {
      defaultLocale = wanted;
    } else {
      problems.push(
        `downloadTickets.invalidLinkPage.defaultLocale must name a language the page has texts for ` +
          `(${Object.keys(merged).join(', ')}); using en`,
      );
    }
  }

  // A language the project added takes what it leaves out from the default language
  const fallback = merged[defaultLocale] as DownloadTicketPageTexts;
  const texts: Record<string, DownloadTicketPageTexts> = {};
  for (const [locale, entry] of Object.entries(merged)) {
    texts[locale] = { ...fallback, ...entry } as DownloadTicketPageTexts;
  }

  let styles = '';
  if (config.styles !== undefined) {
    if (typeof config.styles === 'string') {
      styles = config.styles;
    } else {
      problems.push('downloadTickets.invalidLinkPage.styles must be a string of CSS');
    }
  }

  return {
    defaultLocale,
    enabled,
    locales: [defaultLocale, ...Object.keys(texts).filter((locale) => locale !== defaultLocale)],
    problems,
    styles,
    texts,
  };
}

/** A nonce for the page's `<style>` element */
export function downloadTicketPageNonce(): string {
  return randomBytes(16).toString('base64');
}

/**
 * Headers of the page: never cached, never framed, loads nothing but its own `<style>` element. `Vary` because the
 * same URL answers JSON or HTML, in one of several languages.
 */
export function downloadTicketPageHeaders(nonce: string): Record<string, string> {
  return {
    'Cache-Control': 'no-store',
    'Content-Security-Policy': `default-src 'none'; style-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    'Content-Type': 'text/html; charset=utf-8',
    'Referrer-Policy': 'no-referrer',
    Vary: 'Accept, Accept-Language',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
  };
}

/** Render the page. Every text is escaped; `styles` cannot close its `<style>` element */
export function renderDownloadTicketInvalidPage(view: {
  locale: string;
  nonce: string;
  styles?: string;
  texts: DownloadTicketPageTexts;
}): string {
  const { texts } = view;
  return `<!doctype html>
<html lang="${escapeHtml(view.locale)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<link rel="icon" href="data:,">
<title>${escapeHtml(texts.title)}</title>
<style nonce="${escapeHtml(view.nonce)}">${PAGE_STYLES}${confineStyles(view.styles)}</style>
</head>
<body>
<main class="card">
<h1>${escapeHtml(texts.title)}</h1>
<p>${escapeHtml(texts.message)}</p>
<p class="hint">${escapeHtml(texts.hint)}</p>
</main>
</body>
</html>
`;
}

const PAGE_STYLES =
  ':root{color-scheme:light dark;--bg:#f5f5f7;--card:#fff;--text:#1d1d1f;--muted:#6e6e73}' +
  '@media (prefers-color-scheme:dark){:root{--bg:#111113;--card:#1c1c1f;--text:#f5f5f7;--muted:#a1a1a6}}' +
  '*{box-sizing:border-box}' +
  'body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:16px;' +
  'background:var(--bg);color:var(--text);font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}' +
  '.card{max-width:28rem;width:100%;background:var(--card);border-radius:12px;padding:32px;' +
  'box-shadow:0 1px 3px rgba(0,0,0,.08)}' +
  'h1{margin:0 0 12px;font-size:1.25rem;line-height:1.3}p{margin:0 0 8px}.hint{color:var(--muted);margin:0}';

/** CSS of the project, unable to leave its `<style>` element: every `<` becomes the CSS escape `\3c ` */
function confineStyles(styles: string | undefined): string {
  return styles ? styles.replace(/</g, '\\3c ') : '';
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
