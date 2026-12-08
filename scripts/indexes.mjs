/**
 * Creates the collections, validators and indexes described in db/schema.mjs.
 *
 * Usage: npm run db:indexes
 *
 * Idempotent, and the reason there is no migration ledger here: unlike a SQL
 * migration, every statement this runs is a declaration of the desired state
 * rather than a change to apply once. Re-running it is how you update a
 * validator or add an index.
 *
 * Changing the *data* is a different matter — if you ever need that, write a
 * one-off script under scripts/ and keep it, so the next person can see what
 * was done.
 */
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { MongoClient } from 'mongodb';
import { collections } from '../db/schema.mjs';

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

/** Same resolution order as src/db.ts, so both agree on which database. */
function databaseName(uri) {
  const explicit = process.env.MONGODB_DB?.trim();
  if (explicit) return explicit;

  const fromUri = uri.split('://')[1]?.split('?')[0]?.split('/')[1];
  return fromUri ? decodeURIComponent(fromUri) : 'gdgoc_lasu';
}

async function applyCollection(db, existing, spec) {
  if (existing.has(spec.name)) {
    try {
      await db.command({
        collMod: spec.name,
        validator: spec.validator,
        validationLevel: 'moderate',
        validationAction: 'error',
      });
      console.log(`· ${spec.name} (validator updated)`);
    } catch (error) {
      // Some shared-tier hosts restrict collMod. An out-of-date validator is
      // worth a warning, not a failed setup — the indexes still matter.
      console.warn(`! ${spec.name}: could not update validator (${error.message})`);
    }
  } else {
    await db.createCollection(spec.name, {
      validator: spec.validator,
      validationLevel: 'strict',
      validationAction: 'error',
    });
    console.log(`→ ${spec.name} (created)`);
  }

  /**
   * Indexes a previous version of this file declared and no longer wants.
   *
   * An index cannot be redefined under the same name with different keys —
   * createIndex refuses with a conflict — so a changed index is a drop of the
   * old name plus a create of the new one. Dropping something already absent
   * is not an error worth stopping for, which keeps this re-runnable.
   */
  for (const name of spec.dropIndexes ?? []) {
    try {
      await db.collection(spec.name).dropIndex(name);
      console.log(`    dropped ${name} (superseded)`);
    } catch (error) {
      if (error.codeName !== 'IndexNotFound') throw error;
    }
  }

  for (const index of spec.indexes) {
    const { key, ...options } = index;
    await db.collection(spec.name).createIndex(key, options);
    console.log(`    index ${options.name}`);
  }

  if (spec.indexes.length === 0) console.log('    (no indexes beyond _id)');
}

async function main() {
  loadEnv();

  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.error('MONGODB_URI is not set. Copy .env.example to .env first.');
    process.exit(1);
  }

  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 10_000 });

  try {
    await client.connect();
    const db = client.db(databaseName(uri));
    console.log(`Database: ${db.databaseName}\n`);

    const existing = new Set(
      (await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name),
    );

    for (const spec of collections) {
      await applyCollection(db, existing, spec);
    }

    console.log('\nSchema and indexes are up to date.');
  } finally {
    await client.close();
  }
}

main().catch((error) => {
  console.error('\nSetup failed:', error.message ?? error);
  process.exit(1);
});
