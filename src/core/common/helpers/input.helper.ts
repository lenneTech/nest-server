import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ValidatorOptions } from 'class-validator/types/validation/ValidatorOptions';
import { Kind } from 'graphql/index';

import { checkRestricted } from '../decorators/restricted.decorator';
import { ProcessType } from '../enums/process-type.enum';
import { RoleEnum } from '../enums/role.enum';
import { accessDeniedException } from '../exceptions/access-denied.exception';
import { ErrorCode } from '../../modules/error-code/error-codes';
import { clone } from './clone.helper';
import { merge } from './config.helper';
import { equalIds } from './id.helper';
import { isNodeStream } from './node-stream.helper';

/**
 * `clone` and `deepFreeze` moved to `./clone.helper` and are re-exported here so every existing
 * import path keeps working. They were extracted because `config.service` needs `clone`/`deepFreeze`,
 * and pulling them from HERE put it on a runtime import cycle
 * (restricted.decorator → core-tenant.helpers → config.service → input.helper → restricted.decorator)
 * that is one top-level line away from an SWC temporal-dead-zone crash. `clone.helper` imports no
 * framework code, so it can never be part of a cycle. Do NOT move them back.
 */
export { clone, deepFreeze } from './clone.helper';

/**
 * Helper class for inputs
 * @deprecated use functions directly
 */
export default class InputHelper {
  /**
   * Check input
   */
  public static async check(
    value: any,
    user: { hasRole: (roles: string[]) => boolean; id: any },
    options?: {
      dbObject?: any;
      metatype?: any;
      processType?: ProcessType;
      roles?: string | string[];
      throwError?: boolean;
    },
  ): Promise<any> {
    return check(value, user, options);
  }

  // Standard error function
  public static errorFunction(caller: (...params) => any, message = 'Required parameter is missing or invalid') {
    return errorFunction(caller, message);
  }

  /**
   * Check if parameter is an array
   */
  public static isArray(parameter: any, falseFunction: (...params) => any = errorFunction): boolean {
    return isArray(parameter, falseFunction);
  }

  /**
   * Checks if it is a basic type
   */
  public static isBasicType(metatype: any, falseFunction: (...params) => any = returnFalse): boolean {
    return isBasicType(metatype, falseFunction);
  }

  /**
   * Check if parameter is between min and max
   */
  public static isBetween(
    parameter: number,
    min: number,
    max: number,
    falseFunction: (...params) => any = errorFunction,
  ): boolean {
    return isBetween(parameter, min, max, falseFunction);
  }

  /**
   * Check if parameter is a Date
   */
  public static isDate(parameter: Date, falseFunction: (...params) => any = errorFunction): boolean {
    return isDate(parameter, falseFunction);
  }

  /**
   * Check if parameter is a valid email address
   */
  public static isEmail(parameter: string, falseFunction: (...params) => any = errorFunction): boolean {
    return isEmail(parameter, falseFunction);
  }

  /**
   * Check whether the parameter can be converted to false
   */
  public static isFalse(parameter: any, falseFunction: (...params) => any = errorFunction): boolean {
    return isFalse(parameter, falseFunction);
  }

  /**
   * Check if parameter is a valid file
   */
  public static isFile(parameter: any, falseFunction: (...params) => any = errorFunction): boolean {
    return isFile(parameter, falseFunction);
  }

  /**
   * Check if parameter is a function
   */
  public static isFunction(parameter: (...params) => any, falseFunction: (...params) => any = errorFunction): boolean {
    return isFunction(parameter, falseFunction);
  }

  /**
   * Check if parameter is greater than the compare number
   */
  public static isGreater(
    parameter: number,
    compare: number,
    falseFunction: (...params) => any = errorFunction,
  ): boolean {
    return isGreater(parameter, compare, falseFunction);
  }

  /**
   * Check if parameter is lower than the compare number
   */
  public static isLower(
    parameter: number,
    compare: number,
    falseFunction: (...params) => any = errorFunction,
  ): boolean {
    return isLower(parameter, compare, falseFunction);
  }

  /**
   * Check if parameter is a non-empty array
   */
  public static isNonEmptyArray(parameter: any, falseFunction: (...params) => any = errorFunction): boolean {
    return isNonEmptyString(parameter, falseFunction);
  }

