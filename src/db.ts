import { MongoClient, type ClientSession, type Collection, type Db, type Document } from 'mongodb';

export class MissingDatabaseUriError extends Error {
  constructor() {
    super('MONGODB_URI is not set.');
    this.name = 'MissingDatabaseUriError';
  }
}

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

function poolMax(): number {
  const parsed = Number(process.env.DATABASE_POOL_MAX);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_POOL_MAX;
}

export function databaseName(uri = process.env.MONGODB_URI ?? ''): string {
  const explicit = process.env.MONGODB_DB?.trim();
  if (explicit) return explicit;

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
    serverSelectionTimeoutMS: 10_000,
    connectTimeoutMS: 10_000,
    retryWrites: true,
  });

  connecting = created
    .connect()
    .then((connected) => {
      client = connected;
      return connected;
    })
    .catch((error) => {
      connecting = undefined;
      throw error;
    });

  return connecting;
}

export async function getDb(): Promise<Db> {
  const connected = await getClient();
  return connected.db(databaseName());
}

export async function getCollection<T extends Document>(
  name: (typeof COLLECTIONS)[keyof typeof COLLECTIONS],
): Promise<Collection<T>> {
  return (await getDb()).collection<T>(name);
}

export function hasDatabase(): boolean {
  return Boolean(process.env.MONGODB_URI);
}

export async function withTransaction<T>(
  fn: (session: ClientSession) => Promise<T>,
): Promise<T> {
  const connected = await getClient();
  return connected.withSession((session) => session.withTransaction(() => fn(session)));
}

export async function closeDb(): Promise<void> {
  const current = client;
  client = undefined;
  connecting = undefined;
  if (current) await current.close();
}

export function isDuplicateKey(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: number | string }).code === 11000
  );
}

export function isMalformedId(error: unknown): boolean {
  return error instanceof Error && error.name === 'BSONError';
}
