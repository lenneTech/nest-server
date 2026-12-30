/**
 * A client filters and sorts only by fields it may read (`restrictToReadableFields()`, 12.25.0). The assembled path is
 * covered by `tests/filter-field-restrictions.e2e-spec.ts`; this spec covers the rules one by one.
 *
 * @regression   12.25.0 — filter and sort accepted every field name of the model, whatever `@Restricted()` said.
 * @seen-failing Mutations `filter-ignores-field-restriction`, `filter-ignores-nested-restriction`,
 *   `filter-limit-on-undeclared-path`, `sort-ignores-field-restriction`, `sort-accepts-operator`,
 *   `find-filter-copies-combined-client-filter`, `filter-whole-object-ignores-undecorated-restriction` and
 *   `filter-whole-object-ignores-class-restriction` in tests/regression-mutations.json.
 */
import { BadRequestException, ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { ObjectType } from '@nestjs/graphql';
import { describe, expect, it } from 'vitest';

import { FilterArgs } from '../../src/core/common/args/filter.args';
import { Restricted } from '../../src/core/common/decorators/restricted.decorator';
import { UnifiedField } from '../../src/core/common/decorators/unified-field.decorator';
import { ComparisonOperatorEnum } from '../../src/core/common/enums/comparison-operator.enum';
import { LogicalOperatorEnum } from '../../src/core/common/enums/logical-operator.enum';
import { RoleEnum } from '../../src/core/common/enums/role.enum';
import { restrictToReadableFields } from '../../src/core/common/helpers/filter-access.helper';
import {
  convertFilterArgsToQuery,
  filterMerge,
  findFilter,
  generateFilterQuery,
} from '../../src/core/common/helpers/filter.helper';

@ObjectType()
class Contract {
  @UnifiedField({ isOptional: true, roles: RoleEnum.S_EVERYONE })
  city?: string = undefined;

  @UnifiedField({ isOptional: true, roles: RoleEnum.ADMIN })
  salary?: number = undefined;
}

@ObjectType()
class Person {
  @UnifiedField({ isOptional: true, roles: RoleEnum.S_EVERYONE })
  name?: string = undefined;

  @UnifiedField({ isOptional: true, roles: RoleEnum.S_USER })
  phone?: string = undefined;

  @UnifiedField({ isOptional: true, roles: RoleEnum.S_NO_ONE })
  locked?: string = undefined;

  @UnifiedField({ isOptional: true, roles: RoleEnum.S_EVERYONE, type: () => Contract })
  contract?: Contract = undefined;
}

@ObjectType()
class Note {
  @UnifiedField({ isOptional: true, roles: RoleEnum.ADMIN })
  internal?: string = undefined;

  @UnifiedField({ isOptional: true, roles: [RoleEnum.ADMIN, RoleEnum.S_CREATOR] })
  draft?: string = undefined;

  @UnifiedField({ isOptional: true, roles: [RoleEnum.S_SELF] })
  own?: string = undefined;

  @Restricted({ memberOf: 'members' })
  forMembers?: string = undefined;

  title?: string = undefined;
}

const USER_ID = '507f1f77bcf86cd799439011';
const user = { hasRole: (roles: string[]) => roles.includes('member'), id: USER_ID, roles: ['member'] };
const admin = { hasRole: (roles: string[]) => roles.includes('admin'), id: USER_ID, roles: ['admin'] };

const single = (field: string, value: unknown = 'x', operator = ComparisonOperatorEnum.EQ) =>
  ({ singleFilter: { field, operator, value } }) as any;
const run = (args: Record<string, unknown>, modelClass: any = Note, currentUser: any = user, extra = {}) => {
  const [filterQuery, queryOptions] = convertFilterArgsToQuery(args as Partial<FilterArgs>);
  return restrictToReadableFields(
    { filterQuery, queryOptions },
    {
      modelClass,
      secretKeys: new Set(['password', 'password_reset_token']),
      stringIds: true,
      user: currentUser,
      ...extra,
    },
  );
};
const filterBy = (field: string, modelClass: any = Note, currentUser: any = user) =>
  run({ filter: single(field) }, modelClass, currentUser).filterQuery;

describe('restrictToReadableFields', () => {
  it('lets readable and undeclared fields through unchanged', () => {
    expect(filterBy('title')).toEqual({ title: 'x' });
    expect(filterBy('id')).toBeDefined();
    expect(filterBy('internal', Note, admin)).toEqual({ internal: 'x' });
  });

  it('answers 403 to a signed-in user and 401 to an anonymous one', () => {
    expect(() => filterBy('internal')).toThrow(ForbiddenException);
    expect(() => filterBy('internal', Note, null)).toThrow(UnauthorizedException);
    expect(() => filterBy('locked', Person, admin)).toThrow(ForbiddenException);
  });

  it('checks every field of a combined filter', () => {
    const combined = (logicalOperator: LogicalOperatorEnum) =>
      run({ filter: { combinedFilter: { filters: [single('title'), single('internal')], logicalOperator } } });
    for (const operator of [LogicalOperatorEnum.AND, LogicalOperatorEnum.OR, LogicalOperatorEnum.NOR]) {
      expect(() => combined(operator)).toThrow(ForbiddenException);
    }
  });

  it('checks declared nested fields, through list positions as well', () => {
    expect(filterBy('contract.city', Person)).toBeDefined();
    expect(() => filterBy('contract.salary', Person)).toThrow(ForbiddenException);
    expect(() => filterBy('contract.0.salary', Person)).toThrow(ForbiddenException);
  });

  it('refuses to order by an object holding a field the user may not read, unless it is a reference', () => {
    const sort = [{ field: 'contract', order: 'ASC' }];
    expect(() => run({ sort }, Person)).toThrow(ForbiddenException);
    expect(run({ sort }, Person, admin).queryOptions?.sort).toEqual({ contract: 1 });
    expect(run({ sort }, Person, user, { isReference: () => true }).queryOptions?.sort).toEqual({ contract: 1 });
  });

  it('refuses secret fields for everybody, also by their column name and nested', () => {
    for (const field of ['password', 'password_reset_token', 'account.password']) {
      expect(() => filterBy(field, Note, admin), field).toThrow(ForbiddenException);
    }
  });

  it('limits a field readable by its owner to the records that are the user’s', () => {
    expect(filterBy('draft')).toEqual({ $and: [{ draft: 'x' }, { createdBy: { $in: [USER_ID] } }] });
    expect(filterBy('own')).toEqual({ $and: [{ own: 'x' }, { id: { $in: [USER_ID] } }] });
    expect(filterBy('forMembers')).toEqual({ $and: [{ forMembers: 'x' }, { members: { $in: [USER_ID] } }] });
    expect(filterBy('draft', Note, admin)).toEqual({ draft: 'x' });
  });

  it('refuses a field readable by its owner when the model stores no owner', () => {
    const undeclared = { isDeclared: (path: string) => path !== 'createdBy' };
    expect(() => run({ filter: single('draft') }, Note, user, undeclared)).toThrow(ForbiddenException);
    expect(run({ filter: single('forMembers') }, Note, user, undeclared).filterQuery).toBeDefined();
  });

  it('limits the whole query when the sort field is readable by its owner only', () => {
    const query = run({ filter: single('title'), sort: [{ field: 'draft', order: 'DESC' }] });
    expect(query.filterQuery).toEqual({ $and: [{ title: 'x' }, { createdBy: { $in: [USER_ID] } }] });
  });

  it('refuses to sort by a field the user may not read', () => {
    expect(() => run({ sort: [{ field: 'internal', order: 'ASC' }] })).toThrow(ForbiddenException);
  });

  it('checks a merged query, and leaves the server’s own conditions alone', () => {
    const options = { modelClass: Note, secretKeys: new Set<string>(), user };
    expect(() =>
      restrictToReadableFields(filterMerge({ filter: single('internal') } as any, { title: 'a' }), options),
    ).toThrow(ForbiddenException);
    const own = filterMerge({ filter: single('title') } as any, { internal: 'server' });
    expect(restrictToReadableFields(own, options)).toBe(own);
  });

  it('checks a combined filter and one with ids alone, not only a single condition', () => {
    const options = { modelClass: Note, secretKeys: new Set<string>(), user };
    for (const logicalOperator of [LogicalOperatorEnum.AND, LogicalOperatorEnum.OR, LogicalOperatorEnum.NOR]) {
      const filter = { combinedFilter: { filters: [single('title'), single('internal')], logicalOperator } };
      expect(() => restrictToReadableFields(filterMerge({ filter } as any, {}), options)).toThrow(ForbiddenException);
      expect(() => run({ filter })).toThrow(ForbiddenException);
    }
    const byId = generateFilterQuery(
      { singleFilter: { field: 'internal', operator: ComparisonOperatorEnum.EQ, value: USER_ID } } as any,
      { automaticObjectIdFiltering: true },
    );
    expect(byId.$or).toHaveLength(2);
    expect(() => restrictToReadableFields({ filterQuery: findFilter({ conditions: [byId] }) }, options)).toThrow(
      ForbiddenException,
    );
  });

  it('refuses to compare a nested object as a whole while a field of it is hidden without @UnifiedField', () => {
    class Hidden {
      @Restricted(RoleEnum.ADMIN)
      pin?: string = undefined;
    }
    class HiddenChild extends Hidden {}
    @Restricted(RoleEnum.ADMIN)
    class Closed {}
    @ObjectType()
    class Owner {
      @UnifiedField({ isOptional: true, roles: RoleEnum.S_EVERYONE, type: () => HiddenChild })
      hidden?: HiddenChild = undefined;

      @UnifiedField({ isOptional: true, roles: RoleEnum.S_EVERYONE, type: () => Closed })
      closed?: Closed = undefined;
    }
    for (const field of ['hidden', 'closed']) {
      const query = convertFilterArgsToQuery({ sort: [{ field, order: 'ASC' }] } as any);
      const check = (who: any) => () =>
        restrictToReadableFields(
          { filterQuery: query[0], queryOptions: query[1] },
          { modelClass: Owner, secretKeys: new Set(), user: who },
        );
      expect(check(user), field).toThrow(ForbiddenException);
      expect(check(admin), field).not.toThrow();
    }
  });

  it('gives the same result when it runs twice', () => {
    const options = { modelClass: Note, secretKeys: new Set<string>(), stringIds: true, user };
    const once = run({ filter: single('draft') });
    expect(restrictToReadableFields(once, options)).toEqual(once);
  });
});

describe('generateFindOptions', () => {
  it('refuses an operator as sort field', () => {
    for (const field of ['$natural', 'contract.$where']) {
      expect(() => convertFilterArgsToQuery({ sort: [{ field, order: 'ASC' }] } as any), field).toThrow(
        BadRequestException,
      );
    }
  });
});
