/**
 * Unit Tests: scripts/test-infra.mjs publishes the test containers on the loopback interface only.
 *
 * `docker run -p <host port>:<container port>` without an address binds every interface, so the test databases were
 * reachable from each network the machine joined, under the placeholder passwords the script sets. Two halves keep
 * that closed: `up()` creates a container with `-p 127.0.0.1:<host>:<container>`, and `containerMatches()` reads the
 * published ADDRESS of a running container, so one created before the change is removed and created again instead
 * of being reused with its old binding.
 *
 * Needs no Docker: `node:child_process` is replaced by a recording fake, as in test-infra-volumes.spec.ts. Every
 * container but Redis points at a remote host, which `up()` skips, so each case runs the Redis container alone.
 *
 * @regression   test-infra — the containers were published on 0.0.0.0, and a running container with that binding
 *   counted as matching, so the test databases stayed reachable from the network.
 * @seen-failing Publish without the address in publishSpec(), and drop the address from the comparison in
 *   containerMatches(), in scripts/test-infra.mjs — registered as mutations `test-infra-publishes-on-all-interfaces`
 *   and `test-infra-ignores-published-address` in tests/regression-mutations.json.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({
  /** `docker inspect` answer for the port bindings of the Redis container */
  bindings: '',
  calls: [] as string[][],
  /** `docker ps` answer per container name; absent = no such container */
  state: new Map<string, string>(),
}));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawnSync: (command: string, args: string[]) => {
      if (command !== 'docker') {
        return actual.spawnSync(command, args, { encoding: 'utf8' });
      }
      fake.calls.push(args);
      let stdout = '';
      if (args[0] === 'ps') {
        const filter = args.find((arg) => arg.startsWith('name=^')) ?? '';
        stdout = fake.state.get(filter.slice('name=^'.length, -1)) ?? '';
      } else if (args[0] === 'inspect') {
        stdout = args.some((arg) => arg.includes('PortBindings')) ? fake.bindings : 'redis:7.4-alpine';
      } else if (args[0] === 'exec' && args.includes('redis-cli')) {
        stdout = 'PONG';
      }
      return { status: 0, stderr: '', stdout };
    },
  };
});

const REDIS = 'nest-server-2985-redis';

async function loadScript(): Promise<{ up: () => Promise<boolean> }> {
  vi.resetModules();
  return import('../../scripts/test-infra.mjs');
}

/** The `-p` values of the `docker run` calls, in order */
const published = () =>
  fake.calls.filter((args) => args[0] === 'run').map((args) => args.filter((_arg, index) => args[index - 1] === '-p'));
const removals = () => fake.calls.filter((args) => args[0] === 'rm');

describe('scripts/test-infra.mjs: containers listen on loopback only', () => {
  beforeEach(() => {
    fake.bindings = '';
    fake.calls.length = 0;
    fake.state.clear();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    // CI sets LT_TEST_INFRA=0, which returns from up() before it touches Docker — every case would pass vacuously
    vi.stubEnv('LT_TEST_INFRA', '');
    vi.stubEnv('S3_ENDPOINT', 'http://remote.invalid:9102');
    for (const key of ['PG_HOST', 'MYSQL_HOST', 'MARIADB_HOST', 'MONGO_RS_HOST']) {
      vi.stubEnv(key, 'remote.invalid');
    }
    vi.stubEnv('REDIS_HOST', 'localhost');
    vi.stubEnv('REDIS_PORT', '6380');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('creates a container published on 127.0.0.1', async () => {
    const { up } = await loadScript();

    expect(await up()).toBe(true);

    expect(published()).toEqual([['127.0.0.1:6380:6379']]);
  });

  it('publishes on the IPv6 loopback when the host is configured as ::1', async () => {
    vi.stubEnv('REDIS_HOST', '::1');
    const { up } = await loadScript();

    expect(await up()).toBe(true);

    expect(published()).toEqual([['[::1]:6380:6379']]);
  });

  it('recreates a running container that is published on every interface', async () => {
    fake.state.set(REDIS, 'running');
    fake.bindings = '6379/tcp=:6380 ';
    const { up } = await loadScript();

    expect(await up()).toBe(true);

    expect(removals()).toEqual([['rm', '-f', '-v', REDIS]]);
    expect(published()).toEqual([['127.0.0.1:6380:6379']]);
  });

  it('reuses a running container that is published on 127.0.0.1', async () => {
    fake.state.set(REDIS, 'running');
    fake.bindings = '6379/tcp=127.0.0.1:6380 ';
    const { up } = await loadScript();

    expect(await up()).toBe(true);

    expect(removals()).toEqual([]);
    expect(published()).toEqual([]);
  });

  it('recreates a running container whose host port only starts with the configured one', async () => {
    fake.state.set(REDIS, 'running');
    fake.bindings = '6379/tcp=127.0.0.1:63801 ';
    const { up } = await loadScript();

    expect(await up()).toBe(true);

    expect(removals()).toEqual([['rm', '-f', '-v', REDIS]]);
    expect(published()).toEqual([['127.0.0.1:6380:6379']]);
  });
});