  /**
   * Check if parameter is a non empty object
   */
  public static isNonEmptyObject(parameter: any, falseFunction: (...params) => any = errorFunction): boolean {
    return isNonEmptyObject(parameter, falseFunction);
  }

  /**
   * Check if parameter is a non empty string
   */
  public static isNonEmptyString(parameter: string, falseFunction: (...params) => any = errorFunction): boolean {
    return isNonEmptyString(parameter, falseFunction);
  }

  /**
   * Check if parameter is a number
   */
  public static isNumber(parameter: number, falseFunction: (...params) => any = errorFunction): boolean {
    return isNumber(parameter, falseFunction);
  }

  /**
   * Check if parameter is an object
   */
  public static isObject(parameter: any, falseFunction: (...params) => any = errorFunction): boolean {
    return isObject(parameter, falseFunction);
  }

  /**
   * Check whether the parameter can be converted to true
   */
  public static isTrue(parameter: any, falseFunction: (...params) => any = errorFunction): boolean {
    return isTrue(parameter, falseFunction);
  }

  /**
   * Check if parameter is a string
   */
  public static isString(parameter: string, falseFunction: (...params) => any = errorFunction): boolean {
    return isString(parameter, falseFunction);
  }

  /**
   * Alternative for errorFunction
   */
  public static returnFalse(): boolean {
    return returnFalse();
  }

  /**
   * Map values into specific type
   * @deprecated use mapClass function
   */
  public static map<T>(values: Partial<T>, ctor: new () => T, cloneDeep = true): T {
    return mapClass(values, ctor, { cloneDeep });
  }
}

/**
 * Assign plain objects to the target object and ignores undefined
 */
export function assignPlain(target: Record<any, any>, ...args: Record<any, any>[]): any {
  return Object.assign(
    target,
    ...args.map(
      // Prepare records
      (item) =>
        // Return item if not an object or cloned record with undefined properties removed
        !item ? item : filterProperties(clone(item, { circles: false }), (prop) => prop !== undefined),
    ),
  );
}

/**
 * Check input
 */
export async function check(
  value: any,
  user: { emailVerified?: any; hasRole: (roles: string[]) => boolean; id: any; verified?: any; verifiedAt?: any },
  options?: {
    allowCreatorOfParent?: boolean;
    dbObject?: any;
    isCreatorOfParent?: boolean;
    metatype?: any;
    processType?: ProcessType;
    roles?: string | string[];
    throwError?: boolean;
    validatorOptions?: ValidatorOptions;
  },
): Promise<any> {
  const config = {
    allowCreatorOfParent: true,
    isCreatorOfParent: false,
    throwError: true,
    ...options,
    validatorOptions: {
      forbidUnknownValues: false,
      skipUndefinedProperties: true,
      ...options?.validatorOptions,
    },
  };

  // Check roles
  if (config.roles?.length && config.throwError) {
    let roles = config.roles;
    if (!Array.isArray(roles)) {
      roles = [roles];
    }
    let valid = false;

    // Prevent access for everyone, including administrators. Always 403, never 401: the resource is
    // locked permanently, so authenticating can never grant access and telling an anonymous
    // requester to "authenticate and retry" (401) would be a lie. Both role guards do the same.
    if (roles.includes(RoleEnum.S_NO_ONE)) {
      throw new ForbiddenException(ErrorCode.ACCESS_DENIED);
    }

    // Check access
    if (
      // check if any user, including users who are not logged in, can access
      roles.includes(RoleEnum.S_EVERYONE) ||
      // check if user is logged in
      (roles.includes(RoleEnum.S_USER) && user?.id) ||
      // check if the user has at least one of the required roles
      user?.hasRole?.(roles) ||
      // check if the user is herself / himself
      (roles.includes(RoleEnum.S_SELF) && equalIds(config.dbObject, user)) ||
      // check if the user is the creator
      (roles.includes(RoleEnum.S_CREATOR) &&
        ((config.dbObject && 'createdBy' in config.dbObject && equalIds(config.dbObject.createdBy, user)) ||
          (config.allowCreatorOfParent &&
            config.dbObject &&
            !('createdBy' in config.dbObject) &&
            config.isCreatorOfParent))) ||
      // check if the is verified
      (roles.includes(RoleEnum.S_VERIFIED) && (user?.verified || user?.verifiedAt || user?.emailVerified))
    ) {
      valid = true;
    }
    if (!valid) {
      // 403 when authenticated, 401 otherwise — policy documented in accessDeniedException
      throw accessDeniedException(user);
    }
  }

  // Object check is done
  delete config.roles;

  // Return value if it is only a basic type
  if (!value || typeof value !== 'object') {
    return value;
  }

  // Check array
  if (Array.isArray(value)) {
    for (const [key, item] of Object.entries(value)) {
      value[key] = await check(item, user, config);
    }
    return value;
  }

  const metatype = config.metatype;
  if (metatype) {
    // If metatype is a basic type, additional checks are not possible
    if (isBasicType(metatype)) {
      return value;
    }

    // Convert to metatype, validate rights
    if (!(value instanceof metatype)) {
      if ((metatype as any)?.map) {
        value = (metatype as any)?.map(value);
      } else {
        value = plainToInstanceClean(metatype, value);
      }
    }
  }

  // Validate values (like isEmail, isNumber, etc.)
  const errors = await validate(value, config.validatorOptions);
  if (errors.length > 0 && config.throwError) {
    throw new BadRequestException('Validation failed');
  }

  // Remove restricted values if roles are missing
  value = checkRestricted(value, user, config);
  return value;
}

