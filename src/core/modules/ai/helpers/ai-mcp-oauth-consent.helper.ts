/**
 * The built-in MCP OAuth consent page: one build-free HTML document with two views.
 *
 * - **consent** (a user is signed in): which client asks, where the code goes, Allow / Deny. A plain
 *   form POST to `/authorize` — works without JavaScript.
 * - **sign-in** (nobody is signed in): e-mail + password and the two-factor step, against
 *   Better-Auth's own endpoints on the same origin, then a reload of the very same `/authorize`
 *   request. Other methods (passkey, social login) through the app's login page.
 *
 * Plus a notice page in the same document ({@link renderMcpOAuthConsentNoticePage}): the refusal for a user
 * `CoreAiMcpOAuthService.mayUseMcp()` refuses (`ai.mcp.roles`), and whatever else a project answers on the consent
 * route instead of the form.
 *
 * Everything that reaches the page from outside is escaped: the client's name comes from dynamic
 * registration, i.e. from whoever registered the client. Nothing here decides whether a code is
 * issued — that is `CoreAiMcpOAuthService` (CSRF token, user, client, PKCE challenge).
 */

/** What the page shows. Built by `CoreAiMcpOAuthService`, rendered by {@link renderMcpOAuthConsentPage}. */
export interface IMcpOAuthConsentView {
  /** Host the user knows the application by (the app's host, else the API's) */
  appHost: string;
  /** Better-Auth base path for the sign-in form; absent when Better-Auth is not active */
  authBasePath?: string;
  /**
   * The client. `host`: the domain of a Client ID Metadata Document client id (12.18.0) — its `name` is whatever the
   * document says, the domain is who publishes it, so the page shows both
   */
  client: { host?: string; id: string; name?: string };
  /** CSRF token of the consent form (consent view only) */
  csrfToken?: string;
  /** Why the consent form is shown again: the page was open too long, or no tenant was chosen */
  notice?: 'expired' | 'tenant';
  locale: McpOAuthConsentLocale;
  /** The app's login page, for passkey / social login; `returnsHere` when it sends the user back by itself */
  loginUrl?: { href: string; returnsHere: boolean };
  /** CSP nonce of this response */
  nonce: string;
  /** The OAuth parameters the consent form re-submits to `/authorize` */
  oauthParams: Record<string, string>;
  redirect: { host: string; loopback: boolean };
  /**
   * The tenants the connection can be bound to (`ai.mcp.tenantBinding`, 12.17.0): one is shown, several are a choice.
   * Absent when the binding is off or nothing is to choose.
   */
  tenants?: IMcpOAuthConsentTenantChoice[];
  /** The signed-in user; absent → sign-in view */
  user?: { email?: string; name?: string };
}

/** A tenant the consent page offers; `id: ''` is "no tenant" (global roles only) */
export interface IMcpOAuthConsentTenantChoice {
  id: string;
  name: string;
}

export type McpOAuthConsentLocale = 'de' | 'en';

/** Form field carrying the decision (`approve` / `deny`). */
export const MCP_OAUTH_CONSENT_DECISION_FIELD = 'lt_mcp_consent';
/** Form field carrying the CSRF token. */
export const MCP_OAUTH_CONSENT_TOKEN_FIELD = 'lt_mcp_csrf';
/** Form field carrying the tenant the connection is bound to (12.17.0). */
export const MCP_OAUTH_CONSENT_TENANT_FIELD = 'lt_mcp_tenant';
/** The form value of "no tenant": the empty value is the unchosen placeholder of the selection. */
export const MCP_OAUTH_CONSENT_NO_TENANT = '~none';

