/**
 * The Postgres connection, shared process-wide.
 *
 * Unlike the website, this service has no seed-content fallback: an API with
 * no database has nothing to serve, so a missing DATABASE_URL is a hard
 * failure at the first query rather than a silent degradation.
 *
 * `prepare: false` is required for transaction-mode poolers (PgBouncer, and
 * Neon's `-pooler` hosts). They hand a different backend connection to each
 * statement, so a prepared statement from one is not visible to the next.
 */
import postgres, { type Sql } from 'postgres';

export class MissingDatabaseUrlError extends Error {
  constructor() {
    super('DATABASE_URL is not set.');
    this.name = 'MissingDatabaseUrlError';
  }
}

const DEFAULT_POOL_MAX = 5;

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

let client: Sql | undefined;

export function getSql(): Sql {
  if (client) return client;

  const url = process.env.DATABASE_URL;
  if (!url) throw new MissingDatabaseUrlError();

  client = postgres(url, {
    max: poolMax(),
    idle_timeout: 20,
    connect_timeout: 10,
    prepare: false,
    onnotice: () => {},
  });

  return client;
}

export function hasDatabase(): boolean {
  return Boolean(process.env.DATABASE_URL);
}

/** For a clean shutdown locally; serverless instances are frozen, not closed. */
export async function closeSql(): Promise<void> {
  if (!client) return;
  const current = client;
  client = undefined;
  await current.end({ timeout: 5 });
}

/** 23505 = unique_violation. */
export function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: string }).code === '23505'
  );
}

/** 22P02 = invalid_text_representation, e.g. a malformed UUID in a path. */
export function isMalformedInput(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: string }).code === '22P02'
  );
}
