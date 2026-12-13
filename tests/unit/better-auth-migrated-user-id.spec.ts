/**
 * Unit Tests: a user migrated from Legacy Auth keeps ONE id — its `_id` — in every answer about its session.
 *
 * `CoreBetterAuthUserMapper.migrateAccountToIam()` used to write a random 21-character string into `iamId` and a stored
 * `id` of the users document, and `getSessionByToken()` / `getActiveSessionForUser()` preferred that stored `id` over
 * `_id`. Every session, account and tenant membership references `_id`, so a consumer that took the session user's id
 * (a project's own MCP consent, looking up the user's memberships) found nothing for every migrated account. The
 * framework's own paths were unaffected: the middleware and the token service look the user up by email and answer
 * `_id` (`createUserWithHasRole()`).
 *
 * @regression   12.17.1 — getSessionByToken().user.id was the random id the legacy→IAM migration stored, not the
 *   user's ObjectId, so a consumer's membership lookup found none ("No access to the chosen tenant").
 * @seen-failing Prefer the stored `id` over `_id` again in getSessionByToken() in
 *   src/core/modules/better-auth/core-better-auth.service.ts — registered as mutation
 *   `session-user-id-prefers-stored-id` in tests/regression-mutations.json; write a random `iamId` / `id` in
 *   migrateAccountToIam() in src/core/modules/better-auth/core-better-auth-user.mapper.ts — mutation
 *   `migration-writes-random-user-id`.
 */
import * as bcrypt from 'bcrypt';
import { ObjectId } from 'mongodb';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { CrudService } from '../../src/core/common/services/crud.service';
import { CoreUserModel } from '../../src/core/modules/user/core-user.model';
import { CoreBetterAuthUserMapper } from '../../src/core/modules/better-auth/core-better-auth-user.mapper';
import { CoreBetterAuthService } from '../../src/core/modules/better-auth/core-better-auth.service';
import { CoreUserService } from '../../src/core/modules/user/core-user.service';

const PASSWORD = 'Legacy-Password-1';
let legacyHash: string;

beforeAll(async () => {
  legacyHash = await bcrypt.hash(PASSWORD, 4);
});

/** A session service on a fake MongoDB whose session collection answers with one live session of `userDoc` */
function sessionService(userDoc: Record<string, unknown>) {
  const aggregate = vi.fn(() => ({
    toArray: async () => [
      {
        _id: new ObjectId(),
        expiresAt: new Date(Date.now() + 3_600_000),
        token: 'stored-session-token',
        userDoc,
        userId: userDoc._id ?? userDoc.id,
      },
    ],
  }));
  return new CoreBetterAuthService(
    {} as never,
    { db: { collection: () => ({ aggregate }) } } as never,
    { enabled: true } as never,
  );
}

describe('the session user of a migrated account is its _id', () => {
  const objectId = new ObjectId();
  const migrated = {
    _id: objectId,
    email: 'migrated@example.com',
    iamId: objectId.toHexString(),
    id: 'k4S5bht4vQ2LHJTKE4s8a',
    name: 'Migrated',
  };

  it('getSessionByToken() answers _id, not the stored random id', async () => {
    const result = await sessionService(migrated).getSessionByToken('stored-session-token');
    expect(result.user?.id).toBe(objectId.toHexString());
    expect(result.session?.userId).toBe(objectId.toHexString());
  });

  it('getActiveSessionForUser() answers _id too', async () => {
    const result = await sessionService(migrated).getActiveSessionForUser(objectId.toHexString());
    expect(result.user?.id).toBe(objectId.toHexString());
  });

  it('paired control: a row without _id (the SQL shape) keeps its id', async () => {
    const result = await sessionService({ email: 'sql@example.com', id: 'row-id' }).getSessionByToken(
      'stored-session-token',
    );
    expect(result.user?.id).toBe('row-id');
  });
});

describe('migrateAccountToIam() writes no second id', () => {
  it('sets iamId to the _id hex and writes no stored id', async () => {
    const userId = new ObjectId();
    const users = {
      findOne: vi.fn(async () => ({ _id: userId, email: 'legacy@example.com', password: legacyHash })),
      updateOne: vi.fn(async (_filter: unknown, _update: { $set: Record<string, unknown> }) => ({ modifiedCount: 1 })),
    };
    const accounts = {
      findOne: vi.fn(async () => null),
      insertOne: vi.fn(async () => ({ insertedId: new ObjectId() })),
    };
    const mapper = new CoreBetterAuthUserMapper({
      collection: (name: string) => (name === 'users' ? users : accounts),
    } as never);

    expect(await mapper.migrateAccountToIam('legacy@example.com', PASSWORD)).toBe(true);

    const set = users.updateOne.mock.calls[0][1].$set;
    expect(set.iamId).toBe(userId.toHexString());
    expect(set).not.toHaveProperty('id');
  });
});

