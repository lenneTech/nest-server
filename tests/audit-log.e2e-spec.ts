/**
 * The audit log (`auditLog`, DEV-4432) on the assembled stack, on MongoDB (`e2e` project) and PostgreSQL (`postgres`
 * project): creating, changing and deleting a user through the reference `/users` routes writes one entry each — who,
 * when, which action, which fields by NAME, never a value — readable by an administrator only; old entries are
 * removed; entries of another system can be imported. Without the configuration there is no route and no listener.
 *
 * ISOLATION: each describe boots its own application on its own database (MongoDB, and PostgreSQL in the `postgres`
 * project), because the administrator is created through the system setup, which needs an empty user base.
 */
import { Injectable, Module } from '@nestjs/common';
import { InjectModel, Schema, SchemaFactory } from '@nestjs/mongoose';
import { ScheduleModule } from '@nestjs/schedule';
import { Test, TestingModule } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { PubSub } from 'graphql-subscriptions';
import type { Model } from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  Audited,
  CoreBetterAuthModule,
  CoreModule,
  CorePersistenceModel,
  CorePersistenceModule,
  CrudService,
  HttpExceptionLogFilter,
  RoleEnum,
  TestHelper,
  UnifiedField,
} from '../src';
import envConfig from '../src/config.env';
import type { IServerOptions } from '../src/core/common/interfaces/server-options.interface';
import { getAuditLogListener } from '../src/core/common/persistence/audit-log.registry';
import { getStoreToken } from '../src/core/common/persistence/persistence.tokens';
import { Any } from '../src/core/common/scalars/any.scalar';
import { DateScalar } from '../src/core/common/scalars/date.scalar';
import { JSON as JSONScalar } from '../src/core/common/scalars/json.scalar';
import { ConfigService } from '../src/core/common/services/config.service';
import { AUDIT_LOG_MODEL } from '../src/core/modules/audit-log/core-audit-log.constants';
import { CoreAuditLogService } from '../src/core/modules/audit-log/core-audit-log.service';
import { CoreAuthService } from '../src/core/modules/auth/services/core-auth.service';
import { CronJobs } from '../src/server/common/services/cron-jobs.service';
import { AuthController } from '../src/server/modules/auth/auth.controller';
import { AuthModule } from '../src/server/modules/auth/auth.module';
import { BetterAuthModule } from '../src/server/modules/better-auth/better-auth.module';
import { FileModule } from '../src/server/modules/file/file.module';
import { deriveTestDbUri } from './db-lifecycle.reporter';
import { signUpAndSignIn } from './helpers/api-token-e2e.helpers';
import { type IamTestDb, openIamTestDb } from './helpers/iam-test-db';
import { onOwnPostgresDatabase, ownPostgresDatabase, type PostgresTestDatabase } from './helpers/postgres-test-db';

const PASSWORD = 'TestPassword123!';

/**
 * A project model logged through `@Audited()` alone — not named in `auditLog.models` — written through a plain
 * `CrudService`, the shape of every project service (only the Mongoose model injected): its `create()` is the one of
 * `CrudService`, unlike the user model's.
 */
@Audited()
@Schema({ collection: 'auditedFacilities', timestamps: true })
class AuditedFacility extends CorePersistenceModel {
  @UnifiedField({ isOptional: true, mongoose: { type: String }, roles: RoleEnum.S_EVERYONE })
  city?: string = undefined;

  @UnifiedField({ isOptional: true, mongoose: { type: String }, roles: RoleEnum.S_EVERYONE })
  name?: string = undefined;
}

@Injectable()
class AuditedFacilityService extends CrudService<AuditedFacility> {
  constructor(@InjectModel('AuditedFacility') readonly model: Model<any>) {
    super({ mainDbModel: model, mainModelConstructor: AuditedFacility });
  }
}

interface IAuditApp {
  app: any;
  /** The administrator's id */
  adminId: string;
  close(): Promise<void>;
  iamDb: IamTestDb;
  testHelper: TestHelper;
  /** A session token of an administrator */
  token: string;
}

