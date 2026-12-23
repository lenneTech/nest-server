/**
 * One-time download links (`downloadTickets`, 12.19.2) on the assembled stack, on MongoDB (`e2e` project) and
 * PostgreSQL (`postgres` project): issued through a guarded route of a signed-in member, redeemed through the public
 * route without any credential.
 *
 * What the unit spec cannot show and this one does: the claim, the release and the expiry run as real statements on
 * the routed store (`usedAt: null`, `expiresAt > now` on SQL as on MongoDB); the redeem route is reachable without a
 * session, answers with download headers, and a `HEAD` does not use the link up; a session of another user that comes
 * along is not the one the producer runs as; a removed membership and a purged tenant end the link.
 *
 * ISOLATION: the suite boots its own application. In the SQL projects it creates a database of its own on the
 * project's server, because its `multiTenancy` isolates tenant tables differently from the shared one.
 */
import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';

import { Body, Controller, Injectable, Module, OnModuleInit, Post } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  CoreBetterAuthModule,
  CoreDownloadTicketService,
  CoreTenantService,
  RequestContext,
  RoleEnum,
  Roles,
  TestHelper,
} from '../src';
import type { DataStore } from '../src/core/common/persistence/data-store.interface';
import { getStoreToken } from '../src/core/common/persistence/persistence.tokens';
import { ConfigService } from '../src/core/common/services/config.service';
import { DOWNLOAD_TICKET_MODEL } from '../src/core/modules/download-ticket/core-download-ticket.constants';
import {
  apiTokenIamConfig,
  type ApiTokenTestUser,
  bootApiTokenIamApp,
  signUpAndSignIn,
} from './helpers/api-token-e2e.helpers';
import { captureExpectedLogs } from './helpers/expected-log-output';
import { type IamTestDb, openIamTestDb } from './helpers/iam-test-db';
import { createOwnSqlTestDatabase, type OwnSqlTestDatabase } from './helpers/sql-test-db';

/** How often the flaky producer fails before it answers */
const flaky = { failures: 0 };

@Injectable()
class DownloadProducers implements OnModuleInit {
  constructor(private readonly downloadTickets: CoreDownloadTicketService) {}

  onModuleInit(): void {
    this.downloadTickets.registerProducer('whoami', ({ payload, tenantId, tenantRole, user }) => ({
      body: JSON.stringify({
        contextTenant: RequestContext.getTenantId() ?? null,
        contextTenantIds: RequestContext.get()?.tenantIds ?? null,
        contextUser: RequestContext.getCurrentUser()?.id ?? null,
        payload,
        tenantId: tenantId ?? null,
        tenantRole: tenantRole ?? null,
        userId: user.id,
      }),
      contentType: 'application/json',
      filename: 'Bericht Ölprüfung "2026".json',
    }));
    this.downloadTickets.registerProducer('stream', () => ({
      body: Readable.from(['part-1,', 'part-2']),
      contentType: 'text/csv',
      filename: 'export.csv',
    }));
    this.downloadTickets.registerProducer('missing-file', async () => {
      // The file went before the route got to it: the stream has failed before anything was sent
      const body = createReadStream(join(tmpdir(), `lt-download-ticket-missing-${randomUUID()}`));
      await new Promise((resolve) => body.once('error', resolve));
      return { body, contentType: 'application/pdf', filename: 'gone.pdf' };
    });
    this.downloadTickets.registerProducer('flaky', () => {
      if (flaky.failures > 0) {
        flaky.failures--;
        throw new Error('renderer timed out');
      }
      return { body: Buffer.from('%PDF-1.7'), contentType: 'application/pdf', filename: 'offer.pdf' };
    });
  }
}

/** Issues a link for the signed-in caller, in the tenant the guard validated */
@Controller('download-ticket-test')
class DownloadTicketTestController {
  constructor(private readonly downloadTickets: CoreDownloadTicketService) {}

  @Post('issue')
  @Roles(RoleEnum.S_USER)
  async issue(@Body('producer') producer: string, @Body('payload') payload: unknown) {
    const issued = await this.downloadTickets.issue(producer, payload);
    return { expiresAt: issued.expiresAt, path: issued.path, url: issued.url, value: issued.token };
  }

  /**
   * Without `@Roles()`: for a signed-in caller without a tenant header the tenant guard scopes the request to the
   * caller's memberships (`tenantIds`) — an `S_USER` route gets no tenant context at all
   */
  @Post('issue-in-memberships')
  async issueInMemberships(@Body('producer') producer: string) {
    const issued = await this.downloadTickets.issue(producer);
    return { path: issued.path, value: issued.token };
  }
}

@Module({ controllers: [DownloadTicketTestController], providers: [DownloadProducers] })
class DownloadTicketTestModule {}

