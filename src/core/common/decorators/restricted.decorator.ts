/**
 * NOTE ON `export function` VS `export const` (do not "modernize" these to arrow functions).
 *
 * `Restricted`, `getRestricted` and `checkRestricted` are declared as FUNCTION DECLARATIONS on
 * purpose. This file sits on an import cycle:
 *
 *   restricted.decorator → helpers/db.helper → helpers/input.helper → restricted.decorator
 *
 * so when `input.helper`'s module body runs, THIS module is still mid-evaluation. A `const` arrow is
 * a temporal-dead-zone binding: any evaluation-time read of it from `input.helper` (a top-level
 * alias, an `@Restricted`-decorated class, `design:type` metadata) would throw under SWC → CommonJS:
 *
 *   ReferenceError: Cannot access 'checkRestricted' before initialization
 *
 * Function declarations are HOISTED and fully initialized before any module body runs, so they are
 * immune. `input.helper` today only calls `checkRestricted` from inside a function body, which is
 * why nothing has crashed — but that is one careless top-level line away, in the file that drives
 * field-level access control. The hoisting removes the hazard rather than relying on vigilance.
 *
 * The proper fix is to break the cycle (extract the ID helpers out of `db.helper` into a leaf), and
 * that is worth doing. Until then, `pnpm run check:swc-tdz` is the mechanical guard.
 * See .claude/rules/architecture.md → "DI Token Placement (SWC-Safe)".
 */
import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import _ from 'lodash';

import { ProcessType } from '../enums/process-type.enum.js';
// isSystemRole comes from the role.enum LEAF (import-free), not from core-tenant.helpers, so this
// adds no new import edge to a file whose TDZ-immunity is a deliberate safety property.
import { isSystemRole, RoleEnum } from '../enums/role.enum.js';
import { accessDeniedException } from '../exceptions/access-denied.exception.js';
// From the import-free LEAF, never from unified-field.decorator: that file imports THIS one for
// `@Restricted`, so reading the map from there would put this file back on an import cycle.
import { resolveNestedType } from './nested-type.registry.js';
// From an import-free LEAF: the marker is read here and in both interceptors, and this file's
// position on zero import cycles is a defended property.
import {
  hasRestrictionsCheckedMarker,
  hasUnrecognizedRestrictionsFlag,
  RESTRICTIONS_CHECKED_KEY,
} from './restrictions-checked.marker.js';
// Import from the id.helper LEAF, never from db.helper: db.helper imports input.helper, which
// imports this file back — that cycle is what the extraction removed. See id.helper's docblock.
import { equalIds, getIncludedIds } from '../helpers/id.helper.js';
import { isNodeStream } from '../helpers/node-stream.helper.js';
import { RequestContext } from '../services/request-context.service.js';
import { RequireAtLeastOne } from '../types/required-at-least-one.type.js';
import { checkRoleAccess, resolveGlobalAndTenantRoles } from '../../modules/tenant/core-tenant.helpers.js';

export {
  hasRestrictionsCheckedMarker,
  hasUnrecognizedRestrictionsFlag,
  markRestrictionsChecked,
  RESTRICTIONS_CHECKED_KEY,
} from './restrictions-checked.marker.js';

/**
 * Restricted meta key
 */
const restrictedMetaKey = Symbol('restricted');

/** Names of the properties a class restricts itself, stored on its prototype */
const restrictedKeysMetaKey = Symbol('restrictedKeys');

/**
 * Restricted type
 */
export type RestrictedType = (
  | RequireAtLeastOne<
      { memberOf?: string | string[]; processType?: ProcessType; roles?: string | string[] },
      'memberOf' | 'roles'
    >
  | string
  | string[]
)[];

/**
 * Decorator for restricted properties
 *
 * The restricted decorator can include roles as strings or object with property `roles`
 * and memberships as objects with property `memberOf`.
 *
 * Roles:
 *    If one or more Role(Enum)s are set, the user must have at least one of it in his `role` property.
 *
 * Memberships:
 *    If one or more membership objects are set, the ID of the user must be included in one of the
 *    properties of the processed item, which is specified by the value of `memberOf`
 *    Via processType the restriction can be set for input or output only
 */