async function bootAuditApp(suffix: string, extra: Partial<IServerOptions>): Promise<IAuditApp> {
  CoreBetterAuthModule.reset();
  const sql: PostgresTestDatabase | undefined = await ownPostgresDatabase(`audit-${suffix}`);
  const config = onOwnPostgresDatabase(
    {
      ...envConfig,
      hub: false,
      mongoose: { ...envConfig.mongoose, uri: deriveTestDbUri(`audit-${suffix}`) },
      ...extra,
    },
    sql,
  ) as IServerOptions;
  ConfigService.setConfig(config as any, { reInit: true });

  @Module({
    controllers: [AuthController],
    exports: [CoreModule, AuthModule, BetterAuthModule, FileModule],
    imports: [
      CoreModule.forRoot(CoreAuthService, AuthModule.forRoot(config.jwt), config),
      ScheduleModule.forRoot(),
      AuthModule.forRoot(config.jwt),
      BetterAuthModule.forRoot({}),
      CorePersistenceModule.forFeature([
        { model: AuditedFacility, name: 'AuditedFacility', schema: SchemaFactory.createForClass(AuditedFacility) },
      ]),
      FileModule,
    ],
    providers: [
      Any,
      AuditedFacilityService,
      CronJobs,
      DateScalar,
      JSONScalar,
      { provide: 'PUB_SUB', useValue: new PubSub() },
    ],
  })
  class AuditTestModule {}

  const fixture: TestingModule = await Test.createTestingModule({ imports: [AuditTestModule] }).compile();
  const app = fixture.createNestApplication<NestExpressApplication>();
  app.useGlobalFilters(new HttpExceptionLogFilter());
  app.setBaseViewsDir(config.templates.path);
  app.setViewEngine(config.templates.engine);
  await app.init();

  const testHelper = new TestHelper(app);
  const iamDb: IamTestDb = await openIamTestDb(config.mongoose.uri, { ownerUrl: sql?.ownerUrl });
  const email = `audit-admin-${suffix}-${Date.now()}@test.com`;
  await testHelper.rest('/system-setup/init', {
    method: 'POST',
    payload: { email, password: PASSWORD },
    statusCode: 201,
  });
  const signIn: any = await testHelper.rest('/iam/sign-in/email', {
    method: 'POST',
    payload: { email, password: PASSWORD },
    statusCode: 200,
  });
  const token = signIn.token || signIn.session?.token;
  expect(typeof token, 'precondition: the sign-in returns a token').toBe('string');

  return {
    adminId: signIn.user?.id,
    app,
    async close() {
      await app.close();
      try {
        await iamDb.mongo.dropDatabase();
      } catch {
        // Ignore cleanup errors
      }
      await iamDb.close();
      await sql?.drop();
      CoreBetterAuthModule.reset();
    },
    iamDb,
    testHelper,
    token,
  };
}

