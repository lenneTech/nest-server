import {
  getRestricted,
  getRestrictedKeys,
  resolveReadAccess,
  type RestrictedType,
} from '../decorators/restricted.decorator.js';
import { resolveNestedType } from '../decorators/nested-type.registry.js';
import { getUnifiedFieldKeys } from '../decorators/unified-field.decorator.js';
import { accessDeniedException } from '../exceptions/access-denied.exception.js';
import { getObjectIds, getStringIds } from './db.helper.js';

/**
 * Filtering and sorting by a field answers questions about its value, so it needs the right to read the field
 * (12.25.0). `convertFilterArgsToQuery()` marks what came from a client here, and `CrudService` checks exactly that
 * against the `@Restricted()` of the model. Conditions the server builds itself are not marked and stay untouched.
 */

/** Conditions and sort objects built from a client's `FilterArgs`; each key of them is a field path */
const clientParts = new WeakSet<object>();

/** Marks a condition (`{ [field]: … }`) or a sort object (`{ [field]: 1 | -1 }`) as chosen by the client */
export function markClientPart<T extends object>(part: T): T {
  clientParts.add(part);
  return part;
}

/** Whether the object was marked by {@link markClientPart} */
export function isClientPart(part: unknown): boolean {
  return !!part && typeof part === 'object' && clientParts.has(part);
}

/** Whether the condition is, or combines through `$and` / `$or` / `$nor`, one marked by {@link markClientPart} */
export function containsClientPart(condition: any): boolean {
  return (
    isClientPart(condition) ||
    ['$and', '$or', '$nor'].some((key) => Array.isArray(condition?.[key]) && condition[key].some(containsClientPart))
  );
}

export interface FilterAccessOptions {
  /**
   * Whether the model stores this path. A limit on a path it does not store matches nothing at best, and Mongoose
   * with `strictQuery` drops it, so the field is refused instead
   */
  isDeclared?: (path: string) => boolean;
  /** Whether a path holds a reference: sorting by it orders by the id and tells nothing about the referenced record */
  isReference?: (path: string) => boolean;
  /** The model class carrying `@Restricted()` and the declared nested types */
  modelClass: Function;
  /** Field names nobody may filter or sort by, administrators included */
  secretKeys: ReadonlySet<string>;
  /** Whether ids are compared as strings only (SQL), or as ObjectId as well (MongoDB) */
  stringIds?: boolean;
  user: any;
}

/**
 * The query with every client-chosen field checked: a field the user may not read is refused (401 / 403), one that is
 * readable on certain records only (`S_CREATOR`, `S_SELF`, `memberOf`) limits the condition — for a sort the whole
 * query — to those records. Never changes the given objects; returns them as they are when nothing applies.
 */
export function restrictToReadableFields<Q extends { filterQuery?: any; queryOptions?: any }>(
  query: Q,
  options: FilterAccessOptions,
): Q {
  let filterQuery = restrictCondition(query.filterQuery, options);
  const sort = query.queryOptions?.sort;
  if (isClientPart(sort)) {
    const limits = Object.keys(sort).flatMap((path) => readLimits(path, true, options));
    if (limits.length) {
      filterQuery = { $and: [...(filterQuery ? [filterQuery] : []), ...limits] };
    }
  }
  return filterQuery === query.filterQuery ? query : { ...query, filterQuery };
}

function restrictCondition(condition: any, options: FilterAccessOptions): any {
  if (!condition || typeof condition !== 'object') {
    return condition;
  }
  if (isClientPart(condition)) {
    const limits = Object.entries(condition).flatMap(([path, value]) =>
      readLimits(path, containsPlainObject(value), options),
    );
    return limits.length ? { $and: [{ ...condition }, ...limits] } : condition;
  }
  let changed = false;
  const result: Record<string, any> = {};
  for (const [key, value] of Object.entries(condition)) {
    result[key] = value;
    if ((key === '$and' || key === '$or' || key === '$nor') && Array.isArray(value)) {
      const parts = value.map((part) => restrictCondition(part, options));
      if (parts.some((part, index) => part !== value[index])) {
        result[key] = parts;
        changed = true;
      }
    }
  }
  return changed ? result : condition;
}

