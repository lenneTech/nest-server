import { Injectable, Logger, OnApplicationBootstrap, Optional } from '@nestjs/common';
import { DiscoveryService } from '@nestjs/core';

import { getRestricted } from '../decorators/restricted.decorator.js';
import { resolveRouteRoles } from '../helpers/route-roles.helper.js';

/** Nest's metadata keys for an HTTP route and a GraphQL operation / field resolver */
const PATH_METADATA = 'path';
const METHOD_METADATA = 'method';
const RESOLVER_TYPE_METADATA = 'graphql:resolver_type';

/** A route the report names: `Class.method` */
interface IRouteFinding {
  route: string;
  roles: string[];
}

/**
 * Reports at boot the routes whose roles are decided differently than they read (`security.routeRoles`, 12.17.0):
 *
 * - a handler whose `@Roles()` asks for less than an opening system role of its class (class `S_USER`, handler
 *   `ADMIN`). Unset, the role guards open it through the class while `CoreTenantGuard` refuses it; under `'extend'` it
 *   is decided by the handler. Either way the declaration contradicts itself;
 * - a route that has `@Restricted()` but no `@Roles()`: read as `@Roles()` (`restrictedFallback`) — public before
 *   12.17.0 — or, with the fallback off, public.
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
    const contradictions: IRouteFinding[] = [];
    const fromRestricted: IRouteFinding[] = [];
    const ignoredRestricted: IRouteFinding[] = [];

    for (const { controller, handler, name } of this.routes()) {
      const resolved = resolveRouteRoles(handler, controller);
      const route = `${controller.name}.${name}`;
      if (resolved.contradiction && resolved.combine !== 'override') {
        contradictions.push({ roles: resolved.roles, route });
      }
      if (resolved.fromRestricted) {
        fromRestricted.push({ roles: resolved.roles, route });
      } else if (!resolved.roles.length && this.hasRestricted(handler, controller, name)) {
        ignoredRestricted.push({ roles: [], route });
      }
    }

    if (contradictions.length) {
      this.logger.warn(
        `${contradictions.length} route(s) ask on the handler for less than a system role of their class ` +
          `(${this.names(contradictions)}): a handler cannot narrow its class while roles combine by 'extend' or ` +
          'unset — unset, the role guards open it through the class. Declare @Roles(..., { combine: "override" }) ' +
          'on the handler, or move the class role to the handlers that need it (security.routeRoles.combine).',
      );
    }
    if (fromRestricted.length) {
      this.logger.warn(
        `${fromRestricted.length} route(s) have @Restricted() but no @Roles() and are guarded by it since 12.17.0 ` +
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
  protected hasRestricted(_handler: Function, controller: Function, name: string): boolean {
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

  private names(findings: IRouteFinding[]): string {
    const shown = findings.slice(0, 20).map((finding) => finding.route);
    return findings.length > shown.length
      ? `${shown.join(', ')} and ${findings.length - shown.length} more`
      : shown.join(', ');
  }
}
