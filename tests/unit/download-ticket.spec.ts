import { PassThrough, Readable, Stream } from 'node:stream';

import { ForbiddenException, NotFoundException, UnauthorizedException } from '@nestjs/common';
import type { ModuleRef } from '@nestjs/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { IDownloadTickets } from '../../src/core/common/interfaces/server-options.interface';
import type { DataStore } from '../../src/core/common/persistence/data-store.interface';
import { getStoreToken } from '../../src/core/common/persistence/persistence.tokens';
import { ConfigService } from '../../src/core/common/services/config.service';
import { setTenantContextResolver } from '../../src/core/common/services/core-tenant-context.registry';
import { type IRequestContext, RequestContext } from '../../src/core/common/services/request-context.service';
import { ApiTokenKind } from '../../src/core/modules/api-token/core-api-token.constants';
import { attachApiTokenContext } from '../../src/core/modules/api-token/core-api-token.helpers';
import type { CoreDownloadTicket } from '../../src/core/modules/download-ticket/core-download-ticket.models';
import {
  CoreDownloadTicketService,
  hashDownloadToken,
  resolveDownloadTicketSettings,
} from '../../src/core/modules/download-ticket/core-download-ticket.service';

/**
 * One-time download links (`downloadTickets`, 12.19.2): issued inside a request, redeemed once without a session, the
 * producer run as the ticket's user — loaded again — in its tenant, checked again.
 *
 * A link is a bearer credential that travels outside the API (a browser download, a link an AI client shows), so what
 * these cases pin is what keeps it narrow: one use, a short life, the token never stored, the CURRENT user and tenant
 * at redeem rather than a snapshot, and no way to lift an API token's limited rights into a full session.
 */

type Row = Record<string, any>;

/** A store over an in-memory table that understands the filters the download tickets send */
class MemoryStore {
  readonly capabilities = { mongoosePopulate: false };
  calls = 0;
  rows: Row[] = [];
  private next = 0;

  matches(row: Row, where: Row): boolean {
    return Object.entries(where).every(([key, value]) => {
      if (value && typeof value === 'object' && !(value instanceof Date) && '$gt' in value) {
        return row[key] instanceof Date && row[key] > value.$gt;
      }
      if (value === null) {
        return row[key] === null || row[key] === undefined;
      }
      return row[key] === value;
    });
  }

  async insert(record: Row) {
    this.calls++;
    const row = { ...record, id: `t${++this.next}` };
    this.rows.push(row);
    return { ...row };
  }

  async updateOne(where: Row, update: { $set: Row }) {
    this.calls++;
    const row = this.rows.find((r) => this.matches(r, where));
    if (!row) {
      return null;
    }
    Object.assign(row, update.$set);
    return { ...row };
  }

  async deleteById(id: string) {
    this.calls++;
    const row = this.rows.find((r) => r.id === id) ?? null;
    this.rows = this.rows.filter((r) => r.id !== id);
    return row;
  }

  async findById(id: string) {
    return this.rows.find((r) => r.id === id) ?? null;
  }
}

const MEMBER = '5f0000000000000000000001';
const OTHER = '5f0000000000000000000002';

function setup(config: IDownloadTickets = {}) {
  ConfigService.setConfig(
    { baseUrl: 'https://api.example.com/ignored-path', downloadTickets: config },
    {
      reInit: true,
      warn: false,
    },
  );
  const tickets = new MemoryStore();
  const users = new MemoryStore();
  users.rows.push(
    { email: 'member@example.com', id: MEMBER, password: 'hash', passwordResetToken: 'secret', roles: ['editor'] },
    { email: 'other@example.com', id: OTHER, roles: [] },
  );
  const moduleRef = {
    get: (token: unknown) => {
      if (token === getStoreToken('User')) {
        return users;
      }
      throw new Error('unknown provider');
    },
  };
  const service = new CoreDownloadTicketService(
    tickets as unknown as DataStore<CoreDownloadTicket>,
    undefined,
    moduleRef as unknown as ModuleRef,
  );
  return { service, tickets, users };
}

