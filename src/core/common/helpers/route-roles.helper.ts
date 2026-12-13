import { Logger } from '@nestjs/common';

import { getRestricted } from '../decorators/restricted.decorator.js';
import { type IRolesOptions, type RolesCombine, ROLES_OPTIONS_METADATA } from '../decorators/roles.decorator.js';
import { RoleEnum } from '../enums/role.enum.js';
import { ConfigService } from '../services/config.service.js';

/**
 * The system roles that OPEN a route, broadest first: everyone, any signed-in user, any verified user. The others
 * (`S_SELF`, `S_CREATOR`, `S_NO_ONE`) compare a person with a record or lock the route and are no such opening.
 */
const OPENING_ROLES: Readonly<Record<string, number>> = {
  [RoleEnum.S_EVERYONE]: 3,
  [RoleEnum.S_USER]: 2,
  [RoleEnum.S_VERIFIED]: 1,
};

const isOpeningRole = (role: string): boolean => role in OPENING_ROLES;

/** How wide the broadest opening role of a list opens (0 = none) */
function openingBreadth(roles: readonly string[] | undefined): number {
  return Math.max(0, ...(roles ?? []).map((role) => OPENING_ROLES[role] ?? 0));
}

/** The roles a route handler or class declares, as the role guards read them */
export interface IRouteRoles {
  /**
   * Whether the handler's roles are narrower than an opening system role of its class (class `S_USER`, handler
   * `ADMIN`). Under `'extend'` such a handler is decided by its own roles; unset, the role guards open it.
   */
  contradiction: boolean;
  /** The combine mode that applied: the handler's option, the class's, `security.routeRoles.combine`, or none */
  combine?: RolesCombine;
  /** Whether the roles came from `@Restricted()` because neither the handler nor the class declares `@Roles()` */
  fromRestricted: boolean;
  /** The roles the role guards check (`RolesGuard`, `BetterAuthRolesGuard`) */
  roles: string[];
  /**
   * Where the opening system roles come from for `CoreTenantGuard` and the API-token check. Unset combine: the
   * handler's own roles as soon as it declares any (the rule those two had before 12.17.0); otherwise {@link roles}.
   */
  systemCheckRoles: string[];
  /**
   * The strictest reading — what every guard together lets through. For what is derived from a route rather than
   * guarded by it: an AI tool's roles (`rolesOfRoute()`, agent functions) and the Swagger document.
   */
  strictRoles: string[];
}

let warnedInvalidCombine = false;

/** `security.routeRoles.combine`, or undefined when unset or invalid (an invalid value is reported once) */
function configuredCombine(): RolesCombine | undefined {
  const value: unknown = ConfigService.configFastButReadOnly?.security?.routeRoles?.combine;
  if (value === undefined || value === null || value === '') {
    return undefined;
  }
  if (value === 'extend' || value === 'override') {
    return value;
  }
  if (!warnedInvalidCombine) {
    warnedInvalidCombine = true;
    new Logger('RouteRoles').warn(
      `security.routeRoles.combine: ignoring ${JSON.stringify(value)} — 'extend' or 'override'; ` +
        'routes combine roles as before 12.17.0',
    );
  }
  return undefined;
}

/** Whether `@Restricted()` stands in for a missing `@Roles()` on a route — `security.routeRoles.restrictedFallback` */
function restrictedFallbackEnabled(): boolean {
  return ConfigService.configFastButReadOnly?.security?.routeRoles?.restrictedFallback !== false;
}

function declaredRoles(target: unknown): string[] | undefined {
  if (!target) {
    return undefined;
  }
  const roles = Reflect.getMetadata('roles', target as object) as unknown;
  if (roles === undefined || roles === null) {
    return undefined;
  }
  // Roles the guards cannot read never open a route: such an entry kept the route closed before (nobody matched it), so
  // a value that is no list of strings — `[{ '0': 'admin' }]` from an indexed NSC__ variable — locks it
  if (!Array.isArray(roles) || roles.some((role) => typeof role !== 'string')) {
    return [RoleEnum.S_NO_ONE];
  }
  return roles as string[];
}

