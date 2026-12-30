import { Logger, NotFoundException } from '@nestjs/common';
import type { Collection, Document, Model as MongooseModel, PipelineStage, QueryFilter } from 'mongoose';
import type { Query } from 'mongoose';
import type { AggregateOptions, Connection, QueryOptions, Types } from 'mongoose';

import { FilterArgs } from '../args/filter.args.js';
import { getStringIds } from '../helpers/db.helper.js';
import { convertFilterArgsToQuery } from '../helpers/filter.helper.js';
import { restrictToReadableFields } from '../helpers/filter-access.helper.js';
import { mergePlain, prepareServiceOptionsForCreate } from '../helpers/input.helper.js';
import { FRAMEWORK_SECRET_FIELDS } from '../helpers/redact-secrets.helper.js';
import { secretFieldKeys } from '../helpers/secret-fields.helper.js';
import { ServiceOptions } from '../interfaces/service-options.interface.js';
import type { FindOptions, Where } from '../persistence/data-store.interface.js';
import { getModelDescriptor } from '../persistence/model-metadata.registry.js';
import {
  type AuditAction,
  auditChangedFields,
  auditInputFields,
  auditSnapshot,
  getAuditLogListener,
} from '../persistence/audit-log.registry.js';
import { resolveAuditActorId } from '../persistence/policies/audit.policy.js';
import { getSyncAccessListener } from '../persistence/sync-access.registry.js';
import { UnsupportedCapabilityError } from '../persistence/unsupported-capability.error.js';
import { isDuplicateIdError } from '../persistence/mongoose-data-store.js';
import { includeTombstones, syncOfSchema } from '../persistence/mongo/sync-schema.plugin.js';
import type { SyncDescriptor } from '../persistence/model-descriptor.interface.js';
import {
  assertClientId,
  assertExpectedVersion,
  insertWithServerId,
  suppliedId,
  VersionConflictError,
} from '../persistence/policies/sync.policy.js';
import { CoreModel } from '../models/core-model.model.js';
import { PaginationInfo } from '../models/pagination-info.model.js';
import { PlainObject } from '../types/plain-object.type.js';
import { ConfigService } from './config.service.js';
import { ModuleService } from './module.service.js';
import { RequestContext } from './request-context.service.js';
import { isMongooseQuery } from '../persistence/mongo/mongoose-compat.js';

export abstract class CrudService<
  Model extends CoreModel = any,
  CreateInput = any,
  UpdateInput = any,