const TEXTS = {
  de: {
    allow: 'Zulassen',
    approveNoscript: 'Zum Bestätigen wird JavaScript benötigt.',
    backupCode: 'Backup-Code verwenden',
    clientFrom: '{client} von {host}',
    code: 'Bestätigungscode',
    codeFailed: 'Der Code ist ungültig.',
    codeHint: 'Gib den Code aus deiner Authenticator-App ein.',
    confirm: 'Bestätigen',
    continue: 'Ich habe mich angemeldet – weiter',
    deny: 'Ablehnen',
    email: 'E-Mail',
    expired: 'Die Seite war zu lange geöffnet. Bitte bestätige noch einmal.',
    intro: '{client} möchte über MCP in deinem Namen auf {app} zugreifen – mit deinen Rechten.',
    loopback: 'eine Anwendung auf diesem Computer',
    noscript: 'Für die Anmeldung wird JavaScript benötigt.',
    noSignIn: 'Auf diesem Server ist keine Anmeldung für MCP-Clients eingerichtet.',
    otherMethod: 'Mit Passkey oder einem anderen Verfahren anmelden',
    password: 'Passwort',
    signedInAs: 'Angemeldet als {user}',
    switchAccount: 'Anderes Konto',
    signIn: 'Anmelden',
    signInFailed: 'Anmeldung fehlgeschlagen. Bitte prüfe E-Mail und Passwort.',
    signInIntro: 'Melde dich bei {app} an, um {client} den Zugriff zu erlauben.',
    target: 'Die Freigabe geht an:',
    tenant: 'Mandant',
    tenantChoose: 'Mandant wählen …',
    tenantNone: 'Ohne Mandant (nur globale Rechte)',
    tenantRequired: 'Bitte wähle den Mandanten, auf den die Verbindung zugreifen darf.',
    title: 'Zugriff erlauben',
    unnamedClient: 'Eine unbenannte Anwendung',
    warning: 'Erlaube den Zugriff nur, wenn du die Verbindung gerade selbst gestartet hast.',
  },
  en: {
    allow: 'Allow',
    approveNoscript: 'Confirming requires JavaScript.',
    backupCode: 'Use a backup code',
    clientFrom: '{client} from {host}',
    code: 'Verification code',
    codeFailed: 'The code is invalid.',
    codeHint: 'Enter the code from your authenticator app.',
    confirm: 'Confirm',
    continue: 'I have signed in – continue',
    deny: 'Deny',
    email: 'Email',
    expired: 'This page was open for too long. Please confirm again.',
    intro: '{client} wants to access {app} on your behalf through MCP – with your permissions.',
    loopback: 'an application on this computer',
    noscript: 'Signing in requires JavaScript.',
    noSignIn: 'Sign-in for MCP clients is not set up on this server.',
    otherMethod: 'Sign in with a passkey or another method',
    password: 'Password',
    signedInAs: 'Signed in as {user}',
    switchAccount: 'Use another account',
    signIn: 'Sign in',
    signInFailed: 'Sign-in failed. Please check your email and password.',
    signInIntro: 'Sign in to {app} to allow {client} access.',
    target: 'Access is granted to:',
    tenant: 'Tenant',
    tenantChoose: 'Choose a tenant …',
    tenantNone: 'No tenant (global permissions only)',
    tenantRequired: 'Please choose the tenant this connection may access.',
    title: 'Allow access',
    unnamedClient: 'An unnamed application',
    warning: 'Only allow access if you just started this connection yourself.',
  },
} satisfies Record<McpOAuthConsentLocale, Record<string, string>>;

/** What the consent route shows a user `CoreAiMcpOAuthService.mayUseMcp()` refuses. */
const REFUSAL_TEXTS = {
  de: {
    message: [
      'Dieses Konto darf keine MCP-Clients verbinden.',
      'Melde dich mit einem anderen Konto an oder wende dich an die Administration.',
    ],
    title: 'Kein Zugriff über MCP',
  },
  en: {
    message: [
      'This account may not connect MCP clients.',
      'Sign in with another account or contact your administrator.',
    ],
    title: 'No MCP access',
  },
} satisfies Record<McpOAuthConsentLocale, { message: string[]; title: string }>;

/** Title and message of the built-in refusal notice in one locale. */
export function mcpOAuthConsentRefusalTexts(locale: McpOAuthConsentLocale): { message: string[]; title: string } {
  const texts = REFUSAL_TEXTS[locale] ?? REFUSAL_TEXTS.en;
  return { message: [...texts.message], title: texts.title };
}

/** The locale for an `Accept-Language` header: German when the first preference is German, else English. */
export function mcpOAuthConsentLocale(acceptLanguage: unknown): McpOAuthConsentLocale {
  const first = typeof acceptLanguage === 'string' ? acceptLanguage.split(',')[0].trim().toLowerCase() : '';
  return first.startsWith('de') ? 'de' : 'en';
}

/**
 * Security headers of the page. `frame-ancestors 'none'` + `X-Frame-Options` stop clickjacking of the
 * Allow button. No `form-action`: browsers apply it to the redirect after the POST, and that
 * redirect goes to the client's callback on another origin.
 */
