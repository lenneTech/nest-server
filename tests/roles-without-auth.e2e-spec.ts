/**
 * `@Roles()` without any auth module: Better-Auth off, no legacy Auth module (12.21.0).
 *
 * The roles guard used to come with the auth modules only, so such an application answered `@Roles(ADMIN)` to everyone.
 */
import {
  CanActivate,
  Controller,
  ExecutionContext,
  Get,
  Injectable,
  Logger,
  Param,
  Provider,
  UnauthorizedException,
} from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Query, Resolver } from '@nestjs/graphql';
import type { Server } from 'node:http';
import request from 'supertest';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  CoreBetterAuthModule,
  type IBetterAuth,
  NoAuthRolesGuard,
  Restricted,
  ROLE_GUARD,
  RoleEnum,
  Roles,
} from '../src';
import { ConfigService } from '../src/core/common/services/config.service';
import { apiTokenIamConfig, bootApiTokenIamApp } from './helpers/api-token-e2e.helpers';

@Controller('no-auth')
class NoAuthController {
  @Get('admin')
  @Roles(RoleEnum.ADMIN)
  admin() {
    return { ok: true };
  }

  @Get('locked')
  @Roles(RoleEnum.S_NO_ONE)
  locked() {
    return { ok: true };
  }

  @Get('public')
  @Roles(RoleEnum.S_EVERYONE)
  public() {
    return { ok: true };
  }

  // `@Restricted()` counts as `@Roles()` where neither handler nor class declares any
  @Get('restricted')
  @Restricted(RoleEnum.ADMIN)
  restricted() {
    return { ok: true };
  }

  @Get('undeclared')
  undeclared() {
    return { ok: true };
  }

  @Get('user')
  @Roles(RoleEnum.S_USER)
  user() {
    return { ok: true };
  }

  @Get('users/:id')
  @Roles(RoleEnum.S_SELF)
  self(@Param('id') id: string) {
    return { id };
  }
}

@Resolver()
class NoAuthResolver {
  @Query(() => String)
  @Roles(RoleEnum.ADMIN)
  noAuthAdmin() {
    return 'admin';
  }

  @Query(() => String)
  @Roles(RoleEnum.S_EVERYONE)
  noAuthPublic() {
    return 'public';
  }
}

/** A project's own authentication: identifies the caller, leaves the roles to whoever checks them */
@Injectable()
class HeaderAuthGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest();
    const role = req?.headers?.['x-test-role'];
    if (role) {
      req.user = { id: '65f0000000000000000000aa', roles: [role] };
    }
    return true;
  }
}

/** A project's own roles guard, registered under the framework's token as the auth modules do */
@Injectable()
class OwnRolesGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    if (context.switchToHttp().getRequest()?.headers?.['x-own-key'] === 'secret') {
      return true;
    }
    throw new UnauthorizedException('own guard');
  }
}

