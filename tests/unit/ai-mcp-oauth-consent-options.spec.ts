/**
 * `renderMcpOAuthConsentPage(view, options)` — project adjustments of the built-in consent page.
 *
 * A project may change the wording (e.g. its form of address) and the look of the page, but never
 * its markup, scripts or security headers: those are what make the page safe, and a project that
 * had to copy them to change a sentence would stop receiving their fixes. The cases pin that texts
 * are merged per locale over the built-in ones, that styles are appended, and that a replaced text
 * still goes through the same escaping as the built-in one.
 */
import { describe, expect, it } from 'vitest';

// Imported from the package root on purpose: the helper is part of the public API.
import * as publicApi from '../../src';
import { IMcpOAuthConsentTenantChoice, IMcpOAuthConsentView, renderMcpOAuthConsentPage } from '../../src';

/** Consent view of a signed-in user with a client whose name tries to inject markup. */
function view(overrides: Partial<IMcpOAuthConsentView> = {}): IMcpOAuthConsentView {
  return {
    appHost: 'example.test',
    client: { id: 'c1', name: '<img src=x onerror=alert(1)>' },
    csrfToken: 'token',
    locale: 'de',
    nonce: 'nonce',
    oauthParams: { client_id: 'c1' },
    redirect: { host: '127.0.0.1:3000', loopback: true },
    user: { email: 'admin@test.com' },
    ...overrides,
  };
}

describe('renderMcpOAuthConsentPage — options', () => {
  it('keeps the built-in texts and styles without options', () => {
    const html = renderMcpOAuthConsentPage(view());

    expect(html).toContain('in deinem Namen');
    expect(html).not.toContain('.extra{');
  });

  /**
   * @regression   12.3.0 — replacement texts must be merged per locale over the built-in ones.
   * @seen-failing Use the built-in texts only in pageTexts(), which both consent pages read their texts from
   *   (src/core/modules/ai/helpers/ai-mcp-oauth-consent.helper.ts) — registered as mutation
   *   `mcp-consent-texts-not-merged` in tests/regression-mutations.json.
   */
  it('merges replacement texts over the built-in ones and appends styles', () => {
    const html = renderMcpOAuthConsentPage(view(), {
      styles: '.extra{color:red}',
      texts: { de: { intro: '{client} möchte in Deinem Namen auf {app} zugreifen.' } },
    });

    expect(html).toContain('in Deinem Namen');
    // Texts not replaced stay the built-in ones.
    expect(html).toContain('Zulassen');
    // Appended after the built-in styles, inside the same nonce'd style element.
    expect(html).toContain('.extra{color:red}</style>');
  });

  it('still escapes the client name inside a replaced text', () => {
    const html = renderMcpOAuthConsentPage(view(), { texts: { de: { intro: '{client} fragt.' } } });

    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
  });

  it('leaves the other locale untouched', () => {
    const html = renderMcpOAuthConsentPage(view({ locale: 'en' }), { texts: { de: { allow: 'Erlauben' } } });

    expect(html).toContain('>Allow<');
    expect(html).not.toContain('Erlauben');
  });

  /**
   * @regression   12.3.0 — project CSS went into the `<style>` element verbatim, so a `</style>` in it continued as
   *   markup (an injected form, for one; the page sets no `form-action`).
   * @seen-failing Append the styles unchanged in confinedStyles()
   *   (src/core/modules/ai/helpers/ai-mcp-oauth-consent.helper.ts) — registered as mutation
   *   `mcp-consent-styles-break-out` in tests/regression-mutations.json.
   */
  it('keeps project styles inside their style element', () => {
    const html = renderMcpOAuthConsentPage(view(), {
      styles: '.a{content:"<"}</style><form action="https://evil.test"><input name="password"></form><style>',
    });

    expect(html).not.toContain('<form action="https://evil.test"');
    expect(html.match(/<\/style>/g)).toHaveLength(1);
    expect(html).toContain('\\3c /style');
  });

  /**
   * @regression   12.19.3 — the tenant choice sat inside the button row (`form.actions`, a flex row), squeezed next to
   *   Deny and Allow, without the page's field style and with an empty placeholder, so nobody saw it as a field to fill.
   * @seen-failing Render the placeholder option without text in tenantField()
   *   (src/core/modules/ai/helpers/ai-mcp-oauth-consent.helper.ts) — registered as mutation
   *   `mcp-consent-tenant-placeholder-empty` in tests/regression-mutations.json.
   * @seen-failing Drop the `.actions p.tenant` rule from STYLES (same file) — registered as mutation
   *   `mcp-consent-tenant-field-inline` in tests/regression-mutations.json.
   */
  it('shows the tenant choice as a field of its own row, with a placeholder that names it', () => {
    const tenants: IMcpOAuthConsentTenantChoice[] = [
      { id: 't1', name: 'Muster GmbH' },
      { id: 't2', name: 'Beispiel AG' },
    ];
    const de = renderMcpOAuthConsentPage(view({ tenants }));
    const en = renderMcpOAuthConsentPage(view({ locale: 'en', tenants }));

    expect(de).toContain('<option value="" disabled selected hidden>Mandant wählen …</option>');
    expect(en).toContain('<option value="" disabled selected hidden>Choose a tenant …</option>');
    // Its own row in the wrapping button row, styled like the page's other fields
    expect(de).toContain('.actions{display:flex;flex-wrap:wrap;');
    expect(de).toContain('.actions p.tenant{flex-basis:100%;');
    expect(de).toMatch(/\nselect\{display:block;width:100%;[^}]*border:1px solid var\(--border\)/);
    // A replaced placeholder text goes through the same escaping
    const replaced = renderMcpOAuthConsentPage(view({ tenants }), { texts: { de: { tenantChoose: '<b>Wählen</b>' } } });
    expect(replaced).toContain('hidden>&lt;b&gt;Wählen&lt;/b&gt;</option>');
  });

  /**
   * @regression   12.3.0 — the consent page's scripts and security headers are internals; exported, a project could pin
   *   them and stop receiving their fixes.
   * @seen-failing Export the whole consent helper from src/core/modules/ai/index.ts — registered as mutation
   *   `mcp-consent-internals-exported` in tests/regression-mutations.json.
   * @regression   12.19.3 — a project rendering its own consent page must render the tenant choice (12.17.0), but the
   *   form field, the "no tenant" value and the choice type were not exported from the package root.
   * @seen-failing Leave MCP_OAUTH_CONSENT_TENANT_FIELD out of src/core/modules/ai/index.ts — registered as mutation
   *   `mcp-consent-tenant-field-unexported` in tests/regression-mutations.json.
   */
  it('exports the page renderer and its options, not the scripts or security headers', () => {
    expect(Object.keys(publicApi)).toEqual(
      expect.arrayContaining([
        'MCP_OAUTH_CONSENT_DECISION_FIELD',
        'MCP_OAUTH_CONSENT_NO_TENANT',
        'MCP_OAUTH_CONSENT_TENANT_FIELD',
        'MCP_OAUTH_CONSENT_TOKEN_FIELD',
        'mcpOAuthConsentLocale',
        'renderMcpOAuthConsentPage',
      ]),
    );
    // The choice type is exported too (a type: checked by typecheck:tests, not at runtime)
    const noTenant: IMcpOAuthConsentTenantChoice = { id: '', name: '' };
    expect(noTenant.id).toBe('');
    for (const internal of ['MCP_OAUTH_CONSENT_SCRIPT', 'MCP_OAUTH_CONSENT_GUARD_SCRIPT', 'mcpOAuthConsentHeaders']) {
      expect(Object.keys(publicApi)).not.toContain(internal);
    }
  });
});
