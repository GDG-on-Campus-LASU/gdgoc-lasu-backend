/**
 * The MongoDB connection, shared process-wide.
 *
 * Unlike the website, this service has no seed-content fallback: an API with
 * no database has nothing to serve, so a missing MONGODB_URI is a hard failure
 * at the first query rather than a silent degradation.
 *
 * One client per instance, created lazily and reused. The driver's own pool
 * handles concurrency, so a serverless instance that is frozen between
 * requests keeps its sockets warm instead of reconnecting on every call —
 * which is why the connect promise is cached rather than the client alone.
 * Two concurrent cold requests would otherwise each open their own pool.
 */
import { MongoClient, type ClientSession, type Collection, type Db, type Document } from 'mongodb';

export class MissingDatabaseUriError extends Error {
  constructor() {
    super('MONGODB_URI is not set.');
    this.name = 'MissingDatabaseUriError';
  }
}

/** Collection names in one place, so a typo is a compile error, not an empty result. */
export const COLLECTIONS = {
  team: 'team_members',
  events: 'events',
  posts: 'posts',
  submissions: 'team_submissions',
  settings: 'settings',
  postSubmissions: 'post_submissions',
} as const;

const DEFAULT_POOL_MAX = 5;
const DEFAULT_DB_NAME = 'gdgoc_lasu';

/**
 * `Number('')` is 0 and `Number('abc')` is NaN, either of which would leave
 * the pool unable to open a connection — and a half-commented `POOL_MAX=` in
 * an env file is an easy way to get there. Fall back to the default unless the
 * value is a usable positive integer.
 */
function poolMax(): number {
  const parsed = Number(process.env.DATABASE_POOL_MAX);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_POOL_MAX;
}

/**
 * The database name, resolved explicitly rather than left to the driver.
 *
 * `client.db()` with no argument falls back to "test" when the URI carries no
 * path — an easy way to write production content into a database nobody looks
 * at. Prefer MONGODB_DB, then the URI's own path, then a named default.
 */
export function databaseName(uri = process.env.MONGODB_URI ?? ''): string {
  const explicit = process.env.MONGODB_DB?.trim();
  if (explicit) return explicit;

  // mongodb+srv://user:pass@host/dbname?retryWrites=true -> dbname
  const fromUri = uri.split('://')[1]?.split('?')[0]?.split('/')[1];
  return fromUri ? decodeURIComponent(fromUri) : DEFAULT_DB_NAME;
}

let client: MongoClient | undefined;
let connecting: Promise<MongoClient> | undefined;

function getClient(): Promise<MongoClient> {
  if (connecting) return connecting;

  const uri = process.env.MONGODB_URI;
  if (!uri) throw new MissingDatabaseUriError();

  const created = new MongoClient(uri, {
    maxPoolSize: poolMax(),
    minPoolSize: 0,
    // Fail fast when the cluster is unreachable or the IP is not allow-listed,
    // rather than holding the request open for the 30 s default.
    serverSelectionTimeoutMS: 10_000,
    connectTimeoutMS: 10_000,
    // Atlas requires it and it costs nothing locally.
    retryWrites: true,
  });

  connecting = created
    .connect()
    .then((connected) => {
      client = connected;
      return connected;
    })
    .catch((error) => {
      // Do not cache a failed connect: the next request should retry rather
      // than inherit this rejection for the life of the instance.
      connecting = undefined;
      throw error;
    });

  return connecting;
}

export async function getDb(): Promise<Db> {
  const connected = await getClient();
  return connected.db(databaseName());
}

/** A typed handle to one collection. */
export async function getCollection<T extends Document>(
  name: (typeof COLLECTIONS)[keyof typeof COLLECTIONS],
): Promise<Collection<T>> {
  return (await getDb()).collection<T>(name);
}

export function hasDatabase(): boolean {
  return Boolean(process.env.MONGODB_URI);
}

/**
 * Runs `fn` inside one transaction, so either every write in it lands or none
 * does.
 *
 * Needs a replica set, which Atlas always is. A plain local `mongod` started
 * without `--replSet` has no transactions and will throw here — that is why
 * the seed script does not use this and relies on idempotent upserts instead.
 * Approval cannot: it writes two documents that must agree.
 */
export async function withTransaction<T>(
  fn: (session: ClientSession) => Promise<T>,
): Promise<T> {
  const connected = await getClient();
  return connected.withSession((session) => session.withTransaction(() => fn(session)));
}

/** For a clean shutdown locally; serverless instances are frozen, not closed. */
export async function closeDb(): Promise<void> {
  const current = client;
  client = undefined;
  connecting = undefined;
  if (current) await current.close();
}

/** 11000 = duplicate key, i.e. a unique index rejected the write. */
export function isDuplicateKey(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: number | string }).code === 11000
  );
}

/**
 * A value that cannot be a document id at all — a malformed ObjectId handed to
 * the driver. Matched by name so the BSON package does not have to be imported
 * separately from the driver that bundles it.
 */
export function isMalformedId(error: unknown): boolean {
  return error instanceof Error && error.name === 'BSONError';
}