/**
 * Check if input is a valid Date format and return a new Date
 */
export function checkAndGetDate(input: any): Date {
  // Get timestamp from string
  if (typeof input === 'string' && /^\d+$/.test(input)) {
    input = parseInt(input, 10);
  }

  // Create date from value
  const date = new Date(input);

  // Check value
  if (date.toString() === 'Invalid Date') {
    throw new Error('Invalid value for date');
  }

  // Check if range is valid
  date.toISOString();

  // Return date if everything is fine
  return date;
}

/**
 * Combines objects to a new single plain object and ignores undefined
 */
export function combinePlain(...args: Record<any, any>[]): any {
  return assignPlain({}, ...args);
}

/**
 * Standard error function
 */
export function errorFunction(caller: (...params) => any, message = 'Required parameter is missing or invalid') {
  const err = new BadRequestException(message);
  Error.captureStackTrace(err, caller);
  throw err;
}

/**
 * Filter function for objects
 */
export function filterProperties<T = Record<string, any>>(
  obj: T,
  filterFunction: (value?: any, key?: string, obj?: T) => boolean,
): Partial<T> {
  return Object.keys(obj)
    .filter((key) => filterFunction(obj[key], key, obj))
    .reduce((res, key) => Object.assign(res, { [key]: obj[key] }), {});
}

export function getDateFromGraphQL(input: any): Date {
  // Check value
  if (input.value === undefined || input.value === null) {
    return input.value;
  }

  // Check nullable
  if (!input.value) {
    throw new Error('Invalid value for date');
  }

  // Check value type
  if (input.kind !== Kind.INT && input.kind !== Kind.STRING) {
    throw new Error('Invalid value type for date');
  }

  // Check format if value is a string
  if (input.kind === Kind.STRING && isNaN(Date.parse(input.value))) {
    throw new Error('Invalid ISO 8601 format for date');
  }

  return checkAndGetDate(input.value);
}

/**
 * Get plain copy of object
 */
export function getPlain(object: any) {
  return JSON.parse(JSON.stringify(object));
}

/**
 * Get instance of array items (via first item)
 */
export function instanceofArray(arr: any[], strict = false): string {
  let constructor: string = undefined;
  if (!arr?.length) {
    return constructor;
  }
  try {
    constructor = arr[0].constructor;
    if (strict) {
      for (const item of arr) {
        if (item.constructor !== constructor) {
          return undefined;
        }
      }
    }
  } catch (e) {
    return undefined;
  }
  return constructor;
}

/**
 * Check if parameter is an array
 */
export function isArray(parameter: any, falseFunction: (...params) => any = errorFunction): boolean {
  return Array.isArray(parameter) ? true : falseFunction(isArray);
}

/**
 * Checks if it is a basic type
 */
export function isBasicType(metatype: any, falseFunction: (...params) => any = returnFalse): boolean {
  const types = [String, Boolean, Number, Array, Object, Buffer, ArrayBuffer];
  return types.includes(metatype) ? true : falseFunction(isBasicType);
}

/**
 * Check if parameter is between min and max
 */
export function isBetween(
  parameter: number,
  min: number,
  max: number,
  falseFunction: (...params) => any = errorFunction,
): boolean {
  return typeof parameter === 'number' && parameter > min && parameter < max ? true : falseFunction(isBetween);
}

