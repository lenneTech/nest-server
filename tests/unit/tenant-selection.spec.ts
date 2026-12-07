/**
 * Tenant selection on routes that cannot send the tenant header (12.13.0, `@ResolveTenantSelection()`
 * and `multiTenancy.selectionCookie`).
 *
 * The real `CoreTenantGuard` with real decorators and a membership model fake: the order header →
 * cookie → only membership, the membership check behind every candidate, and the cookie the guard
 * writes for a header it validated.
 */
import { Reflector } from '@nestjs/core';
import { ExecutionContextHost } from '@nestjs/core/helpers/execution-context-host.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Roles } from '../../src/core/common/decorators/roles.decorator';
import { RoleEnum } from '../../src/core/common/enums/role.enum';
import { ConfigService } from '../../src/core/common/services/config.service';
import { ApiTokenKind } from '../../src/core/modules/api-token/core-api-token.constants';
import { ApiTokenScopes } from '../../src/core/modules/api-token/core-api-token.decorators';
import { attachApiTokenContext } from '../../src/core/modules/api-token/core-api-token.helpers';
import { CoreFileController } from '../../src/core/modules/file/core-file.controller';
import { CoreFileResolver } from '../../src/core/modules/file/core-file.resolver';
import {
  DEFAULT_TENANT_SELECTION_COOKIE,
  readCookieValue,
  resetTenantSelectionCookieWarnings,
  resolveTenantSelectionCookie,
  writeTenantSelectionCookie,
} from '../../src/core/modules/tenant/core-tenant-selection.helper';
import {
  RESOLVE_TENANT_SELECTION_KEY,
  ResolveTenantSelection,
  SkipTenantCheck,
} from '../../src/core/modules/tenant/core-tenant.decorators';
import { CoreTenantGuard } from '../../src/core/modules/tenant/core-tenant.guard';

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// The cookie itself
// ─────────────────────────────────────────────────────────────────────────────────────────────────

describe('resolveTenantSelectionCookie', () => {
  afterEach(() => resetTenantSelectionCookieWarnings());

  it('is off unless configured, and off for anything but true or an object', () => {
    expect(resolveTenantSelectionCookie({ multiTenancy: {} })).toBeUndefined();
    expect(resolveTenantSelectionCookie({ multiTenancy: { selectionCookie: false } })).toBeUndefined();
    expect(resolveTenantSelectionCookie({ multiTenancy: { selectionCookie: { enabled: false } } })).toBeUndefined();
    expect(resolveTenantSelectionCookie({ multiTenancy: { selectionCookie: 'true' as any } })).toBeUndefined();
    expect(resolveTenantSelectionCookie({ multiTenancy: { enabled: false, selectionCookie: true } })).toBeUndefined();
    expect(resolveTenantSelectionCookie({ multiTenancy: undefined })).toBeUndefined();
  });

  it('uses lt-tenant-id, never the app cookie name lt-tenant', () => {
    expect(DEFAULT_TENANT_SELECTION_COOKIE).toBe('lt-tenant-id');
    expect(resolveTenantSelectionCookie({ env: 'local', multiTenancy: { selectionCookie: true } })).toEqual({
      name: 'lt-tenant-id',
      secure: false,
    });
    expect(resolveTenantSelectionCookie({ env: 'local', multiTenancy: { selectionCookie: {} } })?.name).toBe(
      'lt-tenant-id',
    );
  });

  /**
   * @regression   12.13.0 (new) — a Secure selection cookie must carry the `__Host-` prefix, so the browser
   *   refuses one planted by a sibling subdomain or with a Domain attribute.
   * @seen-failing Drop the `__Host-` prefix in resolveTenantSelectionCookie() in
   *   src/core/modules/tenant/core-tenant-selection.helper.ts — registered as mutation
   *   `tenant-selection-cookie-not-host-prefixed` in tests/regression-mutations.json.
   */
  it('is __Host- prefixed and Secure on https and in production-like environments', () => {
    expect(
      resolveTenantSelectionCookie({
        baseUrl: 'https://api.example.com',
        env: 'develop',
        multiTenancy: { selectionCookie: true },
      }),
    ).toEqual({ name: '__Host-lt-tenant-id', secure: true });
    expect(
      resolveTenantSelectionCookie({ env: 'production', multiTenancy: { selectionCookie: { name: 'sel' } } }),
    ).toEqual({
      name: '__Host-sel',
      secure: true,
    });
  });

  it('falls back to the default for an invalid name, including a reserved prefix', () => {
    for (const name of ['bad name', '__Host-x', '', 'a;b', 42]) {
      expect(
        resolveTenantSelectionCookie({ env: 'local', multiTenancy: { selectionCookie: { name: name as any } } })?.name,
      ).toBe('lt-tenant-id');
    }
  });
});