export function Restricted(...rolesOrMember: RestrictedType): ClassDecorator & PropertyDecorator {
  const decorate = Reflect.metadata(restrictedMetaKey, rolesOrMember);
  return (target: any, propertyKey?: string | symbol) => {
    decorate(target, propertyKey);
    if (typeof propertyKey === 'string') {
      const keys: string[] = Reflect.getOwnMetadata(restrictedKeysMetaKey, target) ?? [];
      Reflect.defineMetadata(restrictedKeysMetaKey, [...keys, propertyKey], target);
    }
  };
}

/** Names of all properties of the class, inherited ones included, that carry `@Restricted()` */
export function getRestrictedKeys(metatype: Function): string[] {
  const keys: string[] = [];
  for (let proto = metatype?.prototype; proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
    keys.push(...(Reflect.getOwnMetadata(restrictedKeysMetaKey, proto) ?? []));
  }
  return keys;
}

/**
 * Cache for Restricted metadata — decorators are static, metadata never changes at runtime.
 * WeakMap<CacheTarget, Map<propertyKey | '__class__', RestrictedType>>
 *
 * Uses WeakMap so that dynamically-generated or hot-reloaded class constructors can be GC'd
 * when no longer reachable (prevents unbounded growth in test suites and dev watch mode).
 *
 * CacheTarget is the class constructor (for instances) or the class itself (when object IS a constructor).
 * This distinction is critical: getRestricted(data.constructor) passes a class as `object`,
 * and (classFunction).constructor === Function for ALL classes — so we must use the class itself.
 */
const restrictedMetadataCache = new WeakMap<object, Map<string, RestrictedType>>();

/**
 * Get restricted data for (property of) object
 */
export function getRestricted(object: unknown, propertyKey?: string): RestrictedType {
  if (!object) {
    return null;
  }

  // Determine cache target: use the class constructor for instances, the object itself for classes.
  // When object IS a constructor (typeof === 'function'), using object.constructor would give Function
  // for ALL classes, causing cache collisions.
  const cacheTarget: object | undefined =
    typeof object === 'function' ? (object as object) : (object as any).constructor;
  if (!cacheTarget) {
    return propertyKey
      ? Reflect.getMetadata(restrictedMetaKey, object, propertyKey)
      : Reflect.getMetadata(restrictedMetaKey, object);
  }

  let classCache = restrictedMetadataCache.get(cacheTarget);
  if (!classCache) {
    classCache = new Map();
    restrictedMetadataCache.set(cacheTarget, classCache);
  }

  const cacheKey = propertyKey || '__class__';
  if (classCache.has(cacheKey)) {
    return classCache.get(cacheKey);
  }

  // Cache miss: perform Reflect lookup and cache the result
  const metadata = propertyKey
    ? Reflect.getMetadata(restrictedMetaKey, object, propertyKey)
    : Reflect.getMetadata(restrictedMetaKey, object);

  classCache.set(cacheKey, metadata);
  return metadata;
}

/**
 * Resolve the NON-system portion of a field's required roles against the requester.
 *
 * Two things must be filtered before the roles reach `checkRoleAccess`, because that function
 * matches non-hierarchy roles by exact string against a SINGLE available role — the tenant
 * membership role, when a tenant context is active:
 *
 * 1. **System roles.** `S_SELF`, `S_CREATOR`, `S_VERIFIED`, `S_USER` and `S_EVERYONE` are decided
 *    by the dedicated checks in `checkRestricted` (ownership, verification, session). Passing them
 *    on means a membership role literally named `'s_self'` satisfies `@Restricted(S_SELF)` on
 *    ARBITRARY records — no ownership is ever compared. `CoreTenantGuard` already filters these at
 *    its own call site; this is the same filter for the field-level path.
 *
 * 2. **Global-only roles.** `RoleEnum.ADMIN` is platform authority and must be answered from
 *    `user.roles`, never from a customer-assigned membership role.
 *
 * Declared as a hoisted `function` so it stays temporal-dead-zone immune — this file sits on no
 * import cycle today and the property is defended deliberately (see `.claude/rules/architecture.md`).
 */
function checkFieldRoleAccess(roles: string[], user: any): boolean {
  const { global: globalRoles, tenant: tenantRoles } = resolveGlobalAndTenantRoles(
    roles.filter((role) => !isSystemRole(role)),
  );

  if (globalRoles.some((role) => user?.roles?.includes(role))) {
    return true;
  }

  // The length guard is NOT redundant: checkRoleAccess returns TRUE for an empty required-roles
  // list, so calling it with no tenant roles would unlock a field that only required a global one.
  return tenantRoles.length > 0 && checkRoleAccess(tenantRoles, user?.roles, RequestContext.get()?.tenantRole);
}

