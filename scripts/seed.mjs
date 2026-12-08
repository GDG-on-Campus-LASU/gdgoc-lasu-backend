/**
 * Loads the bundled seed content into an empty (or partly empty) database.
 *
 *   npm run db:seed            insert what is missing, leave existing docs alone
 *   npm run db:seed -- --force overwrite existing docs from the seed files too
 *
 * Plain insert is the default on purpose. Once the team starts editing through
 * the API, the seed files are a historical snapshot — re-running this without
 * --force must never silently revert somebody's edit.
 *
 * Sources: src/seed/team.ts, src/seed/events.ts and src/seed/posts/*.md. Reading
 * the .ts files directly needs Node 22.18+ (native type stripping).
 *
 * There is no transaction around the whole seed: that needs a replica set, so
 * it would work on Atlas and fail against a plain local mongod. It is not
 * needed, because every write here is an idempotent upsert — a run that dies
 * halfway leaves the documents that landed, and re-running fills in the rest
 * without touching them.
 */
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { MongoClient } from 'mongodb';
import matter from 'gray-matter';
import { DEFAULT_TENURE, nextTenure } from '../src/lib/tenure.ts';

const force = process.argv.includes('--force');

/**
 * The session the bundled seed team belongs to.
 *
 * Overridable, because a fresh deployment later on would be seeding a
 * different year's committee: `npm run db:seed -- --tenure 2027/2028`.
 */
const tenureAt = process.argv.indexOf('--tenure');
const SEED_TENURE = tenureAt !== -1 && process.argv[tenureAt + 1] ? process.argv[tenureAt + 1] : DEFAULT_TENURE;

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

/** Same resolution order as src/db.ts, so both agree on which database. */
function databaseName(uri) {
  const explicit = process.env.MONGODB_DB?.trim();
  if (explicit) return explicit;

  const fromUri = uri.split('://')[1]?.split('?')[0]?.split('/')[1];
  return fromUri ? decodeURIComponent(fromUri) : 'gdgoc_lasu';
}

function readBlogPosts() {
  const dir = path.join(process.cwd(), 'src', 'seed', 'posts');
  if (!fs.existsSync(dir)) return [];

  return fs
    .readdirSync(dir)
    .filter((file) => file.endsWith('.md'))
    .map((file) => {
      const { data, content } = matter(fs.readFileSync(path.join(dir, file), 'utf8'));
      return {
        slug: file.replace(/\.md$/, ''),
        title: typeof data.title === 'string' ? data.title : file,
        excerpt: typeof data.excerpt === 'string' ? data.excerpt : '',
        date: typeof data.date === 'string' ? data.date : null,
        author: typeof data.author === 'string' ? data.author : 'GDGOC LASU',
        category: typeof data.category === 'string' ? data.category : 'Updates',
        tags: Array.isArray(data.tags) ? data.tags.filter((t) => typeof t === 'string') : [],
        markdown: content,
        draft: data.draft === true,
      };
    });
}

/**
 * One upsert per seed document.
 *
 * Without --force the whole document goes in `$setOnInsert`, so an existing
 * document is matched and left exactly as it is. With --force the content
 * fields move to `$set` and only `createdAt` stays insert-only — overwriting
 * an edit should not also rewrite when the record first appeared.
 */
function upsert(filter, content, now) {
  if (!force) {
    return {
      updateOne: {
        filter,
        update: { $setOnInsert: { ...content, createdAt: now, updatedAt: now } },
        upsert: true,
      },
    };
  }

  return {
    updateOne: {
      filter,
      update: { $set: { ...content, updatedAt: now }, $setOnInsert: { createdAt: now } },
      upsert: true,
    },
  };
}

async function write(db, name, operations) {
  if (operations.length === 0) return 0;

  // ordered: false so one rejected document does not stop the rest. bulkWrite
  // still throws afterwards, so a validator failure is reported rather than
  // quietly skipped.
  const result = await db.collection(name).bulkWrite(operations, { ordered: false });
  return result.upsertedCount + (force ? result.modifiedCount : 0);
}

function teamOperations(members, now) {
  return members.map((m, index) =>
    upsert(
      { slug: m.slug },
      {
        slug: m.slug,
        name: m.name,
        role: m.role,
        category: m.category,
        accent: m.accent,
        tenure: SEED_TENURE,
        imageUrl: m.imageUrl ?? null,
        socials: m.socials ?? {},
        sortOrder: index,
        published: true,
      },
      now,
    ),
  );
}

function eventOperations(events, now) {
  return events.map((e, index) =>
    upsert(
      { _id: e.id },
      {
        title: e.title,
        label: e.label,
        summary: e.summary,
        dateText: e.dateText,
        dateNote: e.dateNote ?? '',
        startDate: e.startDate ?? null,
        endDate: e.endDate ?? null,
        timeText: e.timeText ?? null,
        duration: e.duration ?? '',
        format: e.format ?? '',
        venue: e.venue ?? '',
        seats: e.seats ?? '',
        accent: e.accent,
        highlights: e.highlights ?? [],
        cta: { label: e.cta.label, href: e.cta.href },
        sortOrder: index,
        published: true,
      },
      now,
    ),
  );
}

function postOperations(posts, now) {
  return posts.map((p) =>
    upsert(
      { _id: p.slug },
      {
        title: p.title,
        excerpt: p.excerpt,
        publishedOn: p.date,
        author: p.author,
        category: p.category,
        tags: p.tags,
        markdown: p.markdown,
        draft: p.draft,
      },
      now,
    ),
  );
}

async function main() {
  loadEnv();

  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.error('MONGODB_URI is not set. Copy .env.example to .env first.');
    process.exit(1);
  }

  const { teamSeed } = await import('../src/seed/team.ts');
  const { eventsSeed } = await import('../src/seed/events.ts');
  const posts = readBlogPosts();

  console.log(
    `Seeding ${teamSeed.length} team members (${SEED_TENURE}), ${eventsSeed.length} events, ` +
      `${posts.length} posts${force ? ' (overwriting existing documents)' : ''}.`,
  );

  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 10_000 });

  try {
    await client.connect();
    const db = client.db(databaseName(uri));
    const now = new Date();

    /**
     * The tenure settings, if they are not already there.
     *
     * $setOnInsert so a re-run never drags the site back to the seed's session
     * after somebody has turned it over to a new committee.
     */
    const settings = await db.collection('settings').updateOne(
      { _id: 'tenure' },
      {
        $setOnInsert: {
          current: SEED_TENURE,
          openForSubmissions: nextTenure(SEED_TENURE),
          updatedAt: now,
        },
      },
      { upsert: true },
    );
    console.log(
      `  settings:     ${settings.upsertedCount === 1
        ? `current ${SEED_TENURE}, open ${nextTenure(SEED_TENURE)}`
        : 'already set, left alone'}`,
    );

    console.log(`  team_members: ${await write(db, 'team_members', teamOperations(teamSeed, now))} written`);
    console.log(`  events:       ${await write(db, 'events', eventOperations(eventsSeed, now))} written`);
    console.log(`  posts:        ${await write(db, 'posts', postOperations(posts, now))} written`);

    console.log('\nSeed complete.');
  } finally {
    await client.close();
  }
}

main().catch((error) => {
  console.error('\nSeed failed:', error.message ?? error);
  process.exit(1);
});
