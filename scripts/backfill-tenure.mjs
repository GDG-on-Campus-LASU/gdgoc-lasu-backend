/**
 * One-off: give every existing document a tenure.
 *
 * Team members and submissions predating tenures have no session recorded, and
 * the collection validators now require one. Everything already in the
 * database belongs to the session that was being run when it was written.
 *
 *   node scripts/backfill-tenure.mjs                      # dry run, changes nothing
 *   node scripts/backfill-tenure.mjs --write
 *   node scripts/backfill-tenure.mjs --write --tenure 2025/2026 --open 2026/2027
 *
 * Defaults to filing existing records under 2025/2026 and opening 2026/2027
 * for submissions, which is the handover this was written for.
 *
 * Idempotent: it only touches documents with no tenure, so a second run
 * reports nothing to do. Kept in the repo rather than deleted, so the next
 * person can see what was done to the data.
 */
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { MongoClient } from 'mongodb';
import { isTenure, nextTenure } from '../src/lib/tenure.ts';

function arg(name, fallback) {
  const at = process.argv.indexOf(`--${name}`);
  return at !== -1 && process.argv[at + 1] ? process.argv[at + 1] : fallback;
}

const write = process.argv.includes('--write');
const EXISTING_TENURE = arg('tenure', '2025/2026');
const OPEN_TENURE = arg('open', nextTenure(EXISTING_TENURE));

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

async function main() {
  loadEnv();

  for (const [label, value] of [['--tenure', EXISTING_TENURE], ['--open', OPEN_TENURE]]) {
    if (!isTenure(value)) {
      console.error(`${label}: "${value}" is not an academic session (expected e.g. 2026/2027, second year following the first).`);
      process.exit(1);
    }
  }

  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.error('MONGODB_URI is not set.');
    process.exit(1);
  }

  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 10_000 });

  try {
    await client.connect();
    const db = client.db(databaseName(uri));

    console.log(`Database: ${db.databaseName}`);
    console.log(`Existing records -> ${EXISTING_TENURE}`);
    console.log(`Open for submissions -> ${OPEN_TENURE}`);
    console.log(write ? '' : '\nDRY RUN — pass --write to apply.\n');

    /**
     * Which session an untenured document belongs to.
     *
     * Members on record are the team that was serving, so they are the
     * existing session. A *pending* submission is the opposite: nobody submits
     * to join a committee that has already finished, so it is for the session
     * being collected. Filing those under the existing session would hide them
     * from the queue the moment it is filtered by the new one.
     *
     * An already-reviewed submission is history, so it stays with the session
     * it was reviewed under.
     */
    const groups = [
      { name: 'team_members', filter: {}, tenure: EXISTING_TENURE },
      { name: 'team_submissions', filter: { status: 'pending' }, tenure: OPEN_TENURE },
      { name: 'team_submissions', filter: { status: { $ne: 'pending' } }, tenure: EXISTING_TENURE },
    ];

    for (const group of groups) {
      const missing = { ...group.filter, tenure: { $exists: false } };
      const count = await db.collection(group.name).countDocuments(missing);
      const label = `${group.name}${group.filter.status ? ` (${JSON.stringify(group.filter.status)})` : ''}`;

      if (count === 0) {
        console.log(`· ${label}: nothing to set`);
        continue;
      }

      if (!write) {
        console.log(`→ ${label}: would set tenure ${group.tenure} on ${count} document(s)`);
        continue;
      }

      const result = await db
        .collection(group.name)
        .updateMany(missing, { $set: { tenure: group.tenure, updatedAt: new Date() } });
      console.log(`→ ${label}: set tenure ${group.tenure} on ${result.modifiedCount} document(s)`);
    }

    const settings = await db.collection('settings').findOne({ _id: 'tenure' });
    if (!write) {
      console.log(
        settings
          ? `· settings: already set (current ${settings.current}, open ${settings.openForSubmissions})`
          : `→ settings: would store current ${EXISTING_TENURE}, open ${OPEN_TENURE}`,
      );
    } else {
      await db.collection('settings').updateOne(
        { _id: 'tenure' },
        { $set: { current: EXISTING_TENURE, openForSubmissions: OPEN_TENURE, updatedAt: new Date() } },
        { upsert: true },
      );
      console.log(`→ settings: current ${EXISTING_TENURE}, open ${OPEN_TENURE}`);
    }

    if (write) {
      const byTenure = await db
        .collection('team_members')
        .aggregate([{ $group: { _id: '$tenure', n: { $sum: 1 } } }, { $sort: { _id: -1 } }])
        .toArray();
      console.log('\nTeam members by session:');
      for (const row of byTenure) console.log(`  ${row._id ?? '(none)'}: ${row.n}`);
    }
  } finally {
    await client.close();
  }
}

main().catch((error) => {
  console.error('\nBackfill failed:', error.message ?? error);
  process.exit(1);
});
