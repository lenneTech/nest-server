/**
 * What the framework prints while a configuration is read, copied or used must not contain its values.
 *
 * These places never went through `redactSecrets()`: they print an ERROR or an OBJECT, and the secret travels inside.
 *
 * @regression   12.23.0 — (1) V8 quotes the text around a JSON syntax error, so an unquoted value in
 *   NEST_SERVER_CONFIG or config.json wrote the secret beside it to the log; (2) clone() printed the whole object it could not copy
 *   whenever the debugger was attached, and ConfigService copies the server configuration through it; (3) the Mailjet
 *   service printed the private API key when only the public one was missing, together with the template data (reset
 *   links).
 * @seen-failing Log the error itself again in getEnvironmentConfig() (mutation `env-config-json-error-quotes-content`)
 *   or loadLocalConfigFile() (`local-config-json-error-quotes-content`), print the object in clone()
 *   (`clone-debug-prints-object`) or the key in MailjetService (`mailjet-prints-api-key`) — all in
 *   tests/regression-mutations.json.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { clone } from '../../src/core/common/helpers/clone.helper';
import { getEnvironmentConfig, loadLocalConfigFile } from '../../src/core/common/helpers/config.helper';
import { MailjetService } from '../../src/core/common/services/mailjet.service';

const SECRET = 'SECRET-abc';

/** Collects everything written to the console, rendered as the console renders it */
function captureConsole(): () => string {
  const spies = (['debug', 'error', 'info', 'log', 'warn'] as const).map((method) =>
    vi.spyOn(console, method).mockImplementation(() => undefined),
  );
  return () =>
    spies
      .flatMap((spy) => spy.mock.calls.flat())
      .map((arg) => (typeof arg === 'string' ? arg : inspect(arg, { depth: 5 })))
      .join('\n');
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

/** Broken JSON for every shape of V8's message: with the surrounding text, and with a position only */
const BROKEN_JSON = [`{"a":{"secret":"${SECRET}"},}`, `{"secret":"${SECRET}" "b":1}`, `{"secret":${SECRET}}`];

describe('broken JSON in the configuration', () => {
  it.each(BROKEN_JSON)('NEST_SERVER_CONFIG: reported without its content (%#)', (json) => {
    vi.stubEnv('NODE_ENV', 'local');
    vi.stubEnv('NEST_SERVER_CONFIG', json);
    const output = captureConsole();

    getEnvironmentConfig({ config: { local: { env: 'local' } } });

    expect(output()).toContain('Error parsing NEST_SERVER_CONFIG');
    expect(output()).not.toContain('SECRET');
  });

  it.each(BROKEN_JSON)('config.json: refused without its content (%#)', (json) => {
    const dir = mkdtempSync(join(tmpdir(), 'local-config-broken-'));
    try {
      writeFileSync(join(dir, 'config.json'), json);
      let error: unknown;
      try {
        loadLocalConfigFile(true, dir);
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain(join(dir, 'config.json'));
      expect(inspect(error)).not.toContain('SECRET');
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });
});

describe('clone() with the debugger attached', () => {
  /** rfdc copies an instance to a plain object, so the comparison fails and the fallback reports it */
  class Registry {
    secret = SECRET;
  }

  it.each([true, false])('names what it could not copy, without its content (circles: %s)', (circles) => {
    const output = captureConsole();

    clone({ registry: new Registry() }, { circles, debug: true } as any);

    expect(output()).toContain('automatic try to use');
    expect(output()).not.toContain(SECRET);
  });
});

describe('MailjetService without complete credentials', () => {
  it('names the missing key and prints neither the other one nor the template data', async () => {
    const values: Record<string, string> = { 'email.mailjet.api_key_private': SECRET };
    const service = new MailjetService({ getFastButReadOnly: (key: string) => values[key] } as any);
    const output = captureConsole();

    await service.sendMail('to@example.com', 'subject', 1, { templateData: { link: `https://x.test/${SECRET}` } } as any);

    expect(output()).toContain('Mailjet credentials are missing');
    expect(output()).toMatch(/api_key_public": "missing"/);
    expect(output()).toMatch(/api_key_private": "set"/);
    expect(output()).not.toContain(SECRET);
  });
});
