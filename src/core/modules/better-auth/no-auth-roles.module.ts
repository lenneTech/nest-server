import { DynamicModule, Module } from '@nestjs/common';
import { APP_GUARD, DiscoveryModule, DiscoveryService, ModuleRef } from '@nestjs/core';

import { RoleEnum } from '../../common/enums/role.enum.js';
import { resolveRouteRoles } from '../../common/helpers/route-roles.helper.js';
import { CoreRouteRolesAuditInitializer } from '../../common/services/core-route-roles-audit.initializer.js';
import { hasActiveTenantGuard } from '../tenant/core-tenant-guard.registry.js';
import { applicationRolesGuard, NoAuthRolesGuard } from './no-auth-roles.guard.js';

/**
 * Says at boot what `@Roles()` means in an application without an auth module: with the guard on, which routes nobody
 * can reach without the project's own authentication (info); switched off, which of them are PUBLIC (warning).
 *
 * The warning starts with `SECURITY WARNING` and names setting, routes and remedy, because an AI agent reading the log
 * has nothing else to act on — `CLAUDE.md`, shipped with the package, tells it to report the line.
 */
export class NoAuthRolesAuditInitializer extends CoreRouteRolesAuditInitializer {
  constructor(
    protected readonly guardEnabled: boolean,
    discoveryService: DiscoveryService,
    protected readonly moduleRef: ModuleRef,
  ) {
    super(discoveryService);
  }

  override onApplicationBootstrap(): void {
    // NoAuthRolesGuard asks the application's own roles guard. Switched off, nothing does — a provider alone runs nowhere —,
    // so the warning below does not depend on it
    if (this.guardEnabled && applicationRolesGuard(this.moduleRef)) {
      return;
    }
    let routes: string[] | undefined;
    try {
      routes = this.protectedRoutes();
    } catch {
      // The routes are detail; the warning itself must not depend on them
    }
    if (!this.guardEnabled) {
      this.logger.warn(this.warning(routes));
    } else if (routes?.length) {
      this.logger.log(
        `No auth module is active: ${routes.length} route(s) whose @Roles() ask for more than S_EVERYONE are refused ` +
          `unless the project sets request.user itself (${this.shorten(routes)}).`,
      );
    }
  }

  /** `Class.method` of every route whose `@Roles()` do not open it to everyone */
  protected protectedRoutes(): string[] {
    return this.routes()
      .filter(({ controller, handler }) => {
        const { roles } = resolveRouteRoles(handler, controller);
        return roles.includes(RoleEnum.S_NO_ONE) || (roles.length > 0 && !roles.includes(RoleEnum.S_EVERYONE));
      })
      .map(({ controller, name }) => `${controller.name}.${name}`);
  }

  protected warning(routes: string[] | undefined): string {
    const affected = routes?.length
      ? `${routes.length} route(s) that declare @Roles() are PUBLIC (${this.shorten(routes)})`
      : 'every route is PUBLIC, whatever its @Roles() say';
    return (
      'SECURITY WARNING: security.rolesGuardWithoutAuth is false and neither Better-Auth nor the legacy Auth module is ' +
      `active, so no built-in guard enforces @Roles(): ${affected}, unless a guard of the project checks them. ` +
      (hasActiveTenantGuard() ? 'With multiTenancy, CoreTenantGuard still checks them. ' : '') +
      'Remove the setting (default: true), enable an auth module, or keep the setting and register your own roles guard as APP_GUARD.'
    );
  }

  private shorten(routes: string[]): string {
    return routes.length > 20 ? `${routes.slice(0, 20).join(', ')} and ${routes.length - 20} more` : routes.join(', ');
  }
}

/**
 * Registered by `CoreModule` when no auth module is active. A module of its own, imported after the throttler: global
 * guards run in registration order, and an over-limit client must be refused first.
 */
@Module({})
export class NoAuthRolesModule {
  static forRoot(options: { guardEnabled: boolean }): DynamicModule {
    return {
      imports: [DiscoveryModule],
      module: NoAuthRolesModule,
      providers: [
        {
          inject: [DiscoveryService, ModuleRef],
          provide: NoAuthRolesAuditInitializer,
          useFactory: (discovery: DiscoveryService, moduleRef: ModuleRef) =>
            new NoAuthRolesAuditInitializer(options.guardEnabled, discovery, moduleRef),
        },
        ...(options.guardEnabled ? [{ provide: APP_GUARD, useClass: NoAuthRolesGuard }] : []),
      ],
    };
  }
}
