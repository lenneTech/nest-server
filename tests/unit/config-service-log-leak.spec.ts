/**
 * A second `new ConfigService(config)` must not print the configuration.
 *
 * `CoreModule.forRoot()` constructs the service from the full server config. Until 11.50.0 the
 * constructor defaulted to `warn: true`, and a construction after the first one merged and then wrote
 * the WHOLE merged config to stdout — every JWT and Better-Auth secret, database and Redis URI and API
 * key in it. That happens whenever `forRoot()` runs a second time in one process: every e2e spec file,
 * scripts that build a testing module, a project with a second application.
 *
 * @regression   11.50.0 — the ConfigService constructor dumped the merged configuration, secrets
 *   included, through `console.warn` on every construction after the first.
 * @seen-failing Default the constructor back to `warn: true` in
 *   src/core/common/services/config.service.ts — registered as mutation
 *   `config-service-dumps-config-by-default` in tests/regression-mutations.json.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ConfigService } from '../../src/core/common/services/config.service';

const SECRET = 'jwt-secret-that-must-never-reach-a-log-line';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('ConfigService construction output', () => {
  it('prints nothing when constructed again, however much the config contains', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const config = { env: 'unit', jwt: { refresh: { secret: `${SECRET}-refresh` }, secret: SECRET } };

    new ConfigService(config as any);
    new ConfigService({ ...config, port: 3999 } as any);

    expect(warn.mock.calls.flat().join('\n')).not.toContain(SECRET);
    expect(warn).not.toHaveBeenCalled();
  });

  it('still prints the merged config when a caller asks for it (debugging aid)', () => {
    // The paired case: the fix is a quieter default, not a removed feature.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    new ConfigService({ env: 'unit' } as any);
    new ConfigService({ env: 'unit', port: 3998 } as any, { warn: true });

    expect(warn).toHaveBeenCalledWith(expect.stringContaining('ConfigService merged'), expect.any(String));
  });
});

/**
 * Whatever a caller prints with `warn: true` is redacted, a single property included.
 *
 * @regression   11.50.0 — setProperty() and mergeProperty() with `warn: true` printed the value as it was. They print
 *   ONE value, so masking it alone is not enough: a plain string says nothing about being a secret, its key does.
 * @seen-failing Print the value itself again in setProperty() (mutation `config-service-set-property-unredacted`) or
 *   mergeProperty() (`config-service-merge-property-unredacted`), or drop the key while masking
 *   (`config-service-redact-property-without-key`) — all in tests/regression-mutations.json.
 */
describe('ConfigService output with warn: true', () => {
  const PLAIN = 'SECRET-value-that-must-never-reach-a-log-line';
  const URI = `mongodb://app:${PLAIN}@mongo.internal:27017/db`;

  /** Everything the call wrote to the console, whichever method it used */
  function printed(action: () => unknown): string {
    const spies = (['debug', 'error', 'info', 'log', 'warn'] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => undefined),
    );
    action();
    return spies.flatMap((spy) => spy.mock.calls.flat()).join('\n');
  }

  beforeEach(() => {
    ConfigService.setConfig({ env: 'unit', security: { secretFields: ['licence'] } } as any, { reInit: true });
  });

  /** Key and value of a property, and what may still be read of it */
  const PROPERTIES: [string, unknown, string][] = [
    // The key alone names the secret
    ['apiKey', PLAIN, '***'],
    ['jwt.secret', PLAIN, '***'],
    ['credentials.user', PLAIN, '***'],
    // The project names it in security.secretFields
    ['licence', PLAIN, '***'],
    ['vendor.licence', PLAIN, '***'],
    // The value is a connection address
    ['connection', URI, 'mongodb://app:***@mongo.internal:27017/db'],
    ['mongoose.uri', URI, 'mongo.internal:27017'],
    ['redisUrl', `redis://:${PLAIN}@redis.internal:6379`, 'redis.internal:6379'],
    // The secret sits deeper in an object
    ['jwt', { refresh: { secret: PLAIN }, signInOptions: { expiresIn: '15m' } }, '15m'],
    ['mongoose', { uri: URI }, 'mongo.internal:27017'],
    ['credentials', { logins: [{ user: PLAIN }] }, '***'],
  ];

  it.each(PROPERTIES)('setProperty masks %s', (key, value, readable) => {
    const viaStatic = printed(() => ConfigService.setProperty(key, value, { warn: true }));
    const viaInstance = printed(() => new ConfigService().setProperty(key, value, { warn: true }));

    for (const output of [viaStatic, viaInstance]) {
      expect(output).not.toContain(PLAIN);
      expect(output).toContain(`ConfigService ${key}:`);
      expect(output).toContain(readable);
    }
    // Only the output is masked, never the configuration
    expect(ConfigService.configFastButReadOnly[key]).toEqual(value);
  });

  it.each(PROPERTIES)('mergeProperty masks %s', (key, value, readable) => {
    const viaStatic = printed(() => ConfigService.mergeProperty(key, value, { warn: true }));
    const viaInstance = printed(() => new ConfigService().mergeProperty(key, value, { warn: true }));

    for (const output of [viaStatic, viaInstance]) {
      expect(output).not.toContain(PLAIN);
      expect(output).toContain(`ConfigService ${key}:`);
      expect(output).toContain(readable);
    }
    expect(ConfigService.configFastButReadOnly[key]).toEqual(value);
  });

  it('mergeProperty masks what was there before the merge', () => {
    ConfigService.setProperty('jwt', { secret: PLAIN });
    const output = printed(() => ConfigService.mergeProperty('jwt', { expiresIn: '15m' }, { warn: true }));
    expect(output).not.toContain(PLAIN);
    expect(output).toContain('15m');
  });

  it('constructor, mergeConfig and setConfig mask the whole configuration', () => {
    const config = { env: 'unit', jwt: { secret: PLAIN }, mongoose: { uri: URI }, port: 3998 } as any;
    const outputs = [
      printed(() => new ConfigService(config, { warn: true })),
      printed(() => ConfigService.mergeConfig(config, { warn: true })),
      printed(() => ConfigService.setConfig(config, { reInit: true, warn: true })),
    ];
    for (const output of outputs) {
      expect(output).not.toContain(PLAIN);
      expect(output).toContain('3998');
    }
  });

  it('still prints a value that is no secret', () => {
    expect(printed(() => ConfigService.setProperty('port', 4711, { warn: true }))).toContain('4711');
  });
});
