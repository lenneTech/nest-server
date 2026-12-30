import { BadRequestException } from '@nestjs/common';
import type { QueryFilter } from 'mongoose';
import type { QueryOptions } from 'mongoose';

import { FilterArgs } from '../args/filter.args.js';
import { ComparisonOperatorEnum } from '../enums/comparison-operator.enum.js';
import { LogicalOperatorEnum } from '../enums/logical-operator.enum.js';
import { SortOrderEnum } from '../enums/sort-order.emum.js';
import { FilterInput } from '../inputs/filter.input.js';
import { SortInput } from '../inputs/sort.input.js';
import { ConfigService } from '../services/config.service.js';
import { checkStringIds, getObjectIds } from './db.helper.js';
import { containsClientPart, markClientPart } from './filter-access.helper.js';
import { assignPlain, clone } from './input.helper.js';

/** Longest pattern the REGEX filter operator accepts */
const MAX_FILTER_PATTERN_LENGTH = 500;

/**
 * Refuse MongoDB operators in a filter: `field` and `value` come from the request, and an operator in either of them
 * would turn a comparison into another query (`$where`, `$regex` without the limits below, `$ne`).
 */
function assertNoOperators(field: unknown, value: unknown): void {
  assertNoOperatorInField(field, 'Filter');
  if (containsOperator(value)) {
    throw new BadRequestException('Filter: the value must not contain an operator');
  }
}

/** Refuse a field path with a part starting with `$` */
function assertNoOperatorInField(field: unknown, context: 'Filter' | 'Sort'): void {
  if (
    String(field ?? '')
      .split('.')
      .some((part) => part.startsWith('$'))
  ) {
    throw new BadRequestException(`${context}: the field must not contain an operator`);
  }
}

/** Whether a plain object anywhere in the value has a key starting with `$`; class instances such as ObjectId do not count */
function containsOperator(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.some(containsOperator);
  }
  if (value === null || typeof value !== 'object') {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== null && prototype !== Object.prototype) {
    return false;
  }
  return Object.entries(value).some(([key, entry]) => key.startsWith('$') || containsOperator(entry));
}

/**
 * Compile the pattern of a REGEX filter. The pattern comes from the request, so its length is limited, and an invalid
 * one is a client error rather than an internal one.
 */
function compileFilterPattern(value: unknown): RegExp {
  const pattern = value instanceof RegExp ? value.source : String(value);
  if (pattern.length > MAX_FILTER_PATTERN_LENGTH) {
    throw new BadRequestException(`REGEX filter: the pattern exceeds ${MAX_FILTER_PATTERN_LENGTH} characters`);
  }
  try {
    return new RegExp(value as RegExp | string);
  } catch {
    throw new BadRequestException('REGEX filter: the pattern is not a valid regular expression');
  }
}

/**
 * Helper for filter handling
 * @deprecated use functions directly
 */
export class Filter {
  /**
   * Convert filter arguments to a query array
   * @param filterArgs
   */
  public static convertFilterArgsToQuery<T = Record<string, any>>(filterArgs: Partial<FilterArgs>): [T, QueryOptions] {
    return convertFilterArgsToQuery<T>(filterArgs);
  }

  /**
   * Generate filter query
   */
  public static generateFilterQuery<T = any>(filter?: Partial<FilterInput>): any | QueryFilter<T> {
    return generateFilterQuery(filter);
  }

  /**
   * Generate find options
   */
  public static generateFindOptions(filterArgs: Partial<FilterArgs>): QueryOptions {
    return generateFindOptions(filterArgs);
  }
}

/**
 * Convert filter arguments to a query array
 */
export function convertFilterArgsToQuery<T = Record<string, any>>(filterArgs: Partial<FilterArgs>): [T, QueryOptions] {
  return [generateFilterQuery(filterArgs?.filter) as T, generateFindOptions(filterArgs)];
}

/**
 * Merge FilterArgs and FilterQueries
 */
export function filterMerge<T = Record<string, any>>(
  filterArgs: Partial<FilterArgs>,
  filterQuery: Partial<T>,
  options?: {
    operator?: '$and' | '$nor' | '$or';
    queryOptions?: Partial<QueryOptions>;
    samples?: number;
  },
): { filterQuery: T; queryOptions?: QueryOptions; samples?: number } {
  const config = {
    operator: '$and',
    ...options,
  };
  const converted = convertFilterArgsToQuery(filterArgs);
  return {
    filterQuery: (converted[0] ? { [config.operator]: [converted[0], filterQuery || {}] } : filterQuery) as T,
    queryOptions: converted[1] || config.queryOptions ? { ...converted[1], ...config.queryOptions } : undefined,
    samples: config.samples,
  };
}

/**
 * Helper function to create $and, $or or $nor filter
 */
export function findFilter(options?: {
  conditions?: Record<string, any>[];
  filterOptions?: QueryFilter<any>;
  id?: any;
  ids?: any[];
  type?: '$and' | '$nor' | '$or';
}): QueryFilter<any> {
  const config = {
    type: '$and',
    ...options,
  };

  // Init filter Option
  let filterOptions: QueryFilter<any> = config?.filterOptions;

  // Check where condition
  if (!filterOptions) {
    filterOptions = {};
    filterOptions[config.type] = [];
  }

  // Convert where condition to array
  if (!Array.isArray(filterOptions?.[config.type])) {
    filterOptions = {};
    filterOptions[config.type] = [config?.filterOptions];
  }

  // ObjectId
  if (config?.id) {
    filterOptions[config.type].push({ _id: getObjectIds(config.id) });
  }

  // ObjectIds
  if (config?.ids) {
    if (!Array.isArray(config.ids)) {
      config.ids = [config.ids];
    }
    filterOptions[config.type].push({ _id: { $in: getObjectIds(config.ids) } });
  }

  // Integrate conditions
  if (config?.conditions) {
    filterOptions[config.type] = [...filterOptions[config.type], ...config.conditions];
  }

  // Filter falsy values
  filterOptions[config.type] = filterOptions[config.type].filter((value) => value);

  // Optimizations
  if (!filterOptions[config.type].length) {
    // If there are no conditions, return an empty object
    filterOptions = {};
  } else if (filterOptions[config.type].length === 1 && !containsClientPart(filterOptions[config.type][0])) {
    // if there is only one condition, integrate it directly into the filter options. One that holds a condition of the
    // client's stays an object of its own: CrudService recognizes the client's by identity, and assignPlain() copies
    const additionalProperties = filterOptions[config.type][0];
    delete filterOptions[config.type];
    assignPlain(filterOptions, additionalProperties);
  }

  // Return filter config
  return filterOptions;
}

