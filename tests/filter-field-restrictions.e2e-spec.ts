/**
 * Filtering and sorting follow `@Restricted()` on the assembled stack (`security.filterFieldRestrictions`, 12.25.0): a
 * `CrudService` behind a route, on MongoDB (`e2e` project) and PostgreSQL (`postgres` project). Matches and order must
 * not tell what the response leaves out.
 *
 * @regression   12.25.0 — filter and sort accepted every field name of the model, whatever `@Restricted()` said.
 * @seen-failing Mutations `crud-find-skips-filter-restriction`, `crud-converted-filter-skips-restriction`,
 *   `crud-count-converted-filter-skips-restriction` and `crud-one-converted-filter-skips-restriction` in
 *   tests/regression-mutations.json.
 */
import { Body, Controller, HttpCode, Injectable, Post } from '@nestjs/common';
import { InjectModel, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import { PubSub } from 'graphql-subscriptions';
import type { Model } from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  CorePersistenceModel,
  CorePersistenceModule,
  CrudService,
  CurrentUser,
  FilterArgs,
  filterMerge,
  HttpExceptionLogFilter,
  Restricted,
  RoleEnum,
  Roles,
  TestHelper,
  UnifiedField,
} from '../src';
import envConfig from '../src/config.env';
import { ConfigService } from '../src/core/common/services/config.service';
import { ServerModule } from '../src/server/server.module';
import { type ApiTokenTestUser, signUpAndSignIn } from './helpers/api-token-e2e.helpers';
import { type IamTestDb, openIamTestDb } from './helpers/iam-test-db';

@Restricted(RoleEnum.ADMIN)
@Schema({ collection: 'filterProbes', timestamps: true })
class FilterProbe extends CorePersistenceModel {
  @UnifiedField({ isOptional: true, mongoose: { type: String }, roles: RoleEnum.S_EVERYONE })
  name?: string = undefined;

  @UnifiedField({ isOptional: true, mongoose: { type: Number }, roles: RoleEnum.ADMIN })
  salary?: number = undefined;

  @UnifiedField({ isOptional: true, mongoose: { type: String }, roles: [RoleEnum.ADMIN, RoleEnum.S_CREATOR] })
  draft?: string = undefined;

  /** Set by the framework on create */
  @UnifiedField({ isOptional: true, mongoose: { type: String }, roles: RoleEnum.S_EVERYONE })
  createdBy?: string = undefined;
}

@Injectable()
class FilterProbeService extends CrudService<FilterProbe> {
  constructor(@InjectModel('FilterProbe') readonly model: Model<any>) {
    super({ mainDbModel: model, mainModelConstructor: FilterProbe });
  }
}

@Controller('filter-probe')
@Roles(RoleEnum.S_EVERYONE)
class FilterProbeController {
  constructor(private readonly service: FilterProbeService) {}

  @Post('create')
  async create(@Body() input: any, @CurrentUser() currentUser: any) {
    return { id: (await this.service.create(input, { currentUser, force: true })).id };
  }

  @HttpCode(200)
  @Post('find')
  async find(@Body() args: FilterArgs, @CurrentUser() currentUser: any) {
    return (await this.service.find(args, { currentUser })).map(({ name }) => name);
  }

  @HttpCode(200)
  @Post('count')
  async count(@Body() args: FilterArgs, @CurrentUser() currentUser: any) {
    return { count: (await this.service.findAndCount(args, { currentUser })).totalCount };
  }

  @HttpCode(200)
  @Post('one')
  async one(@Body() args: FilterArgs, @CurrentUser() currentUser: any) {
    return { name: (await this.service.findOne(args, { currentUser }))?.name };
  }

  /** The server adds a condition of its own, on a field the caller may not read */
  @HttpCode(200)
  @Post('merged')
  async merged(@Body() args: FilterArgs, @CurrentUser() currentUser: any) {
    const query = filterMerge<any>(args, { salary: { $gt: 1500 } });
    return (await this.service.find(query, { currentUser })).map(({ name }) => name);
  }

  @HttpCode(200)
  @Post('merged-count')
  async mergedCount(@Body() args: FilterArgs, @CurrentUser() currentUser: any) {
    const query = filterMerge<any>(args, { salary: { $gt: 1500 } });
    return { count: (await this.service.findAndCount(query, { currentUser })).totalCount };
  }

  @HttpCode(200)
  @Post('merged-one')
  async mergedOne(@Body() args: FilterArgs, @CurrentUser() currentUser: any) {
    const query = filterMerge<any>(args, { salary: { $gt: 1500 } });
    return { name: (await this.service.findOne(query, { currentUser }))?.name };
  }

  /** `currentUser` forgotten: the request's user counts */
  @HttpCode(200)
  @Post('without-user')
  async withoutUser(@Body() args: FilterArgs) {
    return (await this.service.find(args)).map(({ name }) => name);
  }
}