/**
 * Check if parameter is a Date
 */
export function isDate(parameter: Date, falseFunction: (...params) => any = errorFunction): boolean {
  return parameter instanceof Date ? true : falseFunction(isDate);
}

/**
 * Check if parameter is a valid email address
 */
export function isEmail(parameter: string, falseFunction: (...params) => any = errorFunction): boolean {
  const regex = /^\w+([.-]?\w+)*@\w+([.-]?\w+)*(\.\w{2,})+$/;
  return regex.test(parameter) ? true : falseFunction(isEmail);
}

/**
 * Check whether the parameter can be converted to false
 */
export function isFalse(parameter: any, falseFunction: (...params) => any = errorFunction): boolean {
  return !parameter ? true : falseFunction(isFalse);
}

/**
 * Check if parameter is a valid file
 */
export function isFile(parameter: any, falseFunction: (...params) => any = errorFunction): boolean {
  return parameter !== null &&
    typeof parameter !== 'undefined' &&
    parameter.name &&
    parameter.path &&
    parameter.type &&
    parameter.size > 0
    ? true
    : falseFunction(isFile);
}

/**
 * Check if parameter is a function
 */
export function isFunction(parameter: (...params) => any, falseFunction: (...params) => any = errorFunction): boolean {
  return typeof parameter === 'function' ? true : falseFunction(isFunction);
}

/**
 * Check if parameter is greater than the compare number
 */
export function isGreater(
  parameter: number,
  compare: number,
  falseFunction: (...params) => any = errorFunction,
): boolean {
  return typeof parameter === 'number' && parameter > compare ? true : falseFunction(isGreater);
}

/**
 * Check if parameter is lower than the compare number
 */
export function isLower(
  parameter: number,
  compare: number,
  falseFunction: (...params) => any = errorFunction,
): boolean {
  return typeof parameter === 'number' && parameter < compare ? true : falseFunction(isLower);
}

/**
 * Check if parameter is a non empty array
 */
export function isNonEmptyArray(parameter: any, falseFunction: (...params) => any = errorFunction): boolean {
  return parameter !== null &&
    typeof parameter !== 'undefined' &&
    parameter.constructor === Array &&
    parameter.length > 0
    ? true
    : falseFunction(isNonEmptyArray);
}

/**
 * Check if parameter is a non empty object
 */
export function isNonEmptyObject(parameter: any, falseFunction: (...params) => any = errorFunction): boolean {
  return parameter !== null &&
    typeof parameter !== 'undefined' &&
    parameter.constructor === Object &&
    Object.keys(parameter).length !== 0
    ? true
    : falseFunction(isNonEmptyObject);
}

/**
 * Check if parameter is a non empty string
 */
export function isNonEmptyString(parameter: string, falseFunction: (...params) => any = errorFunction): boolean {
  return typeof parameter === 'string' && parameter.length > 0 ? true : falseFunction(isNonEmptyString);
}

/**
 * Check if parameter is a number
 */
export function isNumber(parameter: number, falseFunction: (...params) => any = errorFunction): boolean {
  return typeof parameter === 'number' ? true : falseFunction(isNumber);
}

/**
 * Check if parameter is an object
 */
export function isObject(parameter: any, falseFunction: (...params) => any = errorFunction): boolean {
  return parameter !== null && typeof parameter !== 'undefined' && parameter.constructor === Object
    ? true
    : falseFunction(isObject);
}

/**
 * Check if parameter is a string
 */
export function isString(parameter: string, falseFunction: (...params) => any = errorFunction): boolean {
  return typeof parameter === 'string' ? true : falseFunction(isString);
}

/**
 * Check whether the parameter can be converted to true
 */
export function isTrue(parameter: any, falseFunction: (...params) => any = errorFunction): boolean {
  return parameter ? true : falseFunction(isTrue);
}

/**
 * Map values into specific type
 */
export function mapClass<T>(
  values: Partial<T>,
  ctor: new () => T,
  options?: {
    circle?: boolean;
    cloneDeep?: boolean;
    proto?: boolean;
  },
): T {
  const config = {
    circles: false,
    cloneDeep: true,
    proto: false,
    ...options,
  };
  const instance = new ctor();

  return Object.keys(instance).reduce((obj, key) => {
    obj[key] = config.cloneDeep ? clone(values[key], { circles: config.circles, proto: config.proto }) : values[key];
    return obj;
  }, instance);
}

