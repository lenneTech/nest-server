/**
 * Unit Tests: `S_SELF` on a route — one rule for `RolesGuard`, `BetterAuthRolesGuard` and `CoreTenantGuard`
 * (`grantsSelf()`, 12.17.0).
 *
 * Before, only `BetterAuthRolesGuard` compared the route's `id` with the caller: `RolesGuard` (legacy and hybrid
 * projects) never granted `S_SELF`, and under multi-tenancy the role guards handed every route with a real role to
 * `CoreTenantGuard`, which skipped `S_SELF` — `@Roles(S_SELF, ADMIN)` refused a member their own record.
 *
 * @regression   12.17.0 — under multi-tenancy CoreTenantGuard ignored S_SELF next to a real role, so a member was
 *   refused their own record on `@Roles(S_SELF, ADMIN)`; the legacy RolesGuard never granted S_SELF at all.
 * @seen-failing Drop the grantsSelf() branch from CoreTenantGuard.decideTenantAccess() in
 *   src/core/modules/tenant/core-tenant.guard.ts — registered as mutation `tenant-guard-ignores-self` in
 *   tests/regression-mutations.json; drop it from RolesGuard.handleRequest() — mutation `roles-guard-ignores-self`;
 *   compare a plain-object user id by `String()` — mutation `self-check-stringifies-object-id`.
 */
import { Controller, Delete, ExecutionContext, ForbiddenException, Get, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ExecutionContextHost } from '@nestjs/core/helpers/execution-context-host.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { Restricted } from '../../src/core/common/decorators/restricted.decorator';
import { Roles } from '../../src/core/common/decorators/roles.decorator';
import { RoleEnum } from '../../src/core/common/enums/role.enum';
import { grantsSelf, routeTargetId } from '../../src/core/common/helpers/route-self.helper';
import { ConfigService } from '../../src/core/common/services/config.service';
import { RolesGuard } from '../../src/core/modules/auth/guards/roles.guard';
import { BetterAuthRolesGuard } from '../../src/core/modules/better-auth/better-auth-roles.guard';
import { CoreTenantGuard } from '../../src/core/modules/tenant/core-tenant.guard';

@Controller('users')
class SelfRoutes {
  @Delete(':id')
  @Roles(RoleEnum.S_SELF, RoleEnum.ADMIN)
  remove() {}

  @Get(':id')
  @Roles(RoleEnum.S_SELF)
  show() {}
}

@Controller('accounts')
class RestrictedSelf {
  @Delete(':id')
  @Restricted(RoleEnum.S_SELF, RoleEnum.ADMIN)
  remove() {}

  @Get('export')
  @Restricted(RoleEnum.ADMIN)
  export() {}
}

type Membership = { role: string; tenant: string; user: string };

let memberships: Membership[] = [];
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

function configure(multiTenancy?: Record<string, unknown>): void {
  ConfigService.setConfig(
    { env: 'local', ...(multiTenancy ? { multiTenancy: { cacheTtlMs: 0, ...multiTenancy } } : {}) } as any,
    { reInit: true, warn: false },
  );
}

const signedIn = (id: unknown, roles: string[] = []) => ({
  _authenticatedViaBetterAuth: true,
  hasRole: (required: string[]) => roles.some((role) => required.includes(role)),
  id,
  roles,
});

function call(
  target: { prototype: any },
  handler: string,
  request: { body?: any; id?: string; tenant?: string; user?: any },
): { context: ExecutionContext; req: any } {
  const response = { clearCookie: () => undefined, cookie: () => undefined, headersSent: false };
  const req: any = {
    body: request.body ?? {},
    headers: request.tenant ? { 'x-tenant-id': request.tenant } : {},
    params: request.id === undefined ? {} : { id: request.id },
    res: response,
    user: request.user,
  };
  return { context: new ExecutionContextHost([req, response], target as any, target.prototype[handler]), req };
}

const roleGuards: Array<[string, () => { canActivate: (context: ExecutionContext) => boolean | Promise<boolean> }]> = [
  ['BetterAuthRolesGuard', () => new BetterAuthRolesGuard()],
  ['RolesGuard', () => new RolesGuard(new Reflector())],
];

