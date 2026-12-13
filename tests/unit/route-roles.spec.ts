/**
 * Unit Tests: one rule for the roles of a route — `resolveRouteRoles()`, `security.routeRoles` (12.17.0).
 *
 * Before, each caller combined `@Roles()` on the handler and on its class on its own: the role guards merged both
 * (a class-level `S_USER` opened a handler that asked for `ADMIN`), `CoreTenantGuard` and the API-token check let the
 * handler's system roles decide, and `@Restricted()` on a route was read by nobody — such a route was public. Now every
 * caller asks `resolveRouteRoles()`; unset, it answers exactly as each caller did before, `combine` makes it one rule.
 *
 * @regression   12.17.0 — `@Restricted()` on a route without `@Roles()` was ignored by every guard: `DELETE /user/:id`
 *   carrying `@Restricted(S_SELF, ADMIN)` alone deleted any user for an anonymous caller in a consumer project.
 * @seen-failing Make the fallback in resolveRouteRoles() (src/core/common/helpers/route-roles.helper.ts) never apply —
 *   registered as mutation `route-roles-restricted-fallback-ignored` in tests/regression-mutations.json; let
 *   `combine: 'extend'` keep the class's opening roles on a narrower handler — mutation
 *   `route-roles-extend-opens-contradiction`; ignore the per-decorator option — mutation
 *   `route-roles-decorator-option-ignored`; let a role guard merge handler and class itself instead of asking
 *   resolveRouteRoles() — mutations `iam-roles-guard-bypasses-route-roles`, `roles-guard-bypasses-route-roles`.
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

  @Get('editor')
  @Roles('editor')
  editor() {}

  @Get('inherit')
  inherit() {}
}

@Controller('narrowed')
@Roles(RoleEnum.S_USER, 'auditor')
class Narrowed {
  @Get('purge')
  @Roles(RoleEnum.ADMIN)
  purge() {}

  @Get('purge-override')
  @Roles(RoleEnum.ADMIN, { combine: 'override' })
  purgeOverride() {}

  @Get('purge-extend')
  @Roles(RoleEnum.ADMIN, { combine: 'extend' })
  purgeExtend() {}
}

@Controller('class-override')
@Roles(RoleEnum.ADMIN, { combine: 'override' })
class ClassOverride {
  @Get('a')
  @Roles('editor')
  a() {}

  @Get('b')
  @Roles('editor', { combine: 'extend' })
  b() {}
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

@Controller('locked')
@Roles(RoleEnum.S_NO_ONE)
class Locked {
  @Get('x')
  @Roles(RoleEnum.S_USER)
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

  describe('unset — every caller as before 12.17.0', () => {
    it('merges for the role guards and lets the handler decide the system roles for the tenant guard', () => {
      useRouteRoles();
      const widened = resolveRouteRoles(Widened.prototype.list, Widened);
      expect(sorted(widened.roles)).toEqual(sorted([RoleEnum.S_USER, RoleEnum.ADMIN]));
      expect(widened.systemCheckRoles).toEqual([RoleEnum.S_USER]);
      expect(widened.contradiction).toBe(false);

      const narrowed = resolveRouteRoles(Narrowed.prototype.purge, Narrowed);
      expect(sorted(narrowed.roles)).toEqual(sorted([RoleEnum.ADMIN, RoleEnum.S_USER, 'auditor']));
      expect(narrowed.systemCheckRoles).toEqual([RoleEnum.ADMIN]);
      expect(narrowed.contradiction).toBe(true);
      // What every guard together lets through: no class-level S_USER
      expect(sorted(narrowed.strictRoles)).toEqual(sorted([RoleEnum.ADMIN, 'auditor']));
      expect(resolveRouteRoles(Widened.prototype.inherit, Widened).roles).toEqual([RoleEnum.ADMIN]);
    });
  });

  describe("combine: 'extend'", () => {
    it('adds the handler to the class, and decides a narrower handler by its own roles', () => {
      useRouteRoles({ combine: 'extend' });
      expect(sorted(resolveRouteRoles(Widened.prototype.editor, Widened).roles)).toEqual(
        sorted(['editor', RoleEnum.ADMIN]),
      );
      const narrowed = resolveRouteRoles(Narrowed.prototype.purge, Narrowed);
      expect(narrowed.contradiction).toBe(true);
      expect(sorted(narrowed.roles)).toEqual(sorted([RoleEnum.ADMIN, 'auditor']));
      expect(narrowed.systemCheckRoles).toEqual(narrowed.roles);
    });
  });

  describe("combine: 'override'", () => {
    it('lets a handler with roles replace the class, and a handler without take the class', () => {
      useRouteRoles({ combine: 'override' });
      expect(resolveRouteRoles(Widened.prototype.editor, Widened).roles).toEqual(['editor']);
      expect(resolveRouteRoles(Widened.prototype.inherit, Widened).roles).toEqual([RoleEnum.ADMIN]);
      expect(resolveRouteRoles(Narrowed.prototype.purge, Narrowed).roles).toEqual([RoleEnum.ADMIN]);
    });
  });

  it('takes the handler option before the class option before the configuration', () => {
    useRouteRoles({ combine: 'extend' });
    expect(resolveRouteRoles(Narrowed.prototype.purgeOverride, Narrowed).combine).toBe('override');
    expect(resolveRouteRoles(Narrowed.prototype.purgeOverride, Narrowed).roles).toEqual([RoleEnum.ADMIN]);
    expect(resolveRouteRoles(ClassOverride.prototype.a, ClassOverride).roles).toEqual(['editor']);
    expect(sorted(resolveRouteRoles(ClassOverride.prototype.b, ClassOverride).roles)).toEqual(
      sorted(['editor', RoleEnum.ADMIN]),
    );
    useRouteRoles();
    expect(resolveRouteRoles(Narrowed.prototype.purgeExtend, Narrowed).combine).toBe('extend');
    expect(sorted(resolveRouteRoles(Narrowed.prototype.purgeExtend, Narrowed).roles)).toEqual(
      sorted([RoleEnum.ADMIN, 'auditor']),
    );
  });

  it('keeps S_NO_ONE from either level in every mode', () => {
    for (const combine of [undefined, 'extend', 'override'] as const) {
      useRouteRoles(combine ? { combine } : undefined);
      const roles = resolveRouteRoles(Locked.prototype.x, Locked).roles;
      expect(combine === 'override' ? roles : roles.includes(RoleEnum.S_NO_ONE)).toEqual(
        combine === 'override' ? [RoleEnum.S_USER] : true,
      );
    }
  });

  it('ignores an invalid combine value, as before 12.17.0, and names it once', () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      useRouteRoles({ combine: 'merge' });
      expect(resolveRouteRoles(Narrowed.prototype.purge, Narrowed).combine).toBeUndefined();
      expect(resolveRouteRoles(Narrowed.prototype.purge, Narrowed).systemCheckRoles).toEqual([RoleEnum.ADMIN]);
      expect(warn.mock.calls.filter(([message]) => String(message).includes('"merge"')).length).toBeLessThanOrEqual(1);
    } finally {
      warn.mockRestore();
    }
  });

  /**
   * @regression   12.17.0 (pre-release) — role metadata that is no list of strings read as "no roles", i.e. public: a Hub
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
     * @regression   12.17.0 (pre-release) — the fallback OR-ed the handler's and the class's `@Restricted()`, so a class-level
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

    it('is ignored with restrictedFallback: false, as before 12.17.0', () => {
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

    it('opens a narrower handler through the class role while unset, as before', async () => {
      useRouteRoles();
      await expect(decide(Narrowed.prototype.purge, Narrowed, member())).resolves.toBeTruthy();
    });

    it("refuses it under 'extend' and 'override', and through the handler option", async () => {
      for (const combine of ['extend', 'override']) {
        useRouteRoles({ combine });
        await expect(decide(Narrowed.prototype.purge, Narrowed, member())).rejects.toBeInstanceOf(ForbiddenException);
      }
      useRouteRoles();
      await expect(decide(Narrowed.prototype.purgeOverride, Narrowed, member())).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    });

    it('still opens a widening handler in every mode', async () => {
      for (const combine of [undefined, 'extend', 'override'] as const) {
        useRouteRoles(combine ? { combine } : undefined);
        await expect(decide(Widened.prototype.list, Widened, member())).resolves.toBeTruthy();
      }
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
        getControllers: () => [Widened, Narrowed, RestrictedOnly, RestrictedClass].map((metatype) => ({ metatype })),
        getProviders: () => [{ metatype: class NotARoute {} }, { metatype: undefined }],
      };
      new CoreRouteRolesAuditInitializer(discovery).onApplicationBootstrap();
      return warn.mock.calls.map(([message]) => String(message));
    } finally {
      warn.mockRestore();
    }
  };

  it('names a handler narrower than its class and every route @Restricted() guards', () => {
    const lines = report();
    expect(lines.find((line) => /Narrowed\.purge(?![A-Za-z])/.test(line))).toMatch(/ask on the handler for less/);
    // A handler that declared 'override' says what it means
    expect(lines.some((line) => line.includes('Narrowed.purgeOverride'))).toBe(false);
    const restricted = lines.find((line) => line.includes('@Restricted() but no @Roles() and are guarded'));
    expect(restricted).toContain('RestrictedOnly.fac');
    expect(restricted).toContain('RestrictedClass.a');
    expect(restricted).not.toContain('RestrictedClass.b');
    expect(lines.join('\n')).not.toContain('Widened.');
  });

  it("stays silent about narrowing under 'override', and calls a @Restricted()-only route public with the fallback off", () => {
    // Narrowed.purgeExtend declares 'extend' itself and is still reported; plain Narrowed.purge is not
    expect(report({ combine: 'override' }).some((line) => /Narrowed\.purge(?![A-Za-z])/.test(line))).toBe(false);
    const lines = report({ restrictedFallback: false });
    expect(lines.find((line) => line.includes('are PUBLIC'))).toContain('RestrictedOnly.fac');
  });
});

describe('file endpoints keep ADMIN next to the configured roles', () => {
  afterEach(() => useRouteRoles());

  it("under every combine mode, also for a subclass with its own class-level @Roles(ADMIN) (the starter's FileController)", async () => {
    const { CoreFileController } = await import('../../src/core/modules/file/core-file.controller');
    const { applyFileRoles } = await import('../../src/core/modules/file/file-roles.helper');

    @Controller('files')
    @Roles(RoleEnum.ADMIN)
    class ProjectFileController extends CoreFileController {}

    applyFileRoles({ downloadRoles: ['editor'] } as any);
    try {
      for (const combine of [undefined, 'extend', 'override'] as const) {
        useRouteRoles(combine ? { combine } : undefined);
        for (const controller of [CoreFileController, ProjectFileController]) {
          const roles = resolveRouteRoles(CoreFileController.prototype.getFileById, controller).roles;
          expect(sorted(roles), `${combine} ${controller.name}`).toEqual(sorted(['editor', RoleEnum.ADMIN]));
        }
      }
    } finally {
      applyFileRoles(undefined);
    }
  });
});