/**
 * Match function to use instead of switch case
 * Inspired by https://yusfuu.medium.com/dont-use-switch-or-if-else-in-javascript-instead-try-this-82f32616c269
 *
 * Example:
 * const matched = match(expr, {
 *   Oranges: 'Oranges are $0.59 a pound.',
 *   Mangoes: 'Mangoes and papayas are $2.79 a pound.',
 *   Papayas: 'Mangoes and papayas are $2.79 a pound.',
 *   default: `Sorry, we are out of ${expr}.`,
 * });
 */
export function match(expression: any, cases: Record<any, any>): any {
  return cases[expression] || cases?.default;
}

/**
 * Merge plain objects deep into target object and ignores undefined
 */
export function mergePlain(target: Record<any, any>, ...args: Record<any, any>[]): any {
  return merge(
    target,
    ...args.map(
      // Prepare records
      (item) =>
        // Return item if not an object or cloned record with undefined properties removed
        !item ? item : filterProperties(clone(item, { circles: false }), (prop) => prop !== undefined),
    ),
  );
}

/**
 * Transforms a plain object to an instance of the specified class and removes properties
 * that did not exist in the source and have undefined as class default value.
 *
 * This function handles the special case where:
 * - Property does not exist in source AND class default is undefined → property is deleted
 * - Property exists in source (even with undefined value) → property is kept
 * - Property has non-undefined class default → property is kept
 *
 * @param cls The class to instantiate
 * @param plain The plain object to transform
 * @returns Instance of cls with cleaned properties
 */
export function plainToInstanceClean<T>(cls: new (...args: any[]) => T, plain: any): T {
  if (!plain || typeof plain !== 'object' || Array.isArray(plain)) {
    return plain;
  }

  // Transform to instance
  const instance = plainToInstance(cls, plain);

  // Get class defaults to check which properties have undefined as initial value
  const classDefaults = new cls();

  // Remove properties that did not exist in source and have undefined as class default
  for (const key in instance) {
    if (
      Object.prototype.hasOwnProperty.call(instance, key) &&
      !Object.prototype.hasOwnProperty.call(plain, key) &&
      classDefaults[key] === undefined
    ) {
      delete instance[key];
    }
  }

  return instance;
}

/**
 * Helper to avoid very slow merge of serviceOptions
 */
export function prepareServiceOptionsForCreate(serviceOptions: any) {
  if (!serviceOptions) {
    serviceOptions = {};
  }
  if (!serviceOptions.prepareInput) {
    serviceOptions.prepareInput = {};
  }
  if (serviceOptions.prepareInput.create === undefined) {
    serviceOptions.prepareInput.create = true;
  }
  return serviceOptions;
}

/**
 * Process data via function deep
 */
export function processDeep(
  data: any,
  func: (data: any) => any,
  options?: {
    // Remember already processed objects to avoid infinite processes
    processedObjects?: WeakMap<new () => any, boolean>;

    // For objects of special classes or objects with special functions or special properties,
    // only the objects themselves are processed with func, not the individual properties of the object additionally
    specialClasses?: ((new (args: any[]) => any) | string)[];
    specialFunctions?: string[];
    specialProperties?: string[];
  },
): any {
  // Set options once and reuse for all recursive calls (avoids creating new objects per property)
  const resolvedOptions = {
    processedObjects: options?.processedObjects ?? new WeakMap(),
    specialClasses: options?.specialClasses ?? [],
    specialFunctions: options?.specialFunctions ?? [],
    specialProperties: options?.specialProperties ?? [],
  };

  return processDeepInternal(data, func, resolvedOptions);
}