> extends ModuleService<Model> {
  /**
   * Aggregate
   * @param serviceOptions.aggregateOptions Aggregate options, see https://www.mongodb.com/docs/manual/core/aggregation-pipeline/
   * @param serviceOptions.collation Collation, see https://www.mongodb.com/docs/manual/reference/collation/
   * @param serviceOptions.outputPath Output path of items which should be prepared, e.g. 'items'
   */
  async aggregate<T = any>(
    pipeline: PipelineStage[],
    serviceOptions?: ServiceOptions & { aggregateOptions?: AggregateOptions },
  ): Promise<T> {
    this.assertMongooseStore('aggregate');
    return this.process(
      async () => {
        const aggregateOptions = serviceOptions?.aggregateOptions || {};
        const collation = serviceOptions?.collation || ConfigService.get('mongoose.collation');
        if (collation && !aggregateOptions.collation) {
          aggregateOptions.collation = collation;
        }
        return this.mainDbModel.aggregate(pipeline, aggregateOptions).exec();
      },
      { serviceOptions },
    );
  }

  /**
   * Aggregate without checks or restrictions
   * Warning: Disables the handling of rights and restrictions!
   */
  async aggregateForce<T = any>(pipeline: PipelineStage[], serviceOptions: ServiceOptions = {}): Promise<T> {
    serviceOptions = serviceOptions || {};
    serviceOptions.force = true;
    return this.aggregate(pipeline, serviceOptions);
  }

  /**
   * Aggregate without checks, restrictions or preparations
   * Warning: Disables the handling of rights and restrictions! The raw data may contain secrets (such as passwords).
   */
  async aggregateRaw<T = any>(pipeline: PipelineStage[], serviceOptions: ServiceOptions = {}): Promise<T> {
    serviceOptions = serviceOptions || {};
    serviceOptions.raw = true;
    return this.aggregateForce(pipeline, serviceOptions);
  }

  /**
   * Create item
   */
  async create(input: PlainObject<CreateInput>, serviceOptions?: ServiceOptions): Promise<Model> {
    serviceOptions = prepareServiceOptionsForCreate(serviceOptions);
    return this.process(
      async (data) => this.auditCreated(await this.createInProcess(data, serviceOptions), data.input, serviceOptions),
      { input, serviceOptions },
    );
  }

  /** The write of `create()`, inside `process()` */
  protected async createInProcess(data: { input?: any }, serviceOptions?: ServiceOptions): Promise<any> {
    const currentUserId = serviceOptions?.currentUser?.id;
    const createId = serviceOptions?.createId;
    if (this.usesNeutralStore) {
      return this.syncChanged(
        await this.dataStore.insert({
          ...data.input,
          ...(createId === undefined || createId === null ? {} : { id: createId }),
          createdBy: currentUserId,
          updatedBy: currentUserId,
        } as any),
      );
    }
    const build = (id?: string) =>
      new (this.mainDbModel as MongooseModel<Document & Model>)({
        ...data.input,
        ...(id === undefined ? {} : { _id: id }),
        createdBy: currentUserId,
        updatedBy: currentUserId,
      });
    const sync = this.mongoSync;
    if (!sync) {
      return build(createId ?? undefined).save();
    }
    // A synchronized model keeps a client's id in its format and replaces a taken server id (plan §3.3, E6)
    const supplied = createId ?? suppliedId(data.input ?? {});
    if (supplied !== undefined && supplied !== null) {
      return this.syncChanged(await build(assertClientId(supplied, sync.idFormat, this.mainDbModel.modelName)).save());
    }
    return this.syncChanged(await insertWithServerId(sync.idFormat, (id) => build(id).save(), isDuplicateIdError));
  }

  /**
   * Create item without checks or restrictions
   * Warning: Disables the handling of rights and restrictions!
   */
  async createForce(input: PlainObject<CreateInput>, serviceOptions: ServiceOptions = {}): Promise<Model> {
    serviceOptions = serviceOptions || {};
    serviceOptions.force = true;
    return this.create(input, serviceOptions);
  }

  /**
   * Create item without checks, restrictions or preparations
   * Warning: Disables the handling of rights and restrictions! The raw data may contain secrets (such as passwords).
   */
  async createRaw(input: PlainObject<CreateInput>, serviceOptions: ServiceOptions = {}): Promise<Model> {
    serviceOptions = serviceOptions || {};
    serviceOptions.raw = true;
    return this.createForce(input, serviceOptions);
  }

  /**
   * Get distinct values of a property
   */
  distinct(property: string, serviceOptions?: ServiceOptions): Promise<string[]> {
    return this.dataStore.distinct(property, undefined, tombstoneOption(serviceOptions)) as Promise<string[]>;
  }

  /**
   * Get item by ID
   */
  async get(id: string, serviceOptions?: ServiceOptions): Promise<Model> {
    if (this.usesNeutralStore) {
      const record = await this.dataStore.findById(id, {
        ...neutralSelect(serviceOptions?.select),
        ...tombstoneOption(serviceOptions),
      });
      if (!record) {
        throw new NotFoundException(`No ${this.mainModelConstructor.name} found with ID: ${id}`);
      }
      return this.process(async () => record, { dbObject: record, serviceOptions });
    }
    const query = this.withTombstones(this.mainDbModel.findById(id), serviceOptions);
    if (serviceOptions?.select) {
      query.select(serviceOptions.select);
    }
    const dbObject = await query.exec();
    if (!dbObject) {
      throw new NotFoundException(`No ${this.mainModelConstructor.name} found with ID: ${id}`);
    }
    return this.process(async () => dbObject, { dbObject, serviceOptions });
  }

  /**
   * Get item by ID without checks or restrictions
   * Warning: Disables the handling of rights and restrictions!
   */
  async getForce(id: string, serviceOptions: ServiceOptions = {}): Promise<Model> {
    serviceOptions = serviceOptions || {};
    serviceOptions.force = true;
    return this.get(id, serviceOptions);
  }

  /**
   * Get item by ID without checks, restrictions or preparations
   * Warning: Disables the handling of rights and restrictions! The raw data may contain secrets (such as passwords).
   */
  async getRaw(id: string, serviceOptions: ServiceOptions = {}): Promise<Model> {
    serviceOptions = serviceOptions || {};
    serviceOptions.raw = true;
    return this.getForce(id, serviceOptions);
  }

  /**
   * Check the fields a CLIENT chose to filter and sort by (`FilterArgs`, also converted with
   * `convertFilterArgsToQuery()` / `filterMerge()`) against the `@Restricted()` of the model (12.25.0): matches and
   * order would otherwise reveal what the response leaves out. Conditions built by the server are not checked, nor is
   * work without checks (`force`, `raw`, `checkRights: false`) or outside a request.
   *
   * `find()`, `findOne()` and `findAndCount()` call it. Call it yourself before handing a converted filter to
   * `aggregate()` or a model.
   */
  protected restrictFilter<Q extends { filterQuery?: any; queryOptions?: any }>(
    query: Q,
    serviceOptions?: ServiceOptions,
  ): Q {
    if (
      serviceOptions?.force ||
      serviceOptions?.raw ||
      serviceOptions?.checkRights === false ||
      ConfigService.get('security.filterFieldRestrictions') === false
    ) {
      return query;
    }
    const context = RequestContext.get();
    const user = serviceOptions?.currentUser ?? context?.currentUser;
    const modelClass = this.mainModelConstructor;
    if (!modelClass || (!user && !context?.fromRequest)) {
      return query;
    }
    const configured = ConfigService.get<string[]>('security.secretFields');
    const name = this.mainDbModel?.modelName ?? this.dataStore?.modelName;
    const fields = name ? getModelDescriptor(name)?.fields : undefined;
    const schema = this.mainDbModel?.schema;
    return restrictToReadableFields(query, {
      isDeclared: (path) => (!fields && !schema?.path) || !!fields?.[path] || !!schema?.path?.(path),
      isReference: (path) => fields?.[path]?.kind === 'ref' || this.isMongooseReference(path),
      modelClass,
      secretKeys: secretFieldKeys([...FRAMEWORK_SECRET_FIELDS, ...(Array.isArray(configured) ? configured : [])]),
      stringIds: this.usesNeutralStore,
      user,
    });
  }

  /** Whether the model's Mongoose schema declares `path` as an ObjectId or a list of them */
  private isMongooseReference(path: string): boolean {
    const declared = this.mainDbModel?.schema?.path?.(path) as any;
    return [declared?.instance, declared?.embeddedSchemaType?.instance, declared?.caster?.instance].includes(
      'ObjectId',
    );
  }

  /**
   * Get items via filter
   */
  async find(
    filter?: FilterArgs | { filterQuery?: QueryFilter<any>; queryOptions?: QueryOptions; samples?: number },
    serviceOptions?: ServiceOptions,
  ): Promise<Model[]> {
    // If filter is not instance of FilterArgs a simple form with filterQuery and queryOptions is set
    // and should not be processed as FilterArgs
    if (!(filter instanceof FilterArgs) && serviceOptions?.inputType === FilterArgs) {
      serviceOptions = Object.assign({ prepareInput: null }, serviceOptions, { inputType: null });
    }
    if (filter && !(filter instanceof FilterArgs)) {
      filter = this.restrictFilter(filter, serviceOptions);
    }

    return this.process(
      async (data) => {
        // Return only a certain number of random samples
        if (filter?.samples) {
          return (await this.findAndCount(filter, serviceOptions)).items;
        }

        // Prepare filter query
        const filterQuery = { filterQuery: data?.input?.filterQuery, queryOptions: data?.input?.queryOptions };
        if (data?.input instanceof FilterArgs) {
          const converted = convertFilterArgsToQuery(data.input);
          Object.assign(
            filterQuery,
            this.restrictFilter({ filterQuery: converted[0], queryOptions: converted[1] }, serviceOptions),
          );
        }

        if (this.usesNeutralStore) {
          const { options, where } = neutralQuery(filterQuery, serviceOptions);
          return this.dataStore.find(where, options);
        }

        // Find in DB
        let find = this.withTombstones(
          this.mainDbModel.find(filterQuery.filterQuery, null, filterQuery.queryOptions),
          serviceOptions,
        );
        const collation = serviceOptions?.collation || ConfigService.get('mongoose.collation');
        if (collation) {
          find = find.collation(collation);
        }
        if (serviceOptions?.select) {
          find = find.select(serviceOptions.select) as any;
        }
        return find.exec();
      },
      { input: filter, serviceOptions },
    );
  }

  /**
   * Get items via filter without checks or restrictions
   * Warning: Disables the handling of rights and restrictions!
   */
  async findForce(
    filter?: FilterArgs | { filterQuery?: QueryFilter<any>; queryOptions?: QueryOptions; samples?: number },
    serviceOptions: ServiceOptions = {},
  ): Promise<Model[]> {
    serviceOptions = serviceOptions || {};
    serviceOptions.force = true;
    return this.find(filter, serviceOptions);
  }

  /**
   * Get items via filter without checks, restrictions or preparations
   * Warning: Disables the handling of rights and restrictions! The raw data may contain secrets (such as passwords).
   */
  async findRaw(
    filter?: FilterArgs | { filterQuery?: QueryFilter<any>; queryOptions?: QueryOptions; samples?: number },
    serviceOptions: ServiceOptions = {},
  ): Promise<Model[]> {
    serviceOptions = serviceOptions || {};
    serviceOptions.raw = true;
    return this.findForce(filter, serviceOptions);
  }

  /**
   * Get items and total count via filter
   */
  async findAndCount(
    filter?: FilterArgs | { filterQuery?: QueryFilter<any>; queryOptions?: QueryOptions; samples?: number },
    serviceOptions?: ServiceOptions,
  ): Promise<{
    items: Model[];
    pagination: PaginationInfo;
    totalCount: number;
  }> {
    // If filter is not instance of FilterArgs a simple form with filterQuery and queryOptions is set
    // and should not be processed as FilterArgs
    if (!(filter instanceof FilterArgs) && serviceOptions?.inputType === FilterArgs) {
      serviceOptions = Object.assign({ prepareInput: null }, serviceOptions, { inputType: null });
    }
    if (filter && !(filter instanceof FilterArgs)) {
      filter = this.restrictFilter(filter, serviceOptions);
    }

    return this.process(
      async (data) => {
        // Prepare filter query
        const filterQuery = { filterQuery: data?.input?.filterQuery, queryOptions: data?.input?.queryOptions };
        if (data?.input instanceof FilterArgs) {
          const converted = convertFilterArgsToQuery(data.input);
          Object.assign(
            filterQuery,
            this.restrictFilter({ filterQuery: converted[0], queryOptions: converted[1] }, serviceOptions),
          );
        }

        if (this.usesNeutralStore) {
          const { options, where } = neutralQuery(filterQuery, serviceOptions);
          const [items, totalCount] = await Promise.all([
            this.dataStore.find(where, filter?.samples ? { ...options, sample: filter.samples } : options),
            this.dataStore.count(where, tombstoneOption(serviceOptions)),
          ]);
          const queryOptions = filterQuery.queryOptions || {};
          return {
            items,
            pagination: PaginationInfo.create({
              limit: queryOptions.limit,
              offset: queryOptions.offset,
              skip: queryOptions.skip,
              take: queryOptions.take,
              totalCount,
            }),
            totalCount,
          };
        }

        // Prepare aggregation (with fixed defined sequence)
        const aggregation: PipelineStage[] = [];

        // Add pipeline stage 1: match
        if (filterQuery.filterQuery) {
          aggregation.push({
            $match: filterQuery.filterQuery,
          });
        }

        // Prepare $facet
        const facet = {
          items: [],
          totalCount: [{ $count: 'total' }],
        };

        // Prepare query options
        if (filterQuery.queryOptions) {
          // Add pipeline stage 2: sort (optional)
          const options = filterQuery.queryOptions;
          if (options.sort) {
            aggregation.push({ $sort: options.sort });
          }

          // Prepare skip / offset in facet
          if (options.skip || options.offset) {
            facet.items.push({ $skip: options.skip || options.offset });
          }

          // Prepare limit / take in facet
          if (options.limit || options.take) {
            facet.items.push({ $limit: options.limit || options.take });
          }
        }

        // Get a certain number of random samples
        if (filter?.samples) {
          facet.items.push({ $sample: { size: filter.samples } });
        }

        // Set pipeline stage 3: facet => items (with skip & limit) and totalCount
        aggregation.push({ $facet: facet });

        // Find and process db items
        const collation = serviceOptions?.collation || ConfigService.get('mongoose.collation');
        const dbResult =
          (
            await this.withTombstones(
              this.mainDbModel.aggregate(aggregation, collation ? { collation } : {}),
              serviceOptions,
            ).exec()
          )[0] || {};
        dbResult.totalCount = dbResult.totalCount?.[0]?.total || 0;
        dbResult.items = dbResult.items?.map((item) => this.mainDbModel.hydrate(item)) || [];

        // Calculate pagination info
        const queryOptions = filterQuery.queryOptions || {};
        dbResult.pagination = PaginationInfo.create({
          limit: queryOptions.limit,
          offset: queryOptions.offset,
          skip: queryOptions.skip,
          take: queryOptions.take,
          totalCount: dbResult.totalCount,
        });

        return dbResult;
      },
      { input: filter, outputPath: 'items', serviceOptions },
    );
  }

  /**
   * Get items and total count via filter without checks or restrictions
   * Warning: Disables the handling of rights and restrictions!
   */
  async findAndCountForce(
    filter?: FilterArgs | { filterQuery?: QueryFilter<any>; queryOptions?: QueryOptions; samples?: number },
    serviceOptions: ServiceOptions = {},
  ): Promise<{ items: Model[]; pagination: PaginationInfo; totalCount: number }> {
    serviceOptions.force = true;
    return this.findAndCount(filter, serviceOptions);
  }

  /**
   * Get items and total count via filter without checks, restrictions or preparations
   * Warning: Disables the handling of rights and restrictions! The raw data may contain secrets (such as passwords).
   */
  async findAndCountRaw(
    filter?: FilterArgs | { filterQuery?: QueryFilter<any>; queryOptions?: QueryOptions; samples?: number },
    serviceOptions: ServiceOptions = {},
  ): Promise<{ items: Model[]; pagination: PaginationInfo; totalCount: number }> {
    serviceOptions = serviceOptions || {};
    serviceOptions.raw = true;
    return this.findAndCountForce(filter, serviceOptions);
  }

  /**
   * Find and update
   */
  async findAndUpdate(
    filter: FilterArgs | { filterQuery?: QueryFilter<any>; queryOptions?: QueryOptions; samples?: number },
    update: PlainObject<UpdateInput>,
    serviceOptions?: ServiceOptions,
  ): Promise<Model[]> {
    const dbItems: Model[] = await this.find(filter, serviceOptions);
    if (!dbItems?.length) {
      return [];
    }
    const promises: Promise<Model>[] = [];
    for (const dbItem of dbItems) {
      promises.push(this.update(getStringIds(dbItem as any), update, serviceOptions));
    }
    return await Promise.all(promises);
  }

  /**
   * Find and update without checks or restrictions
   * Warning: Disables the handling of rights and restrictions!
   */
  async findAndUpdateForce(
    filter: FilterArgs | { filterQuery?: QueryFilter<any>; queryOptions?: QueryOptions; samples?: number },
    update: PlainObject<UpdateInput>,
    serviceOptions: ServiceOptions = {},
  ): Promise<Model[]> {
    serviceOptions = serviceOptions || {};
    serviceOptions.force = true;
    return this.findAndUpdate(filter, update, serviceOptions);
  }

  /**
   * Find and update without checks, restrictions or preparations
   * Warning: Disables the handling of rights and restrictions! The raw data may contain secrets (such as passwords).
   */
  async findAndUpdateRaw(
    filter: FilterArgs | { filterQuery?: QueryFilter<any>; queryOptions?: QueryOptions; samples?: number },
    update: PlainObject<UpdateInput>,
    serviceOptions: ServiceOptions = {},
  ): Promise<Model[]> {
    serviceOptions = serviceOptions || {};
    serviceOptions.raw = true;
    return this.findAndUpdateForce(filter, update, serviceOptions);
  }

  /**
   * Find one item via filter
   */
  async findOne(
    filter?: FilterArgs | { filterQuery?: QueryFilter<any>; queryOptions?: QueryOptions },
    serviceOptions?: ServiceOptions,
  ): Promise<Model> {
    // If filter is not instance of FilterArgs a simple form with filterQuery and queryOptions is set
    // and should not be processed as FilterArgs
    if (!(filter instanceof FilterArgs) && serviceOptions?.inputType === FilterArgs) {
      serviceOptions = Object.assign({ prepareInput: null }, serviceOptions, { inputType: null });
    }
    if (filter && !(filter instanceof FilterArgs)) {
      filter = this.restrictFilter(filter, serviceOptions);
    }

    return this.process(
      async (data) => {
        // Prepare filter query
        const filterQuery = { filterQuery: data?.input?.filterQuery, queryOptions: data?.input?.queryOptions };
        if (data?.input instanceof FilterArgs) {
          const converted = convertFilterArgsToQuery(data.input);
          Object.assign(
            filterQuery,
            this.restrictFilter({ filterQuery: converted[0], queryOptions: converted[1] }, serviceOptions),
          );
        }

        if (this.usesNeutralStore) {
          const { options, where } = neutralQuery(filterQuery, serviceOptions);
          return this.dataStore.findOne(where, {
            collation: options.collation,
            exclude: options.exclude,
            includeTombstones: options.includeTombstones,
            select: options.select,
            sort: options.sort,
          });
        }

        // Find in DB
        let find = this.withTombstones(
          this.mainDbModel.findOne(filterQuery.filterQuery, null, filterQuery.queryOptions),
          serviceOptions,
        );
        const collation = serviceOptions?.collation || ConfigService.get('mongoose.collation');
        if (collation) {
          find = find.collation(collation);
        }
        if (serviceOptions?.select) {
          find = find.select(serviceOptions.select) as any;
        }
        return find.exec();
      },
      { input: filter, serviceOptions },
    );
  }

  /**
   * Find one item via filter without checks or restrictions
   * Warning: Disables the handling of rights and restrictions!
   */
  async findOneForce(
    filter?: FilterArgs | { filterQuery?: QueryFilter<any>; queryOptions?: QueryOptions; samples?: number },
    serviceOptions: ServiceOptions = {},
  ): Promise<Model> {
    serviceOptions = serviceOptions || {};
    serviceOptions.force = true;
    return this.findOne(filter, serviceOptions);
  }

  /**
   * Find one item via filter without checks, restrictions or preparations
   * Warning: Disables the handling of rights and restrictions! The raw data may contain secrets (such as passwords).
   */
  async findOneRaw(
    filter?: FilterArgs | { filterQuery?: QueryFilter<any>; queryOptions?: QueryOptions; samples?: number },
    serviceOptions: ServiceOptions = {},
  ): Promise<Model> {
    serviceOptions = serviceOptions || {};
    serviceOptions.raw = true;
    return this.findOneForce(filter, serviceOptions);
  }

  /**
   * Get service model to process queries directly.
   * See https://mongoosejs.com/docs/api/model.html
   *
   * Note: Returns the full Mongoose Model (including `.collection`).
   * Prefer using CrudService methods or Mongoose Model methods directly
   * to ensure plugins (Tenant, Audit, RoleGuard) fire correctly.
   */
  getModel(): MongooseModel<Document & Model> {
    this.assertMongooseStore('getModel');
    return this.mainDbModel as unknown as MongooseModel<Document & Model>;
  }

  /**
   * Get the native MongoDB Collection, bypassing all Mongoose plugins.
   *
   * **WARNING:** Native driver access bypasses Tenant-Isolation, Audit-Fields,
   * RoleGuard, and Password-Hashing plugins. Only use this when Mongoose
   * Model methods cannot achieve the goal (e.g., bulk imports, migrations).
   *
   * Every call logs a `[SECURITY]` warning with the provided reason.
   *
   * @param reason - Mandatory justification for native access (logged for audit trail)
   * @throws Error if reason is empty
   *
   * @example
   * ```typescript
   * const col = this.getNativeCollection('Migration: bulk-import historical data without tenant context');
   * await col.insertMany(legacyDocs);
   * ```
   */
  protected getNativeCollection(reason: string): Collection {
    this.validateNativeAccessReason(reason, 'getNativeCollection');
    this.assertMongooseStore('getNativeCollection');

    const modelName = (this.mainDbModel as any)?.modelName || 'Unknown';
    Logger.warn(`[SECURITY] Native collection access: ${reason} (Model: ${modelName})`, this.constructor.name);

    return (this.mainDbModel as unknown as MongooseModel<Document & Model>).collection;
  }

  /**
   * Get the Mongoose Connection (which provides access to the native MongoDB Db and MongoClient).
   *
   * **WARNING:** Via `connection.db` you get the native MongoDB Db instance,
   * and via `connection.getClient()` the native MongoClient. Both bypass ALL
   * Mongoose plugins (Tenant-Isolation, Audit-Fields, RoleGuard, Password-Hashing).
   *
   * Every call logs a `[SECURITY]` warning with the provided reason.
   *
   * @param reason - Mandatory justification (min 20 chars) for native access (logged for audit trail)
   * @throws Error if reason is empty or too short
   *
   * @example
   * ```typescript
   * // Read-only cross-collection count (no Mongoose schema for target collection)
   * const conn = this.getNativeConnection('Statistics: count chatmessages across all tenants');
   * const count = await conn.db.collection('chatmessages').countDocuments({ ... });
   * ```
   */
  protected getNativeConnection(reason: string): Connection {
    this.validateNativeAccessReason(reason, 'getNativeConnection');
    this.assertMongooseStore('getNativeConnection');

    const modelName = (this.mainDbModel as any)?.modelName || 'Unknown';
    Logger.warn(`[SECURITY] Native connection access: ${reason} (Model: ${modelName})`, this.constructor.name);

    return (this.mainDbModel as unknown as MongooseModel<Document & Model>).db;
  }

  private validateNativeAccessReason(reason: string, method: string): void {
    const trimmed = reason?.trim();
    if (!trimmed || trimmed.length < 20) {
      throw new Error(`${method} requires a meaningful reason (min 20 chars) — explain why native access is needed`);
    }
  }

  /**
   * CRUD alias for get
   */
  async read(id: string, serviceOptions?: ServiceOptions): Promise<Model>;

  /**
   * CRUD alias for find
   */
  async read(
    filter: FilterArgs | { filterQuery?: QueryFilter<any>; queryOptions?: QueryOptions },
    serviceOptions?: ServiceOptions,
  ): Promise<Model[]>;

  /**
   * CRUD alias for get or find
   */
  async read(
    input: FilterArgs | string | { filterQuery?: QueryFilter<any>; queryOptions?: QueryOptions },
    serviceOptions?: ServiceOptions,
  ): Promise<Model | Model[]> {
    if (typeof input === 'string') {
      return this.get(input, serviceOptions);
    } else {
      return this.find(input, serviceOptions);
    }
  }

  /**
   * CRUD alias for getForce
   * Warning: Disables the handling of rights and restrictions!
   */
  async readForce(id: string, serviceOptions?: ServiceOptions): Promise<Model>;

  /**
   * CRUD alias for findForce
   * Warning: Disables the handling of rights and restrictions!
   */
  async readForce(
    filter: FilterArgs | { filterQuery?: QueryFilter<any>; queryOptions?: QueryOptions },
    serviceOptions?: ServiceOptions,
  ): Promise<Model[]>;

  /**
   * CRUD alias for getForce or findForce
   * Warning: Disables the handling of rights and restrictions!
   */
  async readForce(
    input: FilterArgs | string | { filterQuery?: QueryFilter<any>; queryOptions?: QueryOptions },
    serviceOptions?: ServiceOptions,
  ): Promise<Model | Model[]> {
    if (typeof input === 'string') {
      return this.getForce(input, serviceOptions);
    } else {
      return this.findForce(input, serviceOptions);
    }
  }

  /**
   * CRUD alias for getRaw
   * Warning: Disables the handling of rights and restrictions! The raw data may contain secrets (such as passwords).
   */
  async readRaw(id: string, serviceOptions?: ServiceOptions): Promise<Model>;

  /**
   * CRUD alias for findRaw
   * Warning: Disables the handling of rights and restrictions! The raw data may contain secrets (such as passwords).
   */
  async readRaw(
    filter: FilterArgs | { filterQuery?: QueryFilter<any>; queryOptions?: QueryOptions },
    serviceOptions?: ServiceOptions,
  ): Promise<Model[]>;

  /**
   * CRUD alias for getRaw or findRaw
   * Warning: Disables the handling of rights and restrictions! The raw data may contain secrets (such as passwords).
   */
  async readRaw(
    input: FilterArgs | string | { filterQuery?: QueryFilter<any>; queryOptions?: QueryOptions },
    serviceOptions?: ServiceOptions,
  ): Promise<Model | Model[]> {
    if (typeof input === 'string') {
      return this.getRaw(input, serviceOptions);
    } else {
      return this.findRaw(input, serviceOptions);
    }
  }

  /**
   * Update item via ID
   */
  async update(id: string, input: PlainObject<UpdateInput>, serviceOptions?: ServiceOptions): Promise<Model> {
    const expectedVersion = this.expectedVersionOf(serviceOptions);
    if (this.usesNeutralStore) {
      const stored = await this.dataStore.findById(id);
      if (!stored) {
        throw new NotFoundException(`No ${this.mainModelConstructor.name} found with ID: ${id}`);
      }
      this.assertVersion(id, stored, expectedVersion);
      return this.process(
        async (data) => {
          // The same write as on MongoDB: the stored record merged with the input, written back whole — minus
          // the id, which never changes, and the update time, which the store stamps
          const before = this.syncAccessSnapshot(stored);
          const auditBefore = this.auditBefore(stored, data.input);
          const merged = mergePlain(stored, data.input, { updatedBy: serviceOptions?.currentUser?.id });
          const { _id: _mongoId, id: _id, updatedAt: _updatedAt, ...patch } = merged as Record<string, any>;
          const updated =
            expectedVersion === undefined
              ? await this.dataStore.updateById(id, patch as any)
              : // One statement with the version as its condition: of two changes made on the same version, one applies
                ((await this.dataStore.updateOne({ id, version: expectedVersion } as Where, patch as any)) ??
                this.versionConflict(id));
          if (updated) {
            await this.reportSyncAccessMove(before, merged);
            this.reportSyncChange(before, merged);
            await this.auditUpdated(id, auditBefore, merged, serviceOptions);
          }
          return updated;
        },
        { dbObject: stored, input, serviceOptions },
      );
    }
    const dbObject = await this.mainDbModel.findById(id).lean();
    if (!dbObject) {
      throw new NotFoundException(`No ${this.mainModelConstructor.name} found with ID: ${id}`);
    }
    this.assertVersion(id, dbObject, expectedVersion);
    return this.process(
      async (data) => {
        const currentUserId = serviceOptions?.currentUser?.id;
        const before = this.syncAccessSnapshot(dbObject);
        const auditBefore = this.auditBefore(dbObject, data.input);
        const merged = mergePlain(dbObject, data.input, { updatedBy: currentUserId });
        const query =
          expectedVersion === undefined
            ? this.mainDbModel.findByIdAndUpdate(id, merged, { returnDocument: 'after' })
            : this.mainDbModel.findOneAndUpdate({ _id: id, version: expectedVersion } as any, merged, {
                returnDocument: 'after',
              });
        if (serviceOptions?.select) {
          query.select(serviceOptions.select);
        }
        const updated = await query.exec();
        if (!updated) {
          return expectedVersion === undefined ? updated : this.versionConflict(id);
        }
        await this.reportSyncAccessMove(before, merged);
        this.reportSyncChange(before, merged);
        await this.auditUpdated(id, auditBefore, merged, serviceOptions);
        return updated;
      },
      { dbObject, input, serviceOptions },
    );
  }

  /**
   * Update item via ID without checks or restrictions
   * Warning: Disables the handling of rights and restrictions!
   */
  async updateForce(id: string, input: PlainObject<UpdateInput>, serviceOptions?: ServiceOptions): Promise<Model> {
    serviceOptions = serviceOptions || {};
    serviceOptions.force = true;
    return this.update(id, input, serviceOptions);
  }

  /**
   * Update item via ID without checks, restrictions or preparations
   * Warning: Disables the handling of rights and restrictions! The raw data may contain secrets (such as passwords).
   */
  async updateRaw(id: string, input: PlainObject<UpdateInput>, serviceOptions?: ServiceOptions): Promise<Model> {
    serviceOptions = serviceOptions || {};
    serviceOptions.raw = true;
    return this.updateForce(id, input, serviceOptions);
  }

  /**
   * Delete item via ID
   */
  async delete(id: string, serviceOptions?: ServiceOptions): Promise<Model> {
    const expectedVersion = this.expectedVersionOf(serviceOptions);
    if (this.usesNeutralStore) {
      const stored = await this.dataStore.findById(id, neutralSelect(serviceOptions?.select));
      if (!stored) {
        throw new NotFoundException(`No ${this.mainModelConstructor.name} found with ID: ${id}`);
      }
      this.assertVersion(id, stored, expectedVersion);
      return this.process(
        async () => {
          await this.removeOrTombstone(id, expectedVersion);
          this.reportSyncChange(stored);
          await this.reportAudit('delete', id, [], serviceOptions);
          return stored;
        },
        { dbObject: stored, serviceOptions },
      );
    }
    const query = this.mainDbModel.findById(id);
    if (serviceOptions?.select) {
      query.select(serviceOptions.select);
    }
    const dbObject = await query.exec();
    if (!dbObject) {
      throw new NotFoundException(`No ${this.mainModelConstructor.name} found with ID: ${id}`);
    }
    this.assertVersion(id, dbObject, expectedVersion);
    return this.process(
      async () => {
        if (this.mongoSync) {
          // A synchronized model's delete leaves a tombstone, which is how clients learn of it
          await this.removeOrTombstone(id, expectedVersion);
          this.reportSyncChange(dbObject);
        } else {
          await this.mainDbModel.findByIdAndDelete(id).exec();
        }
        await this.reportAudit('delete', id, [], serviceOptions);
        return dbObject;
      },
      { dbObject, serviceOptions },
    );
  }

  // -- audit log (`auditLog` config, DEV-4432) ---------------------------------------------------------------

  /** The audit log's listener when it logs this model; `undefined` otherwise — one check without the module */
  protected get auditListener() {
    const listener = getAuditLogListener();
    return listener?.isAudited(this.auditModelName, this.mainModelConstructor) ? listener : undefined;
  }

  /** The name the audit log knows this service's model by: the registered model name */
  protected get auditModelName(): string {
    return this.dataStore?.modelName ?? this.mainDbModel?.modelName ?? this.mainModelConstructor?.name;
  }

  /** The stored values of the fields an update names, compared after the write; `undefined` when nobody logs */
  protected auditBefore(stored: Record<string, any> | undefined, input: unknown): Map<string, string> | undefined {
    return this.auditListener ? auditSnapshot(stored, input as Record<string, any>) : undefined;
  }

  /** Log a created record with the names of the fields its input set; answers the record */
  protected async auditCreated<R>(created: R, input: unknown, serviceOptions?: ServiceOptions): Promise<R> {
    const record = created as Record<string, any>;
    const id = record?.id ?? record?._id;
    if (id !== undefined && id !== null) {
      await this.reportAudit(
        'create',
        String(getStringIds(id)),
        auditInputFields(input as Record<string, any>),
        serviceOptions,
      );
    }
    return created;
  }

  /** Log an update with the names of the fields whose value changed; an update that changed nothing is not logged */
  protected async auditUpdated(
    id: string,
    before: Map<string, string> | undefined,
    written: Record<string, any>,
    serviceOptions?: ServiceOptions,
  ): Promise<void> {
    if (!before) {
      return;
    }
    const fields = auditChangedFields(before, written);
    if (fields.length) {
      await this.reportAudit('update', id, fields, serviceOptions);
    }
  }

  /**
   * Hand a successful write to the audit log — names only, never values. A no-op without the module or for a model it
   * does not log; a failure is logged, never thrown: the write it follows has happened.
   */
  protected async reportAudit(
    action: AuditAction,
    recordId: string,
    fields: string[],
    serviceOptions?: ServiceOptions,
  ): Promise<void> {
    const listener = this.auditListener;
    if (!listener) {
      return;
    }
    const model = this.auditModelName;
    try {
      await listener.recordWrite({
        action,
        fields,
        model,
        recordId: String(getStringIds(recordId)),
        userId: serviceOptions?.currentUser?.id ? String(serviceOptions.currentUser.id) : resolveAuditActorId(),
      });
    } catch (error) {
      Logger.error(
        `Audit log entry for ${action} of ${model} ${recordId} not written: ${(error as Error)?.message ?? error}`,
        this.constructor.name,
      );
    }
  }

  // -- synchronized models (`@PersistedModel({ sync })`) ------------------------------------------------------

  /** The sync declaration of the main model on its MongoDB path, read from the Mongoose schema */
  protected get mongoSync(): SyncDescriptor | undefined {
    return this.usesNeutralStore ? undefined : syncOfSchema(this.mainDbModel?.schema);
  }

  /** Whether the main model is synchronized, on whichever database it lives */
  protected get isSynchronized(): boolean {
    return !!this.dataStore?.capabilities.changeOrder;
  }

  /** A Mongoose query or aggregation that also sees tombstones when the caller asked (`includeTombstones`) */
  protected withTombstones<Q extends object>(query: Q, serviceOptions?: ServiceOptions): Q {
    return serviceOptions?.includeTombstones && this.mongoSync ? includeTombstones(query) : query;
  }

  /** `serviceOptions.expectedVersion`, checked; only a synchronized model has a version */
  protected expectedVersionOf(serviceOptions?: ServiceOptions): number | undefined {
    if (serviceOptions?.expectedVersion === undefined || serviceOptions.expectedVersion === null) {
      return undefined;
    }
    if (!this.isSynchronized) {
      throw new UnsupportedCapabilityError(
        `expectedVersion: ${this.mainModelConstructor?.name ?? this.dataStore?.modelName} is not a synchronized model ` +
          '(@PersistedModel({ sync }))',
      );
    }
    return assertExpectedVersion(serviceOptions.expectedVersion);
  }

  /** The early answer to a conditional change on a record that already has another version */
  protected assertVersion(id: string, stored: any, expectedVersion: number | undefined): void {
    if (expectedVersion !== undefined && stored?.version !== expectedVersion) {
      this.versionConflict(id);
    }
  }

  protected versionConflict(id: string): never {
    throw new VersionConflictError(this.mainModelConstructor?.name ?? this.dataStore.modelName, id);
  }

  /**
   * The tenant and scope fields of a stored record as they are BEFORE a write — taken before `mergePlain()`, which
   * merges the input INTO the stored object. `undefined` when nobody listens or the model is not synchronized.
   */
  protected syncAccessSnapshot(stored: Record<string, any> | undefined): Record<string, any> | undefined {
    if (!stored || !getSyncAccessListener() || !this.isSynchronized) {
      return undefined;
    }
    const scope = getModelDescriptor(this.dataStore.modelName)?.sync?.scope ?? [];
    return Object.fromEntries(
      ['tenantId', ...scope].map((field) => [field, Array.isArray(stored[field]) ? [...stored[field]] : stored[field]]),
    );
  }

  /**
   * Tell the sync module that this write took a synchronized record away from users who could see it: moved to
   * another tenant, or a scope field (`sync.scope`, e.g. `ownerId`) changed away from a user (offline-sync plan §3.8).
   * Their clients then answer the next pull with a full resync and lose the local copy. A no-op without the module.
   * A failure is logged, never thrown: the write it follows has happened.
   */
  protected async reportSyncAccessMove(
    stored: Record<string, any> | undefined,
    written: Record<string, any>,
  ): Promise<void> {
    const listener = getSyncAccessListener();
    if (!listener || !stored) {
      return;
    }
    const model = this.dataStore.modelName;
    const ids = (value: unknown): string[] =>
      value === undefined || value === null
        ? []
        : (Array.isArray(value) ? value : [value]).flatMap((item) =>
            item === undefined || item === null ? [] : [String(getStringIds(item))],
          );
    const after = (field: string) => (field in written ? written[field] : stored[field]);
    const [tenantBefore] = ids(stored.tenantId);
    const tenantChanged = !!tenantBefore && ids(after('tenantId'))[0] !== tenantBefore;
    const usersLost = (getModelDescriptor(model)?.sync?.scope ?? []).flatMap((field) => {
      const now = new Set(ids(after(field)));
      return ids(stored[field]).filter((user) => !now.has(user));
    });
    if (!tenantChanged && !usersLost.length) {
      return;
    }
    try {
      await listener.recordMoved({ model, tenantChanged, tenantId: tenantBefore, usersLost: [...new Set(usersLost)] });
    } catch (error) {
      Logger.error(
        `Sync access epoch for a moved ${model} record not bumped — affected clients keep their copy until their next ` +
          `full resync: ${(error as Error)?.message ?? error}`,
        this.constructor.name,
      );
    }
  }

  /**
   * Tell the sync module that a write of a synchronized record succeeded, so the subscribers of its hints learn of it
   * (offline-sync plan §3.9) — with the tenants the record was in before and after the write. A no-op without the
   * module and on any other model; a failure is logged, never thrown: the write has happened.
   */
  protected reportSyncChange(...records: (Record<string, any> | null | undefined)[]): void {
    const listener = getSyncAccessListener();
    if (!listener?.recordChanged || !this.isSynchronized) {
      return;
    }
    const tenantIds = new Set<string>();
    for (const record of records) {
      const tenantId = record?.tenantId;
      if (tenantId !== undefined && tenantId !== null && tenantId !== '') {
        tenantIds.add(String(getStringIds(tenantId)));
      }
    }
    try {
      listener.recordChanged({ model: this.dataStore.modelName, tenantIds: [...tenantIds] });
    } catch (error) {
      Logger.warn(
        `Sync hint for a ${this.dataStore.modelName} write not sent — clients learn of it at their next pull: ` +
          `${(error as Error)?.message ?? error}`,
        this.constructor.name,
      );
    }
  }

  /** `reportSyncChange()` for a created record, which it answers */
  protected syncChanged<R>(created: R): R {
    this.reportSyncChange(created as any);
    return created;
  }

  /**
   * Delete through the store: a synchronized model's record becomes a tombstone (conditional on `expectedVersion`),
   * any other model's is removed
   */
  protected async removeOrTombstone(id: string, expectedVersion: number | undefined): Promise<void> {
    if (expectedVersion === undefined) {
      await this.dataStore.deleteById(id);
      return;
    }
    const removed = await this.dataStore.deleteOne({ id, version: expectedVersion } as Where);
    if (!removed) {
      this.versionConflict(id);
    }
  }

  /**
   * Delete item via ID without checks or restrictions
   * Warning: Disables the handling of rights and restrictions!
   */
  async deleteForce(id: string, serviceOptions?: ServiceOptions): Promise<Model> {
    serviceOptions = serviceOptions || {};
    serviceOptions.force = true;
    return this.delete(id, serviceOptions);
  }

  /**
   * Delete item via ID without checks, restrictions or preparations
   * Warning: Disables the handling of rights and restrictions! The raw data may contain secrets (such as passwords).
   */
  async deleteRaw(id: string, serviceOptions?: ServiceOptions): Promise<Model> {
    serviceOptions = serviceOptions || {};
    serviceOptions.raw = true;
    return this.deleteForce(id, serviceOptions);
  }

  /**
   * Append items to an array field without loading the full array.
   * Uses MongoDB $push — bypasses the process() pipeline entirely.
   * Mongoose plugins (Tenant, Audit, RoleGuard) fire via pre('findOneAndUpdate').
   *
   * Use this instead of loading the full array and passing it through update():
   * @example
   * // WRONG — OOM risk on large arrays:
   * // entity.logs.push(newLog);
   * // await this.update(id, { logs: entity.logs });
   *
   * // CORRECT — atomic append:
   * await this.pushToArray(id, 'logs', newLog);
   * await this.pushToArray(id, 'logs', newLog, { $slice: -500 }); // Keep last 500
   *
   * @param id - Document ID (string, ObjectId, or object with id/_id property)
   * @param field - Array field name. MUST be a compile-time constant — never pass user-controlled input.
   * @param items - Item(s) to append
   * @param options - MongoDB $push modifiers ($slice, $position, $sort)
   */
  async pushToArray(
    id: string | Types.ObjectId | { id?: any; _id?: any },
    field: string,
    items: any | any[],
    options?: { $slice?: number; $position?: number; $sort?: Record<string, 1 | -1> },
  ): Promise<void> {
    if (typeof field !== 'string' || field.startsWith('$') || field.includes('\0')) {
      throw new Error(`pushToArray: invalid field name "${field}"`);
    }

    const itemsArray = Array.isArray(items) ? items : [items];
    if (itemsArray.length === 0) {
      return;
    }

    await this.dataStore.pushToArray(getStringIds(id), field, itemsArray, {
      position: options?.$position,
      slice: options?.$slice,
      sort: options?.$sort,
    });
  }

  /**
   * Remove items from an array field.
   * Uses MongoDB $pull — bypasses the process() pipeline entirely.
   * Mongoose plugins (Tenant, Audit, RoleGuard) fire via pre('findOneAndUpdate').
   *
   * @example
   * // Remove by exact match
   * await this.pullFromArray(id, 'tags', 'obsolete');
   *
   * // Remove by condition
   * await this.pullFromArray(id, 'logs', { level: 'DEBUG' });
   *
   * @param id - Document ID (string, ObjectId, or object with id/_id property)
   * @param field - Array field name. MUST be a compile-time constant — never pass user-controlled input.
   * @param condition - Match condition for removal. MUST be application-controlled.
   */
  async pullFromArray(
    id: string | Types.ObjectId | { id?: any; _id?: any },
    field: string,
    condition: any,
  ): Promise<void> {
    if (typeof field !== 'string' || field.startsWith('$') || field.includes('\0')) {
      throw new Error(`pullFromArray: invalid field name "${field}"`);
    }

    await this.dataStore.pullFromArray(getStringIds(id), field, condition);
  }

  /**
   * Execute, populate and map Mongoose query or document(s) with serviceOptions
   * Generic T is the type of the returned object(s)
   *
   * @example const user = await this.populateAndProcessQuery<User>(User.findById(id), serviceOptions);
   * @example const users = await this.populateAndProcessQuery<User[]>(User.find({name: {'$regex': 'ma'}}), {...serviceOptions, populate:['contacts'], force: true});
   */
  async processQueryOrDocument<T extends CoreModel | CoreModel[] = CoreModel>(
    queryOrDocument: Document | Document[] | Query<unknown, unknown>,
    serviceOptions?: ServiceOptions,
  ): Promise<T> {
    return this.process(
      () => {
        if (isMongooseQuery(queryOrDocument)) {
          this.assertMongooseStore('processQueryOrDocument (with a Mongoose query)');
          if (serviceOptions?.select && queryOrDocument.select && typeof queryOrDocument.select === 'function') {
            queryOrDocument.select(serviceOptions.select);
          }
          return queryOrDocument.exec();
        }
        return queryOrDocument;
      },
      { serviceOptions },
    );
  }

  /**
   * Refuse an API that only exists on MongoDB when the main model is stored elsewhere. The Mongoose model may still
   * be registered for such a model, so continuing would read or write ANOTHER database without a word.
   */
  protected assertMongooseStore(method: string): void {
    if (this.usesNeutralStore) {
      throw new UnsupportedCapabilityError(
        `${method}() needs a MongoDB store, but ${this.dataStore.modelName} is stored on ${this.dataStore.driver} — ` +
          'use this.dataStore (or this.dataStore.native(reason) for the engine API)',
      );
    }
  }
}

