/**
 * How a write of `CrudService` reaches the audit log (`auditLog` config, DEV-4432) without the persistence layer or
 * `CrudService` importing the module: the module registers itself here when it starts, and `CrudService.create()`,
 * `update()` and `delete()` report every successful write of a logged model. Nothing is registered without an
 * `auditLog` configuration — every report is then one `undefined` check, no work per request.
 *
 * Also holds the comparison `update()` uses to tell which fields a change touched, by NAME: the audit log never
 * stores a value, so nothing a value carries (a password, an IBAN, a health record) can reach it.
 *
 * Import-free leaf (types only): every caller may import it without an import cycle.
 */

/** What happened to the record. `restore` and any other action come from a project (`CoreAuditLogService.record()`) */
export type AuditAction = 'create' | 'delete' | 'restore' | 'update' | (string & {});

/** One logged write — names only, never values */
export interface AuditWrite {
  action: AuditAction;
  /** Names of the fields the write set or changed, sorted; empty for a delete */
  fields: string[];
  /** The model's registered name */
  model: string;
  /** The record's id */
  recordId: string;
  /** Who acted; `undefined` for system work (no user: cron, migration, seed) */
  userId?: string;
}

export interface AuditLogListener {
  /** Whether writes of the model are logged (`@Audited()` on its class, or named in `auditLog.models`) */
  isAudited(model: string, modelClass?: Function): boolean;
  /** Store one write; a failure is the caller's to log, never to throw on — the write has happened */
  recordWrite(write: AuditWrite): Promise<void>;
}

let listener: AuditLogListener | undefined;

/** Set by the audit log module when it starts, cleared when it stops */
export function setAuditLogListener(value: AuditLogListener | undefined): void {
  listener = value;
}

export function getAuditLogListener(): AuditLogListener | undefined {
  return listener;
}

/**
 * Bookkeeping fields every write touches or the store manages — never reported as changed: `updatedBy` is set on each
 * update, `updatedAt` stamped by the store, the id never changes, and the sync columns are the store's.
 */
export const AUDIT_IGNORED_FIELDS: ReadonlySet<string> = new Set([
  '_id',
  'createdAt',
  'createdBy',
  'id',
  'syncAt',
  'syncSeq',
  'updatedAt',
  'updatedBy',
  'version',
]);

/** Deeper than this, two values count as different: a self-referencing value must not hang the write */
const MAX_DEPTH = 20;

function normalize(value: unknown, depth: number): unknown {
  if (value === undefined || value === null) {
    return null;
  }
  if (depth > MAX_DEPTH) {
    return { $deep: Math.random() };
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString();
  }
  // A SQL `bigint` column reads as a BigInt, which JSON.stringify refuses
  if (typeof value === 'bigint') {
    return { $bigint: value.toString() };
  }
  if (typeof value !== 'object') {
    return value;
  }
  const object = value as Record<string, any>;
  // An ObjectId (bson, Mongoose) compares by its hex string, so a stored id equals the same id given as a string
  if (typeof object.toHexString === 'function') {
    return object.toHexString();
  }
  if (typeof Buffer !== 'undefined' && Buffer.isBuffer(object)) {
    return object.toString('base64');
  }
  if (Array.isArray(object)) {
    return object.map((item) => normalize(item, depth + 1));
  }
  const plain = typeof object.toObject === 'function' ? object.toObject() : object;
  return Object.fromEntries(
    Object.keys(plain)
      .filter((key) => plain[key] !== undefined)
      .sort()
      .map((key) => [key, normalize(plain[key], depth + 1)]),
  );
}

/**
 * A comparable form of a field's value: dates by instant, ObjectIds by hex, BigInts by their digits, objects with
 * sorted keys. Only ever compared with another fingerprint in memory — it is never stored. Never throws: it runs inside
 * the write it reports on, so a value it cannot read (a getter that throws) counts as changed instead.
 */
export function auditFingerprint(value: unknown): string {
  try {
    return JSON.stringify(normalize(value, 0));
  } catch {
    return `{"$uncomparable":${Math.random()}}`;
  }
}

/** The names of the fields an input sets (create), without bookkeeping fields and undefined values, sorted */
export function auditInputFields(input: Record<string, any> | null | undefined): string[] {
  if (!input || typeof input !== 'object') {
    return [];
  }
  return Object.keys(input)
    .filter((key) => input[key] !== undefined && !AUDIT_IGNORED_FIELDS.has(key))
    .sort();
}

/**
 * The fingerprints of the stored values of the fields an update input names — taken BEFORE the input is merged into
 * the stored record (`mergePlain()` merges into it).
 */
export function auditSnapshot(
  stored: Record<string, any> | null | undefined,
  input: Record<string, any> | null | undefined,
): Map<string, string> {
  const snapshot = new Map<string, string>();
  for (const key of auditInputFields(input)) {
    snapshot.set(key, auditFingerprint(stored?.[key]));
  }
  return snapshot;
}

/** The names of the fields whose value differs between the snapshot and the record as written, sorted */
export function auditChangedFields(snapshot: Map<string, string>, written: Record<string, any>): string[] {
  const changed: string[] = [];
  for (const [key, before] of snapshot) {
    if (auditFingerprint(written?.[key]) !== before) {
      changed.push(key);
    }
  }
  return changed.sort();
}
