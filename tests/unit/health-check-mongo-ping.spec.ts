import { getConnectionToken } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import { TerminusModule } from '@nestjs/terminus';
import { describe, expect, it } from 'vitest';

import { ConfigService } from '../../src/core/common/services/config.service';
import { CoreHealthCheckService } from '../../src/core/modules/health-check/core-health-check.service';

/**
 * The MongoDB ping of the health check (11.46.11, from 12.14.0). Terminus 11's MongooseHealthIndicator does not ping:
 * it reports up when the connection's readyState is 1 and down otherwise, and Mongoose sets `disconnected` as soon as
 * the driver's topology briefly sees no primary — one lost heartbeat of a replica set. On a cluster with managed
 * MongoDB replica sets that produced far more than 95 % of all "database down" alarms while the database answered in
 * milliseconds. The core's own ping asks the database instead.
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
    expect(result.details.database).toMatchObject({ message: 'timeout of 50ms exceeded', status: 'down' });
  });

  it('reports a failing ping as down', async () => {
    const result = await healthCheckWith({
      db: { command: () => Promise.reject(new Error('connection closed')) },
      readyState: 1,
    });
    expect(result.status).toBe('error');
    expect(result.details.database).toMatchObject({ message: 'connection closed', status: 'down' });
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