/**
 * A user the migration linked before 12.17.1 still carries the random `iamId`, while its sessions now name `_id`, and
 * the Better-Auth user cache is keyed by the id a session names. Invalidating only under `iamId` missed the entry, so a
 * withdrawn role kept working until it expired (15 s on a deployed stage; the cache is off under a test runner, which
 * is why the cases switch it on).
 *
 * @regression   12.17.1 — role and verification changes cleared the user cache under the stored random `iamId` only,
 *   which no longer matches the session's id for an account migrated before 12.17.1.
 * @seen-failing Stop adding the row's id to the invalidated keys in invalidateIamUserCache() in
 *   src/core/modules/user/core-user.service.ts — registered as mutation `role-change-cache-misses-row-id` in
 *   tests/regression-mutations.json.
 */
describe('a role change clears the session cache of an account migrated before 12.17.1', () => {
  const objectId = new ObjectId();
  const rowId = objectId.toHexString();
  const staleIamId = 'k4S5bht4vQ2LHJTKE4s8a';
  const mappers: CoreBetterAuthUserMapper[] = [];

  afterEach(() => {
    mappers.splice(0).forEach((mapper) => mapper.onModuleDestroy());
    vi.restoreAllMocks();
  });

  /** A mapper with its cache on, holding an admin entry under each of `keys` */
  function mapperWithCachedAdmin(...keys: string[]): CoreBetterAuthUserMapper {
    const mapper = new CoreBetterAuthUserMapper();
    mappers.push(mapper);
    (mapper as any).userCacheTtlMs = 15_000;
    for (const key of keys) {
      (mapper as any).cacheUserData(key, { id: rowId, roles: ['admin'], verified: true });
    }
    return mapper;
  }

  function cached(mapper: CoreBetterAuthUserMapper, key: string): boolean {
    return (mapper as any).userCache.has(key);
  }

  /** The real CoreUserService methods on a neutral store holding the migrated user */
  function userService(mapper: CoreBetterAuthUserMapper) {
    const stored = { email: 'migrated@example.com', iamId: staleIamId, id: rowId, roles: ['admin'] };
    const service = Object.create(CoreUserService.prototype) as any;
    Object.defineProperty(service, 'usesNeutralStore', { value: true });
    Object.defineProperty(service, 'dataStore', {
      value: {
        findById: async () => ({ ...stored }),
        updateById: async (_id: string, patch: Record<string, unknown>) => ({ ...stored, ...patch }),
      },
    });
    service.process = async (fn: () => unknown) => fn();
    service.assertCredentialChangeAllowed = () => undefined;
    service.userServiceLogger = { debug: () => undefined, error: () => undefined, warn: () => undefined };
    service.options = { betterAuthUserMapper: mapper };
    return service;
  }

  it('setRoles() clears the entry the session cached under _id', async () => {
    const mapper = mapperWithCachedAdmin(rowId);

    await userService(mapper).setRoles(rowId, []);

    expect(cached(mapper, rowId), 'the session cache under _id still holds the admin role').toBe(false);
  });

  it('update() with roles clears the entry the session cached under _id', async () => {
    vi.spyOn(CrudService.prototype, 'update').mockResolvedValue({ id: rowId, roles: [] } as any);
    const mapper = mapperWithCachedAdmin(rowId);

    await userService(mapper).update(rowId, { roles: [] });

    expect(cached(mapper, rowId), 'the session cache under _id still holds the admin role').toBe(false);
  });

  it('paired control: the stored iamId is cleared too, and a user without iamId is left alone', async () => {
    const mapper = mapperWithCachedAdmin(rowId, staleIamId);
    await userService(mapper).setRoles(rowId, []);
    expect(cached(mapper, staleIamId)).toBe(false);

    const unlinked = mapperWithCachedAdmin(rowId);
    const service = userService(unlinked);
    service.dataStore.updateById = async () => ({ email: 'legacy@example.com', id: rowId, roles: [] });
    await service.setRoles(rowId, []);
    expect(cached(unlinked, rowId), 'a user never linked to IAM has no session cache to clear').toBe(true);
  });
});

/**
 * Documents migrated before 12.17.1 keep the random `id` next to `_id`, and `CorePersistenceModel.map()` took the id
 * from `id` first. Every `User.map(doc.toObject())` of such a user carried the random id, and a write stamped with it
 * failed ("createdBy: Cast to ObjectId failed").
 *
 * @regression   12.17.1 — map() preferred a stored `id` over the document's own `_id`, so a migrated user mapped from a
 *   raw document carried the random id the migration stored before 12.17.1.
 * @seen-failing Take the id from `getStringIds(input)` again in CorePersistenceModel.map() in
 *   src/core/common/models/core-persistence.model.ts — registered as mutation `map-prefers-stored-id` in
 *   tests/regression-mutations.json.
 */
describe('map() identifies a raw document by its _id', () => {
  class TestUser extends CoreUserModel {}
  const objectId = new ObjectId();

  it('a raw document with a stored random id maps to its _id', () => {
    const user = TestUser.map({ _id: objectId, email: 'migrated@example.com', id: 'k4S5bht4vQ2LHJTKE4s8a' });
    expect(user.id).toBe(objectId.toHexString());
  });

  it('paired control: a model instance and a row without _id keep their id', () => {
    const fromDocument = TestUser.map({ _id: objectId, email: 'plain@example.com' });
    expect(TestUser.map(fromDocument).id).toBe(objectId.toHexString());
    expect(TestUser.map({ email: 'sql@example.com', id: 'row-id' }).id).toBe('row-id');
  });
});
