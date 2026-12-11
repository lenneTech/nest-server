/**
 * Recognises a database that is briefly unreachable (11.47.0): a restarting server, a primary stepping down, a reset
 * connection. `DatabaseUnavailableFilter` answers such an error with 503 instead of 500, so clients and monitoring can
 * tell a passing outage from a defect.
 *
 * Only errors that carry a database's own signature count: the MongoDB driver's and Mongoose's error classes (by name,
 * the libraries are optional), PostgreSQL SQLSTATEs, MySQL / MariaDB codes, and messages only the `pg` driver writes. A
 * plain socket error (`ECONNRESET`, `ECONNREFUSED`, …) counts only when it came out of a database connection: drivers
 * wrap theirs, and a project marks the errors of a connection of its own with `markDatabaseError()`. The same code from
 * a project's own HTTP call stays a 500, so an unreachable third-party API is never reported as a database outage.
 */

/** Whether the failed operation may have reached the database */
export type DatabaseOutageSent = 'no' | 'unknown';

export interface DatabaseOutage {
  /** Error class or code, for the log (never a message: messages can name hosts) */
  cause: string;
  /**
   * `no`: the operation provably did not reach the database (no server selected, connection refused, the server
   * refused new work), so repeating it is safe. `unknown`: the connection broke while it ran, a write may have happened.
   */
  sent: DatabaseOutageSent;
}

const DATABASE_ERROR = Symbol.for('lt.nest-server.database-error');

/** Marks an error as coming from a database connection, so its socket code is read as a database outage */
export function markDatabaseError<E>(error: E): E {
  if (error && typeof error === 'object' && !(DATABASE_ERROR in error)) {
    try {
      Object.defineProperty(error, DATABASE_ERROR, { value: true });
    } catch {
      // A frozen error stays unmarked: it then counts only through its own signature
    }
  }
  return error;
}

function isMarked(error: unknown): boolean {
  return !!error && typeof error === 'object' && (error as Record<symbol, unknown>)[DATABASE_ERROR] === true;
}

/** MongoDB driver / Mongoose errors that never reached a server */
const MONGO_NOT_SENT = new Set([
  'MongoNotConnectedError',
  'MongooseServerSelectionError',
  'MongoPoolClearedError',
  'MongoServerSelectionError',
  'MongoTopologyClosedError',
]);
/** MongoDB driver errors of a connection that broke while an operation ran */
const MONGO_UNKNOWN = new Set(['MongoNetworkError', 'MongoNetworkTimeoutError', 'MongoServerClosedError']);
/**
 * MongoDB server codes. Refused before execution: ShutdownInProgress (91), NotWritablePrimary (10107),
 * NotPrimaryNoSecondaryOk (13435), NotPrimaryOrSecondary (13436). Interrupted or lost while running: HostUnreachable (6),
 * HostNotFound (7), NetworkTimeout (89), PrimarySteppedDown (189), SocketException (9001), InterruptedAtShutdown (11600),
 * InterruptedDueToReplStateChange (11602).
 */
const MONGO_CODES_NOT_SENT = new Set([91, 10107, 13435, 13436]);
const MONGO_CODES_UNKNOWN = new Set([6, 7, 89, 189, 9001, 11600, 11602]);

/**
 * PostgreSQL SQLSTATEs. Refused at connect: cannot_connect_now (57P03, the server is starting or shutting down),
 * sqlclient_unable_to_establish_sqlconnection (08001), sqlserver_rejected_establishment_of_sqlconnection (08004),
 * too_many_connections (53300). Ended while running: admin_shutdown (57P01, also `pg_terminate_backend`),
 * crash_shutdown (57P02), connection_exception (08000), connection_does_not_exist (08003), connection_failure (08006).
 */
const PG_NOT_SENT = new Set(['57P03', '08001', '08004', '53300']);
const PG_UNKNOWN = new Set(['57P01', '57P02', '08000', '08003', '08006']);

/** mysql2 codes (MySQL, MariaDB) */
const MYSQL_NOT_SENT = new Set([
  'ER_CON_COUNT_ERROR',
  'PROTOCOL_ENQUEUE_AFTER_FATAL_ERROR',
  'PROTOCOL_ENQUEUE_AFTER_QUIT',
]);
const MYSQL_UNKNOWN = new Set(['ER_SERVER_SHUTDOWN', 'PROTOCOL_CONNECTION_LOST']);

