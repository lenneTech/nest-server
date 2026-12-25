import { describe, expect, it } from 'vitest';

import {
  checkRestricted,
  CombinedFilterInput,
  FilterArgs,
  FilterInput,
  MapAndValidatePipe,
  nestedTypeRegistry,
  RoleEnum,
  UnifiedField,
} from '../../src/index.js';

/** The other end of an import cycle: undefined while the class below is defined, set afterwards */
const cycle: { Inner?: any } = {};

class ForwardOuter {
  @UnifiedField({ isOptional: true, type: () => ForwardInner })
  inner?: any = undefined;

  @UnifiedField({ isArray: true, isOptional: true, type: () => [ForwardInner] })
  list?: any = undefined;
}

class CycleOuter {
  @UnifiedField({ isOptional: true, type: () => cycle.Inner })
  inner?: any = undefined;
}

class ForwardInner {
  @UnifiedField({ isOptional: true, roles: RoleEnum.S_EVERYONE, type: () => String })
  open?: string = undefined;

  @UnifiedField({ isOptional: true, roles: RoleEnum.ADMIN, type: () => String })
  secret?: string = undefined;
}
cycle.Inner = ForwardInner;

const user = { hasRole: () => false, id: '1', roles: [] } as any;
const value = () => ({ open: 'open', secret: 'secret' });

/**
 * @regression   12.22.2 — `@UnifiedField({ type: () => X })` with X declared further down the file or on an import
 *   cycle recorded the arrow function (or undefined) as the nested type: `@Restricted` on X's fields was not enforced,
 *   and a GraphQL query with `combinedFilter` answered 500.
 * @seen-failing Record the type as it is at decoration time — registered as mutation
 *   `unified-field-forward-type-recorded-early` in tests/regression-mutations.json.
 */
describe('a nested type that does not exist yet when its owner is defined', () => {
  it('is registered as the class', () => {
    expect(nestedTypeRegistry.get('CombinedFilterInput.filters')).toBe(FilterInput);
    expect(nestedTypeRegistry.get('ForwardOuter.list')).toBe(ForwardInner);
    expect(nestedTypeRegistry.get('CycleOuter.inner')).toBe(ForwardInner);
  });

  it.each([
    ['declared further down', ForwardOuter],
    ['on an import cycle', CycleOuter],
  ])('keeps the restrictions of its fields: %s', (_name, Outer) => {
    const data: any = Object.assign(new Outer(), { inner: value() });
    expect(checkRestricted(data, user, { throwError: false }).inner).toEqual({ open: 'open' });
  });

  it('keeps the restrictions of every array item', () => {
    const data: any = Object.assign(new ForwardOuter(), { list: [value(), value()] });
    expect(checkRestricted(data, user, { throwError: false }).list).toEqual([{ open: 'open' }, { open: 'open' }]);
  });

  it('keeps them for an array declared by its type alone, without isArray', () => {
    class ArrayByType {
      items?: any = [value()];
    }
    UnifiedField({ isOptional: true, type: () => [ForwardInner] })(ArrayByType.prototype, 'items');
    expect(checkRestricted(new ArrayByType(), user, { throwError: false }).items).toEqual([{ open: 'open' }]);
  });

  it('maps, strips and validates nested filters', async () => {
    const pipe = new MapAndValidatePipe();
    const args = (field: unknown) => ({
      filter: {
        combinedFilter: {
          filters: [{ singleFilter: { field, operator: 'EQ', value: 1 }, unknown: 1 }],
          logicalOperator: 'AND',
        },
      },
    });
    const result = await pipe.transform(args('name'), { metatype: FilterArgs, type: 'body' });
    expect(result.filter.combinedFilter).toBeInstanceOf(CombinedFilterInput);
    expect(result.filter.combinedFilter.filters[0]).toBeInstanceOf(FilterInput);
    expect(result.filter.combinedFilter.filters[0]).not.toHaveProperty('unknown');

    await expect(pipe.transform(args(5), { metatype: FilterArgs, type: 'body' })).rejects.toThrow('field (isString)');
  });
});