describe('audit log, configured for the user model', () => {
  let setup: IAuditApp;
  let userId: string;
  const userEmail = `audited-${Date.now()}@test.com`;

  beforeAll(async () => {
    setup = await bootAuditApp('on', { auditLog: { models: ['User'] } });
    const created: any = await setup.testHelper.rest('/users', {
      method: 'POST',
      payload: { email: userEmail, firstName: 'Original', password: 'Secret-Password-1' },
      statusCode: 201,
      token: setup.token,
    });
    userId = created.id;
    await setup.testHelper.rest(`/users/${userId}`, {
      method: 'PATCH',
      payload: { firstName: 'Changed' },
      statusCode: 200,
      token: setup.token,
    });
    // The same value again changes nothing — and logs nothing
    await setup.testHelper.rest(`/users/${userId}`, {
      method: 'PATCH',
      payload: { firstName: 'Changed' },
      statusCode: 200,
      token: setup.token,
    });
    await setup.testHelper.rest(`/users/${userId}`, { method: 'DELETE', statusCode: 200, token: setup.token });
  });

  afterAll(async () => {
    await setup?.close();
  });

  /**
   * @regression   DEV-4432 — every write of a logged model through CrudService must leave one entry with the user, the
   *   action and the changed field names; a write that is not reported leaves no trace.
   * @seen-failing Let CrudService.reportAudit() skip the action `delete` in src/core/common/services/crud.service.ts —
   *   registered as mutation `audit-log-delete-unreported` in tests/regression-mutations.json.
   */
  it('logs create, update and delete with the user and the field names', async () => {
    const result: any = await setup.testHelper.rest(`/audit-log?model=User&recordId=${userId}`, { token: setup.token });
    expect(result.total).toBe(3);
    expect(result.items.map((entry: any) => entry.action)).toEqual(['delete', 'update', 'create']);
    const [deleted, updated, created] = result.items;
    expect(created.fields).toEqual(expect.arrayContaining(['email', 'firstName', 'password']));
    expect(updated.fields).toEqual(['firstName']);
    expect(deleted.fields).toEqual([]);
    for (const entry of result.items) {
      expect(entry).toMatchObject({ model: 'User', recordId: userId, userId: setup.adminId });
      expect(new Date(entry.at).getTime()).toBeGreaterThan(Date.now() - 120_000);
    }
  });

  /**
   * @regression   DEV-4432 review — only the user model was ever logged in a test, and it overrides create(): the
   *   entry CrudService.create() writes for every other model, and the @Audited() decorator, were proven by nothing.
   * @seen-failing Drop the auditCreated() wrap of create() in src/core/common/services/crud.service.ts — registered as
   *   mutation `audit-log-crud-create-unreported` in tests/regression-mutations.json.
   */
  it('logs create, update and delete through CrudService for a model marked @Audited()', async () => {
    const service = setup.app.get(AuditedFacilityService);
    const serviceOptions = { currentUser: { id: setup.adminId, roles: [RoleEnum.ADMIN] } as any, force: true };
    const created: any = await service.create({ city: 'North', name: 'Example facility' }, serviceOptions);
    await service.update(created.id, { city: 'South' }, serviceOptions);
    await service.delete(created.id, serviceOptions);

    const result: any = await setup.testHelper.rest(`/audit-log?model=AuditedFacility&recordId=${created.id}`, {
      token: setup.token,
    });
    expect(result.total).toBe(3);
    const byAction = Object.fromEntries(result.items.map((entry: any) => [entry.action, entry]));
    expect(byAction.create?.fields).toEqual(['city', 'name']);
    expect(byAction.update?.fields).toEqual(['city']);
    expect(byAction.delete?.fields).toEqual([]);
    for (const entry of result.items) {
      expect(entry).toMatchObject({ model: 'AuditedFacility', recordId: created.id, userId: setup.adminId });
    }
    expect(JSON.stringify(result)).not.toMatch(/North|South|Example facility/);
  });

  /**
   * @regression   DEV-4432 — the audit log stores names only; a value (an e-mail address, a password) must never
   *   reach it.
   * @seen-failing Report `name=value` instead of the field names from CrudService.auditCreated() in
   *   src/core/common/services/crud.service.ts — registered as mutation `audit-log-stores-values` in
   *   tests/regression-mutations.json.
   */
  it('stores no value of the record', async () => {
    const result: any = await setup.testHelper.rest(`/audit-log?recordId=${userId}`, { token: setup.token });
    const serialized = JSON.stringify(result);
    for (const value of [userEmail, 'Original', 'Changed', 'Secret-Password-1']) {
      expect(serialized).not.toContain(value);
    }
    const store = setup.app.get(getStoreToken(AUDIT_LOG_MODEL), { strict: false });
    expect(JSON.stringify(await store.find({ recordId: userId }))).not.toContain(userEmail);
    // On the database the run routes the models to: PostgreSQL in the `postgres` project, MongoDB otherwise
    expect(store.driver).toBe(process.env.NSC__DATABASE__URL ? 'postgres' : 'mongodb');
  });

  it('is readable by administrators only', async () => {
    await setup.testHelper.rest('/audit-log', { statusCode: 401 });
    const reader = await signUpAndSignIn(setup.testHelper, setup.iamDb, 'audit-reader');
    await setup.testHelper.rest('/audit-log', { statusCode: 403, token: reader.token });
    await setup.testHelper.rest('/audit-log', { statusCode: 200, token: setup.token });
  });

  it('removes entries past the retention and imports entries of another system', async () => {
    const service = setup.app.get(CoreAuditLogService);
    expect(service.retentionDays()).toBe(365);
    const imported = await service.importEntries([
      {
        action: 'update',
        at: new Date(Date.now() - 400 * 86_400_000),
        fields: ['name'],
        model: 'Institution',
        recordId: 'old-1',
        userId: 'u1',
      },
      {
        action: 'restore',
        at: new Date(Date.now() - 2 * 86_400_000).toISOString(),
        fields: ['deletedAt', 'deletedAt'],
        model: 'Institution',
        // A value an older system kept is dropped, not stored
        oldValue: 'must-not-be-stored',
        recordId: 'old-2',
      } as any,
    ]);
    expect(imported).toBe(2);
    await expect(service.importEntries([{ action: 'update', model: 'Institution', recordId: 'x' }])).rejects.toThrow(
      /entry 0: invalid time/,
    );

    expect(await service.purgeExpired()).toBe(1);
    const result: any = await setup.testHelper.rest('/audit-log?model=Institution', { token: setup.token });
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({ action: 'restore', fields: ['deletedAt'], recordId: 'old-2' });
    expect(JSON.stringify(result)).not.toContain('must-not-be-stored');
  });
});

describe('audit log, not configured', () => {
  let setup: IAuditApp;

  beforeAll(async () => {
    setup = await bootAuditApp('off', {});
  });

  afterAll(async () => {
    await setup?.close();
  });

  it('registers no route, no model and no listener', async () => {
    await setup.testHelper.rest('/audit-log', { statusCode: 404, token: setup.token });
    expect(getAuditLogListener()).toBeUndefined();
    expect(() => setup.app.get(getStoreToken(AUDIT_LOG_MODEL), { strict: false })).toThrow();
  });
});