export function mcpOAuthConsentHeaders(nonce: string): Record<string, string> {
  return {
    'Cache-Control': 'no-store',
    'Content-Security-Policy':
      `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; ` +
      "img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'",
    'Content-Type': 'text/html; charset=utf-8',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
  };
}

/** Every text of the page in one locale. */
export type McpOAuthConsentTexts = (typeof TEXTS)[McpOAuthConsentLocale];

/**
 * Project adjustments for {@link renderMcpOAuthConsentPage}: replacement texts per locale (merged over
 * the built-in ones, so a project changes only what it needs, e.g. its form of address) and CSS
 * appended after the built-in styles (its colours and font). Neither touches the markup, the scripts or
 * the security headers — what makes the page safe stays the framework's.
 *
 * Fill both from code or configuration, never from user or tenant input. Texts are escaped like the
 * built-in ones; styles cannot leave their `<style>` element (every `<` becomes the CSS escape `\3c `), and
 * the page's CSP blocks what CSS could load from elsewhere (`img-src 'self' data:`, no font source, no
 * `@import` without the nonce) — but CSS still decides what the page shows.
 */
export interface IMcpOAuthConsentPageOptions {
  styles?: string;
  texts?: Partial<Record<McpOAuthConsentLocale, Partial<McpOAuthConsentTexts>>>;
}

/** Renders the page. Every dynamic value goes through {@link escapeHtml}. */
export function renderMcpOAuthConsentPage(
  view: IMcpOAuthConsentView,
  options: IMcpOAuthConsentPageOptions = {},
): string {
  const t = pageTexts(view.locale, options);
  const clientName = clientLabel(view.client, t);
  // One pass: a client name is chosen by whoever registered the client, so a name containing
  // `{app}` must not be expanded by a second replace.
  const fill = (text: string) =>
    escapeHtml(text).replace(
      /\{(client|app)\}/g,
      (_, key: string) => `<strong>${escapeHtml(key === 'client' ? clientName : view.appHost)}</strong>`,
    );

  const body = view.user ? consentView(view, t, fill) : signInView(view, t, fill);
  return pageDocument(view, t.title, body, pageScript(view), options);
}

/**
 * How the page names the client, as plain text (escaped where it is inserted). A Client ID Metadata Document client
 * (12.18.0) is named with the domain that publishes the document (`clientFrom`): its name is whatever the document
 * says. One pass, so a name containing `{host}` is not expanded.
 */
function clientLabel(client: IMcpOAuthConsentView['client'], t: Texts): string {
  const name = client.name?.trim() || t.unnamedClient;
  const host = client.host;
  return host ? t.clientFrom.replace(/\{(client|host)\}/g, (_, key: string) => (key === 'client' ? name : host)) : name;
}

/**
 * What the consent route answers instead of the consent form: the refusal of `CoreAiMcpOAuthService.consentRefusal()`
 * for a user `mayUseMcp()` refuses, or a notice a project decides in its own `authorizeConsent()` before calling
 * `super`. Passed to `CoreAiMcpOAuthService.sendConsentNotice()`, which sets the status, a fresh nonce and the page's
 * security headers. Fill it from code or configuration, never from user or tenant input; every value is rendered as
 * plain text. Who may use MCP at all is `ai.mcp.roles` / `mayUseMcp()` — a notice alone stops a new grant only.
 */
export interface IMcpOAuthConsentNotice {
  /** A link below the message, e.g. to the app: an absolute `http(s)` URL or a path on this origin; anything else is dropped */
  link?: { href: string; label: string };
  /** Locale of the built-in labels and of `<html lang>`; default from the request's `Accept-Language` */
  locale?: McpOAuthConsentLocale;
  /** Plain text; an array renders one paragraph per entry */
  message: string | string[];
  /** HTTP status between 400 and 599; default 403 */
  status?: number;
  /** Offer "use another account" when a user is signed in (default `true`) */
  switchAccount?: boolean;
  title: string;
}