describe('download tickets (e2e)', () => {
  let app: NestExpressApplication;
  let helper: TestHelper;
  let iamDb: IamTestDb;
  let previousConfig: typeof ConfigService.configFastButReadOnly | undefined;
  let sqlDatabase: OwnSqlTestDatabase | undefined;
  let store: DataStore;
  let member: ApiTokenTestUser;
  let outsider: ApiTokenTestUser;

  const suffix = `${Date.now()}`;
  const tenantA = `download-tenant-a-${suffix}`;
  const tenantB = `download-tenant-b-${suffix}`;

  /** Issue a link as `user`, in `tenant` when given (`route` 'issue-in-memberships': scoped to the memberships) */
  async function issue(user: ApiTokenTestUser, producer: string, tenant?: string, payload?: unknown, route = 'issue') {
    const result: { path: string; url?: string; value: string } = await helper.rest(`/download-ticket-test/${route}`, {
      headers: tenant ? { 'x-tenant-id': tenant } : {},
      method: 'POST',
      payload: { payload, producer },
      statusCode: 201,
      token: user.token,
    });
    expect(result.path, 'precondition: the link was issued').toMatch(/^\/downloads\/[\w-]{43}$/);
    return result;
  }

  beforeAll(async () => {
    previousConfig = ConfigService.configFastButReadOnly;
    sqlDatabase = await createOwnSqlTestDatabase(`download-ticket-${process.pid}`);
    const config = apiTokenIamConfig('download-ticket', {
      ...(sqlDatabase
        ? {
            database: {
              ownerUrl: sqlDatabase.ownerUrl,
              sqlEngine: process.env.NSC__DATABASE__SQL_ENGINE,
              url: sqlDatabase.appUrl,
            },
          }
        : {}),
      downloadTickets: {},
      multiTenancy: { cacheTtlMs: 0 },
    });
    app = await bootApiTokenIamApp(config, { imports: [DownloadTicketTestModule] });
    helper = new TestHelper(app);
    // CoreModule.forRoot() alone registers no user model: users and Better-Auth stay on MongoDB
    iamDb = await openIamTestDb(config.mongoose.uri, { users: 'mongodb' });
    store = app.get(getStoreToken(DOWNLOAD_TICKET_MODEL), { strict: false });

    member = await signUpAndSignIn(helper, iamDb, 'download-member');
    outsider = await signUpAndSignIn(helper, iamDb, 'download-outsider');
    const tenants = app.get(CoreTenantService);
    await tenants.addMember(tenantA, member.id, 'member');
    await tenants.addMember(tenantB, member.id, 'member');
  });

  afterAll(async () => {
    await app?.close();
    await iamDb?.close();
    await sqlDatabase?.drop();
    CoreBetterAuthModule.reset();
    if (previousConfig) {
      ConfigService.setConfig(previousConfig, { reInit: true, warn: false });
    }
  });

  it('keeps the tickets on the database the run routes the models to', () => {
    expect(store.driver).toBe(sqlDatabase ? 'postgres' : 'mongodb');
  });

  it("answers the content once, without a credential, as the member in the link's tenant", async () => {
    const link = await issue(member, 'whoami', tenantA, { reportId: 'r-1' });

    const response = await request(app.getHttpServer()).get(link.path).buffer(true).expect(200);
    expect(JSON.parse(response.text)).toEqual({
      contextTenant: tenantA,
      contextTenantIds: null,
      contextUser: member.id,
      payload: { reportId: 'r-1' },
      tenantId: tenantA,
      tenantRole: 'member',
      userId: member.id,
    });
    expect(response.headers['content-type']).toBe('application/json');
    expect(response.headers['content-disposition']).toMatch(/^attachment; filename="[^"]+"; filename\*=UTF-8''/);
    expect(response.headers['content-disposition']).toContain(encodeURIComponent('Ölprüfung'));
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['x-content-type-options']).toBe('nosniff');

    const again = await request(app.getHttpServer()).get(link.path).expect(404);
    expect(again.body.message).toContain('#LTNS_0504');
  });

  /**
   * @regression   12.19.2 — Express answers a HEAD with the GET handler; a link checker or download manager that sends
   *   HEAD first would use the link up before the download starts.
   * @seen-failing Drop the HEAD branch in CoreDownloadTicketController.redeem() in
   *   src/core/modules/download-ticket/core-download-ticket.controller.ts — registered as mutation
   *   `download-ticket-head-consumes` in tests/regression-mutations.json.
   */
  it('answers HEAD with 405 and leaves the link usable', async () => {
    const link = await issue(member, 'whoami');

    const head = await request(app.getHttpServer()).head(link.path).expect(405);
    expect(head.headers.allow).toBe('GET');
    await request(app.getHttpServer()).get(link.path).expect(200);
  });

  it("runs as the link's user when another user's session comes along", async () => {
    const link = await issue(member, 'whoami');

    const response = await request(app.getHttpServer())
      .get(link.path)
      .set('Authorization', `Bearer ${outsider.token}`)
      .buffer(true)
      .expect(200);
    expect(JSON.parse(response.text)).toMatchObject({ contextUser: member.id, userId: member.id });
  });

  it('streams what the producer streams', async () => {
    const link = await issue(member, 'stream');

    const response = await request(app.getHttpServer()).get(link.path).buffer(true).expect(200);
    expect(response.text).toBe('part-1,part-2');
    expect(response.headers['content-type']).toBe('text/csv');
  });

  it('gives the link back when the producer fails, so the same link works on the next try', async () => {
    const link = await issue(member, 'flaky');
    flaky.failures = 1;
    // Nest's exception handler reports the producer's error; that report is part of the behaviour
    const reported = captureExpectedLogs();

    await request(app.getHttpServer()).get(link.path).expect(500);
    expect(reported.join('\n')).toContain('renderer timed out');
    const response = await request(app.getHttpServer()).get(link.path).buffer(true).expect(200);
    expect(response.headers['content-type']).toBe('application/pdf');
    await request(app.getHttpServer()).get(link.path).expect(404);
  });

  /**
   * @regression   12.19.2 (review) — a stream that had already failed when the route got to it (a file that is gone)
   *   was piped anyway: the response never ended, and the client waited until it gave up.
   * @seen-failing Pipe without the `stream.errored` check in CoreDownloadTicketController.pipe() in
   *   src/core/modules/download-ticket/core-download-ticket.controller.ts — registered as mutation
   *   `download-ticket-errored-stream-piped` in tests/regression-mutations.json.
   */
  it('answers 500 for a stream that failed before it was sent, and keeps serving', async () => {
    const link = await issue(member, 'missing-file');
    const reported = captureExpectedLogs();

    const response = await request(app.getHttpServer()).get(link.path).timeout(5000).expect(500);
    expect(response.body.message).toBe('The download failed');
    expect(response.headers['content-disposition']).toBeUndefined();
    expect(reported.join('\n')).toContain('ENOENT');
    const next = await issue(member, 'stream');
    await request(app.getHttpServer()).get(next.path).expect(200);
  });

  it('shows a browser a page instead of JSON, the same for a used and an unknown link', async () => {
    const link = await issue(member, 'whoami');
    await request(app.getHttpServer()).get(link.path).expect(200);

    for (const path of [link.path, `/downloads/${'b'.repeat(43)}`]) {
      const page = await request(app.getHttpServer())
        .get(path)
        .set('Accept', 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8')
        .set('Accept-Language', 'de-DE,de;q=0.9,en;q=0.8')
        .expect(404);
      expect(page.headers['content-type']).toBe('text/html; charset=utf-8');
      expect(page.headers['cache-control']).toBe('no-store');
      expect(page.headers['content-security-policy']).toMatch(/^default-src 'none'; style-src 'nonce-/);
      expect(page.text).toContain('<html lang="de">');
      expect(page.text).toContain('<h1>Link nicht mehr gültig</h1>');
    }
    // An app, fetch() or curl keeps the JSON
    const json = await request(app.getHttpServer()).get(link.path).set('Accept', '*/*').expect(404);
    expect(json.body.message).toContain('#LTNS_0504');
  });

  it('refuses a link past its expiry that the database still holds', async () => {
    const link = await issue(member, 'whoami');
    await store.updateMany({}, { $set: { expiresAt: new Date(Date.now() - 60_000) } });

    await request(app.getHttpServer()).get(link.path).expect(404);
  });

  it('narrows a link issued without a tenant to the memberships still active', async () => {
    const tenants = app.get(CoreTenantService);
    // Unique per attempt: a retry must not meet the membership of the previous one
    const tenantC = `download-tenant-c-${suffix}-${Date.now()}`;
    await tenants.addMember(tenantC, outsider.id, 'member');
    // Issued without a tenant header on a route without @Roles(): scoped to the outsider's memberships (tenant C)
    const kept = await issue(outsider, 'whoami', undefined, undefined, 'issue-in-memberships');
    const gone = await issue(outsider, 'whoami', undefined, undefined, 'issue-in-memberships');

    const response = await request(app.getHttpServer()).get(kept.path).buffer(true).expect(200);
    expect(JSON.parse(response.text)).toMatchObject({ contextTenant: null, contextTenantIds: [tenantC] });

    await tenants.removeMember(tenantC, outsider.id);
    await request(app.getHttpServer()).get(gone.path).expect(404);
  });

  it('ends a link once the member left its tenant, and once the tenant was purged', async () => {
    const tenants = app.get(CoreTenantService);
    const left = await issue(member, 'whoami', tenantA);
    const purged = await issue(member, 'whoami', tenantB);

    await tenants.removeMember(tenantA, member.id);
    await request(app.getHttpServer()).get(left.path).expect(404);

    await tenants.purgeTenantData(tenantB);
    expect(await store.count({ boundTenant: tenantB })).toBe(0);
    await request(app.getHttpServer()).get(purged.path).expect(404);
  });

  it('refuses a malformed or unknown token with the same answer', async () => {
    for (const path of ['/downloads/short', `/downloads/${'a'.repeat(43)}`]) {
      const response = await request(app.getHttpServer()).get(path).expect(404);
      expect(response.body.message).toContain('#LTNS_0504');
    }
  });
});