describe('@Roles() without an auth module (e2e)', () => {
  let app: NestExpressApplication | undefined;
  let previousConfig: typeof ConfigService.configFastButReadOnly;

  const boot = async (extra: Record<string, unknown> = {}, providers: Provider[] = []) => {
    app = await bootApiTokenIamApp(
      apiTokenIamConfig('roles-no-auth', {
        ai: undefined,
        betterAuth: false,
        graphQl: { driver: { introspection: true }, maxComplexity: 1000 },
        hub: undefined,
        ...extra,
      }),
      { controllers: [NoAuthController], providers: [NoAuthResolver, ...providers] },
    );
    return app.getHttpServer();
  };
  const status = async (server: Server, path: string, headers: Record<string, string> = {}) =>
    (await request(server).get(`/no-auth/${path}`).set(headers)).status;

  beforeAll(() => {
    previousConfig = ConfigService.configFastButReadOnly;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app?.close();
    app = undefined;
    CoreBetterAuthModule.reset();
    if (previousConfig) {
      ConfigService.setConfig(previousConfig, { reInit: true, warn: false });
    }
  });

  /**
   * @regression   12.21.0 — with neither Better-Auth nor the legacy Auth module nothing read @Roles(): a route declared
   *   `@Roles(ADMIN)` answered everyone, and one log line said so.
   * @seen-failing Do not register the roles guard without an auth module (src/core.module.ts) — registered as mutation
   *   `roles-without-auth-unguarded` in tests/regression-mutations.json.
   */
  it('refuses every route that asks for more than S_EVERYONE, over REST and GraphQL', async () => {
    const server = await boot();

    expect(await status(server, 'admin')).toBe(401);
    expect(await status(server, 'user')).toBe(401);
    expect(await status(server, 'restricted')).toBe(401);
    expect(await status(server, 'users/65f0000000000000000000aa')).toBe(401);
    expect(await status(server, 'locked')).toBe(403);
    // A credential nobody can verify is no credential
    expect(await status(server, 'admin', { Authorization: 'Bearer anything' })).toBe(401);

    const refused = await request(server).post('/graphql').send({ query: '{ noAuthAdmin }' });
    expect(refused.body.data?.noAuthAdmin).toBeUndefined();
    expect(refused.body.errors?.[0]?.message).toContain('LTNS_0100');
  });

  it('keeps public routes open: S_EVERYONE and routes without @Roles()', async () => {
    const server = await boot();

    expect(await status(server, 'public')).toBe(200);
    expect(await status(server, 'undeclared')).toBe(200);
    const open = await request(server).post('/graphql').send({ query: '{ noAuthPublic }' });
    expect(open.body).toEqual({ data: { noAuthPublic: 'public' } });
  });

  /**
   * @regression   12.21.0 (found in review before the release) — the guard stepped aside for anything provided under
   *   ROLE_GUARD. A provider is no running guard: without APP_GUARD beside it every @Roles() route was public, silently.
   * @seen-failing Trust the provider instead of calling it (src/core/modules/better-auth/no-auth-roles.guard.ts) —
   *   registered as mutation `roles-without-auth-trusts-provided-guard` in tests/regression-mutations.json.
   */
  it('runs a roles guard that is provided under ROLE_GUARD only', async () => {
    const server = await boot({}, [{ provide: ROLE_GUARD, useClass: OwnRolesGuard }]);

    expect(await status(server, 'admin')).toBe(401);
    expect(await status(server, 'admin', { 'x-own-key': 'secret' })).toBe(200);
  });

  it('checks the roles of a user the project authenticated itself', async () => {
    const server = await boot({}, [{ provide: APP_GUARD, useClass: HeaderAuthGuard }]);

    expect(await status(server, 'admin', { 'x-test-role': RoleEnum.ADMIN })).toBe(200);
    expect(await status(server, 'admin', { 'x-test-role': 'editor' })).toBe(403);
    expect(await status(server, 'user', { 'x-test-role': 'editor' })).toBe(200);
    expect(await status(server, 'admin')).toBe(401);
  });

  /**
   * @regression   12.21.0 — an application that imports an auth module itself (or registers its own roles guard under
   *   ROLE_GUARD) while CoreModule sees none is decided by THAT guard; a second one knows no user and refuses everybody.
   * @seen-failing Do not ask the application's roles guard
   *   (src/core/modules/better-auth/no-auth-roles.guard.ts) — registered as mutation
   *   `roles-without-auth-ignores-own-guard` in tests/regression-mutations.json.
   */
  it('leaves the decision to a roles guard of the application', async () => {
    const server = await boot({}, [
      OwnRolesGuard,
      { provide: APP_GUARD, useExisting: OwnRolesGuard },
      { provide: ROLE_GUARD, useExisting: OwnRolesGuard },
    ]);

    expect(await status(server, 'admin', { 'x-own-key': 'secret' })).toBe(200);
    expect(await status(server, 'admin')).toBe(401);
  });

  /**
   * @regression   12.21.0 — switched off, `@Roles()` is unenforced; the boot must say so and name the public routes.
   * @seen-failing Do not warn while the guard is off (src/core/modules/better-auth/no-auth-roles.module.ts) — registered
   *   as mutation `roles-without-auth-off-silent` in tests/regression-mutations.json.
   */
  it('is switched off by security.rolesGuardWithoutAuth: false, and the boot warns', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const server = await boot({ security: { rolesGuardWithoutAuth: false } });

    expect(await status(server, 'admin')).toBe(200);
    const warning = warn.mock.calls.flat().find((line) => String(line).startsWith('SECURITY WARNING'));
    // Setting, consequence and the routes themselves: what a person or an AI agent reading the log needs to act
    expect(warning).toContain('security.rolesGuardWithoutAuth is false');
    expect(warning).toMatch(/PUBLIC \(.*NoAuthController\.admin/);
    expect(warning).toContain('NoAuthResolver.noAuthAdmin');
    expect(warning).not.toContain('NoAuthController.public');
    expect(warning).not.toContain('NoAuthController.undeclared');
  });

  it('does not warn while the guard is on', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    await boot();

    expect(warn.mock.calls.flat().join('\n')).not.toContain('SECURITY WARNING');
  });

  it('warns when switched off although a roles guard is provided: ROLE_GUARD alone runs nothing', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const server = await boot({ security: { rolesGuardWithoutAuth: false } }, [
      { provide: ROLE_GUARD, useClass: OwnRolesGuard },
    ]);

    expect(await status(server, 'admin')).toBe(200);
    expect(warn.mock.calls.flat().join('\n')).toContain('SECURITY WARNING');
  });

  it('is not registered next to Better-Auth', async () => {
    const standIn = vi.spyOn(NoAuthRolesGuard.prototype, 'canActivate');
    const server = await boot({ betterAuth: { ...(previousConfig?.betterAuth as IBetterAuth), enabled: true } });

    expect(await status(server, 'public')).toBe(200);
    expect(await status(server, 'admin')).toBe(401);
    expect(standIn).not.toHaveBeenCalled();
  });
});