/**
 * Whether a user may read what `restricted` protects, without a record at hand (12.25.0): `true`, `false`, or the
 * ownership that decides it per record. For filtering and sorting, which ask about a field before any record is read.
 * Same rules as the output half of `checkRestricted()`.
 */
export function resolveReadAccess(
  restricted: RestrictedType | null | undefined,
  user: any,
): boolean | { creator: boolean; memberOf: string[]; self: boolean } {
  const roles: string[] = [];
  const memberOf: string[] = [];
  for (const item of restricted ?? []) {
    if (typeof item === 'string') {
      roles.push(item);
    } else if (Array.isArray(item)) {
      roles.push(...item);
    } else if (item && (!item.processType || item.processType === ProcessType.OUTPUT)) {
      roles.push(...[item.roles ?? []].flat());
      memberOf.push(...[item.memberOf ?? []].flat());
    }
  }
  if (!roles.length && !memberOf.length) {
    return true;
  }
  if (roles.includes(RoleEnum.S_NO_ONE)) {
    return false;
  }
  if (roles.includes(RoleEnum.S_EVERYONE)) {
    return true;
  }
  if (!user?.id) {
    return false;
  }
  if (
    roles.length &&
    (user.hasRole?.(roles) ||
      roles.includes(RoleEnum.S_USER) ||
      (roles.includes(RoleEnum.S_VERIFIED) && (user.verified || user.verifiedAt || user.emailVerified)) ||
      checkFieldRoleAccess(roles, user))
  ) {
    return true;
  }
  const creator = roles.includes(RoleEnum.S_CREATOR);
  const self = roles.includes(RoleEnum.S_SELF);
  return creator || self || memberOf.length ? { creator, memberOf, self } : false;
}

/** Emitted at most once per process — a per-object warning on a hot path would be noise, not signal. */
let unrecognizedFlagWarned = false;

/**
 * Warn once when an object carries `_objectAlreadyCheckedForRestrictions` without the framework marker.
 *
 * Declared as a hoisted `function` like everything else in this file, so it stays temporal-dead-zone
 * immune. Uses the Nest `Logger` rather than `console.warn` for two reasons: it is the convention every
 * other framework warning follows, and `console` output from a hot path is forwarded over vitest's
 * worker RPC — a late one produces `Closing rpc while "onUserConsoleLog" was pending` in whichever
 * spec happens to be tearing down. `@nestjs/common` is an external package and already in this file's
 * transitive graph via `accessDeniedException`, so it adds no project import edge.
 */
function warnUnrecognizedRestrictionsFlag(data: unknown): void {
  if (unrecognizedFlagWarned || !hasUnrecognizedRestrictionsFlag(data)) {
    return;
  }
  unrecognizedFlagWarned = true;
  new Logger('Restricted').warn(
    `[Restricted] An object carries "${RESTRICTIONS_CHECKED_KEY}" without the framework marker, so it ` +
      'is being CHECKED rather than skipped. Since 11.35.0 the opt-out is only honoured for objects ' +
      'marked via markRestrictionsChecked() — a plain truthy property could arrive from the database ' +
      'or a payload and would switch off field-level access control. If you set it deliberately, call ' +
      'markRestrictionsChecked(obj); if this came from stored data, remove the field.',
  );
}

/**
 * Check data for restricted properties (properties with `Restricted` decorator)
 * For special Roles and member of group checking the dbObject must be set in options
 */