describe('readCookieValue / writeTenantSelectionCookie', () => {
  it('reads one cookie from a raw header', () => {
    expect(readCookieValue('a=1; lt-tenant-id=t1; b=2', 'lt-tenant-id')).toBe('t1');
    expect(readCookieValue('lt-tenant-id="t%201"', 'lt-tenant-id')).toBe('t 1');
    expect(readCookieValue('xlt-tenant-id=t1', 'lt-tenant-id')).toBeUndefined();
    expect(readCookieValue('lt-tenant-id=%E0%A4%A', 'lt-tenant-id')).toBeUndefined();
    expect(readCookieValue(undefined, 'lt-tenant-id')).toBeUndefined();
    expect(readCookieValue(['lt-tenant-id=t1'], 'lt-tenant-id')).toBe('t1');
  });

  it('writes HttpOnly, SameSite=Lax, Path=/ without Domain, and clears with the same attributes', () => {
    const response = { clearCookie: vi.fn(), cookie: vi.fn() };
    writeTenantSelectionCookie(response, { name: '__Host-lt-tenant-id', secure: true }, 't1');
    expect(response.cookie).toHaveBeenCalledWith('__Host-lt-tenant-id', 't1', {
      httpOnly: true,
      path: '/',
      sameSite: 'lax',
      secure: true,
    });
    writeTenantSelectionCookie(response, { name: 'lt-tenant-id', secure: false }, null);
    expect(response.clearCookie).toHaveBeenCalledWith('lt-tenant-id', {
      httpOnly: true,
      path: '/',
      sameSite: 'lax',
      secure: false,
    });
    // Nothing to write to, or too late to write: left alone.
    expect(() => writeTenantSelectionCookie(undefined, { name: 'x', secure: false }, 't1')).not.toThrow();
    const sent = { cookie: vi.fn(), headersSent: true };
    writeTenantSelectionCookie(sent, { name: 'x', secure: false }, 't1');
    expect(sent.cookie).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// The guard
// ─────────────────────────────────────────────────────────────────────────────────────────────────

@Roles(RoleEnum.ADMIN)
@SkipTenantCheck()
@ResolveTenantSelection()
class FileRoutes {
  @Roles(RoleEnum.S_USER)
  download() {}

  @Roles(RoleEnum.S_EVERYONE)
  open() {}
}

@Roles(RoleEnum.ADMIN)
@SkipTenantCheck()
@ResolveTenantSelection()
class TokenFileRoutes {
  @ApiTokenScopes('files:read')
  @Roles(RoleEnum.S_EVERYONE)
  open() {}
}

@Roles(RoleEnum.ADMIN)
@SkipTenantCheck()
class SkippedWithoutSelection {
  @Roles(RoleEnum.S_USER)
  download() {}
}

@Roles(RoleEnum.S_USER)
class OrdinaryRoutes {
  list() {}
}

type Membership = { role: string; tenant: string; user: string };

describe('CoreTenantGuard tenant selection', () => {
  let memberships: Membership[];
  let guard: CoreTenantGuard;

  const memberModel: any = {
    find: (where: { user: string }) => ({
      select: () => ({ lean: () => ({ exec: async () => memberships.filter((m) => m.user === where.user) }) }),
    }),
    findOne: (where: { tenant: string; user: string }) => ({
      lean: () => ({
        exec: async () => memberships.find((m) => m.user === where.user && m.tenant === where.tenant) ?? null,
      }),
    }),
  };

  const configure = (multiTenancy: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    ConfigService.setConfig({ env: 'local', multiTenancy: { cacheTtlMs: 0, ...multiTenancy }, ...extra } as any, {
      reInit: true,
      warn: false,
    });

  const user = (id: string, roles: string[] = []) => ({ id, roles });

  function call(
    target: { prototype: any },
    handler: string,
    request: { cookie?: string; tenant?: string; user?: any },
  ) {
    const response = { clearCookie: vi.fn(), cookie: vi.fn(), headersSent: false };
    const req: any = {
      headers: {
        ...(request.tenant ? { 'x-tenant-id': request.tenant } : {}),
        ...(request.cookie ? { cookie: request.cookie } : {}),
      },
      res: response,
      user: request.user,
    };
    const context = new ExecutionContextHost([req, response], target as any, target.prototype[handler]);
    return { context, req, response, run: () => guard.canActivate(context) };
  }

  beforeEach(() => {
    memberships = [
      { role: 'member', tenant: 't1', user: 'alice' },
      { role: 'member', tenant: 't1', user: 'bob' },
      { role: 'owner', tenant: 't2', user: 'bob' },
    ];
    configure({ selectionCookie: true });
    guard = new CoreTenantGuard(new Reflector(), memberModel);
  });

  afterEach(() => {
    guard.onModuleDestroy();
    ConfigService.setConfig({} as any, { reInit: true, warn: false });
  });

  it('marks the framework file routes, and a subclass inherits it', () => {
    class ProjectFileController extends (CoreFileController as any) {}
    expect(Reflect.getMetadata(RESOLVE_TENANT_SELECTION_KEY, CoreFileController)).toBe(true);
    expect(Reflect.getMetadata(RESOLVE_TENANT_SELECTION_KEY, CoreFileResolver)).toBe(true);
    expect(Reflect.getMetadata(RESOLVE_TENANT_SELECTION_KEY, ProjectFileController)).toBe(true);
  });

  /**
   * @regression   12.13.0 — on the file routes (`@SkipTenantCheck()`) the guard returned before it set a
   *   tenant, so the 'tenant' file preset answered every member's download with 404 and uploads were
   *   stored without a tenant.
   * @seen-failing Skip completeTenantSelection() in CoreTenantGuard.canActivate() in
   *   src/core/modules/tenant/core-tenant.guard.ts — registered as mutation `tenant-selection-not-applied` in
   *   tests/regression-mutations.json.
   */
  it('takes a validated header on a @SkipTenantCheck route and remembers it in the cookie', async () => {
    const { req, response, run } = call(FileRoutes, 'download', { tenant: 't1', user: user('alice') });
    await expect(run()).resolves.toBe(true);
    expect(req.tenantId).toBe('t1');
    expect(req.tenantRole).toBe('member');
    expect(response.cookie).toHaveBeenCalledWith('lt-tenant-id', 't1', expect.objectContaining({ httpOnly: true }));
  });

  it('leaves a @SkipTenantCheck route without @ResolveTenantSelection as it was', async () => {
    const { req, response, run } = call(SkippedWithoutSelection, 'download', { tenant: 't1', user: user('alice') });
    await expect(run()).resolves.toBe(true);
    expect(req.tenantId).toBeUndefined();
    expect(response.cookie).not.toHaveBeenCalled();
  });

  it('refuses a header naming a foreign tenant, and on a public route only stays without tenant', async () => {
    await expect(call(FileRoutes, 'download', { tenant: 't2', user: user('alice') }).run()).rejects.toThrow(/LTNS_/);
    const open = call(FileRoutes, 'open', { tenant: 't2', user: user('alice') });
    await expect(open.run()).resolves.toBe(true);
    expect(open.req.tenantId).toBeUndefined();
    expect(open.response.cookie).not.toHaveBeenCalled();
  });

  /**
   * @regression   12.13.0 (new) — the cookie is a SELECTION, never a right: a cookie naming a tenant the
   *   caller does not belong to must establish no tenant.
   * @seen-failing Take the cookie's tenant without memberTenantContext() in selectTenant() in
   *   src/core/modules/tenant/core-tenant.guard.ts — registered as mutation
   *   `tenant-selection-cookie-skips-membership` in tests/regression-mutations.json.
   */
  it('takes the cookie only through an active membership, and clears a stale one', async () => {
    const valid = call(FileRoutes, 'download', { cookie: 'lt-tenant-id=t2', user: user('bob') });
    await expect(valid.run()).resolves.toBe(true);
    expect(valid.req.tenantId).toBe('t2');
    expect(valid.req.tenantRole).toBe('owner');
    // Read from the cookie: nothing new to write.
    expect(valid.response.cookie).not.toHaveBeenCalled();

    // Alice is no member of t2: the cookie is ignored and cleared, and her only membership answers.
    const stale = call(FileRoutes, 'download', { cookie: 'lt-tenant-id=t2', user: user('alice') });
    await expect(stale.run()).resolves.toBe(true);
    expect(stale.req.tenantId).toBe('t1');
    expect(stale.response.clearCookie).toHaveBeenCalledWith('lt-tenant-id', expect.objectContaining({ path: '/' }));

    // Without the configuration the cookie is not read at all.
    configure({});
    const off = call(FileRoutes, 'download', { cookie: 'lt-tenant-id=t2', user: user('bob') });
    await expect(off.run()).resolves.toBe(true);
    expect(off.req.tenantId).toBeUndefined();
  });

  /**
   * @regression   12.13.0 (new) — with several memberships and no selection the answer must be "no
   *   tenant", never one of them picked.
   * @seen-failing Accept more than one membership in selectTenant() in
   *   src/core/modules/tenant/core-tenant.guard.ts — registered as mutation
   *   `tenant-selection-guesses-among-memberships` in tests/regression-mutations.json.
   */
  it('falls back to the only membership and never guesses among several', async () => {
    const only = call(FileRoutes, 'download', { user: user('alice') });
    await expect(only.run()).resolves.toBe(true);
    expect(only.req.tenantId).toBe('t1');

    const several = call(FileRoutes, 'download', { user: user('bob') });
    await expect(several.run()).resolves.toBe(true);
    expect(several.req.tenantId).toBeUndefined();

    const anonymous = call(FileRoutes, 'open', {});
    await expect(anonymous.run()).resolves.toBe(true);
    expect(anonymous.req.tenantId).toBeUndefined();
  });

  it('gives an administrator under adminBypass the named tenant, and none under adminBypass false', async () => {
    const admin = call(FileRoutes, 'download', { cookie: 'lt-tenant-id=t9', user: user('root', ['admin']) });
    await expect(admin.run()).resolves.toBe(true);
    expect(admin.req.isAdminBypass).toBe(true);
    expect(admin.req.tenantId).toBe('t9');

    configure({ adminBypass: false, selectionCookie: true });
    const withheld = call(FileRoutes, 'download', { cookie: 'lt-tenant-id=t9', user: user('root', ['admin']) });
    await expect(withheld.run()).resolves.toBe(true);
    expect(withheld.req.isAdminBypass).toBeFalsy();
    expect(withheld.req.tenantId).toBeUndefined();
  });

  /**
   * @regression   12.13.0 (review) — a USER API token restricted to one tenant that established no tenant
   *   there (membership ended, tenant deactivated) was moved by the selection cookie or the only remaining
   *   membership into another tenant on a public route that releases a scope.
   * @seen-failing Treat every request as a browser in selectTenant() in
   *   src/core/modules/tenant/core-tenant.guard.ts — registered as mutation
   *   `tenant-selection-moves-api-token` in tests/regression-mutations.json.
   */
  it('never moves an API token by cookie or by the only membership', async () => {
    const token = (tenantId?: string) =>
      attachApiTokenContext(user('alice'), {
        kind: ApiTokenKind.USER,
        name: 'integration',
        publicId: 'pub',
        scopes: ['files:read'],
        tenantId,
        tokenId: 'tok',
        userId: 'alice',
      });

    // Restricted to t2, where alice is no member: no tenant, although she is a member of t1 and the
    // request carries a cookie naming t1.
    const restricted = call(TokenFileRoutes, 'open', { cookie: 'lt-tenant-id=t1', user: token('t2') });
    await expect(restricted.run()).resolves.toBe(true);
    expect(restricted.req.tenantId).toBeUndefined();

    // Unrestricted: no guess among memberships either — a token names its tenant through the header.
    const unrestricted = call(TokenFileRoutes, 'open', { user: token() });
    await expect(unrestricted.run()).resolves.toBe(true);
    expect(unrestricted.req.tenantId).toBeUndefined();

    const named = call(TokenFileRoutes, 'open', { tenant: 't1', user: token() });
    await expect(named.run()).resolves.toBe(true);
    expect(named.req.tenantId).toBe('t1');
    expect(named.response.cookie).not.toHaveBeenCalled();
  });

  /**
   * @regression   12.15.1 — a TUS upload (`@SkipTenantCheck()`, no `@ResolveTenantSelection()`) resolved its tenant
   *   from the header alone, so an upload without the header was stored without a tenant — under the 'tenant' file
   *   preset a file nobody but an administrator could read. resolveSelection() gives such a write the answer a
   *   @ResolveTenantSelection() route gets.
   * @seen-failing Ignore the cookie header in CoreTenantGuard.resolveSelection() in
   *   src/core/modules/tenant/core-tenant.guard.ts — registered as mutation `tenant-resolve-selection-ignores-cookie`
   *   in tests/regression-mutations.json.
   */
  it('answers a write outside the guard like a @ResolveTenantSelection route', async () => {
    // Header, cookie, only membership — each only through an active membership
    expect(await guard.resolveSelection(user('bob'), { headerTenantId: 't1' })).toEqual({ tenantId: 't1' });
    expect(await guard.resolveSelection(user('bob'), { cookieHeader: 'lt-tenant-id=t2' })).toEqual({ tenantId: 't2' });
    expect(await guard.resolveSelection(user('alice'), {})).toEqual({ tenantId: 't1' });
    // Several memberships and no selection: no tenant, never one of them
    expect(await guard.resolveSelection(user('bob'), {})).toEqual({ tenantId: undefined });
    // A foreign header is refused, never replaced by another tenant
    expect(await guard.resolveSelection(user('alice'), { headerTenantId: 't2' })).toEqual({ refused: true });
    // A stale cookie is ignored: the only membership answers
    expect(await guard.resolveSelection(user('alice'), { cookieHeader: 'lt-tenant-id=t2' })).toEqual({ tenantId: 't1' });
    // Nobody signed in, or multi-tenancy off: nothing
    expect(await guard.resolveSelection(undefined, { headerTenantId: 't1' })).toEqual({});
    configure({});
    expect(await guard.resolveSelection(user('bob'), { cookieHeader: 'lt-tenant-id=t2' })).toEqual({ tenantId: undefined });
    configure({ enabled: false });
    expect(await guard.resolveSelection(user('alice'), {})).toEqual({});
  });

  it("names an API token's tenant through the header only, also for a write outside the guard", async () => {
    const token = attachApiTokenContext(user('alice'), {
      kind: ApiTokenKind.USER,
      name: 'integration',
      publicId: 'pub',
      scopes: ['files:write'],
      tokenId: 'tok',
      userId: 'alice',
    });
    expect(await guard.resolveSelection(token, { cookieHeader: 'lt-tenant-id=t1' })).toEqual({ tenantId: undefined });
    expect(await guard.resolveSelection(token, { headerTenantId: 't1' })).toEqual({ tenantId: 't1' });
  });

  it('remembers a header validated on any route, but not a value the browser already sends', async () => {
    const first = call(OrdinaryRoutes, 'list', { tenant: 't2', user: user('bob') });
    await expect(first.run()).resolves.toBe(true);
    expect(first.response.cookie).toHaveBeenCalledWith('lt-tenant-id', 't2', expect.any(Object));

    const again = call(OrdinaryRoutes, 'list', { cookie: 'lt-tenant-id=t2', tenant: 't2', user: user('bob') });
    await expect(again.run()).resolves.toBe(true);
    expect(again.response.cookie).not.toHaveBeenCalled();

    configure({});
    const off = call(OrdinaryRoutes, 'list', { tenant: 't2', user: user('bob') });
    await expect(off.run()).resolves.toBe(true);
    expect(off.response.cookie).not.toHaveBeenCalled();
  });
});
