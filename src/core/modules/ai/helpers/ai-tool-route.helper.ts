import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { RequestMethod } from '@nestjs/common';
import { DiscoveryService } from '@nestjs/core';

import { resolveRouteRoles } from '../../../common/helpers/route-roles.helper.js';

import type { INestApplicationContext } from '@nestjs/common';
import type { IAiTool } from '../interfaces/ai-tool.interface.js';

/** Where the roles of a tool come from: the controller and the name of its route handler */
export type AiToolRoute = readonly [controller: abstract new (...args: never[]) => unknown, method: string];

/** Non-enumerable marker on the array {@link rolesOfRoute} returns: the route the roles were read from */
const ROUTE_OF_ROLES = Symbol.for('lt.nest-server.ai-tool-route');

/**
 * The roles of a REST route, for an AI tool that performs the same action (12.17.0): what `@Roles()` on the handler
 * and on its controller say, decided as strictly as the guards decide them. So the tool's rights are declared ONCE, on
 * the route, and cannot drift from it — the source of three gaps where a tool allowed more than its route.
 *
 * The roles are combined as `security.routeRoles.combine` (or `@Roles(..., { combine })`) says — `resolveRouteRoles()`,
 * the rule every guard uses — and read strictly: a system role of the CONTROLLER (`S_USER`, `S_VERIFIED`,
 * `S_EVERYONE`) counts only while the handler declares no roles of its own, as `CoreTenantGuard` decides it, where
 * `@Roles(S_USER)` on the class and `@Roles('manager')` on the method need `manager`. Unset, the role guards without
 * multi-tenancy also let the class's system role through, so a tool can be stricter than its route there, never
 * more open. `S_NO_ONE` on either locks the tool; `@Restricted()` counts where neither declares `@Roles()`
 * (`security.routeRoles.restrictedFallback`).
 *
 * ```typescript
 * export class GetOfferTool extends AiTool {
 *   readonly name = 'get_offer';
 *   readonly roles = rolesOfRoute(OfferController, 'findOne');
 * }
 * ```
 *
 * Throws when the method does not exist or carries no roles (neither on the handler nor on the controller): a
 * route without roles is open to anyone the guards let through, and a tool must never inherit that by accident. A rule
 * in the handler body (owner or creator, a tenant role checked in the service) is not a role: keep it in the service
 * or the tool's `authorize()`.
 *
 * The array remembers its route, so {@link listRoutesWithoutAiTool} can tell which routes a tool covers.
 */
export function rolesOfRoute(controller: AiToolRoute[0], method: string): string[] {
  const handler = (controller as { prototype?: Record<string, unknown> })?.prototype?.[method];
  const where = `${(controller as { name?: string })?.name ?? 'controller'}.${method}`;
  if (typeof handler !== 'function') {
    throw new Error(`rolesOfRoute(): ${where} is no method`);
  }
  // The strictest reading of the route — what every guard together lets through (security.routeRoles)
  const roles = resolveRouteRoles(handler, controller).strictRoles.filter(
    (role) => typeof role === 'string' && role.length > 0,
  );
  if (!roles.length) {
    throw new Error(
      `rolesOfRoute(): ${where} declares no @Roles() — a route without roles is open, and a tool must not inherit that. ` +
        'Declare the roles on the route.',
    );
  }
  const result = [...new Set(roles)];
  Object.defineProperty(result, ROUTE_OF_ROLES, { value: [controller, method] as AiToolRoute });
  return result;
}

/** The route a tool's roles were read from with {@link rolesOfRoute}, if they were */
export function routeOfAiTool(tool: Pick<IAiTool, 'roles'>): AiToolRoute | undefined {
  const roles = tool?.roles as unknown as Record<symbol, unknown> | undefined;
  return (roles?.[ROUTE_OF_ROLES] as AiToolRoute | undefined) ?? undefined;
}

/** A REST route found by {@link listRoutesWithoutAiTool} */
export interface IAiToolRouteGap {
  controller: string;
  method: string;
  /** HTTP method and path as declared on the controller (without global prefix or version) */
  route: string;
}

/**
 * The REST routes of the application that no registered AI tool takes its roles from (`rolesOfRoute()`) and that are
 * not listed as an exception — for a project test that wants every action reachable through the assistant or MCP, or
 * explicitly left out (12.17.0):
 *
 * ```typescript
 * expect(listRoutesWithoutAiTool(app, app.get(AiToolRegistry).all(), {
 *   except: [[AuthController, 'signIn'], 'HealthController.*'],
 * })).toEqual([]);
 * ```
 *
 * An exception is a `[Controller, 'method']` pair or a string `Controller.method` / `Controller.*`.
 */
export function listRoutesWithoutAiTool(
  app: Pick<INestApplicationContext, 'get'>,
  tools: Pick<IAiTool, 'roles'>[],
  options: { except?: (AiToolRoute | string)[] } = {},
): IAiToolRouteGap[] {
  const covered = new Set<string>();
  for (const tool of tools) {
    const route = routeOfAiTool(tool);
    if (route) {
      covered.add(`${route[0].name}.${route[1]}`);
    }
  }
  const excepted = new Set<string>();
  const exceptedControllers = new Set<string>();
  for (const entry of options.except ?? []) {
    if (typeof entry === 'string') {
      if (entry.endsWith('.*')) {
        exceptedControllers.add(entry.slice(0, -2));
      } else {
        excepted.add(entry);
      }
    } else {
      excepted.add(`${entry[0].name}.${entry[1]}`);
    }
  }

  const discovery = app.get(DiscoveryService, { strict: false });
  const gaps: IAiToolRouteGap[] = [];
  const seen = new Set<string>();
  for (const wrapper of discovery.getControllers()) {
    const controller = wrapper.metatype as (abstract new (...args: never[]) => unknown) | undefined;
    if (!controller?.prototype || exceptedControllers.has(controller.name)) {
      continue;
    }
    const basePath = Reflect.getMetadata(PATH_METADATA, controller);
    for (const method of methodNames(controller.prototype)) {
      const handler = controller.prototype[method];
      const path = Reflect.getMetadata(PATH_METADATA, handler);
      const verb = Reflect.getMetadata(METHOD_METADATA, handler);
      const key = `${controller.name}.${method}`;
      if (path === undefined || verb === undefined || seen.has(key) || covered.has(key) || excepted.has(key)) {
        continue;
      }
      seen.add(key);
      gaps.push({ controller: controller.name, method, route: `${httpVerb(verb)} ${joinPath(basePath, path)}` });
    }
  }
  return gaps.sort((a, b) => `${a.controller}.${a.method}`.localeCompare(`${b.controller}.${b.method}`));
}

/** Own and inherited method names of a prototype chain, up to Object */
function methodNames(prototype: object): string[] {
  const names = new Set<string>();
  for (let current = prototype; current && current !== Object.prototype; current = Object.getPrototypeOf(current)) {
    for (const name of Object.getOwnPropertyNames(current)) {
      if (name !== 'constructor' && typeof (prototype as Record<string, unknown>)[name] === 'function') {
        names.add(name);
      }
    }
  }
  return [...names];
}

function httpVerb(verb: unknown): string {
  return typeof verb === 'number' ? (RequestMethod[verb] ?? String(verb)) : String(verb);
}

function joinPath(base: unknown, path: unknown): string {
  const first = Array.isArray(base) ? base[0] : base;
  const second = Array.isArray(path) ? path[0] : path;
  const parts = [first, second].map((part) => (typeof part === 'string' ? part.replace(/^\/+|\/+$/g, '') : ''));
  return `/${parts.filter(Boolean).join('/')}`;
}