/** What the notice page shows. Built by `CoreAiMcpOAuthService`, rendered by {@link renderMcpOAuthConsentNoticePage}. */
export interface IMcpOAuthConsentNoticeView {
  /** Host the user knows the application by (the app's host, else the API's) */
  appHost: string;
  /** Better-Auth base path; with a signed-in user it offers "use another account". Absent: no such offer */
  authBasePath?: string;
  link?: { href: string; label: string };
  locale: McpOAuthConsentLocale;
  /** One paragraph per entry */
  message: string[];
  /** CSP nonce of this response */
  nonce: string;
  title: string;
  /** The signed-in user, if any */
  user?: { email?: string; name?: string };
}

/**
 * Renders the notice page: title, message, the signed-in account with "use another account", an optional link. No
 * form and nothing that issues a code — the MCP client keeps waiting until the user signs in with another account
 * or closes the window. Same document, styles and escaping as the consent page; `options` work as there.
 */
export function renderMcpOAuthConsentNoticePage(
  view: IMcpOAuthConsentNoticeView,
  options: IMcpOAuthConsentPageOptions = {},
): string {
  const t = pageTexts(view.locale, options);
  const account = accountLine(view.user, view.authBasePath, t);
  const href = consentNoticeLinkHref(view.link?.href);
  const link = href
    ? `<div class="other"><a href="${escapeHtml(href)}">${escapeHtml(view.link?.label || href)}</a></div>`
    : '';
  const body = `<h1>${escapeHtml(view.title)}</h1>
${account}
${view.message.map((paragraph) => `<p>${escapeHtml(paragraph)}</p>`).join('\n')}
${link}`;
  // Only the "use another account" half of the guard script has anything to do here: there is no Allow button
  const script = account.includes('id="lt-mcp-switch"')
    ? `<script nonce="${escapeHtml(view.nonce)}">${MCP_OAUTH_CONSENT_GUARD_SCRIPT}</script>`
    : '';
  return pageDocument(view, view.title, body, script, options);
}

/**
 * The link target of a notice, or `undefined`: an absolute `http(s)` URL, or a path on this origin. A protocol-relative
 * `//host` and its backslash spelling `/\host` (which browsers read the same way) are not paths, and a value with a
 * control character is refused outright.
 */
export function consentNoticeLinkHref(href: unknown): string | undefined {
  if (typeof href !== 'string') {
    return undefined;
  }
  const value = href.trim();
  // Browsers drop tabs and line breaks from a URL, so `/\t/host` would become the protocol-relative `//host`
  if ([...value].some((char) => char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f)) {
    return undefined;
  }
  if (value.startsWith('/')) {
    return /^\/[/\\]/.test(value) ? undefined : value;
  }
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : undefined;
  } catch {
    return undefined;
  }
}

/** The HTML document both pages share. */
function pageDocument(
  view: { appHost: string; locale: McpOAuthConsentLocale; nonce: string },
  title: string,
  body: string,
  script: string,
  options: IMcpOAuthConsentPageOptions,
): string {
  return `<!doctype html>
<html lang="${view.locale}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<link rel="icon" href="data:,">
<title>${escapeHtml(title)} – ${escapeHtml(view.appHost)}</title>
<style nonce="${escapeHtml(view.nonce)}">${STYLES}${confinedStyles(options.styles)}</style>
</head>
<body>
<main class="card">
${body}
</main>
${script}
</body>
</html>
`;
}

type Texts = McpOAuthConsentTexts;

/** The texts of one locale: the built-in ones, with the project's replacements merged over them. */
function pageTexts(locale: McpOAuthConsentLocale, options: IMcpOAuthConsentPageOptions): Texts {
  return { ...TEXTS[locale], ...options.texts?.[locale] };
}

/** "Signed in as …" with "use another account" (when Better-Auth is active); empty without a user. */
function accountLine(user: { email?: string; name?: string } | undefined, authBasePath: string | undefined, t: Texts) {
  const who = user?.email || user?.name;
  if (!who) {
    return '';
  }
  return `<p class="account">${escapeHtml(t.signedInAs).replace('{user}', () => `<strong>${escapeHtml(who)}</strong>`)}${
    authBasePath
      ? `<a href="" id="lt-mcp-switch" class="switch" data-sign-out="${escapeHtml(`${authBasePath}/sign-out`)}">${escapeHtml(t.switchAccount)}</a>`
      : ''
  }</p>`;
}

/**
 * Project CSS that cannot end the `<style>` element: a `</style>` in it would continue as markup — an injected
 * form, for one, since the page sets no `form-action`. `<` has no meaning in CSS outside strings and comments, and
 * the CSS escape `\3c ` keeps it where it does.
 */
