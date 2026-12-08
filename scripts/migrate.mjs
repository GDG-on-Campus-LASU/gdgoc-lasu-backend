/**
 * Applies db/migrations/*.sql in filename order, exactly once each.
 *
 * Usage: npm run db:migrate
 *
 * Each file runs inside a transaction together with the INSERT that records
 * it, so a migration either applies and is marked, or does neither — it can
 * never be half-applied and then skipped on the next run.
 */
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import postgres from 'postgres';

const MIGRATIONS_DIR = path.join(process.cwd(), 'db', 'migrations');

function loadEnv() {
  // Vercel injects env vars directly; locally we read .env.local then .env.
  for (const file of ['.env.local', '.env']) {
    const full = path.join(process.cwd(), file);
    if (!fs.existsSync(full)) continue;

    for (const line of fs.readFileSync(full, 'utf8').split('\n')) {
      const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
      if (!match) continue;

      const [, key, rawValue] = match;
      if (process.env[key] !== undefined) continue;
      process.env[key] = rawValue.replace(/^["']|["']$/g, '');
    }
  }
}

async function main() {
  loadEnv();

  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('DATABASE_URL is not set. Copy .env.example to .env first.');
    process.exit(1);
  }

  if (!fs.existsSync(MIGRATIONS_DIR)) {
    console.error(`No migrations directory at ${MIGRATIONS_DIR}`);
    process.exit(1);
  }

  const files = fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
  if (files.length === 0) {
    console.log('No migrations to apply.');
    return;
  }

  const sql = postgres(url, { max: 1, prepare: false, onnotice: () => {} });

  try {
    // Bootstrap: the ledger must exist before we can ask what is applied.
    await sql`
      CREATE TABLE IF NOT EXISTS _migrations (
        name       text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `;

    const applied = new Set(
      (await sql`SELECT name FROM _migrations`).map((row) => row.name),
    );

    let count = 0;
    for (const file of files) {
      if (applied.has(file)) {
        console.log(`· ${file} (already applied)`);
        continue;
      }

      const body = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
      process.stdout.write(`→ ${file} ... `);

      await sql.begin(async (tx) => {
        // .unsafe() because a migration is a multi-statement script, not a
        // parameterised query. The input is a repo file, never user data.
        await tx.unsafe(body);
        await tx`INSERT INTO _migrations (name) VALUES (${file})`;
      });

      console.log('done');
      count += 1;
    }

    console.log(count === 0 ? '\nNothing new to apply.' : `\nApplied ${count} migration(s).`);
  } finally {
    await sql.end();
  }
}

main().catch((error) => {
  console.error('\nMigration failed:', error.message ?? error);
  process.exit(1);
});