describe('routeTargetId() / grantsSelf()', () => {
  it('reads the HTTP route parameter, never the body or the query string', () => {
    const { context } = call(SelfRoutes, 'show', { body: { id: 'u1' }, id: 'u2' });
    expect(routeTargetId(context)).toBe('u2');
    expect(routeTargetId(call(SelfRoutes, 'show', { body: { id: 'u1' } }).context)).toBeUndefined();
  });

  it("reads a GraphQL operation's id argument and an agent call's id argument", () => {
    const graphql = new ExecutionContextHost(
      [{}, { id: 'u1' }, { req: {} }, {}],
      SelfRoutes as any,
      SelfRoutes.prototype.show,
    );
    graphql.setType('graphql');
    expect(routeTargetId(graphql)).toBe('u1');

    const agent = new ExecutionContextHost(
      [{ id: 'u1' }, { request: {} }],
      SelfRoutes as any,
      SelfRoutes.prototype.show,
    );
    agent.setType('mcp' as any);
    expect(routeTargetId(agent)).toBe('u1');
  });

  it('only a non-empty string counts as a target', () => {
    for (const id of [{ $ne: null }, 7, '', ['u1']]) {
      const { context } = call(SelfRoutes, 'show', {});
      (context.switchToHttp().getRequest() as any).params = { id };
      expect(routeTargetId(context)).toBeUndefined();
    }
  });

  it('compares string and ObjectId user ids, never a plain object stringified', () => {
    const roles = [RoleEnum.S_SELF];
    expect(grantsSelf(call(SelfRoutes, 'show', { id: 'u1' }).context, { id: 'u1' }, roles)).toBe(true);
    const objectId = { toHexString: () => '507f1f77bcf86cd799439011' };
    expect(
      grantsSelf(call(SelfRoutes, 'show', { id: '507f1f77bcf86cd799439011' }).context, { id: objectId }, roles),
    ).toBe(true);
    expect(grantsSelf(call(SelfRoutes, 'show', { id: '[object Object]' }).context, { id: {} }, roles)).toBe(false);
    expect(grantsSelf(call(SelfRoutes, 'show', { id: 'u1' }).context, { id: 'u1' }, [RoleEnum.ADMIN])).toBe(false);
    expect(grantsSelf(call(SelfRoutes, 'show', { id: 'u1' }).context, undefined, roles)).toBe(false);
  });
});