/** Internal recursive implementation that reuses the resolved options object */
function processDeepInternal(
  data: any,
  func: (data: any) => any,
  options: {
    processedObjects: WeakMap<any, boolean>;
    specialClasses: ((new (args: any[]) => any) | string)[];
    specialFunctions: string[];
    specialProperties: string[];
  },
): any {
  const { processedObjects, specialClasses, specialFunctions, specialProperties } = options;

  // Check for falsifiable values
  if (!data) {
    return func(data);

    // Prevent circular processing
  } else if (typeof data === 'object') {
    if (processedObjects.get(data)) {
      return data;
    }
    processedObjects.set(data, true);
  }

  // Process array
  if (Array.isArray(data)) {
    return func(data.map((item) => processDeepInternal(item, func, options)));
  }

  // A stream is no data: the function sees it, its internals stay as they are
  if (isNodeStream(data)) {
    return func(data);
  }

  // Process object
  if (typeof data === 'object') {
    if (
      specialFunctions.find((sF) => typeof data[sF] === 'function') ||
      specialProperties.find((sP) => Object.getOwnPropertyNames(data).includes(sP))
    ) {
      return func(data);
    }
    for (const specialClass of specialClasses) {
      if (
        (typeof specialClass === 'string' && specialClass === data.constructor?.name) ||
        (typeof specialClass !== 'string' && data instanceof specialClass)
      ) {
        return func(data);
      }
    }
    for (const [key, value] of Object.entries(data)) {
      data[key] = processDeepInternal(value, func, options);
    }
    return func(data);
  }

  // Process others
  return func(data);
}

/**
 * Remove properties deep
 */
export function removePropertiesDeep(
  data: any,
  properties: string[],
  options?: {
    processedObjects?: WeakMap<new () => any, boolean>;
  },
): any {
  // Set options
  const { processedObjects } = {
    processedObjects: new WeakMap(),
    ...options,
  };

  // Check for falsifiable values
  if (!data) {
    return data;

    // Prevent circular processing
  } else if (typeof data === 'object') {
    if (processedObjects.get(data)) {
      return data;
    }
    processedObjects.set(data, true);
  }

  // Process array
  if (Array.isArray(data)) {
    return data.map((item) => removePropertiesDeep(item, properties, { processedObjects }));
  }

  // Process object, a stream is none
  if (typeof data === 'object' && !isNodeStream(data)) {
    for (const prop of properties) {
      delete data[prop];
    }
    for (const [key, value] of Object.entries(data)) {
      data[key] = removePropertiesDeep(value, properties, { processedObjects });
    }
    return data;
  }

  // Process others
  return data;
}

/**
 * Alternative for errorFunction
 */
export function returnFalse(): boolean {
  return false;
}

/**
 * Get type of array (via first item)
 */
export function typeofArray(arr: any[], strict = false): string {
  let type: string = undefined;
  if (!arr?.length) {
    return type;
  }
  type = typeof arr[0];
  if (strict) {
    for (const item of arr) {
      if (typeof item !== type) {
        return undefined;
      }
    }
  }
  return type;
}

/**
 * Whether a value is safe to use as the right-hand side of a Mongoose equality filter.
 *
 * ── The hole this closes ───────────────────────────────────────────────────────
 * A controller parameter declared as `@Body('token') token: string` has
 * `metatype === String`, and `MapAndValidatePipe` short-circuits on exactly that shape:
 * `if (!value || typeof value !== 'object' || !metatype || isBasicType(metatype)) return value`.
 * The declared type is erased at runtime, so nothing checks it — a JSON object reaches the
 * service verbatim.
 *
 * `findOne({ passwordResetToken: token })` with `token = { $ne: null }` therefore selects the
 * first user holding ANY live reset token, and the caller sets that person's password without
 * ever seeing their mail. Confirmed by probe against the real route, not by reading.
 *
 * Express parses query strings with `qs` in extended mode, so `?token[$ne]=` produces the same
 * object without a JSON body at all — `@Query('token') token: string` is exposed identically.
 *
 * `{ $ne: null }` is the takeover primitive; `null` is the quieter one, because MongoDB matches
 * MISSING fields against `null` and selects a user who never requested anything.
 *
 * ── Why a guard at the sink rather than `mongoose.set('sanitizeFilter', true)` ──
 * The global switch wraps every object-valued filter in `$eq`, which would break the framework's
 * own operator-bearing queries (`$in`, `$ne`, `$gt` in the filter helpers) unless each is wrapped
 * in `mongoose.trusted()`. That is a fleet-wide audit, not a fix. This guard is exact: it says
 * "this particular value came from a client and must be a plain string".
 *
 * Rejects an empty string too — `findOne({ token: '' })` is never a legitimate credential lookup,
 * and `undefined` would be stripped from the filter entirely by Mongoose, turning the query into
 * `findOne({})` and matching the first document in the collection.
 *
 * @param value - the raw value as it arrived from the transport
 * @returns whether it may be used as a filter value
 */
export function isQueryableString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}