/** Issue inside a request of `user` in `tenantId` (or with another tenant scope) */
function issueAs<T>(
  user: Row | undefined,
  tenantId: string | undefined,
  fn: () => Promise<T>,
  scope: { isAdminBypass?: boolean; tenantIds?: string[] } = {},
): Promise<T> {
  return RequestContext.run(
    { currentUser: user as IRequestContext['currentUser'], fromRequest: true, tenantId, ...scope },
    fn,
  );
}

/** Multi-tenancy on, with a resolver answering from `members` (`user:tenant` → role) like `CoreTenantGuard` */
function withTenants(members: Map<string, string>, admins: Set<string> = new Set()) {
  ConfigService.setConfig(
    { ...ConfigService.configFastButReadOnly, multiTenancy: {} },
    {
      reInit: true,
      warn: false,
    },
  );
  const active = (user: { id: string }) =>
    [...members.keys()].filter((key) => key.startsWith(`${user.id}:`)).map((key) => key.split(':')[1]);
  const resolver = {
    listActiveTenantIds: vi.fn(async (user: { id: string }) => active(user)),
    resolve: vi.fn(async (user: { id: string; roles?: string[] }, header?: string) => {
      if (admins.has(user.id)) {
        return header ? { isAdminBypass: true, tenantId: header } : { isAdminBypass: true };
      }
      if (!header) {
        return { tenantIds: active(user) };
      }
      const role = members.get(`${user.id}:${header}`);
      return role ? { tenantId: header, tenantRole: role } : {};
    }),
  };
  setTenantContextResolver(resolver);
  return resolver;
}