function combineOption(target: unknown): RolesCombine | undefined {
  if (!target) {
    return undefined;
  }
  const options = Reflect.getMetadata(ROLES_OPTIONS_METADATA, target as object) as IRolesOptions | undefined;
  return options?.combine === 'extend' || options?.combine === 'override' ? options.combine : undefined;
}

/**
 * The roles `@Restricted()` names on a route handler or class. A `@Restricted()` that names only conditions
 * (`{ memberOf }`), which no guard can decide for a route, locks it: it was meant to restrict.
 */
function restrictedRoles(target: unknown, propertyKey?: string): string[] | undefined {
  if (!target) {
    return undefined;
  }
  const restricted = getRestricted(target, propertyKey) as unknown;
  if (!Array.isArray(restricted) || !restricted.length) {
    return undefined;
  }
  const roles = restricted.filter((role): role is string => typeof role === 'string' && role.length > 0);
  return roles.length ? roles : [RoleEnum.S_NO_ONE];
}

const unique = (roles: string[]): string[] => [...new Set(roles)];

/**
 * The roles of a route — a handler and its controller / resolver — decided by ONE rule for every caller: both role
 * guards, `CoreTenantGuard`, the API-token check, the Swagger document, AI agent functions and `rolesOfRoute()`
 * (12.17.0). See `security.routeRoles` and {@link IRouteRoles}.
 */
export function resolveRouteRoles(handler: unknown, controller: unknown): IRouteRoles {
  let handlerRoles = declaredRoles(handler);
  let classRoles = declaredRoles(controller);
  let fromRestricted = false;
  if (!handlerRoles?.length && !classRoles?.length && restrictedFallbackEnabled()) {
    const name = typeof handler === 'function' ? (handler as { name?: string }).name : undefined;
    const prototype = (controller as { prototype?: unknown } | undefined)?.prototype;
    const fromHandler = name && prototype ? restrictedRoles(prototype, name) : undefined;
    const fromClass = restrictedRoles(controller);
    if (fromHandler || fromClass) {
      // The handler's own @Restricted() decides; the class's applies to handlers without one. An OR of both would let
      // an opening class role (S_USER) open a handler restricted to ADMIN
      handlerRoles = fromHandler;
      classRoles = fromHandler ? undefined : fromClass;
      fromRestricted = true;
    }
  }

  const combine = combineOption(handler) ?? combineOption(controller) ?? configuredCombine();
  const handlerDeclares = !!handlerRoles?.length;
  const merged = unique([...(handlerRoles ?? []), ...(classRoles ?? [])]);
  const contradiction = handlerDeclares && openingBreadth(classRoles) > openingBreadth(handlerRoles);

  if (combine === 'override') {
    const roles = unique(handlerDeclares ? handlerRoles! : (classRoles ?? []));
    return { combine, contradiction: false, fromRestricted, roles, strictRoles: roles, systemCheckRoles: roles };
  }
  if (combine === 'extend') {
    // A handler cannot narrow an opening role of its class: decided by the handler, the class's other roles still
    // count as alternatives
    const roles = contradiction
      ? unique([...handlerRoles!, ...(classRoles ?? []).filter((role) => !isOpeningRole(role))])
      : merged;
    return { combine, contradiction, fromRestricted, roles, strictRoles: roles, systemCheckRoles: roles };
  }

  // Unset: the rules before 12.17.0 — the role guards merge, CoreTenantGuard takes the handler's system roles
  const systemCheckRoles = handlerDeclares ? unique(handlerRoles!) : merged;
  // In declaration order: every role but the opening ones the handler's own roles replaced
  const strictRoles = merged.filter((role) => !isOpeningRole(role) || systemCheckRoles.includes(role));
  return { contradiction, fromRestricted, roles: merged, strictRoles, systemCheckRoles };
}
