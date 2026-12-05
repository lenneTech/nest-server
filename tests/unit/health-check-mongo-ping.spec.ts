import { Test } from '@nestjs/testing';
import { TerminusModule } from '@nestjs/terminus';
import { describe, expect, it } from 'vitest';

import { getConnectionToken } from '../../src/core/common/persistence/mongo/mongoose-compat';
import { ConfigService } from '../../src/core/common/services/config.service';
import { CoreHealthCheckService } from '../../src/core/modules/health-check/core-health-check.service';

/**
 * The MongoDB ping of the health check (12.14.0). Terminus' MongooseHealthIndicator reports "down" BEFORE it pings
 * whenever the connection's readyState is not 1, and Mongoose sets `disconnected` as soon as the driver's topology
 * briefly sees no primary — one lost heartbeat of a replica set. On a cluster with managed MongoDB replica sets that
 * gate produced far more than 95 % of all "database down" alarms while the database answered in milliseconds. The
 * core's own ping asks the database instead and reports down only when it does not answer within the timeout.
 */
describe('health check MongoDB ping', () => {
  async function healthCheckWith(connection: Record<string, unknown>, options: Record<string, unknown> = {}) {
    const config = {
      get: (path: string) =>
        ({
          'healthCheck.configs.build.enabled': false,
          'healthCheck.configs.database.enabled': true,
          'healthCheck.configs.database.options': Object.keys(options).length ? options : undefined,
        })[path],
    };
    const moduleRef = await Test.createTestingModule({
      imports: [TerminusModule],
      providers: [
        CoreHealthCheckService,
        { provide: ConfigService, useValue: config },
        { provide: getConnectionToken(), useValue: connection },
      ],
    }).compile();
    const service = moduleRef.get(CoreHealthCheckService);
    return service.healthCheck().then(
      (result) => result,
      (error) => error.getResponse(),
    );
  }

  /**
   * @regression   12.14.0 — Terminus' readyState gate reported a reachable MongoDB replica set as down whenever the
   *   driver briefly saw no primary (one lost heartbeat), the source of the "database down" alarms on the cluster.
   * @seen-failing Put the readyState gate back into CoreHealthCheckService.pingMongoDb() in
   *   src/core/modules/health-check/core-health-check.service.ts — registered as mutation
   *   `health-check-mongo-ping-readystate-gate` in tests/regression-mutations.json; falling back to Terminus' own
   *   check is registered as `health-check-mongo-ping-terminus-gate`.
   */
  it('reports a database that answers as up although readyState says disconnected', async () => {
    const pings: unknown[] = [];
    const result = await healthCheckWith({
      db: { command: async (command: unknown) => pings.push(command) && { ok: 1 } },
      readyState: 0,
    });
    expect(result.status).toBe('ok');
    expect(result.details.database.status).toBe('up');
    expect(pings).toEqual([{ ping: 1 }]);
  });

  it('reports a database that does not answer within the timeout as down', async () => {
    const result = await healthCheckWith(
      { db: { command: () => new Promise(() => undefined) }, readyState: 1 },
      { timeout: 50 },
    );
    expect(result.status).toBe('error');
    expect(result.details.database.status).toBe('down');
    expect(result.details.database.message).toBe('timeout of 50ms exceeded');
  });

  it('reports a failing ping as down, with the driver error code', async () => {
    const error = Object.assign(new Error('connection closed'), { code: 'ECONNRESET' });
    const result = await healthCheckWith({ db: { command: () => Promise.reject(error) }, readyState: 1 });
    expect(result.status).toBe('error');
    expect(result.details.database).toMatchObject({ code: 'ECONNRESET', message: 'connection closed', status: 'down' });
  });

  it('reports a connection that is not established yet as down', async () => {
    const result = await healthCheckWith({ readyState: 2 });
    expect(result.status).toBe('error');
    expect(result.details.database).toMatchObject({ message: 'Not connected to database', status: 'down' });
  });

  it('pings the connection configured under healthCheck.configs.database.options.connection', async () => {
    const pinged: string[] = [];
    const result = await healthCheckWith(
      { db: { command: async () => pinged.push('injected') }, readyState: 1 },
      { connection: { db: { command: async () => pinged.push('configured') }, readyState: 0 } },
    );
    expect(result.details.database.status).toBe('up');
    expect(pinged).toEqual(['configured']);
  });
});