describe('CoreDownloadTicketService', () => {
  let seen: Row[];

  beforeEach(() => {
    seen = [];
  });

  afterEach(() => {
    setTenantContextResolver(undefined);
    ConfigService.setConfig({}, { reInit: true, warn: false });
  });

  /** A producer that records what it saw and answers a small text */
  function recordingProducer(context: Row) {
    seen.push({
      contextAdminBypass: RequestContext.get()?.isAdminBypass,
      contextTenant: RequestContext.getTenantId(),
      contextTenantIds: RequestContext.get()?.tenantIds,
      contextUser: RequestContext.getCurrentUser()?.id,
      payload: context.payload,
      tenantId: context.tenantId,
      tenantRole: context.tenantRole,
      user: context.user,
    });
    return { body: 'content', contentType: 'text/plain; charset=utf-8', filename: 'report.txt' };
  }

  /**
   * @regression   12.19.2 — a download link is a bearer credential; a leaked database must not hand out live links.
   * @seen-failing Store the token instead of its hash in CoreDownloadTicketService.issue() in
   *   src/core/modules/download-ticket/core-download-ticket.service.ts — registered as mutation
   *   `download-ticket-stores-token` in tests/regression-mutations.json.
   */
  it('stores only the hash of a 256-bit token and builds the link from the origin of baseUrl', async () => {
    const { service, tickets } = setup();
    service.registerProducer('report', recordingProducer);

    const issued = await issueAs({ id: MEMBER }, 'tenant-a', () => service.issue('report', { reportId: 'r1' }));

    expect(issued.token).toMatch(/^[\w-]{43}$/);
    expect(issued.path).toBe(`/downloads/${issued.token}`);
    expect(issued.url).toBe(`https://api.example.com/downloads/${issued.token}`);
    expect(tickets.rows).toHaveLength(1);
    expect(JSON.stringify(tickets.rows)).not.toContain(issued.token);
    expect(tickets.rows[0]).toMatchObject({
      boundTenant: 'tenant-a',
      payload: { reportId: 'r1' },
      producer: 'report',
      tokenHash: hashDownloadToken(issued.token),
      userId: MEMBER,
    });
    const lifetime = issued.expiresAt.getTime() - tickets.rows[0].createdAt.getTime();
    expect(lifetime).toBe(15 * 60_000);
  });

  it('refuses to issue without a signed-in user (401), for an unknown producer, and for an oversized payload', async () => {
    const { service } = setup();
    service.registerProducer('report', recordingProducer);

    await expect(issueAs(undefined, undefined, () => service.issue('report'))).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    await expect(issueAs({ id: MEMBER }, undefined, () => service.issue('unknown'))).rejects.toThrow(/not registered/);
    await expect(
      issueAs({ id: MEMBER }, undefined, () => service.issue('report', { blob: 'x'.repeat(70 * 1024) })),
    ).rejects.toThrow(/must not exceed/);
  });

  /**
   * @regression   12.19.2 — an API token acts without its user's global roles and only within its scopes; a link
   *   issued for it would be redeemed with the user's FULL rights.
   * @seen-failing Drop the getApiTokenContext() check from CoreDownloadTicketService.issue() in
   *   src/core/modules/download-ticket/core-download-ticket.service.ts — registered as mutation
   *   `download-ticket-api-token-issues` in tests/regression-mutations.json.
   */
  it('refuses to issue a link for a request authenticated by an API token (403)', async () => {
    const { service, tickets } = setup();
    service.registerProducer('report', recordingProducer);
    const tokenUser = attachApiTokenContext(
      { id: MEMBER, roles: [] },
      { kind: ApiTokenKind.USER, name: 'ci', publicId: 'p1', scopes: ['read'], tokenId: 'k1', userId: MEMBER },
    );

    await expect(issueAs(tokenUser, undefined, () => service.issue('report'))).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(tickets.rows).toHaveLength(0);
  });

  /**
   * @regression   12.19.2 (review) — the refusal looked at the ticket's user only: a route released to API tokens
   *   that passed `{ user: { id } }` (a plain object, no token marker) minted a link with the user's full rights.
   * @seen-failing Check only `user` in CoreDownloadTicketService.issue() in
   *   src/core/modules/download-ticket/core-download-ticket.service.ts — registered as mutation
   *   `download-ticket-api-token-option-user` in tests/regression-mutations.json.
   */
  it('refuses to issue for an API token request also when the ticket names its user as a plain object', async () => {
    const { service, tickets } = setup();
    service.registerProducer('report', recordingProducer);
    const tokenUser = attachApiTokenContext(
      { id: MEMBER, roles: [] },
      { kind: ApiTokenKind.USER, name: 'ci', publicId: 'p1', scopes: ['read'], tokenId: 'k1', userId: MEMBER },
    );

    await expect(
      issueAs(tokenUser, undefined, () => service.issue('report', undefined, { user: { id: MEMBER } })),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      RequestContext.run({ fromRequest: true, request: { user: tokenUser } }, () =>
        service.issue('report', undefined, { user: { id: MEMBER } }),
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(tickets.rows).toHaveLength(0);
  });

  /**
   * @regression   12.19.2 — a one-time link that works twice is a standing credential.
   * @seen-failing Claim without the `usedAt: null` condition in CoreDownloadTicketService.claim() in
   *   src/core/modules/download-ticket/core-download-ticket.service.ts — registered as mutation
   *   `download-ticket-reusable` in tests/regression-mutations.json.
   */
  it('redeems a link once: a second redeem, sequential or concurrent, answers 404', async () => {
    const { service, tickets } = setup();
    service.registerProducer('report', recordingProducer);
    const first = await issueAs({ id: MEMBER }, undefined, () => service.issue('report'));
    const second = await issueAs({ id: MEMBER }, undefined, () => service.issue('report'));

    const content = await service.redeem(first.token);
    expect(content.buffer?.toString()).toBe('content');
    await expect(service.redeem(first.token)).rejects.toBeInstanceOf(NotFoundException);

    const results = await Promise.allSettled([service.redeem(second.token), service.redeem(second.token)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(tickets.rows).toHaveLength(0);
  });

  /**
   * @regression   12.19.2 — a link must stop working at its expiry even where the database has not removed it yet
   *   (the SQL sweep runs every 15 minutes, MongoDB's TTL monitor every minute).
   * @seen-failing Claim without the `expiresAt` condition in CoreDownloadTicketService.claim() in
   *   src/core/modules/download-ticket/core-download-ticket.service.ts — registered as mutation
   *   `download-ticket-expiry-unchecked` in tests/regression-mutations.json.
   */
  it('refuses an expired link that is still stored', async () => {
    const { service, tickets } = setup();
    service.registerProducer('report', recordingProducer);
    const issued = await issueAs({ id: MEMBER }, undefined, () => service.issue('report'));
    tickets.rows[0].expiresAt = new Date(Date.now() - 1000);

    await expect(service.redeem(issued.token)).rejects.toBeInstanceOf(NotFoundException);
    expect(seen).toHaveLength(0);
  });

  it('answers a malformed token without reading the store', async () => {
    const { service, tickets } = setup();
    tickets.calls = 0;

    for (const token of [
      '',
      'short',
      'x'.repeat(44),
      '../../etc/passwd'.padEnd(43, 'a'),
      { $ne: null } as unknown as string,
    ]) {
      await expect(service.redeem(token)).rejects.toBeInstanceOf(NotFoundException);
    }
    expect(tickets.calls).toBe(0);
  });

  /**
   * @regression   12.19.2 — the producer must see the ticket's user, loaded again with its CURRENT roles and without
   *   secrets, in the request context and on the request — never a session of somebody else that came along.
   * @seen-failing Keep the outer request context's user in CoreDownloadTicketService.runAs() in
   *   src/core/modules/download-ticket/core-download-ticket.service.ts — registered as mutation
   *   `download-ticket-runs-as-other-user` in tests/regression-mutations.json.
   */
  it("runs the producer as the ticket's user, loaded again, also when another user's session came along", async () => {
    const { service, users } = setup();
    service.registerProducer('report', recordingProducer);
    const issued = await issueAs({ id: MEMBER, roles: ['editor'] }, undefined, () =>
      service.issue('report', { reportId: 'r1' }),
    );
    // The role changed after the link was issued: the producer sees the current one
    users.rows[0].roles = ['viewer'];
    const request: Row = { user: { id: OTHER } };

    await RequestContext.run({ currentUser: { id: OTHER }, fromRequest: true }, () =>
      service.redeem(issued.token, { request }),
    );

    expect(seen).toHaveLength(1);
    expect(seen[0].contextUser).toBe(MEMBER);
    expect(seen[0].payload).toEqual({ reportId: 'r1' });
    expect(seen[0].user).toMatchObject({ email: 'member@example.com', id: MEMBER, roles: ['viewer'] });
    expect(seen[0].user.password).toBeUndefined();
    expect(seen[0].user.passwordResetToken).toBeUndefined();
    expect(seen[0].user.hasRole('viewer')).toBe(true);
    expect(seen[0].user.hasRole('editor')).toBe(false);
    expect(request.user.id).toBe(MEMBER);
  });

  /**
   * @regression   12.19.2 — a link of a deleted account must not keep working for the rest of its life.
   * @seen-failing Fall back to a user without roles when loadUser() finds nobody in CoreDownloadTicketService.redeem()
   *   in src/core/modules/download-ticket/core-download-ticket.service.ts — registered as mutation
   *   `download-ticket-deleted-user-redeems` in tests/regression-mutations.json.
   */
  it('refuses the link of a user who no longer exists, and spends it', async () => {
    const { service, tickets, users } = setup();
    service.registerProducer('report', recordingProducer);
    const issued = await issueAs({ id: MEMBER }, undefined, () => service.issue('report'));
    users.rows = users.rows.filter((row) => row.id !== MEMBER);

    await expect(service.redeem(issued.token)).rejects.toBeInstanceOf(NotFoundException);
    expect(seen).toHaveLength(0);
    expect(tickets.rows).toHaveLength(0);
  });

  /**
   * @regression   12.19.2 — a link issued in a tenant must stop working once the user left the tenant (or it was
   *   deactivated); the membership is checked again at redeem, as a request of the user would be.
   * @seen-failing Accept any answer of the tenant resolver in CoreDownloadTicketService.resolveTenantScope() in
   *   src/core/modules/download-ticket/core-download-ticket.service.ts — registered as mutation
   *   `download-ticket-tenant-unchecked` in tests/regression-mutations.json.
   */
  it('runs the producer in the bound tenant only while the membership is active', async () => {
    const { service } = setup();
    const members = new Map([[`${MEMBER}:tenant-a`, 'member']]);
    withTenants(members);
    service.registerProducer('report', recordingProducer);

    const kept = await issueAs({ id: MEMBER }, 'tenant-a', () => service.issue('report'));
    const lost = await issueAs({ id: MEMBER }, 'tenant-a', () => service.issue('report'));

    await service.redeem(kept.token);
    expect(seen[0]).toMatchObject({ contextTenant: 'tenant-a', tenantId: 'tenant-a', tenantRole: 'member' });

    members.clear();
    await expect(service.redeem(lost.token)).rejects.toBeInstanceOf(NotFoundException);
    expect(seen).toHaveLength(1);
  });

  /**
   * @regression   12.19.2 (review) — a link issued without a tenant was redeemed with whatever a header-less request
   *   of the user gets NOW: every membership, or for an administrator the bypass over every tenant. An MCP client the
   *   user had bound to "no tenant" at the consent minted a link that read every tenant.
   * @seen-failing Resolve a `none` ticket like a header-less request in CoreDownloadTicketService.resolveTenantScope()
   *   in src/core/modules/download-ticket/core-download-ticket.service.ts — registered as mutation
   *   `download-ticket-unbound-widens-scope` in tests/regression-mutations.json.
   */
  it('redeems a link issued without any tenant scope without one — also for an administrator', async () => {
    const { service, users } = setup();
    users.rows[0].roles = ['admin'];
    const resolver = withTenants(new Map([[`${MEMBER}:tenant-a`, 'member']]), new Set([MEMBER]));
    service.registerProducer('report', recordingProducer);

    const none = await issueAs({ id: MEMBER, roles: ['admin'] }, undefined, () => service.issue('report'));
    const explicit = await issueAs({ id: MEMBER, roles: ['admin'] }, 'tenant-a', () =>
      service.issue('report', undefined, { tenantId: null }),
    );

    await service.redeem(none.token);
    await service.redeem(explicit.token);
    for (const run of seen) {
      expect(run).toMatchObject({ contextAdminBypass: false, contextTenant: undefined, contextTenantIds: undefined });
    }
    expect(resolver.resolve).not.toHaveBeenCalled();
  });

  /**
   * @regression   12.19.2 (review) — the administrator bypass of the issuing request must still hold at redeem.
   * @seen-failing Grant the bypass without asking the resolver in CoreDownloadTicketService.resolveTenantScope() in
   *   src/core/modules/download-ticket/core-download-ticket.service.ts — registered as mutation
   *   `download-ticket-admin-scope-unchecked` in tests/regression-mutations.json.
   */
  it('keeps the administrator bypass of the issuing request only while the user still holds it', async () => {
    const { service } = setup();
    const admins = new Set([MEMBER]);
    withTenants(new Map(), admins);
    service.registerProducer('report', recordingProducer);
    const kept = await issueAs({ id: MEMBER }, undefined, () => service.issue('report'), { isAdminBypass: true });
    const lost = await issueAs({ id: MEMBER }, undefined, () => service.issue('report'), { isAdminBypass: true });

    await service.redeem(kept.token);
    expect(seen[0]).toMatchObject({ contextAdminBypass: true, contextTenant: undefined });

    admins.clear();
    await expect(service.redeem(lost.token)).rejects.toBeInstanceOf(NotFoundException);
    expect(seen).toHaveLength(1);
  });

  /**
   * @regression   12.19.2 (review) — a link issued with the user's memberships must not reach a tenant the user joined
   *   later, nor one the user left.
   * @seen-failing Use the stored memberships without the current ones in CoreDownloadTicketService.resolveTenantScope()
   *   in src/core/modules/download-ticket/core-download-ticket.service.ts — registered as mutation
   *   `download-ticket-tenants-not-narrowed` in tests/regression-mutations.json.
   */
  it('narrows a link issued with the memberships to those still active, and refuses it when none is left', async () => {
    const { service } = setup();
    const members = new Map([
      [`${MEMBER}:tenant-a`, 'member'],
      [`${MEMBER}:tenant-b`, 'member'],
    ]);
    withTenants(members);
    service.registerProducer('report', recordingProducer);
    const scope = { tenantIds: ['tenant-a', 'tenant-b'] };
    const narrowed = await issueAs({ id: MEMBER }, undefined, () => service.issue('report'), scope);
    const gone = await issueAs({ id: MEMBER }, undefined, () => service.issue('report'), scope);

    members.delete(`${MEMBER}:tenant-a`);
    members.set(`${MEMBER}:tenant-c`, 'member');
    await service.redeem(narrowed.token);
    expect(seen[0]).toMatchObject({ contextTenant: undefined, contextTenantIds: ['tenant-b'] });

    members.clear();
    await expect(service.redeem(gone.token)).rejects.toBeInstanceOf(NotFoundException);
    expect(seen).toHaveLength(1);
  });

  it('refuses a bound link when nothing can check the membership', async () => {
    const { service } = setup();
    service.registerProducer('report', recordingProducer);
    const issued = await issueAs({ id: MEMBER }, 'tenant-a', () => service.issue('report'));
    ConfigService.setConfig(
      { ...ConfigService.configFastButReadOnly, multiTenancy: {} },
      {
        reInit: true,
        warn: false,
      },
    );

    await expect(service.redeem(issued.token)).rejects.toBeInstanceOf(NotFoundException);
    expect(seen).toHaveLength(0);
  });

  /**
   * @regression   12.19.2 — a producer that fails (a PDF renderer that timed out) must not use the link up; the user
   *   tries again with the same link until it expires.
   * @seen-failing Drop the release() in the catch of CoreDownloadTicketService.redeem() in
   *   src/core/modules/download-ticket/core-download-ticket.service.ts — registered as mutation
   *   `download-ticket-failure-spends-ticket` in tests/regression-mutations.json.
   */
  it('gives the link back when the producer throws, and spends it once the producer answered', async () => {
    const { service, tickets } = setup();
    let fail = true;
    service.registerProducer('flaky', () => {
      if (fail) {
        throw new Error('renderer timed out');
      }
      return { body: Buffer.from('pdf'), contentType: 'application/pdf', filename: 'offer.pdf' };
    });
    const issued = await issueAs({ id: MEMBER }, undefined, () => service.issue('flaky'));

    await expect(service.redeem(issued.token)).rejects.toThrow('renderer timed out');
    expect(tickets.rows).toHaveLength(1);
    fail = false;
    const content = await service.redeem(issued.token);
    expect(content).toMatchObject({ contentType: 'application/pdf', filename: 'offer.pdf', size: 3 });
    expect(tickets.rows).toHaveLength(0);
  });

  it('answers 404 and spends the link when the producer answers nothing, or mayRedeem() refuses', async () => {
    const { service, tickets } = setup();
    service.registerProducer('gone', () => null);
    service.registerProducer('report', recordingProducer);
    const gone = await issueAs({ id: MEMBER }, undefined, () => service.issue('gone'));
    await expect(service.redeem(gone.token)).rejects.toBeInstanceOf(NotFoundException);

    const locked = await issueAs({ id: MEMBER }, undefined, () => service.issue('report'));
    Object.assign(service, { mayRedeem: () => false });
    await expect(service.redeem(locked.token)).rejects.toBeInstanceOf(NotFoundException);
    expect(seen).toHaveLength(0);
    expect(tickets.rows).toHaveLength(0);
  });

  it('keeps a link whose producer is not registered on this replica', async () => {
    const { service, tickets } = setup();
    service.registerProducer('report', recordingProducer);
    const issued = await issueAs({ id: MEMBER }, undefined, () => service.issue('report'));
    (service as unknown as { producers: Map<string, unknown> }).producers.delete('report');

    await expect(service.redeem(issued.token)).rejects.toBeInstanceOf(NotFoundException);
    expect(tickets.rows[0].usedAt ?? null).toBeNull();
  });

  it('sends a stream as it is and replaces a media type that is not one', async () => {
    const { service } = setup();
    service.registerProducer('stream', () => ({
      body: Readable.from(['a', 'b']),
      contentType: 'text/html\r\nSet-Cookie: x=1',
      filename: '  ',
    }));
    const issued = await issueAs({ id: MEMBER }, undefined, () => service.issue('stream'));

    const content = await service.redeem(issued.token);
    expect(content.stream).toBeInstanceOf(Readable);
    expect(content).toMatchObject({ contentType: 'application/octet-stream', filename: 'download' });
  });

  /**
   * @regression   12.19.3 — a stream of another implementation (archiver's ZIP stream comes from `readable-stream`) is no
   *   `instanceof Readable`; the redeem refused it with 500 although the producer answered correctly.
   * @seen-failing Drop the stream-like branch from CoreDownloadTicketService.resolveContent() in
   *   src/core/modules/download-ticket/core-download-ticket.service.ts — registered as mutation
   *   `download-ticket-foreign-stream-refused` in tests/regression-mutations.json.
   */
  it('sends a stream of another implementation, and fails the copy when that stream fails', async () => {
    const { service } = setup();
    // A legacy stream stands in for readable-stream's: it has on() and pipe(), and is no instanceof Readable
    const zip = new Stream();
    const broken = new Stream();
    service.registerProducer('zip', () => ({
      body: zip as unknown as NodeJS.ReadableStream,
      contentType: 'application/zip',
      filename: 'backup.zip',
    }));
    service.registerProducer('broken', () => ({ body: broken as unknown as NodeJS.ReadableStream, filename: 'b.zip' }));

    const zipLink = await issueAs({ id: MEMBER }, undefined, () => service.issue('zip'));
    const content = await service.redeem(zipLink.token);
    expect(content).toMatchObject({ contentType: 'application/zip', filename: 'backup.zip' });
    expect(content.stream).toBeInstanceOf(Readable);
    zip.emit('data', Buffer.from('PK'));
    zip.emit('data', Buffer.from('-archive'));
    zip.emit('end');
    const chunks: Buffer[] = [];
    for await (const chunk of content.stream!) {
      chunks.push(chunk as Buffer);
    }
    expect(Buffer.concat(chunks).toString()).toBe('PK-archive');

    const brokenLink = await issueAs({ id: MEMBER }, undefined, () => service.issue('broken'));
    const failing = await service.redeem(brokenLink.token);
    broken.emit('error', new Error('archive failed'));
    await new Promise((resolve) => setImmediate(resolve));
    expect(failing.stream?.errored?.message).toBe('archive failed');
  });

  /**
   * @regression   12.19.3 (review) — a cancelled download destroyed a stream of another implementation WITH an error
   *   (`pipeline()`'s ERR_STREAM_PREMATURE_CLOSE); with archiver's documented `archive.on('error', err => { throw err })`
   *   every cancelled download ended the process.
   * @seen-failing Destroy the source with an error when the copy closes early in nativeDownloadCopy() in
   *   src/core/modules/download-ticket/core-download-ticket.service.ts — registered as mutation
   *   `download-ticket-cancel-errors-source` in tests/regression-mutations.json.
   */
  it('releases a stream of another implementation without an error when the download is cancelled', async () => {
    const { service } = setup();
    // readable-stream 3 emits 'error' when destroyed with one, and archiver's README rethrows it in its handler
    const destroyedWith: unknown[] = [];
    const errors: unknown[] = [];
    const zip = Object.assign(new Stream(), {
      destroy(error?: Error) {
        destroyedWith.push(error);
        if (error) {
          zip.emit('error', error);
        }
        zip.emit('close');
      },
    });
    zip.on('error', (error: unknown) => errors.push(error));
    service.registerProducer('zip', () => ({ body: zip as unknown as NodeJS.ReadableStream, filename: 'a.zip' }));
    const issued = await issueAs({ id: MEMBER }, undefined, () => service.issue('zip'));
    const content = await service.redeem(issued.token);
    zip.emit('data', Buffer.from('PK'));

    // What the route does when the client goes: it destroys the copy without an error
    content.stream!.destroy();
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    expect(destroyedWith).toEqual([undefined]);
    expect(errors).toEqual([]);
  });

  /**
   * @regression   12.19.2 (review) — a producer's stream that failed before the route piped it (a file that is gone)
   *   emitted 'error' without a listener while the ticket was deleted, and Node ended the process.
   * @seen-failing Drop the stream's error listener from CoreDownloadTicketService.redeem() in
   *   src/core/modules/download-ticket/core-download-ticket.service.ts — registered as mutation
   *   `download-ticket-stream-error-unguarded` in tests/regression-mutations.json (and
   *   `download-ticket-stream-guarded-late` for a listener added only after the ticket was deleted).
   */
  it('keeps a stream that fails before it is sent from ending the process', async () => {
    const { service, tickets } = setup();
    const body = new PassThrough();
    service.registerProducer('missing-file', () => ({ body, filename: 'gone.pdf' }));
    const issued = await issueAs({ id: MEMBER }, undefined, () => service.issue('missing-file'));
    // The file goes while the ticket is deleted: the stream fails in the gap before the route pipes it
    const deleteById = tickets.deleteById.bind(tickets);
    tickets.deleteById = async (id: string) => {
      body.destroy(new Error('ENOENT: no such file or directory'));
      await new Promise((resolve) => setImmediate(resolve));
      return deleteById(id);
    };
    const uncaught: unknown[] = [];
    const record = (error: unknown) => uncaught.push(error);
    process.on('uncaughtException', record);
    try {
      const content = await service.redeem(issued.token);
      await new Promise((resolve) => setImmediate(resolve));
      expect(content.stream).toBe(body);
    } finally {
      process.off('uncaughtException', record);
    }
    expect(uncaught).toEqual([]);
    expect(body.errored?.message).toContain('ENOENT');
  });

  it('holds a lifetime to maxTtlMinutes and reads an invalid one as the default, never as unlimited', async () => {
    expect(resolveDownloadTicketSettings({ maxTtlMinutes: 0, ttlMinutes: -5 })).toMatchObject({
      maxTtlMinutes: 1440,
      ttlMinutes: 15,
    });
    expect(resolveDownloadTicketSettings({ maxTtlMinutes: 10, ttlMinutes: 60 })).toMatchObject({
      maxTtlMinutes: 10,
      ttlMinutes: 10,
    });
    const { service, tickets } = setup({ maxTtlMinutes: 30 });
    service.registerProducer('report', recordingProducer);
    const long = await issueAs({ id: MEMBER }, undefined, () =>
      service.issue('report', undefined, { ttlMinutes: 600 }),
    );
    expect(long.expiresAt.getTime() - tickets.rows[0].createdAt.getTime()).toBe(30 * 60_000);
    const invalid = await issueAs({ id: MEMBER }, undefined, () =>
      service.issue('report', undefined, { ttlMinutes: Number.NaN }),
    );
    expect(invalid.expiresAt.getTime() - tickets.rows[1].createdAt.getTime()).toBe(15 * 60_000);
  });
});