function confinedStyles(styles: string | undefined): string {
  return typeof styles === 'string' ? styles.replace(/</g, '\\3c ') : '';
}

function consentView(view: IMcpOAuthConsentView, t: Texts, fill: (text: string) => string): string {
  const target = view.redirect.loopback
    ? `${escapeHtml(t.loopback)} (${escapeHtml(view.redirect.host)})`
    : escapeHtml(view.redirect.host);
  const hidden = Object.entries(view.oauthParams)
    .map(([name, value]) => `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">`)
    .join('\n');
  // The account comes first and is not muted: a session planted by login CSRF must be noticed
  // before Allow, not after.
  const account = accountLine(view.user, view.authBasePath, t);
  // Allow starts disabled: only the guard script enables it, so a page without the script can never
  // be clicked into an approval (see MCP_OAUTH_CONSENT_GUARD_SCRIPT).
  return `<h1>${escapeHtml(t.title)}</h1>
${account}
${view.notice === 'expired' ? `<p class="notice" role="alert">${escapeHtml(t.expired)}</p>` : ''}
${view.notice === 'tenant' ? `<p class="notice" role="alert">${escapeHtml(t.tenantRequired)}</p>` : ''}
<p>${fill(t.intro)}</p>
<p class="target">${escapeHtml(t.target)} <strong>${target}</strong></p>
<p class="warning">${escapeHtml(t.warning)}</p>
<noscript><p class="notice">${escapeHtml(t.approveNoscript)}</p></noscript>
<form method="post" action="authorize" class="actions">
${hidden}
<input type="hidden" name="${MCP_OAUTH_CONSENT_TOKEN_FIELD}" value="${escapeHtml(view.csrfToken ?? '')}">
${tenantField(view.tenants, t)}
<button type="submit" name="${MCP_OAUTH_CONSENT_DECISION_FIELD}" value="deny" class="secondary">${escapeHtml(t.deny)}</button>
<button type="submit" name="${MCP_OAUTH_CONSENT_DECISION_FIELD}" value="approve" class="primary" id="lt-mcp-allow" disabled>${escapeHtml(t.allow)}</button>
</form>`;
}

/**
 * The tenant of the connection (12.17.0): the only one as text, several as a required choice. Every name and id is
 * escaped; the server checks the choice against the list it offered, so the field decides nothing on its own.
 */
function tenantField(tenants: IMcpOAuthConsentTenantChoice[] | undefined, t: Texts): string {
  if (!tenants?.length) {
    return '';
  }
  const label = (choice: IMcpOAuthConsentTenantChoice) => (choice.id ? choice.name || choice.id : t.tenantNone);
  const value = (choice: IMcpOAuthConsentTenantChoice) => choice.id || MCP_OAUTH_CONSENT_NO_TENANT;
  if (tenants.length === 1) {
    return `<p class="tenant">${escapeHtml(t.tenant)}: <strong>${escapeHtml(label(tenants[0]))}</strong></p>
<input type="hidden" name="${MCP_OAUTH_CONSENT_TENANT_FIELD}" value="${escapeHtml(value(tenants[0]))}">`;
  }
  const options = tenants
    .map((choice) => `<option value="${escapeHtml(value(choice))}">${escapeHtml(label(choice))}</option>`)
    .join('');
  return `<p class="tenant"><label for="lt-mcp-tenant">${escapeHtml(t.tenant)}</label>
<select id="lt-mcp-tenant" name="${MCP_OAUTH_CONSENT_TENANT_FIELD}" required><option value="" disabled selected hidden>${escapeHtml(t.tenantChoose)}</option>${options}</select></p>`;
}

/** The script of the view: the consent guard, or the sign-in script; nothing when there is no sign-in. */
function pageScript(view: IMcpOAuthConsentView): string {
  const script = view.user ? MCP_OAUTH_CONSENT_GUARD_SCRIPT : view.authBasePath ? MCP_OAUTH_CONSENT_SCRIPT : '';
  return script ? `<script nonce="${escapeHtml(view.nonce)}">${script}</script>` : '';
}