describe('filter and sort by restricted fields', () => {
  let app: any;
  let iamDb: IamTestDb;
  let helper: TestHelper;
  let service: FilterProbeService;
  let admin: ApiTokenTestUser;
  let alice: ApiTokenTestUser;

  const by = (field: string, value: unknown, operator = 'EQ') => ({
    filter: { singleFilter: { field, operator, value } },
  });
  const post = (route: string, payload: object, statusCode = 200, token?: string): Promise<any> =>
    helper.rest(`/filter-probe/${route}`, { method: 'POST', payload, statusCode, token });

  beforeAll(async () => {
    const fixture = await Test.createTestingModule({
      controllers: [FilterProbeController],
      imports: [
        ServerModule,
        CorePersistenceModule.forFeature([
          { model: FilterProbe, name: 'FilterProbe', schema: SchemaFactory.createForClass(FilterProbe) },
        ]),
      ],
      providers: [FilterProbeService, { provide: 'PUB_SUB', useValue: new PubSub() }],
    }).compile();
    app = fixture.createNestApplication();
    app.useGlobalFilters(new HttpExceptionLogFilter());
    app.setBaseViewsDir(envConfig.templates.path);
    app.setViewEngine(envConfig.templates.engine);
    await app.init();
    helper = new TestHelper(app);
    iamDb = await openIamTestDb(envConfig.mongoose.uri);
    admin = await signUpAndSignIn(helper, iamDb, 'filter-admin', [RoleEnum.ADMIN]);
    alice = await signUpAndSignIn(helper, iamDb, 'filter-alice');

    service = app.get(FilterProbeService);
    // Through a route, so the request's user becomes the creator
    const create = (input: object, owner: ApiTokenTestUser) => post('create', input, 201, owner.token);
    await create({ draft: 'plan', name: 'alice-1', salary: 1000 }, alice);
    await create({ draft: 'plan', name: 'admin-1', salary: 2000 }, admin);
    await create({ draft: 'other', name: 'admin-2', salary: 3000 }, admin);
  });

  afterAll(async () => {
    await service?.find({ filterQuery: {} }, { force: true }).then(async (items) => {
      for (const item of items) {
        await service.delete(item.id, { force: true });
      }
    });
    await iamDb?.deleteUsers({ ids: [admin, alice].filter(Boolean).map(({ id }) => id) });
    await iamDb?.close();
    await app?.close();
  });

  it('filters by a readable field for everybody', async () => {
    expect(await post('find', by('name', 'admin-1'))).toEqual(['admin-1']);
    expect(await post('count', by('name', 'admin-1'), 200, alice.token)).toEqual({ count: 1 });
  });

  it('refuses a field the caller may not read, on every read of the service', async () => {
    for (const route of ['find', 'count', 'one', 'merged', 'merged-count', 'merged-one', 'without-user']) {
      await post(route, by('salary', 2000), 403, alice.token);
      await post(route, by('salary', 2000), 401);
    }
    await post('find', { sort: [{ field: 'salary', order: 'DESC' }] }, 403, alice.token);
    await post('merged', { sort: [{ field: 'salary', order: 'DESC' }] }, 403, alice.token);
  });

  it('lets an administrator filter and sort by it', async () => {
    expect(await post('find', by('salary', 2000), 200, admin.token)).toEqual(['admin-1']);
    expect(await post('find', { sort: [{ field: 'salary', order: 'DESC' }] }, 200, admin.token)).toEqual([
      'admin-2',
      'admin-1',
      'alice-1',
    ]);
  });

  it('finds only the caller’s own records by a field its creator may read', async () => {
    expect(await post('find', by('draft', 'plan'), 200, alice.token)).toEqual(['alice-1']);
    expect(await post('count', by('draft', 'plan'), 200, alice.token)).toEqual({ count: 1 });
    expect(await post('find', { sort: [{ field: 'draft', order: 'ASC' }] }, 200, alice.token)).toEqual(['alice-1']);
    expect((await post('find', by('draft', 'plan'), 200, admin.token)).sort()).toEqual(['admin-1', 'alice-1']);
  });

  it('refuses a secret field for administrators too', async () => {
    await post('find', by('password', 'x'), 403, admin.token);
  });

  it('keeps conditions the server adds', async () => {
    expect(await post('merged', by('name', 'admin-2'), 200, alice.token)).toEqual(['admin-2']);
    expect(await post('merged', by('name', 'alice-1'), 200, alice.token)).toEqual([]);
    expect(await post('merged-count', by('name', 'admin-2'), 200, alice.token)).toEqual({ count: 1 });
    expect(await post('merged-count', by('name', 'alice-1'), 200, alice.token)).toEqual({ count: 0 });
    expect(await post('merged-one', by('name', 'admin-2'), 200, alice.token)).toEqual({ name: 'admin-2' });
  });

  it('checks nothing for system work and with the switch off', async () => {
    expect(await service.find({ filterQuery: { salary: 2000 } })).toHaveLength(1);

    const security = ConfigService.configFastButReadOnly?.security;
    ConfigService.setProperty('security', { ...security, filterFieldRestrictions: false });
    try {
      expect(await post('find', by('salary', 2000), 200, alice.token)).toEqual(['admin-1']);
    } finally {
      ConfigService.setProperty('security', security);
    }
  });
});
