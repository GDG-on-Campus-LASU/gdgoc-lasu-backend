/**
 * Loads the bundled seed content into an empty (or partly empty) database.
 *
 *   npm run db:seed            insert what is missing, leave existing rows alone
 *   npm run db:seed -- --force overwrite existing rows from the seed files too
 *
 * Plain insert is the default on purpose. Once the team starts editing through
 * the API, the seed files are a historical snapshot — re-running this without
 * --force must never silently revert somebody's edit.
 *
 * Sources: src/seed/team.ts, src/seed/events.ts and src/seed/posts/*.md. Reading
 * the .ts files directly needs Node 22.18+ (native type stripping).
 */
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import postgres from 'postgres';
import matter from 'gray-matter';

const force = process.argv.includes('--force');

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

async function seedTeam(sql, members) {
  let written = 0;
  for (const [index, m] of members.entries()) {
    const row = {
      slug: m.slug,
      name: m.name,
      role: m.role,
      category: m.category,
      accent: m.accent,
      image_url: m.imageUrl ?? null,
      socials: sql.json(m.socials ?? {}),
      sort_order: index,
    };

    const result = force
      ? await sql`
          INSERT INTO team_members ${sql(row)}
          ON CONFLICT (slug) DO UPDATE SET
            name = EXCLUDED.name, role = EXCLUDED.role, category = EXCLUDED.category,
            accent = EXCLUDED.accent, image_url = EXCLUDED.image_url,
            socials = EXCLUDED.socials, sort_order = EXCLUDED.sort_order
          RETURNING slug`
      : await sql`
          INSERT INTO team_members ${sql(row)}
          ON CONFLICT (slug) DO NOTHING
          RETURNING slug`;

    written += result.length;
  }
  return written;
}

async function seedEvents(sql, events) {
  let written = 0;
  for (const [index, e] of events.entries()) {
    const row = {
      id: e.id,
      title: e.title,
      label: e.label,
      summary: e.summary,
      date_text: e.dateText,
      date_note: e.dateNote ?? '',
      start_date: e.startDate ?? null,
      end_date: e.endDate ?? null,
      time_text: e.timeText ?? null,
      duration: e.duration ?? '',
      format: e.format ?? '',
      venue: e.venue ?? '',
      seats: e.seats ?? '',
      accent: e.accent,
      highlights: e.highlights ?? [],
      cta_label: e.cta.label,
      cta_href: e.cta.href,
      sort_order: index,
    };

    const result = force
      ? await sql`
          INSERT INTO events ${sql(row)}
          ON CONFLICT (id) DO UPDATE SET
            title = EXCLUDED.title, label = EXCLUDED.label, summary = EXCLUDED.summary,
            date_text = EXCLUDED.date_text, date_note = EXCLUDED.date_note,
            start_date = EXCLUDED.start_date, end_date = EXCLUDED.end_date,
            time_text = EXCLUDED.time_text, duration = EXCLUDED.duration,
            format = EXCLUDED.format, venue = EXCLUDED.venue, seats = EXCLUDED.seats,
            accent = EXCLUDED.accent, highlights = EXCLUDED.highlights,
            cta_label = EXCLUDED.cta_label, cta_href = EXCLUDED.cta_href,
            sort_order = EXCLUDED.sort_order
          RETURNING id`
      : await sql`
          INSERT INTO events ${sql(row)}
          ON CONFLICT (id) DO NOTHING
          RETURNING id`;

    written += result.length;
  }
  return written;
}

async function seedPosts(sql, posts) {
  let written = 0;
  for (const p of posts) {
    const row = {
      slug: p.slug,
      title: p.title,
      excerpt: p.excerpt,
      published_on: p.date,
      author: p.author,
      category: p.category,
      tags: p.tags,
      markdown: p.markdown,
      draft: p.draft,
    };

    const result = force
      ? await sql`
          INSERT INTO posts ${sql(row)}
          ON CONFLICT (slug) DO UPDATE SET
            title = EXCLUDED.title, excerpt = EXCLUDED.excerpt,
            published_on = EXCLUDED.published_on, author = EXCLUDED.author,
            category = EXCLUDED.category, tags = EXCLUDED.tags,
            markdown = EXCLUDED.markdown, draft = EXCLUDED.draft
          RETURNING slug`
      : await sql`
          INSERT INTO posts ${sql(row)}
          ON CONFLICT (slug) DO NOTHING
          RETURNING slug`;

    written += result.length;
  }
  return written;
}

async function main() {
  loadEnv();

  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('DATABASE_URL is not set. Copy .env.example to .env first.');
    process.exit(1);
  }

  const { teamSeed } = await import('../src/seed/team.ts');
  const { eventsSeed } = await import('../src/seed/events.ts');
  const posts = readBlogPosts();

  console.log(
    `Seeding ${teamSeed.length} team members, ${eventsSeed.length} events, ` +
      `${posts.length} posts${force ? ' (overwriting existing rows)' : ''}.`,
  );

  const sql = postgres(url, { max: 1, prepare: false, onnotice: () => {} });

  try {
    // One transaction: a partial seed is worse than none, because the gaps are
    // not obvious and a re-run without --force would skip the rows that landed.
    await sql.begin(async (tx) => {
      console.log(`  team_members: ${await seedTeam(tx, teamSeed)} written`);
      console.log(`  events:       ${await seedEvents(tx, eventsSeed)} written`);
      console.log(`  posts:        ${await seedPosts(tx, posts)} written`);
    });
    console.log('\nSeed complete.');
  } finally {
    await sql.end();
  }
}

main().catch((error) => {
  console.error('\nSeed failed:', error.message ?? error);
  process.exit(1);
});