function signInView(view: IMcpOAuthConsentView, t: Texts, fill: (text: string) => string): string {
  const other = view.loginUrl
    ? `<div class="other">
<a href="${escapeHtml(view.loginUrl.href)}"${view.loginUrl.returnsHere ? '' : ' target="_blank" rel="noopener noreferrer"'}>${escapeHtml(t.otherMethod)}</a>
${view.loginUrl.returnsHere ? '' : `<a href="" class="continue">${escapeHtml(t.continue)}</a>`}
</div>`
    : '';
  if (!view.authBasePath) {
    return `<h1>${escapeHtml(t.signIn)}</h1>
<p>${escapeHtml(t.noSignIn)}</p>
${other}`;
  }
  return `<h1>${escapeHtml(t.signIn)}</h1>
<p>${fill(t.signInIntro)}</p>
<noscript><p class="notice">${escapeHtml(t.noscript)}</p></noscript>
<div id="lt-mcp-signin" data-auth-base="${escapeHtml(view.authBasePath)}" data-sign-in-failed="${escapeHtml(t.signInFailed)}" data-code-failed="${escapeHtml(t.codeFailed)}">
<form id="lt-mcp-password" method="post" hidden>
<label>${escapeHtml(t.email)}<input name="email" type="email" autocomplete="username" required></label>
<label>${escapeHtml(t.password)}<input name="password" type="password" autocomplete="current-password" required></label>
<button type="submit" class="primary">${escapeHtml(t.signIn)}</button>
</form>
<form id="lt-mcp-second-factor" method="post" hidden>
<p class="muted">${escapeHtml(t.codeHint)}</p>
<label>${escapeHtml(t.code)}<input name="code" autocomplete="one-time-code" inputmode="numeric" required></label>
<label class="inline"><input name="backup" type="checkbox"> ${escapeHtml(t.backupCode)}</label>
<button type="submit" class="primary">${escapeHtml(t.confirm)}</button>
</form>
<p id="lt-mcp-error" class="notice" role="alert" hidden></p>
</div>
${other}`;
}

/**
 * Client script of the consent view: arms Allow, and offers "use another account".
 *
 * Allow is rendered `disabled`; this script enables it, but a click counts only when the user has
 * shown intent on THIS page: it is visible and focused, and at least 600 ms after it got there a
 * pointer moved, a key was pressed or a touch began. That defeats double-clickjacking — a hostile
 * page opens a popup, sends this window to `/authorize` behind it and lets the second click of a
 * "double-click" land on Allow: that click arrives within milliseconds of the window regaining
 * focus, and with the mouse resting where it was. Blur and hiding reset it. A click that does not
 * count is simply not submitted; the user clicks again.
 */
export const MCP_OAUTH_CONSENT_GUARD_SCRIPT = `(function () {
  var allow = document.getElementById('lt-mcp-allow');
  if (allow) {
    var since = 0;
    var armed = false;
    var reset = function () { since = 0; armed = false; };
    var watch = function () {
      if (document.visibilityState === 'visible' && document.hasFocus()) { if (!since) { since = Date.now(); } } else { reset(); }
    };
    var intent = function (event) {
      watch();
      var stationaryClick = event.type === 'pointerdown' && event.pointerType === 'mouse';
      if (since && !stationaryClick && Date.now() - since >= 600) { armed = true; }
    };
    window.addEventListener('blur', reset);
    window.addEventListener('focus', watch);
    document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') { watch(); } else { reset(); } });
    document.addEventListener('pointermove', intent);
    document.addEventListener('pointerdown', intent);
    document.addEventListener('keydown', intent);
    allow.addEventListener('click', function (event) { if (!armed) { event.preventDefault(); } });
    allow.disabled = false;
    watch();
  }
  var other = document.getElementById('lt-mcp-switch');
  if (other) {
    other.addEventListener('click', function (event) {
      event.preventDefault();
      var done = function () { location.reload(); };
      fetch(other.getAttribute('data-sign-out'), { body: '{}', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, method: 'POST' }).then(done, done);
    });
  }
})();`;

/**
 * Client script of the sign-in view. Plain ES5, no dependencies, no build: it signs in through
 * Better-Auth's endpoints on this origin — the same ones the app's login uses — and reloads, so the
 * unchanged `/authorize` request is answered again, now with a session. It never touches the consent
 * decision.
 */