/**
 * The conditions under which the user may read `path`; none when always, an exception when never.
 *
 * @param wholeValue - The value is compared or ordered as a whole, so a declared nested object must be readable
 *   completely: its order or equality depends on every field in it
 */
function readLimits(path: string, wholeValue: boolean, options: FilterAccessOptions): Record<string, any>[] {
  const { modelClass, secretKeys, user } = options;
  const limits: Record<string, any>[] = [];
  let owner: any = modelClass;
  const segments = path.split('.').filter((segment) => !/^\d+$/.test(segment));
  segments.forEach((segment, depth) => {
    if (secretKeys.has(segment)) {
      throw accessDeniedException(user);
    }
    // The id says nothing beyond what the caller already named, and lists are fetched by it
    if (owner && segment !== 'id' && segment !== '_id') {
      const access = accessTo(owner, segment, user);
      if (access === false) {
        throw accessDeniedException(user);
      }
      if (access !== true) {
        limits.push(limitOf(access, depth === 0, options));
      }
    }
    owner = owner ? resolveNestedType(owner, segment) : undefined;
  });
  if (wholeValue && owner && !options.isReference?.(path) && !isReadableCompletely(owner, options)) {
    throw accessDeniedException(user);
  }
  return limits;
}

/** The access to a property as `checkRestricted()` merges it on output: the class's restrictions and its own */
function accessTo(owner: Function, property: string, user: any): ReturnType<typeof resolveReadAccess> {
  const own = getRestricted(owner.prototype, property) || [];
  return resolveReadAccess([...(getRestricted(owner) || []), ...own] as RestrictedType, user);
}

function isReadableCompletely(owner: Function, options: FilterAccessOptions, visited = new Set<Function>()): boolean {
  if (typeof owner !== 'function' || visited.has(owner)) {
    return true;
  }
  visited.add(owner);
  // A restricted class hides fields without any decorator as well, and @Restricted() needs no @UnifiedField()
  if (resolveReadAccess(getRestricted(owner), options.user) !== true) {
    return false;
  }
  return [...new Set([...getUnifiedFieldKeys(owner), ...getRestrictedKeys(owner)])].every(
    (key) =>
      !options.secretKeys.has(key) &&
      accessTo(owner, key, options.user) === true &&
      isReadableCompletely(resolveNestedType(owner, key), options, visited),
  );
}

/** `{ $or: … }` over what makes a record the user's own; `S_SELF` below the first level names another record's id */
function limitOf(
  access: { creator: boolean; memberOf: string[]; self: boolean },
  topLevel: boolean,
  { isDeclared, stringIds, user }: FilterAccessOptions,
): Record<string, any> {
  const id = getStringIds(user) || String(user.id);
  const ids = stringIds || !/^[a-f\d]{24}$/i.test(id) ? [id] : [id, getObjectIds(id)];
  const own = [
    ...(access.creator ? ['createdBy'] : []),
    ...(access.self && topLevel ? [stringIds ? 'id' : '_id'] : []),
    ...access.memberOf,
  ]
    .filter((path) => path === 'id' || path === '_id' || !isDeclared || isDeclared(path))
    .map((path) => ({ [path]: { $in: path === '_id' ? ids.slice(-1) : ids } }));
  if (!own.length) {
    throw accessDeniedException(user);
  }
  return own.length === 1 ? own[0] : { $or: own };
}

function containsPlainObject(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.some(containsPlainObject);
  }
  if (!isPlainObject(value)) {
    return false;
  }
  const entries = Object.entries(value as Record<string, unknown>);
  // An operator object is no value itself, its operands are
  return entries.length > 0 && entries.every(([key]) => key.startsWith('$'))
    ? entries.some(([, operand]) => containsPlainObject(operand))
    : true;
}

function isPlainObject(value: unknown): boolean {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === null || prototype === Object.prototype;
}
