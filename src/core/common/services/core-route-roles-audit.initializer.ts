import { Injectable, Logger, OnApplicationBootstrap, Optional } from '@nestjs/common';
import { DiscoveryService } from '@nestjs/core';

import { getRestricted } from '../decorators/restricted.decorator';
import { resolveRouteRoles } from '../helpers/route-roles.helper';

/** Nest's metadata keys for an HTTP route and a GraphQL operation / field resolver */
const PATH_METADATA = 'path';
const METHOD_METADATA = 'method';
const RESOLVER_TYPE_METADATA = 'graphql:resolver_type';

/**
 * Reports at boot every route that has `@Restricted()` but no `@Roles()` (11.48.0): read as `@Roles()`
 * (`security.routeRoles.restrictedFallback`) — public before 11.48.0 — or, with the fallback off, public.
 *
 * Only reports; the decision is `resolveRouteRoles()`'s. Registered by `CoreModule`; projects never interact with it.
 */
@Injectable()
export class CoreRouteRolesAuditInitializer implements OnApplicationBootstrap {
  protected readonly logger = new Logger('RouteRoles');

  constructor(@Optional() protected readonly discoveryService?: DiscoveryService) {}

  onApplicationBootstrap(): void {
    if (!this.discoveryService) {
      return;
    }
    // A report must never stop the boot
    try {
      this.report();
    } catch (error) {
      this.logger.warn(`Route roles could not be audited: ${(error as Error)?.message ?? error}`);
    }
  }

  /** Collects and logs the findings — see the class description */
  protected report(): void {
    const fromRestricted: string[] = [];
    const ignoredRestricted: string[] = [];

    for (const { controller, handler, name } of this.routes()) {
      const resolved = resolveRouteRoles(handler, controller);
      const route = `${controller.name}.${name}`;
      if (resolved.fromRestricted) {
        fromRestricted.push(route);
      } else if (!resolved.roles.length && this.hasRestricted(controller, name)) {
        ignoredRestricted.push(route);
      }
    }

    if (fromRestricted.length) {
      this.logger.warn(
        `${fromRestricted.length} route(s) have @Restricted() but no @Roles() and are guarded by it since 11.48.0 ` +
          `(${this.names(fromRestricted)}) — they were public before. Declare @Roles() on them ` +
          '(security.routeRoles.restrictedFallback).',
      );
    }
    if (ignoredRestricted.length) {
      this.logger.warn(
        `${ignoredRestricted.length} route(s) have @Restricted() but no @Roles() and are PUBLIC ` +
          `(${this.names(ignoredRestricted)}): security.routeRoles.restrictedFallback is false, and the guards read ` +
          '@Roles() only. Declare @Roles() on them.',
      );
    }
  }

  /** Every HTTP route and GraphQL operation of the registered controllers and resolvers */
  protected routes(): { controller: Function; handler: Function; name: string }[] {
    const wrappers = [
      ...(this.discoveryService?.getControllers() ?? []),
      ...(this.discoveryService?.getProviders() ?? []),
    ];
    const found: { controller: Function; handler: Function; name: string }[] = [];
    const seen = new Set<Function>();
    for (const wrapper of wrappers) {
      const controller = wrapper?.metatype as Function | undefined;
      if (typeof controller !== 'function' || !controller.prototype || seen.has(controller)) {
        continue;
      }
      seen.add(controller);
      for (const [name, handler] of this.methods(controller.prototype)) {
        const isHttpRoute =
          Reflect.getMetadata(PATH_METADATA, handler) !== undefined &&
          Reflect.getMetadata(METHOD_METADATA, handler) !== undefined;
        if (isHttpRoute || Reflect.getMetadata(RESOLVER_TYPE_METADATA, handler) !== undefined) {
          found.push({ controller, handler, name });
        }
      }
    }
    return found;
  }

  /** Whether `@Restricted()` sits on the route — to report it when the fallback is off */
  protected hasRestricted(controller: Function, name: string): boolean {
    const declared = (value: unknown) => Array.isArray(value) && value.length > 0;
    return declared(getRestricted(controller.prototype, name)) || declared(getRestricted(controller));
  }

  /**
   * Own and inherited methods, each as the most derived class declares it — read from the property descriptors, never
   * through the prototype, so an accessor is not invoked and a getter shadowing a method is skipped
   */
  private methods(prototype: object): [string, Function][] {
    const found = new Map<string, Function | null>();
    for (let current = prototype; current && current !== Object.prototype; current = Object.getPrototypeOf(current)) {
      for (const name of Object.getOwnPropertyNames(current)) {
        if (name === 'constructor' || found.has(name)) {
          continue;
        }
        const value = Object.getOwnPropertyDescriptor(current, name)?.value;
        found.set(name, typeof value === 'function' ? value : null);
      }
    }
    return [...found].filter((entry): entry is [string, Function] => typeof entry[1] === 'function');
  }

  private names(routes: string[]): string {
    const shown = routes.slice(0, 20);
    return routes.length > shown.length
      ? `${shown.join(', ')} and ${routes.length - shown.length} more`
      : shown.join(', ');
  }
}
