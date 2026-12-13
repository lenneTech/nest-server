/**
 * Unit Tests: the roles of a route — `resolveRouteRoles()`, `security.routeRoles.restrictedFallback` (11.48.0).
 *
 * The guards read `@Roles()` only. `@Restricted()` is a field-level decorator, so a route whose handler and class carry
 * `@Restricted()` but no `@Roles()` was public. Every guard now reads the roles through `resolveRouteRoles()`, which
 * reads `@Restricted()` as `@Roles()` there — and nowhere else, so it can only narrow.
 *
 * @regression   11.48.0 — `@Restricted()` on a route without `@Roles()` was ignored by every guard: `DELETE /user/:id`
 *   carrying `@Restricted(S_SELF, ADMIN)` alone deleted any user for an anonymous caller in a consumer project.
 * @seen-failing Make the fallback in resolveRouteRoles() (src/core/common/helpers/route-roles.helper.ts) never apply —
 *   registered as mutation `route-roles-restricted-fallback-ignored` in tests/regression-mutations.json; let a role
 *   guard read the handler and class metadata itself instead of asking resolveRouteRoles() — mutations
 *   `iam-roles-guard-bypasses-route-roles`, `roles-guard-bypasses-route-roles`.
 */
import { Controller, ExecutionContext, ForbiddenException, Get, Logger, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { Restricted } from '../../src/core/common/decorators/restricted.decorator';
import { Roles } from '../../src/core/common/decorators/roles.decorator';
import { RoleEnum } from '../../src/core/common/enums/role.enum';
import { resolveRouteRoles } from '../../src/core/common/helpers/route-roles.helper';
import { ConfigService } from '../../src/core/common/services/config.service';
import { CoreRouteRolesAuditInitializer } from '../../src/core/common/services/core-route-roles-audit.initializer';
import { RolesGuard } from '../../src/core/modules/auth/guards/roles.guard';
import { BetterAuthRolesGuard } from '../../src/core/modules/better-auth/better-auth-roles.guard';

@Controller('widened')
@Roles(RoleEnum.ADMIN)
class Widened {
  @Get('list')
  @Roles(RoleEnum.S_USER)
  list() {}

  @Get('inherit')
  inherit() {}
}

@Controller('restricted')
class RestrictedOnly {
  @Get('fac')
  @Restricted(RoleEnum.ADMIN)
  fac() {}

  @Get('conditions')
  @Restricted({ memberOf: 'members' } as any)
  conditions() {}

  @Get('open')
  open() {}
}

@Controller('restricted-class')
@Restricted(RoleEnum.ADMIN)
class RestrictedClass {
  @Get('a')
  a() {}

  @Get('b')
  @Roles(RoleEnum.S_USER)
  b() {}
}

class RestrictedSubclass extends RestrictedOnly {}

@Controller('restricted-both')
@Restricted(RoleEnum.S_USER)
class RestrictedBoth {
  @Get('purge')
  @Restricted(RoleEnum.ADMIN)
  purge() {}

  @Get('list')
  list() {}
}

@Controller('malformed')
class Malformed {
  @Get('indexed')
  indexed() {}

  @Get('scalar')
  scalar() {}
}
// What an indexed NSC__ variable makes of a role list (`NSC__HUB__ROLES__0=admin`), and a bare string
Reflect.defineMetadata('roles', [{ '0': 'admin' }], Malformed.prototype.indexed);
Reflect.defineMetadata('roles', 'admin', Malformed.prototype.scalar);

@Controller('roles-and-restricted')
@Roles(RoleEnum.ADMIN)
class RolesAndRestricted {
  @Get('x')
  @Restricted(RoleEnum.S_USER)
  x() {}
}

function useRouteRoles(routeRoles?: Record<string, unknown>): void {
  ConfigService.setConfig({ env: 'local', ...(routeRoles ? { security: { routeRoles } } : {}) } as any, {
    reInit: true,
    warn: false,
  });
}

const sorted = (roles: string[]) => [...roles].sort();

describe('resolveRouteRoles()', () => {
  afterEach(() => useRouteRoles());

  it('merges handler and class for the role guards and lets the handler decide the system roles', () => {
    useRouteRoles();
    const widened = resolveRouteRoles(Widened.prototype.list, Widened);
    expect(sorted(widened.roles)).toEqual(sorted([RoleEnum.S_USER, RoleEnum.ADMIN]));
    expect(widened.systemCheckRoles).toEqual([RoleEnum.S_USER]);
    expect(widened.fromRestricted).toBe(false);
    expect(resolveRouteRoles(Widened.prototype.inherit, Widened).roles).toEqual([RoleEnum.ADMIN]);
  });

  /**
   * @regression   11.48.0 (pre-release) — role metadata that is no list of strings read as "no roles", i.e. public: a Hub
   *   configured through `NSC__HUB__ROLES__0=admin` (metadata `[{ '0': 'admin' }]`) answered anonymous callers. Before,
   *   the entry kept the route closed.
   * @seen-failing Filter non-string entries out of the role metadata in declaredRoles()
   *   (src/core/common/helpers/route-roles.helper.ts) — registered as mutation `route-roles-malformed-metadata-opens` in
   *   tests/regression-mutations.json.
   */
  it('locks a route whose role metadata is no list of strings', () => {
    useRouteRoles();
    expect(resolveRouteRoles(Malformed.prototype.indexed, Malformed).roles).toEqual([RoleEnum.S_NO_ONE]);
    expect(resolveRouteRoles(Malformed.prototype.scalar, Malformed).roles).toEqual([RoleEnum.S_NO_ONE]);
  });

  describe('@Restricted() on a route without @Roles()', () => {
    it('counts as @Roles() — on the handler, on the class, inherited', () => {
      useRouteRoles();
      const fac = resolveRouteRoles(RestrictedOnly.prototype.fac, RestrictedOnly);
      expect(fac.roles).toEqual([RoleEnum.ADMIN]);
      expect(fac.fromRestricted).toBe(true);
      expect(resolveRouteRoles(RestrictedClass.prototype.a, RestrictedClass).roles).toEqual([RoleEnum.ADMIN]);
      expect(resolveRouteRoles(RestrictedOnly.prototype.fac, RestrictedSubclass).roles).toEqual([RoleEnum.ADMIN]);
      // Only conditions: locked, never open
      expect(resolveRouteRoles(RestrictedOnly.prototype.conditions, RestrictedOnly).roles).toEqual([RoleEnum.S_NO_ONE]);
      // Nothing declared at all stays public
      expect(resolveRouteRoles(RestrictedOnly.prototype.open, RestrictedOnly).roles).toEqual([]);
    });

    /**
     * @regression   11.48.0 (pre-release) — the fallback OR-ed the handler's and the class's `@Restricted()`, so a class-level
     *   S_USER opened a handler restricted to ADMIN while the boot log called it guarded.
     * @seen-failing Merge the class's `@Restricted()` roles next to the handler's in resolveRouteRoles()
     *   (src/core/common/helpers/route-roles.helper.ts) — registered as mutation `route-roles-restricted-merges-class` in
     *   tests/regression-mutations.json.
     */
    it("takes the handler's own @Restricted() alone, the class's only for handlers without one", () => {
      useRouteRoles();
      expect(resolveRouteRoles(RestrictedBoth.prototype.purge, RestrictedBoth).roles).toEqual([RoleEnum.ADMIN]);
      expect(resolveRouteRoles(RestrictedBoth.prototype.list, RestrictedBoth).roles).toEqual([RoleEnum.S_USER]);
    });

    it('never widens a route that has @Roles() somewhere', () => {
      useRouteRoles();
      expect(resolveRouteRoles(RolesAndRestricted.prototype.x, RolesAndRestricted).roles).toEqual([RoleEnum.ADMIN]);
      expect(resolveRouteRoles(RestrictedClass.prototype.b, RestrictedClass).fromRestricted).toBe(false);
    });

    it('is ignored with restrictedFallback: false, as before 11.48.0', () => {
      useRouteRoles({ restrictedFallback: false });
      expect(resolveRouteRoles(RestrictedOnly.prototype.fac, RestrictedOnly).roles).toEqual([]);
    });
  });
});

describe('the role guards decide by resolveRouteRoles()', () => {
  afterEach(() => useRouteRoles());

  function httpContext(handler: any, controller: any, user: any): ExecutionContext {
    const request = { headers: {}, user };
    const args = [request, {}, () => undefined];
    return {
      getArgByIndex: (index: number) => args[index],
      getArgs: () => args,
      getClass: () => controller,
      getHandler: () => handler,
      getType: () => 'http',
      switchToHttp: () => ({ getNext: () => args[2], getRequest: () => request, getResponse: () => args[1] }),
    } as unknown as ExecutionContext;
  }

  const member = () => ({
    _authenticatedViaBetterAuth: true,
    hasRole: (roles: string[]) => roles.includes('none'),
    id: 'u1',
    roles: [] as string[],
  });

  const guards: Array<[string, () => { canActivate: (context: ExecutionContext) => boolean | Promise<boolean> }]> = [
    ['BetterAuthRolesGuard', () => new BetterAuthRolesGuard()],
    ['RolesGuard', () => new RolesGuard(new Reflector())],
  ];

  describe.each(guards)('%s', (_name, makeGuard) => {
    const decide = (handler: any, controller: any, user: any) =>
      Promise.resolve(makeGuard().canActivate(httpContext(handler, controller, user)));

    it('still opens a widening handler', async () => {
      useRouteRoles();
      await expect(decide(Widened.prototype.list, Widened, member())).resolves.toBeTruthy();
    });

    it('refuses an admin-only handler under an opening class @Restricted(), and a route with unreadable roles', async () => {
      useRouteRoles();
      await expect(decide(RestrictedBoth.prototype.purge, RestrictedBoth, member())).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      await expect(decide(Malformed.prototype.indexed, Malformed, member())).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('refuses a @Restricted(ADMIN)-only route to a signed-in non-admin', async () => {
      useRouteRoles();
      await expect(decide(RestrictedOnly.prototype.fac, RestrictedOnly, member())).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    });
  });

  it('refuses a @Restricted(ADMIN)-only route to an anonymous caller (401), and opens it with the fallback off', async () => {
    useRouteRoles();
    await expect(
      Promise.resolve(
        new BetterAuthRolesGuard().canActivate(httpContext(RestrictedOnly.prototype.fac, RestrictedOnly, undefined)),
      ),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    useRouteRoles({ restrictedFallback: false });
    await expect(
      Promise.resolve(
        new BetterAuthRolesGuard().canActivate(httpContext(RestrictedOnly.prototype.fac, RestrictedOnly, undefined)),
      ),
    ).resolves.toBeTruthy();
  });
});

describe('CoreRouteRolesAuditInitializer', () => {
  afterEach(() => useRouteRoles());

  const report = (routeRoles?: Record<string, unknown>) => {
    useRouteRoles(routeRoles);
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      const discovery: any = {
        getControllers: () => [Widened, RestrictedOnly, RestrictedClass].map((metatype) => ({ metatype })),
        getProviders: () => [{ metatype: class NotARoute {} }, { metatype: undefined }],
      };
      new CoreRouteRolesAuditInitializer(discovery).onApplicationBootstrap();
      return warn.mock.calls.map(([message]) => String(message));
    } finally {
      warn.mockRestore();
    }
  };

  it('names every route @Restricted() guards', () => {
    const lines = report();
    const restricted = lines.find((line) => line.includes('@Restricted() but no @Roles() and are guarded'));
    expect(restricted).toContain('RestrictedOnly.fac');
    expect(restricted).toContain('RestrictedClass.a');
    expect(restricted).not.toContain('RestrictedClass.b');
    expect(lines.join('\n')).not.toContain('Widened.');
  });

  it('calls a @Restricted()-only route public with the fallback off', () => {
    const lines = report({ restrictedFallback: false });
    expect(lines.find((line) => line.includes('are PUBLIC'))).toContain('RestrictedOnly.fac');
  });
});
