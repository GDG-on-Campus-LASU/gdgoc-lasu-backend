import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { MongoClient } from 'mongodb';

const write = process.argv.includes('--write');

const ROLE_RULES = [
  [/community\s*management|membership|outreach/i, 'community'],
  [/content/i, 'content'],
  [/mentor/i, 'mentorship'],
];

function loadEnv() {
  for (const file of ['.env.local', '.env']) {
    const full = path.join(process.cwd(), file);
    if (!fs.existsSync(full)) continue;
    for (const line of fs.readFileSync(full, 'utf8').split('\n')) {
      const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (!match) continue;
      const [, key, rawValue] = match;
      if (process.env[key] !== undefined) continue;
      process.env[key] = (rawValue ?? '').replace(/^["']|["']$/g, '');
    }
  }
}

function databaseName(uri) {
  const explicit = process.env.MONGODB_DB?.trim();
  if (explicit) return explicit;
  const fromUri = uri.split('://')[1]?.split('?')[0]?.split('/')[1];
  return fromUri ? decodeURIComponent(fromUri) : 'gdgoc_lasu';
}

function categoryFor(role) {
  for (const [pattern, category] of ROLE_RULES) {
    if (pattern.test(role ?? '')) return category;
  }
  return null;
}

async function main() {
  loadEnv();

  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.error('MONGODB_URI is not set.');
    process.exit(1);
  }

  const client = new MongoClient(uri);
  await client.connect();

  try {
    const db = client.db(databaseName(uri));

    for (const name of ['team_members', 'team_submissions']) {
      const collection = db.collection(name);
      const stale = await collection.find({ category: 'outreach' }).toArray();

      if (stale.length === 0) {
        console.log(`· ${name}: nothing to do`);
        continue;
      }

      const unplaceable = [];
      const planned = [];

      for (const doc of stale) {
        const category = categoryFor(doc.role);
        if (category) planned.push([doc, category]);
        else unplaceable.push(doc);
      }

      for (const [doc, category] of planned) {
        console.log(`${write ? '→' : '·'} ${name}: ${doc.name} (${doc.role}) → ${category}`);
        if (write) {
          await collection.updateOne(
            { _id: doc._id },
            { $set: { category, updatedAt: new Date() } },
          );
        }
      }

      for (const doc of unplaceable) {
        console.warn(
          `! ${name}: ${doc.name} (role "${doc.role}") does not name a team — left as outreach, set it by hand`,
        );
      }

      console.log(
        `  ${name}: ${planned.length} ${write ? 'moved' : 'would move'}, ${unplaceable.length} needing a decision`,
      );
    }

    if (!write) console.log('\nDry run. Re-run with --write to apply.');
  } finally {
    await client.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
