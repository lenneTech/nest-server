import { getRestricted } from '../decorators/restricted.decorator';
import { RoleEnum } from '../enums/role.enum';
import { ConfigService } from '../services/config.service';

/** The roles a route handler and its class declare, as the guards read them */
export interface IRouteRoles {
  /** Whether the roles came from `@Restricted()` because neither the handler nor the class declares `@Roles()` */
  fromRestricted: boolean;
  /** The roles the role guards check (`RolesGuard`, `BetterAuthRolesGuard`): handler and class merged */
  roles: string[];
  /**
   * Where the opening system roles come from for `CoreTenantGuard`, the API-token check and the Swagger document: the
   * handler's own roles as soon as it declares any, otherwise {@link roles}
   */
  systemCheckRoles: string[];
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
 * The roles of a route — a handler and its controller / resolver — read the same way by both role guards,
 * `CoreTenantGuard`, the API-token check and the Swagger document (11.48.0).
 *
 * The guards read `@Roles()` only; `@Restricted()` is a field-level decorator. A route whose handler and class carry
 * `@Restricted()` but no `@Roles()` was therefore PUBLIC. `security.routeRoles.restrictedFallback` (default `true`)
 * reads the `@Restricted()` roles as `@Roles()` there — never where `@Roles()` exists, so it can only narrow.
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

  const roles = unique([...(handlerRoles ?? []), ...(classRoles ?? [])]);
  const systemCheckRoles = handlerRoles?.length ? unique(handlerRoles) : roles;
  return { fromRestricted, roles, systemCheckRoles };
}
