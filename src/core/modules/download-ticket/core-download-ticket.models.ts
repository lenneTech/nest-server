import { createSchema } from '../../common/persistence/mongo/mongoose-compat.js';
import { DOWNLOAD_TICKET_COLLECTION } from './core-download-ticket.constants.js';

/**
 * The download tickets as a framework model: registered with `CorePersistenceModule.forFeature()` only when
 * `downloadTickets` is configured, it follows `database` like every other model — a collection on MongoDB, the table
 * `download_tickets` on SQL.
 *
 * Only the SHA-256 hash of a token is stored, never the token. `scope` keeps the tenant scope of the issuing request
 * (`boundTenant` for one tenant, `boundTenants` for the user's memberships), so a redeem never reaches further.
 * `boundTenant` is not `tenantId`: that name makes the tenant plugin scope the collection itself, and the redeem request
 * has no tenant context until the ticket gave it one. `expiresAt` is a TTL index on MongoDB and the expiry sweep on
 * SQL; every read checks it as well. `usedAt` is set while a redeem runs the producer; a ticket whose producer ran is
 * deleted.
 */
export const DownloadTicketSchema = createSchema(
  {
    boundTenant: { index: true, type: String },
    boundTenants: { type: [String] },
    createdAt: { type: Date },
    expiresAt: { index: { expireAfterSeconds: 0 }, type: Date },
    payload: { type: Object },
    producer: { type: String },
    scope: { type: String },
    tokenHash: { index: { unique: true }, type: String },
    usedAt: { type: Date },
    userId: { index: true, type: String },
  },
  { collection: DOWNLOAD_TICKET_COLLECTION, versionKey: false },
);

/** A stored ticket */
export interface CoreDownloadTicket {
  /** The tenant the issuing request was scoped to (`scope: 'tenant'`) */
  boundTenant?: null | string;
  /** The user's memberships when the issuing request had no tenant (`scope: 'tenants'`) */
  boundTenants?: null | string[];
  createdAt: Date;
  expiresAt: Date;
  id: string;
  /** What the producer needs to build the download, as JSON */
  payload?: unknown;
  /** The registered producer that builds the download */
  producer: string;
  /** The tenant scope of the issuing request: `tenant`, `tenants`, `admin` or `none` */
  scope?: 'admin' | 'none' | 'tenant' | 'tenants';
  /** SHA-256 of the token, hex */
  tokenHash: string;
  /** Set while a redeem runs the producer */
  usedAt?: Date | null;
  /** The user the ticket was issued to */
  userId: string;
}
