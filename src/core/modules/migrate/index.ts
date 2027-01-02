/**
 * Migration module exports
 *
 * This module provides MongoDB-based state storage for migration frameworks.
 * It is compatible with the @nodepit/migrate-state-store-mongodb package
 * and supports MongoDB 6+.
 *
 * @example
 * ```typescript
 * import { MongoStateStore, synchronizedUp, createMigrationStore } from '@lenne.tech/nest-server';
 *
 * // Basic usage
 * const stateStore = new MongoStateStore('mongodb://localhost/mydb');
 *
 * // With custom collection names
 * const stateStore = new MongoStateStore({
 *   uri: 'mongodb://localhost/mydb',
 *   collectionName: 'my_migrations',
 *   lockCollectionName: 'migration_lock'
 * });
 *
 * // Using synchronized migration for clustered environments
 * await synchronizedUp({
 *   migrationsDirectory: './migrations',
 *   stateStore: new MongoStateStore({
 *     uri: 'mongodb://localhost/mydb',
 *     lockCollectionName: 'migration_lock'
 *   })
 * });
 *
 * // Create a migration store for use with migrate CLI
 * // In your project's migrations-utils/migrate.js:
 * const { createMigrationStore } = require('@lenne.tech/nest-server');
 * const config = require('../src/config.env');
 * module.exports = createMigrationStore(config.default.mongoose.uri);
 * ```
 */

export * from './cli/migrate-cli.js';
export * from './migration-database-wait.js';
export * from './migration.helper.js';
export * from './migration-runner.js';
export * from './migration-state-store.interface.js';
export * from './mongo-state-store.js';
export * from './sql-migration.helper.js';
export * from './sql-state-store.js';