describe('the role guards grant S_SELF alike', () => {
  beforeEach(() => configure());
  afterEach(() => configure());

  describe.each(roleGuards)('%s', (_name, makeGuard) => {
    const decide = (target: any, handler: string, request: Parameters<typeof call>[2]) =>
      Promise.resolve(makeGuard().canActivate(call(target, handler, request).context));

    it('lets a user reach their own record and refuses another one', async () => {
      await expect(decide(SelfRoutes, 'remove', { id: 'u1', user: signedIn('u1') })).resolves.toBeTruthy();
      await expect(decide(SelfRoutes, 'show', { id: 'u1', user: signedIn('u1') })).resolves.toBeTruthy();
      await expect(decide(SelfRoutes, 'remove', { id: 'u2', user: signedIn('u1') })).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      // The body names the caller, the route another user: the route decides
      await expect(
        decide(SelfRoutes, 'remove', { body: { id: 'u1' }, id: 'u2', user: signedIn('u1') }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('still lets an admin reach any record', async () => {
      await expect(
        decide(SelfRoutes, 'remove', { id: 'u2', user: signedIn('a1', [RoleEnum.ADMIN]) }),
      ).resolves.toBeTruthy();
    });

    it('decides a @Restricted(S_SELF, ADMIN)-only route the same way (restrictedFallback)', async () => {
      await expect(decide(RestrictedSelf, 'remove', { id: 'u1', user: signedIn('u1') })).resolves.toBeTruthy();
      await expect(decide(RestrictedSelf, 'remove', { id: 'u2', user: signedIn('u1') })).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    });
  });
});

// RolesGuard hands an anonymous caller to Passport, which has no strategy registered in a unit test
it('refuses an anonymous caller with 401, whatever the route id', async () => {
  configure();
  await expect(
    Promise.resolve(new BetterAuthRolesGuard().canActivate(call(SelfRoutes, 'remove', { id: 'u1' }).context)),
  ).rejects.toBeInstanceOf(UnauthorizedException);
});

describe('under multi-tenancy CoreTenantGuard grants S_SELF like the role guards', () => {
  let tenantGuard: CoreTenantGuard;

  beforeEach(() => {
    memberships = [
      { role: 'member', tenant: 't1', user: 'u1' },
      { role: 'member', tenant: 't1', user: 'u2' },
    ];
    configure({});
    tenantGuard = new CoreTenantGuard(new Reflector(), memberModel);
  });

  afterEach(() => {
    tenantGuard.onModuleDestroy();
    configure();
  });

  /** Both guards in the order the application runs them: role guard, then tenant guard */
  async function both(makeGuard: () => any, target: any, handler: string, request: Parameters<typeof call>[2]) {
    const { context, req } = call(target, handler, request);
    await makeGuard().canActivate(context);
    await tenantGuard.canActivate(context);
    return req;
  }

  it.each(roleGuards)('a member reaches their own record next to a real role (%s)', async (_name, makeGuard) => {
    await expect(both(makeGuard, SelfRoutes, 'remove', { id: 'u1', user: signedIn('u1') })).resolves.toBeTruthy();
    await expect(both(makeGuard, RestrictedSelf, 'remove', { id: 'u1', user: signedIn('u1') })).resolves.toBeTruthy();
  });

  it.each(roleGuards)("a member is refused another member's record (%s)", async (_name, makeGuard) => {
    await expect(both(makeGuard, SelfRoutes, 'remove', { id: 'u2', user: signedIn('u1') })).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  /**
   * @regression   12.17.0 — the role guards hand a route with a real role to CoreTenantGuard, so under multi-tenancy only
   *   the tenant guard refuses a `@Restricted()`-only route; reading `@Roles()` alone it saw no roles and let any member
   *   delete any user (the consumer case the fallback exists for).
   * @seen-failing Let CoreTenantGuard merge handler and class `@Roles()` itself instead of asking resolveRouteRoles() in
   *   src/core/modules/tenant/core-tenant.guard.ts — registered as mutation `tenant-guard-bypasses-route-roles` in
   *   tests/regression-mutations.json.
   */
  it.each(roleGuards)(
    'a member is refused a @Restricted()-only route that is not theirs (%s)',
    async (_name, makeGuard) => {
      await expect(
        both(makeGuard, RestrictedSelf, 'remove', { id: 'u2', user: signedIn('u1') }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      await expect(both(makeGuard, RestrictedSelf, 'export', { user: signedIn('u1') })).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    },
  );

  /**
   * @regression   12.17.0 (pre-release) — the S_SELF branch returned before the no-header path, so an admin lost the admin
   *   bypass on their own record and a member got no tenant ids: tenant-scoped reads in the handler hit the safety net.
   * @seen-failing Drop the no-header context from the grantsSelf() branch in CoreTenantGuard.decideTenantAccess() in
   *   src/core/modules/tenant/core-tenant.guard.ts — registered as mutation `tenant-guard-self-drops-context` in
   *   tests/regression-mutations.json.
   */
  it('without a header keeps the no-header context: a member gets their tenants, an admin the bypass', async () => {
    const member = await both(() => new BetterAuthRolesGuard(), SelfRoutes, 'show', { id: 'u1', user: signedIn('u1') });
    expect(member.tenantIds).toEqual(['t1']);
    const admin = await both(() => new BetterAuthRolesGuard(), SelfRoutes, 'remove', {
      id: 'a1',
      user: signedIn('a1', [RoleEnum.ADMIN]),
    });
    expect(admin.isAdminBypass).toBe(true);
  });

  it('a tenant header naming one of the caller tenants sets the context, a foreign one is refused', async () => {
    const req = await both(() => new BetterAuthRolesGuard(), SelfRoutes, 'remove', {
      id: 'u1',
      tenant: 't1',
      user: signedIn('u1'),
    });
    expect(req.tenantId).toBe('t1');
    expect(req.tenantRole).toBe('member');
    await expect(
      both(() => new BetterAuthRolesGuard(), SelfRoutes, 'remove', { id: 'u1', tenant: 't9', user: signedIn('u1') }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });
});
