import { createSchema } from '../../common/persistence/mongo/mongoose-compat.js';
import { THROTTLER_COUNTER_COLLECTION } from './core-throttler.constants.js';

/**
 * The counters of the database storage (`throttler.storage: 'database'`) as a framework model: registered with
 * `CorePersistenceModule.forFeature()` only when that storage is chosen, it follows `database` like every other model —
 * a collection on MongoDB, the table `throttler_counters` on SQL.
 *
 * One record per throttler and client (`key`): the hits of the current window, its end, and a block once the client
 * went over the limit. Every reader decides by `windowEndsAt` / `blockedUntil` itself; MongoDB's TTL index and the SQL
 * expiry sweep only reclaim the space of records nobody asks for any more.
 */
export const ThrottlerCounterSchema = createSchema(
  {
    blocked: { type: Boolean },
    blockedUntil: { type: Date },
    expiresAt: { index: { expireAfterSeconds: 0 }, type: Date },
    hits: { type: Number },
    key: { index: { unique: true }, type: String },
    windowEndsAt: { type: Date },
  },
  { collection: THROTTLER_COUNTER_COLLECTION, versionKey: false },
);