/** Socket codes, counted only for an error out of a database connection */
const SOCKET_NOT_SENT = new Set(['EAI_AGAIN', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND']);
const SOCKET_UNKNOWN = new Set(['ECONNRESET', 'EPIPE', 'ETIMEDOUT']);

/** Messages only the `pg` driver writes (it gives these errors no code) */
const PG_MESSAGES_NOT_SENT = [
  /^Connection terminated due to connection timeout/,
  /^timeout exceeded when trying to connect/,
  /^Client has encountered a connection error and is not queryable/,
  /^Cannot use a pool after calling end on the pool/,
];
const PG_MESSAGES_UNKNOWN = [/^Connection terminated unexpectedly/];

/** Wrappers drivers put around a database error: everything below them comes out of a database connection */
const DATABASE_WRAPPERS = new Set(['DrizzleQueryError', 'MongoError', 'MongoNetworkError', 'QueryFailedError']);

/**
 * The outage a request failed on, or `undefined` for any other error. Walks the error and what it wraps (`cause`,
 * TypeORM's `driverError`, `originalError`) a few levels deep.
 */
export function classifyDatabaseOutage(error: unknown): DatabaseOutage | undefined {
  const seen = new Set<unknown>();
  const visit = (candidate: unknown, depth: number, inDatabase: boolean): DatabaseOutage | undefined => {
    if (!candidate || typeof candidate !== 'object' || seen.has(candidate) || depth > 5) {
      return undefined;
    }
    seen.add(candidate);
    const current = candidate as {
      beforeHandshake?: unknown;
      cause?: unknown;
      code?: unknown;
      driverError?: unknown;
      fatal?: unknown;
      message?: unknown;
      name?: unknown;
      originalError?: unknown;
      severity?: unknown;
    };
    const name = typeof current.name === 'string' ? current.name : '';
    const code = current.code;
    const message = typeof current.message === 'string' ? current.message : '';
    const fromDatabase = inDatabase || isMarked(candidate) || DATABASE_WRAPPERS.has(name) || name.startsWith('Mongo');

    if (MONGO_NOT_SENT.has(name)) {
      return { cause: name, sent: 'no' };
    }
    if (MONGO_UNKNOWN.has(name)) {
      return { cause: name, sent: current.beforeHandshake === true ? 'no' : 'unknown' };
    }
    if (name.startsWith('Mongo') && typeof code === 'number') {
      if (MONGO_CODES_NOT_SENT.has(code)) {
        return { cause: `${name} ${code}`, sent: 'no' };
      }
      if (MONGO_CODES_UNKNOWN.has(code)) {
        return { cause: `${name} ${code}`, sent: 'unknown' };
      }
    }
    // Mongoose holds commands while it has no connection (`bufferCommands`) and gives up after `bufferTimeoutMS`
    if (name === 'MongooseError' && /buffering timed out after/.test(message)) {
      return { cause: 'MongooseError buffering timeout', sent: 'no' };
    }
    if (typeof code === 'string') {
      if (PG_NOT_SENT.has(code) || MYSQL_NOT_SENT.has(code)) {
        return { cause: code, sent: 'no' };
      }
      if (PG_UNKNOWN.has(code) || MYSQL_UNKNOWN.has(code)) {
        return { cause: code, sent: 'unknown' };
      }
      // mysql2 flags a broken connection as fatal; pg's errors carry a severity
      const databaseSocket = fromDatabase || current.fatal === true || typeof current.severity === 'string';
      if (databaseSocket && SOCKET_NOT_SENT.has(code)) {
        return { cause: code, sent: 'no' };
      }
      if (databaseSocket && SOCKET_UNKNOWN.has(code)) {
        return { cause: code, sent: 'unknown' };
      }
    }
    if (PG_MESSAGES_NOT_SENT.some((pattern) => pattern.test(message))) {
      return { cause: 'pg connection', sent: 'no' };
    }
    if (PG_MESSAGES_UNKNOWN.some((pattern) => pattern.test(message))) {
      return { cause: 'pg connection', sent: 'unknown' };
    }
    for (const inner of [current.cause, current.driverError, current.originalError]) {
      const found = visit(inner, depth + 1, fromDatabase);
      if (found) {
        return found;
      }
    }
    return undefined;
  };
  return visit(error, 0, false);
}

/**
 * Throws `error` again when it means the database is unreachable (11.47.0). For every catch block that turns a failed
 * lookup into "no user", "invalid credentials" or "refused": during an outage those answers are wrong. A signed-in user
 * read as anonymous gets 401, and a frontend signs them out; a sign-in reads as a wrong password. Thrown again, the
 * error reaches `DatabaseUnavailableFilter`, which answers 503.
 */
export function rethrowDatabaseOutage(error: unknown): void {
  if (classifyDatabaseOutage(error)) {
    throw error;
  }
}
