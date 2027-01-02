import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createMigrationStore,
  type MigrationStateStore,
  MongoStateStore,
  parseConnectTimeoutEnv,
  waitForMigrationDatabase,
} from '../../src';

const FIXTURE = path.resolve('tests/unit/fixtures/migrate-cli-run-child.ts');

const refused = () => Object.assign(new Error('connect ECONNREFUSED db.internal:5432'), { code: 'ECONNREFUSED' });
const storeWith = (ping: () => Promise<void>) => ({ ping }) as unknown as MigrationStateStore;

/**
 * @regression   12.25.3 — `migrate up` gave up on the first connection to a database that was still starting, and the
 *   container entrypoint then refused to start the server.
 * @seen-failing Registered as mutations `migrate-up-skips-database-wait`, `migration-wait-retries-every-error` and
 *   `migration-wait-without-limit` in tests/regression-mutations.json.
 */
describe('waitForMigrationDatabase', () => {
  let warn: ReturnType<typeof vi.spyOn>;
  let log: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers();
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    log = vi.spyOn(console, 'info').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('tries again until the database answers, one log line per attempt and no host in it', async () => {
    const ping = vi.fn().mockRejectedValueOnce(refused()).mockRejectedValueOnce(refused()).mockResolvedValue(undefined);
    const waiting = waitForMigrationDatabase(storeWith(ping), 90);
    await vi.runAllTimersAsync();
    await waiting;
    expect(ping).toHaveBeenCalledTimes(3);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(String(warn.mock.calls[0][0])).toContain('ECONNREFUSED');
    expect(warn.mock.calls.flat().join(' ')).not.toContain('db.internal');
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('gives up after the limit with the original error', async () => {
    const error = refused();
    const ping = vi.fn().mockRejectedValue(error);
    const started = Date.now();
    const settled = waitForMigrationDatabase(storeWith(ping), 90).then(
      () => undefined,
      (reason: unknown) => reason,
    );
    await vi.advanceTimersByTimeAsync(91_000);
    // Without a limit the promise is still pending here
    expect(await Promise.race([settled, Promise.resolve('pending')])).toBe(error);
    expect(Date.now() - started).toBeLessThanOrEqual(91_000);
    expect(ping.mock.calls.length).toBeGreaterThan(10);
  });

  it.each([
    ['PostgreSQL: wrong password', { code: '28P01', severity: 'FATAL' }],
    ['PostgreSQL: missing database', { code: '3D000', severity: 'FATAL' }],
    ['MySQL: access denied', { code: 'ER_ACCESS_DENIED_ERROR', fatal: true }],
    ['MongoDB: authentication failed', { code: 18, name: 'MongoServerError' }],
    ['anything else', {}],
  ])('fails at once: %s', async (_label, properties) => {
    const error = Object.assign(new Error('refused'), properties);
    const ping = vi.fn().mockRejectedValue(error);
    const settled = waitForMigrationDatabase(storeWith(ping), 90).then(
      () => undefined,
      (reason: unknown) => reason,
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(await Promise.race([settled, Promise.resolve('pending')])).toBe(error);
    expect(ping).toHaveBeenCalledTimes(1);
  });

  it('does not wait with a limit of 0, nor for a store without ping()', async () => {
    const ping = vi.fn().mockRejectedValue(refused());
    await waitForMigrationDatabase(storeWith(ping), 0);
    expect(ping).not.toHaveBeenCalled();
    await waitForMigrationDatabase({} as MigrationStateStore, 90);
  });

  it.each([
    [undefined, 90],
    ['', 90],
    ['0', 0],
    ['30', 30],
    ['-1', 90],
    ['soon', 90],
    ['Infinity', 90],
  ])('reads NSC__MIGRATE__CONNECT_TIMEOUT_SECONDS=%s as %s', (value, expected) => {
    expect(parseConnectTimeoutEnv(value)).toBe(expected);
  });
});

describe('the unreachable database as each driver reports it', () => {
  // Port 1 refuses: the error has to be recognised as it really comes out of the driver, not as a fixture
  it.each([
    ['PostgreSQL', 'postgres://owner:secret@127.0.0.1:1/app'],
    ['MySQL', 'mysql://owner:secret@127.0.0.1:1/app?allowPublicKeyRetrieval=true'],
    ['MongoDB', 'mongodb://127.0.0.1:1/app?serverSelectionTimeoutMS=100'],
  ])(
    '%s is waited for',
    async (_label, url) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        const store = new (createMigrationStore(url))();
        await expect(waitForMigrationDatabase(store, 2.5)).rejects.toThrow();
        expect(warn).toHaveBeenCalled();
        expect(warn.mock.calls.flat().join(' ')).not.toMatch(/secret|127\.0\.0\.1/);
      } finally {
        warn.mockRestore();
      }
    },
    20_000,
  );

  it('a store without a lock collection has a ping too', () => {
    expect(typeof new MongoStateStore('mongodb://localhost/app').ping).toBe('function');
  });
});

describe('migrate up', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-wait-'));
    fs.writeFileSync(path.join(dir, 'package.json'), '{}');
    fs.mkdirSync(path.join(dir, 'migrations'));
    // A store whose database "starts" on the third contact; it records the order of the calls
    fs.writeFileSync(
      path.join(dir, 'store.js'),
      `let pings = 0;
      module.exports = class {
        async ping() {
          console.log('CALL ping');
          if (++pings < 3) throw Object.assign(new Error('down'), { code: 'ECONNREFUSED' });
        }
        async withLock(fn) { console.log('CALL lock'); return fn(); }
        async loadAsync() { return {}; }
        async saveAsync() {}
      };`,
    );
  });

  afterEach(() => {
    fs.rmSync(dir, { force: true, recursive: true });
  });

  it('waits before it takes the lock, and then runs', async () => {
    const { code, output } = await new Promise<{ code: null | number; output: string }>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        ['--import', 'tsx', FIXTURE, 'up', '--store', './store.js', '--migrations-dir', './migrations'],
        { env: { ...process.env, FIXTURE_CWD: dir, NSC__MIGRATE__CONNECT_TIMEOUT_SECONDS: '20' } },
      );
      let output = '';
      child.stdout.on('data', (chunk) => (output += chunk));
      child.stderr.on('data', (chunk) => (output += chunk));
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, output }));
    });
    expect(output.match(/CALL \w+/g), output).toEqual(['CALL ping', 'CALL ping', 'CALL ping', 'CALL lock']);
    expect(code, output).toBe(0);
  }, 40_000);
});