export function checkRestricted(
  data: any,
  user: {
    emailVerified?: any;
    hasRole: (roles: string[]) => boolean;
    id: any;
    roles?: string[];
    verified?: any;
    verifiedAt?: any;
  },
  options: {
    allowCreatorOfParent?: boolean;
    checkObjectItself?: boolean;
    dbObject?: any;
    debug?: boolean;
    ignoreFunctions?: boolean;
    ignoreUndefined?: boolean;
    isCreatorOfParent?: boolean;
    mergeRoles?: boolean;
    noteCheckedObjects?: boolean;
    processType?: ProcessType;
    removeUndefinedFromResultArray?: boolean;
    throwError?: boolean;
  } = {},
  processedObjects: WeakSet<object> = new WeakSet(),
  declaredType?: any,
) {
  // Act like Roles handling: checkObjectItself = false & mergeRoles = true
  // For Input: throwError = true
  // For Output: throwError = false
  const config = {
    allowCreatorOfParent: true,
    checkObjectItself: false,
    ignoreFunctions: true,
    ignoreUndefined: true,
    isCreatorOfParent: false,
    mergeRoles: true,
    noteCheckedObjects: true,
    removeUndefinedFromResultArray: true,
    throwError: true,
    ...options,
  };

  // Primitives
  // The "already checked" opt-out is recognised by the framework's MARKER, never by a truthy property
  // of that name: nothing in src/ ever wrote the property, so a truthy one could only have come from
  // outside — and a document carrying it disabled every field-level check for that object, silently,
  // on the output path. See restrictions-checked.marker.ts.
  if (!data || typeof data !== 'object' || (config.noteCheckedObjects && hasRestrictionsCheckedMarker(data))) {
    return data;
  }

  // A stream carries no restricted field, and going through its internals would break it (see isNodeStream())
  if (isNodeStream(data)) {
    return data;
  }

  // Say it out loud when the KEY is present without the marker. Two very different callers land here
  // and they want opposite answers — a project that used to set the flag by hand has lost its opt-out,
  // a document that carries it from a raw write has lost a bypass it should never have had. A warning
  // states the situation without guessing which; honouring the value is what the marker exists to stop.
  warnUnrecognizedRestrictionsFlag(data);

  // Prevent infinite recursion
  if (processedObjects.has(data)) {
    return data;
  }
  processedObjects.add(data);

  // WHERE the restriction metadata for `data` lives.
  //
  // For an instance of a model class this is simply its constructor, and reading it off the object
  // works — which is why the top level has always been checked correctly. One level down it stops
  // working: `CoreModel.map()` is a shallow `Object.assign`, `prepareOutput()` maps only the target
  // model, and `ResponseModelInterceptor` maps only the top-level item. So an embedded subdocument
  // read out of MongoDB arrives as a PLAIN object whose constructor is `Object` — and `Object`
  // carries no `@Restricted` metadata, so every nested restriction silently evaluated to "no
  // restrictions at all" and the field was returned in full. `declaredType` closes that: the type
  // the PARENT declared for this property, looked up in the nested-type registry.
  //
  // An unregistered nested type still resolves to nothing, exactly as before — the framework cannot
  // invent a declaration. That is deliberate rather than fail-closed: nested values also legitimately
  // hold free-form JSON, `Map`s and scalars, and refusing those would break far more than it
  // protects. Declare nested types with `@UnifiedField({ type: () => X })` to have them enforced.
  const metadataOwner: any =
    data.constructor && data.constructor !== Object
      ? data.constructor
      : typeof declaredType === 'function'
        ? declaredType
        : undefined;
  // What `Reflect.getMetadata` must walk for PROPERTY lookups: the instance when there is one, the
  // declared class's prototype otherwise (metadata for property decorators is defined there, and
  // Reflect traverses the prototype chain either way).
  const metadataTarget: any = !metadataOwner || data.constructor === metadataOwner ? data : metadataOwner.prototype;

  // Array
  if (Array.isArray(data)) {
    if (data.length === 0) {
      return data;
    }

    // Optimization for typed arrays: all items share the same class → same @Restricted metadata.
    // Validate restrictions on the first item, then apply the result to all items.
    // Per-item checks are only needed when S_CREATOR or S_SELF restrictions exist
    // (because createdBy/id differ per item).
    const sample = data[0];
    // The element type: the sample's own class, or — for an array of embedded subdocuments, which
    // arrive as plain objects — the type the parent property declared. `declaredType` is the ELEMENT
    // type here: `@UnifiedField({ isArray: true, type: () => X })` registers `X`, not `X[]`.
    const sampleOwner: any =
      sample && typeof sample === 'object' && !Array.isArray(sample) && sample.constructor !== Object
        ? sample.constructor
        : typeof declaredType === 'function'
          ? declaredType
          : undefined;
    if (sample && typeof sample === 'object' && !Array.isArray(sample) && sampleOwner) {
      // Check class-level restrictions once
      const classRestrictions = getRestricted(sampleOwner) || [];
      if (classRestrictions.length) {
        const hasCreatorOrSelf = classRestrictions.some(
          (r) =>
            // Bare role string: @Restricted(RoleEnum.S_CREATOR)
            r === RoleEnum.S_CREATOR ||
            r === RoleEnum.S_SELF ||
            // Role array: @Restricted([RoleEnum.S_CREATOR, RoleEnum.ADMIN])
            (Array.isArray(r) && (r.includes(RoleEnum.S_CREATOR) || r.includes(RoleEnum.S_SELF))) ||
            // Object with roles: @Restricted({ roles: RoleEnum.S_CREATOR }) or { roles: [...] }
            (typeof r === 'object' &&
              !Array.isArray(r) &&
              'roles' in r &&
              r.roles &&
              ((Array.isArray(r.roles) &&
                (r.roles.includes(RoleEnum.S_CREATOR) || r.roles.includes(RoleEnum.S_SELF))) ||
                r.roles === RoleEnum.S_CREATOR ||
                r.roles === RoleEnum.S_SELF)),
        );

        if (!hasCreatorOrSelf) {
          // No per-item ownership checks needed — validate one sample, apply to all.
          // The sample check recurses into properties. With checkObjectItself=true, it
          // also validates the class-level restriction as a standalone gate. With the
          // default checkObjectItself=false, class restrictions are merged into each
          // property's restrictions (properties get stripped if the class restriction denies).
          const sampleResult = checkRestricted(sample, user, config, processedObjects, declaredType);
          if (sampleResult === undefined || sampleResult === null) {
            // Class-level restriction blocks access → entire array is blocked
            if (config.throwError) {
              return data; // Exception was already thrown in sampleResult
            }
            return config.removeUndefinedFromResultArray ? [] : data.map(() => undefined);
          }
          // Sample passed — process remaining items with the same (cached) restriction lookups.
          // Since getRestricted() uses a WeakMap cache, subsequent calls for the same class
          // are O(1) lookups, but we still need to recurse into nested properties per item.
          const result = [sampleResult];
          for (let i = 1; i < data.length; i++) {
            result.push(checkRestricted(data[i], user, config, processedObjects, declaredType));
          }
          if (!config.throwError && config.removeUndefinedFromResultArray) {
            return result.filter((item) => item !== undefined);
          }
          return result;
        }
      }
    }

    // Fallback: plain objects, mixed types, or S_CREATOR/S_SELF checks needed
    let result = data.map((item) => checkRestricted(item, user, config, processedObjects, declaredType));
    if (!config.throwError && config.removeUndefinedFromResultArray) {
      result = result.filter((item) => item !== undefined);
    }
    return result;
  }

  // Check function
  const validateRestricted = (restricted) => {
    if (config.noteCheckedObjects && hasRestrictionsCheckedMarker(data)) {
      return true;
    }

    // Check restrictions
    if (!restricted?.length) {
      return true;
    }

    let valid = false;

    // Get roles restricted element
    const roles: string[] = [];
    restricted.forEach((item) => {
      if (typeof item === 'string') {
        roles.push(item);
      } else if (
        item?.roles?.length &&
        (config.processType && item.processType ? config.processType === item.processType : true)
      ) {
        if (Array.isArray(item.roles)) {
          roles.push(...item.roles);
        } else {
          roles.push(item.roles);
        }
      } else if (Array.isArray(item)) {
        roles.push(...item);
      }
    });

    // Check roles
    if (roles.length) {
      // Prevent access for everyone, including administrators
      if (roles.includes(RoleEnum.S_NO_ONE)) {
        return false;
      }

      // Ownership (S_SELF, S_CREATOR) must be decided from the PERSISTED object, never from `data`.
      //
      // On the INPUT path `data` is the caller-supplied DTO, so every ownership claim in it is
      // attacker-controlled. An authenticated attacker could otherwise unlock an owner-restricted
      // field on someone ELSE's record just by asserting ownership in the payload — the service
      // applies the input to the target it was called with, not to the ids in the body:
      //
      //   PATCH /users/<victim>  { "id": "<own-id>", "createdBy": "<own-id>", "<restricted>": ... }
      //
      // `check()` (input.helper.ts) already reads both from `config.dbObject`; this is the same
      // check and must agree with it. Where no dbObject exists (e.g. create), ownership cannot be
      // established — exactly what check() does too.
      //
      // On the OUTPUT path there is no attacker-controlled input: `data` IS the persisted object
      // (and a list yields one `data` per item), so it stays the source of truth there.
      const owner = config.processType === ProcessType.INPUT ? config.dbObject : data;

      // Check access rights
      if (
        roles.includes(RoleEnum.S_EVERYONE) ||
        user?.hasRole?.(roles) ||
        (user?.id && roles.includes(RoleEnum.S_USER)) ||
        (roles.includes(RoleEnum.S_SELF) && equalIds(owner, user)) ||
        (roles.includes(RoleEnum.S_CREATOR) &&
          ((owner && 'createdBy' in owner && equalIds(owner.createdBy, user)) ||
            (config.allowCreatorOfParent && owner && !('createdBy' in owner) && config.isCreatorOfParent))) ||
        (roles.includes(RoleEnum.S_VERIFIED) && (user?.verified || user?.verifiedAt || user?.emailVerified)) ||
        (user?.id && checkFieldRoleAccess(roles, user))
      ) {
        valid = true;
      }
    }

    if (!valid) {
      // Get groups
      const groups = restricted.filter((item) => {
        return (
          typeof item === 'object' &&
          // Check if object is valid
          item.memberOf?.length &&
          // Check if processType is specified and is valid for current process
          (config.processType && item.processType ? config.processType === item.processType : true)
        );
      }) as { memberOf: string | string[] }[];

      // Check groups
      if (groups.length) {
        // Get members from groups
        const members = [];
        for (const group of groups) {
          let properties: string[] = group.memberOf as string[];
          if (!Array.isArray(group.memberOf)) {
            properties = [group.memberOf];
          }
          for (const property of properties) {
            const items = config.dbObject?.[property];
            if (items) {
              if (Array.isArray(items)) {
                members.push(...items);
              } else {
                members.push(items);
              }
            }
          }
        }

        // Check if user is a member
        if (getIncludedIds(members, user)) {
          valid = true;
        }
      }

      // Check if there are no limitations
      if (!roles.length && !groups.length) {
        valid = true;
      }
    }

    return valid;
  };

  // Check data object
  const objectRestrictions = getRestricted(metadataOwner) || [];
  if (config.checkObjectItself) {
    const objectIsValid = validateRestricted(objectRestrictions);
    if (!objectIsValid) {
      if (config.debug) {
        console.debug(`The current user has no access rights for ${data.constructor?.name}`);
      }
      // 403 when authenticated, 401 otherwise (see accessDeniedException). The class name stays in
      // the debug log above — the client gets the translatable ErrorCode the role guards also use.
      if (config.throwError) {
        throw accessDeniedException(user);
      }
      return null;
    }
  }

  // Check properties of object
  for (const propertyKey of Object.keys(data)) {
    // Ignore functions
    if (typeof data[propertyKey] === 'function' && config.ignoreFunctions) {
      continue;
    }

    // Check undefined
    if (data[propertyKey] === undefined && config.ignoreUndefined) {
      continue;
    }

    // Check restricted. `metadataTarget` is `data` for a real instance and the declared class's
    // prototype for a plain nested object — see its definition above.
    const restricted = getRestricted(metadataTarget, propertyKey) || [];
    const concatenatedRestrictions =
      config.mergeRoles && objectRestrictions.length ? _.uniq(objectRestrictions.concat(restricted)) : restricted;
    const valid = validateRestricted(concatenatedRestrictions);

    // Check rights
    if (valid) {
      // Check if the parent is the user, or the user created it (for nested plain objects).
      // Same rule as above: on INPUT the ownership claim must come from the persisted object, not
      // from the DTO — otherwise a forged `id`/`createdBy` in the payload would propagate a faked
      // "creator of parent" trust down into every nested object.
      const parent = config.processType === ProcessType.INPUT ? config.dbObject : data;
      config.isCreatorOfParent =
        equalIds(parent, user) ||
        (parent && 'createdBy' in parent ? equalIds(parent.createdBy, user) : config.isCreatorOfParent);

      // Check deep — carrying the type this property DECLARES, so a nested plain object (an
      // embedded subdocument, or an array of them) can still be matched against its own metadata.
      data[propertyKey] = checkRestricted(
        data[propertyKey],
        user,
        config,
        processedObjects,
        metadataOwner ? resolveNestedType(metadataOwner, propertyKey) : undefined,
      );
    } else {
      if (config.debug) {
        console.debug(
          `The current user has no access rights for ${propertyKey}${data.constructor?.name ? ` of ${data.constructor.name}` : ''}`,
        );
      }
      // 403 when authenticated, 401 otherwise (see accessDeniedException). The field and class name
      // stay in the debug log above — the client gets the translatable ErrorCode the guards also use.
      if (config.throwError) {
        throw accessDeniedException(user);
      }

      // Remove property
      delete data[propertyKey];
    }
  }

  // Return processed data
  return data;
}
