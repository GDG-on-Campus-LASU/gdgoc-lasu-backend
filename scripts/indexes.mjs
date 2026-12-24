import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { MongoClient } from 'mongodb';
import { collections } from '../db/schema.mjs';

function loadEnv() {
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