/**
 * A `select` service option as a data store's projection: names to return, or — with MongoDB's `-name` — names to leave
 * out. Both at once is refused by the store, as by MongoDB.
 */
function neutralSelect(select: unknown): Pick<FindOptions, 'exclude' | 'select'> {
  if (select === undefined || select === null) {
    return {};
  }
  const names =
    typeof select === 'string'
      ? select.split(/\s+/).filter(Boolean)
      : Array.isArray(select)
        ? select.map(String)
        : Object.entries(select as Record<string, unknown>).map(([name, include]) => (include ? name : `-${name}`));
  const exclude = names.filter((name) => name.startsWith('-')).map((name) => name.slice(1));
  const include = names.filter((name) => !name.startsWith('-')).map((name) => (name === '_id' ? 'id' : name));
  return {
    ...(exclude.length ? { exclude } : {}),
    ...(include.length ? { select: include } : {}),
  };
}

/** `includeTombstones` of the service options as a store option */
function tombstoneOption(serviceOptions?: ServiceOptions): { includeTombstones?: boolean } {
  return serviceOptions?.includeTombstones ? { includeTombstones: true } : {};
}

/** The filter and query options of a CrudService call as the neutral filter and find options */
function neutralQuery(
  query: { filterQuery?: unknown; queryOptions?: QueryOptions },
  serviceOptions?: ServiceOptions,
): { options: FindOptions; where: Where } {
  const queryOptions = query.queryOptions || {};
  const options: FindOptions = {
    collation: (serviceOptions?.collation || ConfigService.get('mongoose.collation')) as Record<string, unknown>,
    ...neutralSelect(serviceOptions?.select),
    ...tombstoneOption(serviceOptions),
  };
  const skip = queryOptions.skip ?? queryOptions.offset;
  const limit = queryOptions.limit ?? queryOptions.take;
  if (skip) {
    options.skip = skip;
  }
  if (limit) {
    options.limit = limit;
  }
  if (queryOptions.sort) {
    options.sort = neutralSort(queryOptions.sort);
  }
  return { options, where: (query.filterQuery ?? {}) as Where };
}

function neutralSort(sort: unknown): Record<string, -1 | 1> {
  const result: Record<string, -1 | 1> = {};
  if (typeof sort === 'string') {
    for (const token of sort.split(/\s+/).filter(Boolean)) {
      result[token.replace(/^-/, '')] = token.startsWith('-') ? -1 : 1;
    }
    return result;
  }
  for (const [field, direction] of Object.entries(sort as Record<string, unknown>)) {
    result[field] = direction === -1 || direction === 'desc' || direction === 'descending' ? -1 : 1;
  }
  return result;
}