export const MCP_OAUTH_CONSENT_SCRIPT = `(function () {
  var root = document.getElementById('lt-mcp-signin');
  if (!root) { return; }
  var base = root.getAttribute('data-auth-base');
  var passwordForm = document.getElementById('lt-mcp-password');
  var factorForm = document.getElementById('lt-mcp-second-factor');
  var error = document.getElementById('lt-mcp-error');
  // Both forms are rendered hidden and with method="post": without this script nothing can be
  // submitted, and nothing would ever put the password into a URL.
  passwordForm.hidden = false;
  function fail(message) { error.textContent = message; error.hidden = false; }
  function post(path, body) {
    return fetch(base + path, {
      body: JSON.stringify(body),
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      method: 'POST'
    }).then(function (response) {
      return response.json().then(function (json) { return json; }, function () { return {}; }).then(function (json) {
        return { body: json || {}, ok: response.ok };
      });
    });
  }
  passwordForm.addEventListener('submit', function (event) {
    event.preventDefault();
    error.hidden = true;
    post('/sign-in/email', { email: passwordForm.elements.email.value, password: passwordForm.elements.password.value })
      .then(function (result) {
        if (result.body.requiresTwoFactor || result.body.twoFactorRedirect) {
          passwordForm.hidden = true;
          factorForm.hidden = false;
          return;
        }
        if (!result.ok) { fail(root.getAttribute('data-sign-in-failed')); return; }
        location.reload();
      }, function () { fail(root.getAttribute('data-sign-in-failed')); });
  });
  factorForm.addEventListener('submit', function (event) {
    event.preventDefault();
    error.hidden = true;
    var path = factorForm.elements.backup.checked ? '/two-factor/verify-backup-code' : '/two-factor/verify-totp';
    post(path, { code: factorForm.elements.code.value })
      .then(function (result) {
        if (!result.ok) { fail(root.getAttribute('data-code-failed')); return; }
        location.reload();
      }, function () { fail(root.getAttribute('data-code-failed')); });
  });
})();`;

/** Escape the five HTML-significant characters. */
function escapeHtml(value: string): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const STYLES = `
:root{color-scheme:light dark;--bg:#f4f5f7;--card:#fff;--text:#1d2129;--muted:#5b6270;--border:#d9dde3;--primary:#1f6feb;--primary-text:#fff;--notice:#b42318}
@media (prefers-color-scheme:dark){:root{--bg:#0f1115;--card:#181b21;--text:#e6e8eb;--muted:#9aa1ad;--border:#2c313a;--primary:#4c8dff;--notice:#ff8a80}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:16px;background:var(--bg);color:var(--text);font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
.card{width:100%;max-width:440px;background:var(--card);border:1px solid var(--border);border-radius:12px;padding:28px}
h1{font-size:20px;margin:0 0 16px}
p{margin:0 0 12px}
.muted{color:var(--muted)}
.account{padding:8px 10px;border:1px solid var(--border);border-radius:8px;font-size:14px}
.account .switch{display:block;margin-top:4px}
button:disabled{opacity:.6;cursor:default}
.target strong{overflow-wrap:anywhere}
.warning{color:var(--muted);font-size:13px;border-left:3px solid var(--border);padding-left:10px}
.notice{color:var(--notice)}
label{display:block;margin:0 0 12px;font-size:13px;color:var(--muted)}
label.inline{display:flex;gap:8px;align-items:center}
input:not([type=checkbox]){display:block;width:100%;margin-top:4px;padding:9px 10px;border:1px solid var(--border);border-radius:8px;background:transparent;color:var(--text);font:inherit}
.actions{display:flex;flex-wrap:wrap;gap:10px;justify-content:flex-end;margin-top:20px}
.actions p.tenant{flex-basis:100%;margin:0 0 4px}
.actions p.tenant label{margin:0}
select{display:block;width:100%;margin-top:4px;padding:9px 10px;border:1px solid var(--border);border-radius:8px;background:var(--card);color:var(--text);font:inherit}
button{padding:9px 16px;border-radius:8px;border:1px solid var(--border);background:transparent;color:var(--text);font:inherit;cursor:pointer}
button.primary{background:var(--primary);border-color:var(--primary);color:var(--primary-text)}
form#lt-mcp-password button,form#lt-mcp-second-factor button{width:100%}
.other{margin-top:20px;padding-top:16px;border-top:1px solid var(--border);display:flex;flex-direction:column;gap:8px;font-size:13px}
a{color:var(--primary)}
`;