/**
 * Generate filter query
 */
export function generateFilterQuery<T = any>(
  filter?: Partial<FilterInput>,
  options?: { automaticObjectIdFiltering?: boolean },
): any | QueryFilter<T> {
  // Check filter
  if (!filter) {
    return undefined;
  }

  // Configuration
  const config = {
    automaticObjectIdFiltering: ConfigService.get('automaticObjectIdFiltering'),
    ...options,
  };

  // Init result
  const result: any = {};

  // Process combined filters
  if (filter.combinedFilter) {
    switch (filter.combinedFilter.logicalOperator) {
      case LogicalOperatorEnum.AND:
        return {
          $and: filter.combinedFilter.filters.map((item: FilterInput) => generateFilterQuery(item, options)),
        };
      case LogicalOperatorEnum.NOR:
        return {
          $nor: filter.combinedFilter.filters.map((item: FilterInput) => generateFilterQuery(item, options)),
        };
      case LogicalOperatorEnum.OR:
        return {
          $or: filter.combinedFilter.filters.map((item: FilterInput) => generateFilterQuery(item, options)),
        };
    }
  }

  // Process single filter
  if (filter.singleFilter) {
    // Init variables
    const { convertToObjectId, isReference, not, options: filterOptions } = filter.singleFilter;
    let field = filter.singleFilter.field;
    let value = filter.singleFilter.value;

    assertNoOperators(field, value);

    // Convert value to object ID(s), but don't change the name or the filter itself
    if (convertToObjectId || isReference) {
      value = getObjectIds(value);

      // Check if value is a string ID and automatic ObjectID filtering is activated
    } else if (config.automaticObjectIdFiltering && checkStringIds(value)) {
      if (field === 'id') {
        // Replace field name id with _id and convert value to ObjectId
        field = '_id';
        value = getObjectIds(value);
      } else {
        // For every other fields set both the string filter and the ObjectID filtering in an OR construction
        const alternativeQuery = clone(filter.singleFilter, { circles: false });
        alternativeQuery.value = getObjectIds(value);
        const conf = Object.assign({}, config, { automaticObjectIdFiltering: false });
        return {
          $or: [generateFilterQuery(filter, conf), generateFilterQuery({ singleFilter: alternativeQuery }, conf)],
        };
      }
    }

    // Convert filter
    switch (filter.singleFilter.operator) {
      case ComparisonOperatorEnum.EQ:
        result[field] = not ? { $ne: value } : value;
        break;
      case ComparisonOperatorEnum.GT:
        result[field] = not ? { $not: { $gt: value } } : { $gt: value };
        break;
      case ComparisonOperatorEnum.GTE:
        result[field] = not ? { $not: { $gte: value } } : { $gte: value };
        break;
      case ComparisonOperatorEnum.IN:
        result[field] = not ? { $nin: value } : { $in: value };
        break;
      case ComparisonOperatorEnum.LT:
        result[field] = not ? { $not: { $lt: value } } : { $lt: value };
        break;
      case ComparisonOperatorEnum.LTE:
        result[field] = not ? { $not: { $lte: value } } : { $lte: value };
        break;
      case ComparisonOperatorEnum.NE:
        result[field] = not ? value : { $ne: value };
        break;
      case ComparisonOperatorEnum.NIN:
        result[field] = not ? { $in: value } : { $nin: value };
        break;
      case ComparisonOperatorEnum.REGEX:
        result[field] = not
          ? {
              $not: {
                $options: filterOptions || '',
                $regex: compileFilterPattern(value),
              },
            }
          : { $options: filterOptions || '', $regex: compileFilterPattern(value) };
        break;
    }
  }

  // The field was chosen by the client: CrudService checks that the user may read it
  return markClientPart(result);
}

/**
 * Generate find options
 */
export function generateFindOptions(filterArgs: Partial<FilterArgs>, options?: { maxLimit?: number }): QueryOptions {
  // Check filterArgs
  if (!filterArgs) {
    return {};
  }

  // Config
  const config = {
    maxLimit: ConfigService.get('filter.maxLimit'),
    ...options,
  };

  // Get values
  const { limit, offset, skip, sort, take } = filterArgs;

  // Init options
  const queryOptions: QueryOptions = {
    limit: limit || take,
  };

  if (skip > 0 || offset > 0) {
    queryOptions.skip = skip || offset;
  }

  // Check limit
  if (config.maxLimit && (!queryOptions.limit || queryOptions.limit > config.maxLimit)) {
    queryOptions.limit = config.maxLimit;
  }

  // Prepare order
  if (sort) {
    queryOptions.sort = markClientPart({});
    sort.forEach((item: SortInput) => {
      assertNoOperatorInField(item.field, 'Sort');
      queryOptions.sort[item.field] = item.order === SortOrderEnum.DESC ? -1 : 1;
    });
  }

  return queryOptions;
}
