import { BadRequestException } from '@nestjs/common';
import { Types } from 'mongoose';
import { beforeAll, describe, expect, it } from 'vitest';

import { ComparisonOperatorEnum } from '../../src/core/common/enums/comparison-operator.enum';
import { LogicalOperatorEnum } from '../../src/core/common/enums/logical-operator.enum';
import { generateFilterQuery } from '../../src/core/common/helpers/filter.helper';
import { ConfigService } from '../../src/core/common/services/config.service';

const query = (value: unknown, not = false) =>
  generateFilterQuery({ singleFilter: { field: 'name', not, operator: ComparisonOperatorEnum.REGEX, value } } as any);

describe('REGEX filter pattern', () => {
  beforeAll(() => {
    new ConfigService({} as any, { warn: false });
  });

  it('keeps a valid pattern as it is', () => {
    expect(query('^a.*b$')).toEqual({ name: { $options: '', $regex: /^a.*b$/ } });
    expect(query('^a', true)).toEqual({ name: { $not: { $options: '', $regex: /^a/ } } });
    expect(query('a'.repeat(500)).name.$regex.source).toHaveLength(500);
  });

  /**
   * @regression   11.51.0 — an invalid pattern answered with an internal server error, and its length was unlimited.
   * @seen-failing Raise MAX_FILTER_PATTERN_LENGTH in src/core/common/helpers/filter.helper.ts — registered as mutation
   *   `filter-regex-length-unlimited` in tests/regression-mutations.json.
   */
  it('answers an invalid or an overlong pattern with 400', () => {
    for (const not of [false, true]) {
      expect(() => query('(', not)).toThrow(BadRequestException);
      expect(() => query('a'.repeat(501), not)).toThrow(BadRequestException);
    }
  });

  /**
   * @regression   11.51.0 — `field` and `value` of a filter could carry a MongoDB operator, which also went around the
   *   limits of the REGEX operator.
   * @seen-failing Remove the call of assertNoOperators() in src/core/common/helpers/filter.helper.ts — registered as
   *   mutation `filter-accepts-operators` in tests/regression-mutations.json.
   */
  it('refuses operators in the field and in the value', () => {
    const filter = (field: string, value: unknown, convertToObjectId = false) =>
      generateFilterQuery({
        singleFilter: { convertToObjectId, field, operator: ComparisonOperatorEnum.EQ, value },
      } as any);

    // An array becomes its text when it is used as a key, so it must not get past the check either
    for (const field of ['$where', '$or', 'name.$elemMatch', ['$where'] as unknown as string]) {
      expect(() => filter(field, 'x'), String(field)).toThrow(BadRequestException);
    }
    for (const value of [{ $regex: 'a' }, [{ $ne: null }], { nested: { $gt: '' } }]) {
      expect(() => filter('name', value), JSON.stringify(value)).toThrow(BadRequestException);
      expect(() => filter('name', value, true), JSON.stringify(value)).toThrow(BadRequestException);
    }
    expect(() =>
      generateFilterQuery({
        combinedFilter: {
          filters: [{ singleFilter: { field: '$where', operator: ComparisonOperatorEnum.EQ, value: 'x' } }],
          logicalOperator: LogicalOperatorEnum.OR,
        },
      } as any),
    ).toThrow(BadRequestException);
  });

  it('keeps ordinary values, `$` in a text and class instances', () => {
    const date = new Date();
    const id = new Types.ObjectId();
    const filter = (value: unknown) =>
      generateFilterQuery({
        singleFilter: { field: 'address.price', operator: ComparisonOperatorEnum.EQ, value },
      } as any);

    for (const value of ['$5', 0, false, null, date, id, { city: 'Köln' }, ['a', 'b']]) {
      expect(filter(value)).toEqual({ 'address.price': value });
    }
  });
});
