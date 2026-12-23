/**
 * End-to-end check of every endpoint, against a real database and a real
 * Cloudinary account.
 *
 *   npm run smoke
 *
 * Safe to run against any environment, including the live one: every record it
 * creates is prefixed `zz-smoke-` and deleted again in a `finally`, and every
 * image it uploads is removed from Cloudinary. Nothing it asserts depends on
 * the seed content being present, so it is also a deploy smoke test — point it
 * at another database with MONGODB_DB and it will still pass.
 *
 * It runs the app in-process on an ephemeral port rather than against a
 * started server, so there is no port to configure and no process to clean up.
 */
import { createRequire } from 'node:module';
import zlib from 'node:zlib';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = fileURLToPath(new URL('..', import.meta.url));

let loadEnv, createApp, publicIdFromUrl, cloudinaryCredentials, closeDb, getCollection, COLLECTIONS, cloudinary;
try {
  ({ loadEnv } = await import(new URL('../dist/src/env.js', import.meta.url)));
  ({ createApp } = await import(new URL('../dist/src/app.js', import.meta.url)));
  ({ publicIdFromUrl, cloudinaryCredentials } = await import(new URL('../dist/src/lib/uploads.js', import.meta.url)));
  ({ closeDb, getCollection, COLLECTIONS } = await import(new URL('../dist/src/db.js', import.meta.url)));
  ({ v2: cloudinary } = require('cloudinary'));
} catch (error) {
  console.error('Could not load the built app. Run `npm run build` first.\n', error.message);
  process.exit(1);
}

process.chdir(ROOT);
loadEnv();

if (!process.env.MONGODB_URI) {
  console.error('MONGODB_URI is not set.');
  process.exit(1);
}

// ── harness ─────────────────────────────────────────────────────────────────

let passed = 0;
const failures = [];
const notes = [];

function ok(label, condition, detail = '') {
  if (condition) {
    passed += 1;
    console.log(`  ok   ${label}`);
  } else {
    failures.push(label);
    console.log(`  FAIL ${label}${detail ? `  — ${detail}` : ''}`);
  }
}

const eq = (label, got, want) =>
  ok(label, JSON.stringify(got) === JSON.stringify(want), `got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);

function section(name) {
  console.log(`\n── ${name} ${'─'.repeat(Math.max(0, 60 - name.length))}`);
}

// ── a genuinely valid PNG, built rather than remembered ─────────────────────

function crc32(buf) {
  let crc = ~0;
  for (const byte of buf) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return ~crc >>> 0;
}

function chunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, 'ascii'), data])), 0);
  return Buffer.concat([head, data, crc]);
}

/** A real w×h opaque PNG Cloudinary can decode. */
function makePng(w = 2, h = 2) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // truecolour
  const raw = Buffer.concat(
    Array.from({ length: h }, () => Buffer.concat([Buffer.from([0]), Buffer.alloc(w * 3, 0x80)])),
  );
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ── fixtures ────────────────────────────────────────────────────────────────

const TOKEN = process.env.ADMIN_API_TOKEN;
if (!TOKEN || TOKEN.length < 24) {
  console.error('ADMIN_API_TOKEN is unset or under 24 characters; writes cannot be tested.');
  process.exit(1);
}

const app = createApp();
const server = app.listen(0);
await new Promise((resolve) => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

const auth = { Authorization: `Bearer ${TOKEN}` };
const json = { ...auth, 'Content-Type': 'application/json' };

async function callOn(target, method, path, { headers, body, raw } = {}) {
  const res = await fetch(target + path, {
    method,
    headers: headers ?? (body ? { 'Content-Type': 'application/json' } : undefined),
    body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
  });
  const text = await res.text();
  let parsed;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: res.status, body: parsed, headers: res.headers };
}

const call = (method, path, init) => callOn(base, method, path, init);

/**
 * A distinct client IP per call.
 *
 * POST /team/submissions is capped at 5 per hour per IP and the limiter counts
 * rejected requests too, so a suite that exercises the validation failures
 * would spend the allowance before reaching the cases that matter. The bucket
 * is keyed on `req.ip`, and the app sets `trust proxy`, so X-Forwarded-For
 * decides which bucket a request lands in — which is also how it will behave
 * behind Vercel's proxy. The limit itself is tested deliberately further down,
 * from a single IP.
 */
let lastOctet = 0;
const nextClientIp = () => `10.0.0.${(lastOctet += 1)}`;

const submitCall = (method, path, init = {}) =>
  callOn(base, method, path, { ...init, headers: { 'X-Forwarded-For': nextClientIp() } });

const SLUG = 'zz-smoke';
const created = { team: [], events: [], posts: [], images: [], submissions: [] };

async function cloudinaryExists(url) {
  const id = publicIdFromUrl(url);
  if (!id) return false;
  try {
    await cloudinary.api.resource(id, { resource_type: 'image' });
    return true;
  } catch (error) {
    if (error?.error?.http_code === 404 || error?.http_code === 404) return false;
    throw error;
  }
}

// ── the tests ───────────────────────────────────────────────────────────────

try {
  section('health and discovery');
  {
    const root = await call('GET', '/');
    eq('GET / -> 200', root.status, 200);
    eq('  lists every router', root.body.endpoints, ['/health', '/auth/me', '/team', '/team/submissions', '/tenure', '/events', '/posts', '/posts/submissions', '/uploads']);

    const health = await call('GET', '/health');
    eq('GET /health -> 200', health.status, 200);
    eq('  database reachable', health.body.database, 'reachable');
    eq('  images configured', health.body.configured.images, true);
    eq('  admin token configured', health.body.configured.adminToken, true);
    ok('  reports whether google sign-in is configured',
      typeof health.body.configured.googleSignIn === 'boolean', String(health.body.configured.googleSignIn));
    ok('  reports a latency', typeof health.body.latencyMs === 'number', String(health.body.latencyMs));
    ok('  leaks no connection details', !JSON.stringify(health.body).includes('mongodb'));
  }

  section('admin auth');
  {
    /**
     * Both credentials are tested as far as they can be without a browser.
     * The shared token is exercised end to end; a real Google ID token cannot
     * be minted from a script, so what is checked here is that the Google
     * path refuses everything it should. Whether GOOGLE_CLIENT_ID is set or
     * not, every assertion below holds — the suite is the same on a
     * deployment that has only the token.
     */
    const googleReady = Boolean(process.env.GOOGLE_CLIENT_ID) && Boolean(process.env.ADMIN_EMAILS);
    notes.push(googleReady
      ? 'Google sign-in is configured, so a lead can be refused or admitted by email. A real ID token still cannot be minted from a script, so only the refusal paths are covered here.'
      : 'Google sign-in is NOT configured in this environment (GOOGLE_CLIENT_ID / ADMIN_EMAILS unset), so only the shared token was exercised. Set both to let leads sign in.');

    eq('GET /auth/me no credential -> 401', (await call('GET', '/auth/me')).status, 401);
    eq('GET /auth/me wrong scheme -> 401',
      (await call('GET', '/auth/me', { headers: { Authorization: TOKEN } })).status, 401);

    const me = await call('GET', '/auth/me', { headers: auth });
    eq('GET /auth/me with the shared token -> 200', me.status, 200);
    eq('  identified as a machine, not a person', me.body, { admin: { kind: 'machine' } });
    ok('  and carries no email', !JSON.stringify(me.body).includes('@'), JSON.stringify(me.body));

    // Three base64url segments, so it takes the Google path when configured.
    const forged = 'eyJhbGciOiJSUzI1NiJ9.eyJlbWFpbCI6ImF0dGFja2VyQGV4YW1wbGUuaW52YWxpZCIsImVtYWlsX3ZlcmlmaWVkIjp0cnVlfQ.bm90LWEtcmVhbC1zaWduYXR1cmU';
    const forgedRes = await call('GET', '/auth/me', { headers: { Authorization: `Bearer ${forged}` } });
    eq('an unsigned JWT claiming an email -> 401', forgedRes.status, 401);
    ok('  and it is not admitted as a person', forgedRes.body.admin === undefined, JSON.stringify(forgedRes.body));

    eq('a JWT-shaped credential cannot write either',
      (await call('POST', '/team', { headers: { Authorization: `Bearer ${forged}`, 'Content-Type': 'application/json' }, body: {} })).status, 401);

    eq('garbage credential -> 401',
      (await call('GET', '/auth/me', { headers: { Authorization: 'Bearer ....' } })).status, 401);
  }

  section('team — reads and validation');
  {
    const list = await call('GET', '/team');
    eq('GET /team -> 200', list.status, 200);
    ok('  returns an array', Array.isArray(list.body.members));
    ok('  derives color from the accent name',
      list.body.members.every((m) => !m.accent && (m.color ?? '').startsWith('var(--google-')));

    const filtered = await call('GET', '/team?category=leads');
    eq('GET /team?category=leads -> 200', filtered.status, 200);
    ok('  every member matches', filtered.body.members.every((m) => m.category === 'leads'));

    eq('GET /team?category=bogus -> 400', (await call('GET', '/team?category=bogus')).status, 400);
    eq('GET /team/does-not-exist -> 404', (await call('GET', '/team/does-not-exist')).status, 404);
    eq('GET /team/<malformed id> -> 404', (await call('GET', '/team/zzzz')).status, 404);
  }

  section('team — auth');
  {
    eq('POST /team no token -> 401', (await call('POST', '/team', { body: {} })).status, 401);
    eq('POST /team wrong token -> 401',
      (await call('POST', '/team', { headers: { Authorization: 'Bearer wrong-but-long-enough-token' }, body: {} })).status, 401);
    eq('POST /team wrong scheme -> 401',
      (await call('POST', '/team', { headers: { Authorization: TOKEN }, body: {} })).status, 401);
  }

  section('team — writes');
  {
    const bad = await call('POST', '/team', {
      headers: json,
      body: { slug: 'Not A Slug', name: '', role: 'x', category: 'wizards', accent: 'purple' },
    });
    eq('POST /team invalid -> 400', bad.status, 400);
    ok('  flags slug, name, category and accent',
      ['accent', 'category', 'name', 'slug'].every((f) => bad.body.details.some((d) => d.path === f)),
      JSON.stringify(bad.body.details));

    const unknownField = await call('POST', '/team', {
      headers: json,
      body: { slug: `${SLUG}-x`, name: 'X', role: 'R', category: 'technical', accent: 'blue', isAdmin: true },
    });
    eq('POST /team unknown field -> 400 (strict schema)', unknownField.status, 400);

    const evil = await call('POST', '/team', {
      headers: json,
      body: { slug: `${SLUG}-evil`, name: 'X', role: 'R', category: 'technical', accent: 'blue',
              socials: { github: 'javascript:alert(1)' } },
    });
    eq('POST /team javascript: social URL -> 400', evil.status, 400);

    const made = await call('POST', '/team', {
      headers: json,
      body: { slug: `${SLUG}-member`, name: 'Smoke Member', role: 'Tester', category: 'technical',
              accent: 'green', sortOrder: 9000, socials: { github: 'https://github.com/example' } },
    });
    eq('POST /team valid -> 201', made.status, 201);
    const member = made.body.member;
    if (member) created.team.push(member.id);
    ok('  id is a 24-char ObjectId', /^[0-9a-f]{24}$/.test(member?.id ?? ''), member?.id);
    eq('  accent mapped to a CSS variable', member?.color, 'var(--google-green)');
    eq('  glow colour derived too', typeof member?.glowColor, 'string');

    eq('POST /team duplicate slug -> 409 (unique index)',
      (await call('POST', '/team', { headers: json,
        body: { slug: `${SLUG}-member`, name: 'Clash', role: 'R', category: 'design', accent: 'red' } })).status, 409);

    eq('GET /team/<id> -> 200', (await call('GET', `/team/${member.id}`)).status, 200);
    const bySlug = await call('GET', `/team/${SLUG}-member`);
    eq('GET /team/<slug> -> 200', bySlug.status, 200);
    eq('  both identifiers reach the same record', bySlug.body.member.id, member.id);

    const listed = await call('GET', '/team?tenure=all');
    ok('  appears in the listing', listed.body.members.some((m) => m.id === member.id));

    eq('PATCH /team/<id> {} -> 400', (await call('PATCH', `/team/${member.id}`, { headers: json, body: {} })).status, 400);

    const patched = await call('PATCH', `/team/${member.id}`, { headers: json, body: { role: 'Lead Tester' } });
    eq('PATCH /team/<id> -> 200', patched.status, 200);
    eq('  field updated', patched.body.member.role, 'Lead Tester');
    eq('  untouched field preserved', patched.body.member.name, 'Smoke Member');
    eq('  socials untouched by an unrelated patch', patched.body.member.socials, { github: 'https://github.com/example' });

    const replaced = await call('PATCH', `/team/${member.id}`, { headers: json, body: { socials: { linkedin: 'https://linkedin.com/in/example' } } });
    eq('PATCH socials replaces rather than merges', replaced.body.member.socials, { linkedin: 'https://linkedin.com/in/example' });

    await call('PATCH', `/team/${member.id}`, { headers: json, body: { published: false } });
    const hidden = await call('GET', '/team?tenure=all');
    ok('unpublished member drops out of the listing', !hidden.body.members.some((m) => m.id === member.id));
    const stillDirect = await call('GET', `/team/${SLUG}-member`);
    if (stillDirect.status === 200) {
      notes.push('An unpublished team member is still readable directly by slug (GET /team/<slug> -> 200). ' +
        'Pre-existing behaviour, unchanged by the migration — posts hide drafts, team does not.');
    }
    await call('PATCH', `/team/${member.id}`, { headers: json, body: { published: true } });
  }

  section('team — listing order');
  {
    const a = await call('POST', '/team', { headers: json,
      body: { slug: `${SLUG}-order-b`, name: 'Bravo', role: 'R', category: 'design', accent: 'blue', sortOrder: 9001 } });
    const b = await call('POST', '/team', { headers: json,
      body: { slug: `${SLUG}-order-a`, name: 'Alpha', role: 'R', category: 'design', accent: 'blue', sortOrder: 9001 } });
    created.team.push(a.body.member.id, b.body.member.id);

    const mine = (await call('GET', '/team?tenure=all')).body.members
      .filter((m) => m.sortOrder === 9001)
      .map((m) => m.name);
    eq('equal sortOrder falls back to name', mine, ['Alpha', 'Bravo']);
  }

  section('events');
  {
    eq('GET /events -> 200', (await call('GET', '/events')).status, 200);
    eq('GET /events/nope -> 404', (await call('GET', '/events/nope')).status, 404);
    eq('GET /events?view=admin without credentials -> 401',
      (await call('GET', '/events?view=admin', { headers: {} })).status, 401);
    eq('GET /events?view=bogus -> 400', (await call('GET', '/events?view=bogus')).status, 400);

    const inverted = await call('POST', '/events', { headers: json, body: {
      id: `${SLUG}-bad-range`, title: 'T', label: 'L', summary: 'S', dateText: 'D', accent: 'blue',
      startDate: '2026-06-10', endDate: '2026-06-01', cta: { label: 'Go', href: '/x' } } });
    eq('POST /events endDate before startDate -> 400', inverted.status, 400);

    const badHref = await call('POST', '/events', { headers: json, body: {
      id: `${SLUG}-bad-href`, title: 'T', label: 'L', summary: 'S', dateText: 'D', accent: 'blue',
      cta: { label: 'Go', href: 'javascript:alert(1)' } } });
    eq('POST /events javascript: cta href -> 400', badHref.status, 400);

    const dated = await call('POST', '/events', { headers: json, body: {
      id: `${SLUG}-event-june`, title: 'June', label: 'L', summary: 'S', dateText: 'June', accent: 'blue',
      startDate: '2026-06-01', endDate: '2026-06-03', timeText: '4:00 PM WAT', sortOrder: 9100,
      highlights: ['one', 'two'], cta: { label: 'Go', href: '/events' } } });
    eq('POST /events valid -> 201', dated.status, 201);
    created.events.push(`${SLUG}-event-june`);
    eq('  dates round-trip as ISO days', [dated.body.event.startDate, dated.body.event.endDate], ['2026-06-01', '2026-06-03']);
    eq('  dateText surfaces as `date`', dated.body.event.date, 'June');
    eq('  timeText surfaces as `time`', dated.body.event.time, '4:00 PM WAT');
    eq('  highlights preserved', dated.body.event.highlights, ['one', 'two']);
    ok('  public event omits admin fields',
      !Object.hasOwn(dated.body.event, 'published')
        && !Object.hasOwn(dated.body.event, 'sortOrder')
        && !Object.hasOwn(dated.body.event, 'accent'));
    const publicById = await call('GET', `/events/${SLUG}-event-june`);
    eq('GET published event -> 200', publicById.status, 200);
    ok('  public by-id shape keeps public names only',
      publicById.body.event.date === 'June'
        && publicById.body.event.time === '4:00 PM WAT'
        && typeof publicById.body.event.color === 'string'
        && !Object.hasOwn(publicById.body.event, 'published')
        && !Object.hasOwn(publicById.body.event, 'sortOrder')
        && !Object.hasOwn(publicById.body.event, 'accent'));

    const draftId = `${SLUG}-event-draft`;
    const draft = await call('POST', '/events', { headers: json, body: {
      id: draftId, title: 'Draft', label: 'L', summary: 'S', dateText: 'Draft date', accent: 'red',
      timeText: '10:00 AM', sortOrder: 9100, published: false, cta: { label: 'Go', href: '/x' } } });
    eq('POST unpublished event -> 201', draft.status, 201);
    created.events.push(draftId);
    eq('public event list omits unpublished event',
      (await call('GET', '/events')).body.events.some((event) => event.id === draftId), false);
    eq('public GET unpublished event -> 404', (await call('GET', `/events/${draftId}`)).status, 404);

    const adminList = await call('GET', '/events?view=admin', { headers: auth });
    eq('admin event list -> 200', adminList.status, 200);
    const adminDraft = adminList.body.events.find((event) => event.id === draftId);
    ok('admin list includes unpublished event', Boolean(adminDraft));
    eq('admin event uses stored field names and state',
      [adminDraft?.published, adminDraft?.sortOrder, adminDraft?.accent, adminDraft?.dateText, adminDraft?.timeText],
      [false, 9100, 'red', 'Draft date', '10:00 AM']);
    ok('admin event includes ISO timestamps',
      typeof adminDraft?.createdAt === 'string'
        && !Number.isNaN(Date.parse(adminDraft.createdAt))
        && typeof adminDraft?.updatedAt === 'string'
        && !Number.isNaN(Date.parse(adminDraft.updatedAt)));
    const adminDraftById = await call('GET', `/events/${draftId}?view=admin`, { headers: auth });
    eq('admin GET unpublished event -> 200', adminDraftById.status, 200);
    eq('admin GET by id uses stored field names', adminDraftById.body.event.dateText, 'Draft date');

    const clearTime = await call('PATCH', `/events/${draftId}`, { headers: json, body: { timeText: null } });
    eq('PATCH timeText null -> 200', clearTime.status, 200);
    eq('PATCH timeText null persists', (await call('GET', `/events/${draftId}?view=admin`, { headers: auth })).body.event.timeText, null);
    await call('PATCH', `/events/${draftId}`, { headers: json, body: { venue: 'Room 1' } });
    eq('unrelated PATCH leaves cleared timeText unchanged',
      (await call('GET', `/events/${draftId}?view=admin`, { headers: auth })).body.event.timeText, null);
    await call('PATCH', `/events/${draftId}`, { headers: json, body: { published: true } });
    eq('republished event appears in public list',
      (await call('GET', '/events')).body.events.some((event) => event.id === draftId), true);

    eq('POST /events duplicate id -> 409',
      (await call('POST', '/events', { headers: json, body: {
        id: `${SLUG}-event-june`, title: 'Clash', label: 'L', summary: 'S', dateText: 'D', accent: 'red',
        cta: { label: 'Go', href: '/x' } } })).status, 409);

    // The CHECK constraint that could not move to a JSON Schema validator.
    const crossField = await call('PATCH', `/events/${SLUG}-event-june`, { headers: json, body: { startDate: '2026-06-20' } });
    eq('PATCH startDate past the stored endDate -> 400', crossField.status, 400);
    eq('  names the field', crossField.body.details?.[0]?.path, 'endDate');
    const unchanged = await call('GET', `/events/${SLUG}-event-june`);
    eq('  and the stored event is untouched', unchanged.body.event.startDate, '2026-06-01');

    const movedBoth = await call('PATCH', `/events/${SLUG}-event-june`, { headers: json, body: { startDate: '2026-07-01', endDate: '2026-07-04' } });
    eq('PATCH moving both ends -> 200', movedBoth.status, 200);
    await call('PATCH', `/events/${SLUG}-event-june`, { headers: json, body: { startDate: '2026-06-01', endDate: '2026-06-03' } });

    eq('PATCH /events {} -> 400', (await call('PATCH', `/events/${SLUG}-event-june`, { headers: json, body: {} })).status, 400);
    eq('PATCH cannot rewrite the id -> 400',
      (await call('PATCH', `/events/${SLUG}-event-june`, { headers: json, body: { id: 'other' } })).status, 400);

    // Ordering: the aggregation that restores "NULLS LAST".
    await call('POST', '/events', { headers: json, body: {
      id: `${SLUG}-event-rolling`, title: 'Rolling', label: 'L', summary: 'S', dateText: 'Applications open now',
      accent: 'yellow', sortOrder: 9100, cta: { label: 'Go', href: '/x' } } });
    created.events.push(`${SLUG}-event-rolling`);
    await call('POST', '/events', { headers: json, body: {
      id: `${SLUG}-event-may`, title: 'May', label: 'L', summary: 'S', dateText: 'May', accent: 'green',
      startDate: '2026-05-01', sortOrder: 9100, cta: { label: 'Go', href: '/x' } } });
    created.events.push(`${SLUG}-event-may`);

    const order = (await call('GET', '/events')).body.events
      .filter((e) => [`${SLUG}-event-june`, `${SLUG}-event-rolling`, `${SLUG}-event-may`].includes(e.id))
      .map((e) => e.title);
    eq('undated events sort last within the same sortOrder', order, ['May', 'June', 'Rolling']);

    eq('DELETE /events -> 200', (await call('DELETE', `/events/${SLUG}-event-may`, { headers: auth })).status, 200);
    eq('  then 404', (await call('GET', `/events/${SLUG}-event-may`)).status, 404);
    eq('  deleting twice -> 404', (await call('DELETE', `/events/${SLUG}-event-may`, { headers: auth })).status, 404);
    created.events = created.events.filter((id) => id !== `${SLUG}-event-may`);
  }

  section('posts — rendering and sanitisation');
  {
    const list = await call('GET', '/posts');
    eq('GET /posts -> 200', list.status, 200);
    ok('  returns posts and categories', Array.isArray(list.body.posts) && Array.isArray(list.body.categories));

    const hostile = [
      '# Heading',
      '',
      '<script>alert("xss")</script>',
      '<img src=x onerror="alert(1)">',
      '[click me](javascript:alert(1))',
      '<iframe src="https://evil.example.com"></iframe>',
      '',
      '| a | b |',
      '| --- | --- |',
      '| 1 | 2 |',
      '',
      '- [x] a task',
      '',
      '```js',
      'const x = 1;',
      '```',
    ].join('\n');

    const post = await call('POST', '/posts', { headers: json, body: {
      slug: `${SLUG}-post`, title: 'Smoke Post', excerpt: 'E', date: '2026-02-01',
      category: 'Testing', tags: ['smoke'], markdown: hostile } });
    eq('POST /posts -> 201', post.status, 201);
    created.posts.push(`${SLUG}-post`);

    const html = post.body.post.html;
    ok('  <script> stripped', !/<script/i.test(html));
    ok('  onerror attribute stripped', !/onerror/i.test(html));
    ok('  javascript: href stripped', !/javascript:/i.test(html));
    ok('  <iframe> stripped', !/<iframe/i.test(html));
    ok('  heading still rendered', /<h1>Heading<\/h1>/.test(html));
    ok('  GFM table still rendered', /<table>/.test(html));
    ok('  task list still rendered', /type="checkbox"/.test(html));
    ok('  code fence keeps its language class', /language-js/.test(html));
    eq('  reading time estimated', typeof post.body.post.readingTime, 'number');

    const read = await call('GET', `/posts/${SLUG}-post`);
    eq('GET /posts/<slug> -> 200', read.status, 200);
    ok('  html sanitised on read too', !/<script/i.test(read.body.post.html));

    eq('POST /posts duplicate slug -> 409',
      (await call('POST', '/posts', { headers: json, body: { slug: `${SLUG}-post`, title: 'Clash', markdown: 'x' } })).status, 409);

    const sourceAnon = await call('GET', `/posts/${SLUG}-post?source=1`);
    eq('GET ?source=1 without token -> 401', sourceAnon.status, 401);
    const source = await call('GET', `/posts/${SLUG}-post?source=1`, { headers: auth });
    eq('GET ?source=1 with token -> 200', source.status, 200);
    ok('  returns the raw, unsanitised Markdown', source.body.post.markdown.includes('<script>'));
    ok('  and no rendered html field', source.body.post.html === undefined);

    const patched = await call('PATCH', `/posts/${SLUG}-post`, { headers: json, body: { markdown: '# Fresh\n\nnew words here' } });
    eq('PATCH /posts -> 200', patched.status, 200);
    ok('  html re-rendered from the new markdown', /<h1>Fresh<\/h1>/.test(patched.body.post.html));
    eq('  title preserved', patched.body.post.title, 'Smoke Post');
    eq('PATCH /posts {} -> 400', (await call('PATCH', `/posts/${SLUG}-post`, { headers: json, body: {} })).status, 400);
  }

  section('posts — drafts');
  {
    await call('POST', '/posts', { headers: json, body: {
      slug: `${SLUG}-draft`, title: 'Smoke Draft', markdown: 'secret', draft: true } });
    created.posts.push(`${SLUG}-draft`);

    const pub = await call('GET', '/posts');
    ok('a draft is absent from the public listing', !pub.body.posts.some((p) => p.slug === `${SLUG}-draft`));
    eq('GET a draft without the token -> 404', (await call('GET', `/posts/${SLUG}-draft`)).status, 404);
    eq('GET a draft with the token -> 200', (await call('GET', `/posts/${SLUG}-draft`, { headers: auth })).status, 200);
    eq('GET /posts?includeDrafts=1 without token -> 401', (await call('GET', '/posts?includeDrafts=1')).status, 401);

    const withDrafts = await call('GET', '/posts?includeDrafts=1', { headers: auth });
    eq('GET /posts?includeDrafts=1 with token -> 200', withDrafts.status, 200);
    ok('  the draft is included', withDrafts.body.posts.some((p) => p.slug === `${SLUG}-draft`));
  }

  section('uploads — real Cloudinary');
  {
    // Same resolution the app uses, so the Admin API checks talk to the same
    // account the uploads went to.
    cloudinary.config({ ...cloudinaryCredentials(), secure: true });

    const meta = await call('GET', '/uploads');
    eq('GET /uploads -> 200', meta.status, 200);
    eq('  advertises the 6 MB cap', meta.body.maxBytes, 6 * 1024 * 1024);

    const form = (buffer, name, prefix) => {
      const f = new FormData();
      f.set('file', new Blob([buffer]), name);
      if (prefix) f.set('prefix', prefix);
      return f;
    };

    eq('POST /uploads without token -> 401',
      (await call('POST', '/uploads', { raw: form(makePng(), 'a.png') })).status, 401);

    eq('POST /uploads non-image -> 400',
      (await call('POST', '/uploads', { headers: auth, raw: form(Buffer.from('<html>x</html>'), 'avatar.jpg') })).status, 400);

    eq('POST /uploads empty file -> 400',
      (await call('POST', '/uploads', { headers: auth, raw: form(Buffer.alloc(0), 'empty.png') })).status, 400);

    eq('POST /uploads over 6 MB -> 400',
      (await call('POST', '/uploads', { headers: auth, raw: form(Buffer.alloc(7 * 1024 * 1024, 1), 'big.png') })).status, 400);

    eq('POST /uploads bad prefix -> 400',
      (await call('POST', '/uploads', { headers: auth, raw: form(makePng(), 'a.png', '../escape') })).status, 400);

    eq('POST /uploads wrong field name -> 400',
      (await call('POST', '/uploads', { headers: auth, raw: (() => { const f = new FormData(); f.set('image', new Blob([makePng()]), 'a.png'); return f; })() })).status, 400);

    const first = await call('POST', '/uploads', { headers: auth, raw: form(makePng(4, 4), 'Smoke Photo!.png', 'team') });
    eq('POST /uploads valid png -> 201', first.status, 201);
    const urlA = first.body.url;
    if (urlA) created.images.push(urlA);
    ok('  returns a Cloudinary https URL', (urlA ?? '').startsWith('https://res.cloudinary.com/'), urlA);
    ok('  lands in the requested folder', (urlA ?? '').includes('/team/'), urlA);
    ok('  filename slugified, extension from the sniffed type', /smoke-photo-[0-9a-f]{10}\.png$/.test(urlA ?? ''), urlA);
    eq('  reports the sniffed content type', first.body.contentType, 'image/png');
    ok('  the asset really exists in Cloudinary', await cloudinaryExists(urlA));

    const second = await call('POST', '/uploads', { headers: auth, raw: form(makePng(4, 4), 'Smoke Photo!.png', 'team') });
    const urlB = second.body.url;
    if (urlB) created.images.push(urlB);
    ok('two uploads of the same filename do not collide', urlA !== urlB, `${urlA} vs ${urlB}`);

    section('uploads — attached to a record');
    if (typeof urlA !== 'string' || typeof urlB !== 'string') {
      ok('two uploaded images are available to attach', false,
        'the upload tests above failed, so the rest of this section would assert nothing');
      throw new Error('cannot test image attachment without successful uploads');
    }

    const member = (await call('POST', '/team', { headers: json, body: {
      slug: `${SLUG}-photo`, name: 'Photo Member', role: 'R', category: 'community',
      accent: 'red', imageUrl: urlA, sortOrder: 9200 } })).body.member;
    created.team.push(member.id);
    eq('imageUrl stored and surfaced as `image`', member.image, urlA);

    await call('PATCH', `/team/${member.id}`, { headers: json, body: { imageUrl: urlB } });
    ok('replacing the photo deletes the old Cloudinary asset', !(await cloudinaryExists(urlA)));
    ok('  and keeps the new one', await cloudinaryExists(urlB));
    created.images = created.images.filter((u) => u !== urlA);

    const third = await call('POST', '/uploads', { headers: auth, raw: form(makePng(4, 4), 'third.png', 'team') });
    const urlC = third.body.url;
    created.images.push(urlC);
    await call('PATCH', `/team/${member.id}`, { headers: json, body: { imageUrl: urlC } });
    created.images = created.images.filter((u) => u !== urlB);

    const cleared = await call('PATCH', `/team/${member.id}`, { headers: json, body: { imageUrl: null } });
    eq('clearing imageUrl removes the field', cleared.body.member.image, undefined);
    ok('  and deletes the asset', !(await cloudinaryExists(urlC)));
    created.images = created.images.filter((u) => u !== urlC);

    const fourth = await call('POST', '/uploads', { headers: auth, raw: form(makePng(4, 4), 'fourth.png', 'blog') });
    const urlD = fourth.body.url;
    created.images.push(urlD);
    await call('PATCH', `/team/${member.id}`, { headers: json, body: { imageUrl: urlD } });
    eq('DELETE the member -> 200', (await call('DELETE', `/team/${member.id}`, { headers: auth })).status, 200);
    ok('  deletes their photo from Cloudinary too', !(await cloudinaryExists(urlD)));
    created.images = created.images.filter((u) => u !== urlD);
    created.team = created.team.filter((id) => id !== member.id);
    eq('  and the record is gone', (await call('GET', `/team/${member.id}`)).status, 404);
  }

  section('team submissions — public POST');
  {
    const submit = (fields, photo) => {
      const f = new FormData();
      for (const [k, v] of Object.entries(fields)) f.set(k, v);
      if (photo) f.set('photo', new Blob([photo]), 'submitted-photo.png');
      return submitCall('POST', '/team/submissions', { raw: f });
    };

    const valid = {
      name: 'Zz Smoke Submitter',
      role: 'Volunteer',
      category: 'technical',
      email: 'zz-smoke-one@example.invalid',
    };

    // The mounting-order trap: /team/:id accepts a slug, so if the team router
    // came first this would 404 as "no member with slug submissions" instead
    // of 401 from requireAdmin.
    const ordering = await call('GET', '/team/submissions');
    eq('GET /team/submissions is not swallowed by /team/:id -> 401', ordering.status, 401);

    eq('POST with no name -> 400', (await submit({ ...valid, name: '' })).status, 400);
    eq('POST with a bad email -> 400', (await submit({ ...valid, email: 'not-an-email' })).status, 400);
    eq('POST with a bad category -> 400', (await submit({ ...valid, category: 'wizards' })).status, 400);
    eq('POST with an unknown field -> 400', (await submit({ ...valid, slug: 'mine' })).status, 400);
    eq('POST with a javascript: social -> 400',
      (await submit({ ...valid, social_github: 'javascript:alert(1)' })).status, 400);
    eq('POST with a non-image photo -> 400',
      (await submit(valid, Buffer.from('<html>x</html>'))).status, 400);

    // An untouched optional input posts as "", which must not be a 400.
    const blanks = await submit({ ...valid, note: '', social_github: '', social_website: '' });
    eq('POST with empty optional strings -> 201', blanks.status, 201);
    eq('  returns only { submitted: true }', blanks.body, { submitted: true });

    const before = (await call('GET', '/team/submissions?status=all', { headers: auth })).body.submissions.length;

    const honeypot = await submit({ ...valid, email: 'zz-smoke-bot@example.invalid', hp_website: 'http://spam.example' });
    eq('honeypot tripped -> 201, as though it worked', honeypot.status, 201);
    eq('  with the same body a human gets', honeypot.body, { submitted: true });
    const after = (await call('GET', '/team/submissions?status=all', { headers: auth })).body.submissions.length;
    eq('  and nothing was written', after, before);

    eq('a second pending submission from the same email -> 409',
      (await submit(valid)).status, 409);

    const full = await submit({
      name: 'Zz Smoke Photo Person',
      role: 'Designer',
      category: 'design',
      email: 'zz-smoke-two@example.invalid',
      note: 'Please add me to the design team.',
      social_linkedin: 'https://linkedin.com/in/example',
      social_github: 'https://github.com/example',
      social_instagram: 'https://instagram.com/example',
      social_website: 'https://example.com',
    }, makePng(4, 4));
    eq('POST with a photo and every social -> 201', full.status, 201);
    ok('  leaks no id or email in the response', JSON.stringify(full.body) === '{"submitted":true}', JSON.stringify(full.body));
  }

  section('team submissions — review queue');
  {
    const queue = await call('GET', '/team/submissions', { headers: auth });
    eq('GET /team/submissions -> 200', queue.status, 200);
    const mine = queue.body.submissions.filter((s) => s.email.startsWith('zz-smoke-'));
    created.submissions.push(...mine.map((s) => s.id));
    eq('  both pending submissions are listed', mine.length, 2);
    ok('  newest first', mine.length === 2 && new Date(mine[0].createdAt) >= new Date(mine[1].createdAt));
    ok('  email is included behind the token', mine.every((s) => typeof s.email === 'string'));
    ok('  submitter IP recorded for triage', mine.some((s) => s.submitterIp !== null));
    eq('  status is pending', [...new Set(mine.map((s) => s.status))], ['pending']);
    eq('  unreviewed, so nobody is credited yet', [...new Set(mine.map((s) => s.reviewedBy))], [null]);
    eq('  no slug or accent assigned yet', [mine[0]?.slug, mine[0]?.accent], [undefined, undefined]);

    const withPhoto = mine.find((s) => s.imageUrl);
    ok('the photo was stored under submissions/, not team/', (withPhoto?.imageUrl ?? '').includes('/submissions/'), withPhoto?.imageUrl);
    ok('  five socials collapsed to bare names',
      JSON.stringify(Object.keys(withPhoto?.socials ?? {}).sort()) ===
        JSON.stringify(['github', 'instagram', 'linkedin', 'website']),
      JSON.stringify(withPhoto?.socials));

    eq('GET /team/submissions/<id> -> 200', (await call('GET', `/team/submissions/${mine[0]?.id}`, { headers: auth })).status, 200);
    eq('GET /team/submissions/<unknown> -> 404', (await call('GET', '/team/submissions/ffffffffffffffffffffffff', { headers: auth })).status, 404);
    eq('GET /team/submissions/<malformed> -> 404', (await call('GET', '/team/submissions/nope', { headers: auth })).status, 404);
    eq('GET /team/submissions/<id> without token -> 401', (await call('GET', `/team/submissions/${mine[0]?.id}`)).status, 401);
    eq('POST approve without token -> 401', (await call('POST', `/team/submissions/${mine[0].id}/approve`, { body: {} })).status, 401);
    eq('POST reject without token -> 401', (await call('POST', `/team/submissions/${mine[0].id}/reject`, { body: {} })).status, 401);
    eq('DELETE without token -> 401', (await call('DELETE', `/team/submissions/${mine[0]?.id}`)).status, 401);
  }

  section('team submissions — approval');
  {
    const pending = (await call('GET', '/team/submissions', { headers: auth })).body.submissions
      .filter((s) => s.email.startsWith('zz-smoke-'));
    const photoOne = pending.find((s) => s.imageUrl);
    const plain = pending.find((s) => !s.imageUrl);

    const submissionImage = photoOne.imageUrl;
    const approved = await call('POST', `/team/submissions/${photoOne.id}/approve`, { headers: json, body: {} });
    eq('POST approve -> 200', approved.status, 200);
    const member = approved.body.member;
    created.team.push(member.id);
    eq('  slug derived from the name', member.slug, 'zz-smoke-photo-person');
    ok('  an accent was assigned', (member.color ?? '').startsWith('var(--google-'), member.color);
    eq('  role copied from the submission', member.role, 'Designer');
    eq('  socials copied across whole', Object.keys(member.socials).sort(), ['github', 'instagram', 'linkedin', 'website']);
    ok('  the member is published',
      (await call('GET', '/team?tenure=all')).body.members.some((m) => m.id === member.id));

    ok('the photo moved to team/', (member.image ?? '').includes('/team/'), member.image);
    ok('  and really exists there', await cloudinaryExists(member.image));
    ok('  the submissions/ copy is gone', !(await cloudinaryExists(submissionImage)));
    created.images.push(member.image);

    const reread = await call('GET', `/team/submissions/${photoOne.id}`, { headers: auth });
    eq('  the submission is marked approved', reread.body.submission.status, 'approved');
    eq('  linked to the member it produced', reread.body.submission.memberId, member.id);
    ok('  reviewedAt stamped', typeof reread.body.submission.reviewedAt === 'string');
    eq('  reviewedBy records who approved it', reread.body.submission.reviewedBy, 'api-token');
    eq('  submitter IP cleared on approval', reread.body.submission.submitterIp, null);
    ok('  and its imageUrl follows the moved photo', reread.body.submission.imageUrl.includes('/team/'));

    eq('approving twice -> 409', (await call('POST', `/team/submissions/${photoOne.id}/approve`, { headers: json, body: {} })).status, 409);

    // The published member must never carry the submitter's email.
    const publicMember = await call('GET', `/team/${member.slug}`);
    ok('GET /team/<slug> exposes no email', !JSON.stringify(publicMember.body).includes('example.invalid'));
    ok('GET /team exposes no email',
      !JSON.stringify((await call('GET', '/team?tenure=all')).body).includes('example.invalid'));

    const overridden = await call('POST', `/team/submissions/${plain.id}/approve`, {
      headers: json,
      body: { slug: 'zz-smoke-chosen-slug', accent: 'yellow', sortOrder: 9300, role: 'Technical Lead' },
    });
    eq('approve with overrides -> 200', overridden.status, 200);
    created.team.push(overridden.body.member.id);
    eq('  slug overridden', overridden.body.member.slug, 'zz-smoke-chosen-slug');
    eq('  accent overridden', overridden.body.member.color, 'var(--google-yellow)');
    eq('  role overridden', overridden.body.member.role, 'Technical Lead');
    eq('  sortOrder overridden', overridden.body.member.sortOrder, 9300);

    eq('approve a bad accent -> 400',
      (await call('POST', `/team/submissions/${photoOne.id}/approve`, { headers: json, body: { accent: 'purple' } })).status, 400);
    eq('approve an unknown submission -> 404',
      (await call('POST', '/team/submissions/ffffffffffffffffffffffff/approve', { headers: json, body: {} })).status, 404);
  }

  section('team submissions — slug collision, rejection, deletion');
  {
    const submitOne = (email, name) => {
      const f = new FormData();
      f.set('name', name);
      f.set('role', 'Volunteer');
      f.set('category', 'community');
      f.set('email', email);
      return submitCall('POST', '/team/submissions', { raw: f });
    };

    // Same name as the member approved above, so the derived slug is taken.
    await submitOne('zz-smoke-three@example.invalid', 'Zz Smoke Photo Person');
    const dup = (await call('GET', '/team/submissions', { headers: auth })).body.submissions
      .find((s) => s.email === 'zz-smoke-three@example.invalid');
    created.submissions.push(dup.id);

    const second = await call('POST', `/team/submissions/${dup.id}/approve`, { headers: json, body: {} });
    eq('a colliding derived slug gets a numeric suffix', second.body.member.slug, 'zz-smoke-photo-person-2');
    created.team.push(second.body.member.id);

    // Rejection.
    const f = new FormData();
    f.set('name', 'Zz Smoke Rejected');
    f.set('role', 'Volunteer');
    f.set('category', 'programs');
    f.set('email', 'zz-smoke-four@example.invalid');
    f.set('photo', new Blob([makePng(4, 4)]), 'reject-me.png');
    await submitCall('POST', '/team/submissions', { raw: f });

    const toReject = (await call('GET', '/team/submissions', { headers: auth })).body.submissions
      .find((s) => s.email === 'zz-smoke-four@example.invalid');
    created.submissions.push(toReject.id);
    const rejectedImage = toReject.imageUrl;
    ok('the rejection fixture has a photo', typeof rejectedImage === 'string', rejectedImage);

    const rejected = await call('POST', `/team/submissions/${toReject.id}/reject`, { headers: json, body: { reviewNote: 'not a member' } });
    eq('POST reject -> 200', rejected.status, 200);
    eq('  body is { rejected: true }', rejected.body, { rejected: true });

    const afterReject = (await call('GET', `/team/submissions/${toReject.id}`, { headers: auth })).body.submission;
    eq('  status is rejected', afterReject.status, 'rejected');
    eq('  review note kept', afterReject.reviewNote, 'not a member');
    eq('  reviewedBy records who rejected it', afterReject.reviewedBy, 'api-token');
    eq('  imageUrl cleared', afterReject.imageUrl, null);
    ok('  the photo is gone from Cloudinary', !(await cloudinaryExists(rejectedImage)));

    // rejectedAt drives the 30-day TTL and is not part of the API shape.
    const docs = await getCollection(COLLECTIONS.submissions);
    const raw = await docs.findOne({ email: 'zz-smoke-four@example.invalid' });
    ok('  rejectedAt stamped, so the TTL index will expire it', raw?.rejectedAt instanceof Date, String(raw?.rejectedAt));

    const indexes = await docs.indexes();
    const ttl = indexes.find((i) => i.name === 'submissions_rejected_ttl');
    eq('  the TTL index is 30 days', ttl?.expireAfterSeconds, 30 * 24 * 60 * 60);

    eq('reject an unknown submission -> 404',
      (await call('POST', '/team/submissions/ffffffffffffffffffffffff/reject', { headers: json, body: {} })).status, 404);

    // Rejecting frees the email to submit again.
    eq('the same email may submit again after rejection',
      (await submitOne('zz-smoke-four@example.invalid', 'Zz Smoke Retry')).status, 201);
    const retried = (await call('GET', '/team/submissions', { headers: auth })).body.submissions
      .find((s) => s.email === 'zz-smoke-four@example.invalid' && s.status === 'pending');
    ok('  and it is pending', retried !== undefined);
    if (retried) created.submissions.push(retried.id);

    const removed = await call('DELETE', `/team/submissions/${retried.id}`, { headers: auth });
    eq('DELETE a submission -> 200', removed.status, 200);
    eq('  body is { deleted: true }', removed.body, { deleted: true });
    eq('  then 404', (await call('GET', `/team/submissions/${retried.id}`, { headers: auth })).status, 404);
    created.submissions = created.submissions.filter((id) => id !== retried.id);
  }

  section('tenure');
  {
    const overview = await call('GET', '/tenure');
    eq('GET /tenure -> 200', overview.status, 200);
    ok('  reports the current session', /^\d{4}\/\d{4}$/.test(overview.body.current ?? ''), overview.body.current);
    ok('  reports the session open for submissions', /^\d{4}\/\d{4}$/.test(overview.body.openForSubmissions ?? ''), overview.body.openForSubmissions);
    ok('  lists the sessions on record with counts',
      Array.isArray(overview.body.tenures) && overview.body.tenures.every((t) => typeof t.members === 'number'),
      JSON.stringify(overview.body.tenures));

    const { current, openForSubmissions } = overview.body;
    eq('PATCH /tenure without a token -> 401', (await call('PATCH', '/tenure', { body: { current } })).status, 401);
    eq('PATCH /tenure {} -> 400', (await call('PATCH', '/tenure', { headers: json, body: {} })).status, 400);

    // The pattern alone would accept these; the second year must follow the first.
    for (const bad of ['2025/2027', '2026/2025', '2025/26', 'current', '']) {
      eq(`PATCH /tenure current=${JSON.stringify(bad)} -> 400`,
        (await call('PATCH', '/tenure', { headers: json, body: { current: bad } })).status, 400);
    }
    eq('PATCH /tenure with an unknown field -> 400',
      (await call('PATCH', '/tenure', { headers: json, body: { previous: '2024/2025' } })).status, 400);

    // Default listing follows the current session, and nothing else.
    const scoped = await call('GET', '/team');
    eq('GET /team echoes the session it answered for', scoped.body.tenure, current);
    ok('  every member is from that session', scoped.body.members.every((m) => m.tenure === current),
      [...new Set(scoped.body.members.map((m) => m.tenure))].join(','));

    eq('GET /team?tenure=current matches the default', (await call('GET', '/team?tenure=current')).body.tenure, current);
    const all = await call('GET', '/team?tenure=all');
    eq('GET /team?tenure=all -> 200', all.status, 200);
    eq('  tenure is null for "all"', all.body.tenure, null);
    ok('  returns at least as many members', all.body.members.length >= scoped.body.members.length);

    const explicit = await call('GET', `/team?tenure=${encodeURIComponent(current)}`);
    eq('GET /team?tenure=<session> -> 200', explicit.status, 200);
    eq('  same members as the default', explicit.body.members.length, scoped.body.members.length);

    eq('GET /team?tenure=2025/2027 -> 400', (await call('GET', '/team?tenure=2025%2F2027')).status, 400);
    eq('GET /team?tenure=garbage -> 400', (await call('GET', '/team?tenure=garbage')).status, 400);

    const empty = await call('GET', '/team?tenure=1999/2000');
    eq('GET /team for a session with nobody in it -> 200', empty.status, 200);
    eq('  and an empty list', empty.body.members, []);

    // A member added by hand lands in the session being collected, not the
    // one on the site — which is what adding somebody now almost always means.
    const added = await call('POST', '/team', { headers: json, body: {
      slug: 'zz-smoke-tenure-default', name: 'Zz Tenure Default', role: 'R',
      category: 'technical', accent: 'blue', sortOrder: 9400 } });
    created.team.push(added.body.member.id);
    eq('POST /team defaults to the open session', added.body.member.tenure, openForSubmissions);
    ok('  so it is absent from the current team listing',
      !(await call('GET', '/team')).body.members.some((m) => m.id === added.body.member.id));
    ok('  but present when asked for its own session',
      (await call('GET', `/team?tenure=${encodeURIComponent(openForSubmissions)}`)).body.members
        .some((m) => m.id === added.body.member.id));

    const explicitTenure = await call('POST', '/team', { headers: json, body: {
      slug: 'zz-smoke-tenure-explicit', name: 'Zz Tenure Explicit', role: 'R',
      category: 'design', accent: 'red', tenure: '2019/2020', sortOrder: 9401 } });
    created.team.push(explicitTenure.body.member.id);
    eq('POST /team honours an explicit session', explicitTenure.body.member.tenure, '2019/2020');
    eq('POST /team with an impossible session -> 400',
      (await call('POST', '/team', { headers: json, body: {
        slug: 'zz-smoke-tenure-bad', name: 'X', role: 'R', category: 'design',
        accent: 'red', tenure: '2019/2021' } })).status, 400);

    // The whole point: the same person can serve two sessions under one slug.
    const sameSlugA = await call('POST', '/team', { headers: json, body: {
      slug: 'zz-smoke-returning', name: 'Zz Returning Member', role: 'Member',
      category: 'leads', accent: 'green', tenure: '2019/2020', sortOrder: 9402 } });
    const sameSlugB = await call('POST', '/team', { headers: json, body: {
      slug: 'zz-smoke-returning', name: 'Zz Returning Member', role: 'Lead',
      category: 'leads', accent: 'green', tenure: '2020/2021', sortOrder: 9402 } });
    eq('the same slug in a second session -> 201', sameSlugB.status, 201);
    created.team.push(sameSlugA.body.member.id, sameSlugB.body.member.id);
    ok('  two distinct records', sameSlugA.body.member.id !== sameSlugB.body.member.id);

    const clash = await call('POST', '/team', { headers: json, body: {
      slug: 'zz-smoke-returning', name: 'Someone Else', role: 'R',
      category: 'leads', accent: 'blue', tenure: '2020/2021' } });
    eq('the same slug twice in ONE session -> 409', clash.status, 409);
    ok('  and the message names the session', (clash.body.error ?? '').includes('2020/2021'), clash.body.error);

    const bySlug = await call('GET', '/team/zz-smoke-returning');
    eq('GET /team/<slug> resolves to the most recent session', bySlug.body.member.tenure, '2020/2021');

    // Turning the site over is one call.
    const flipped = await call('PATCH', '/tenure', { headers: json, body: { current: '2020/2021' } });
    eq('PATCH /tenure -> 200', flipped.status, 200);
    eq('  current changed', flipped.body.current, '2020/2021');
    eq('  the other setting is untouched', flipped.body.openForSubmissions, openForSubmissions);
    ok('  reports how many published members the new session has',
      typeof flipped.body.publishedInCurrent === 'number', String(flipped.body.publishedInCurrent));
    eq('  and GET /team follows it', (await call('GET', '/team')).body.tenure, '2020/2021');

    const restored = await call('PATCH', '/tenure', { headers: json, body: { current, openForSubmissions } });
    eq('restored the original settings', [restored.body.current, restored.body.openForSubmissions], [current, openForSubmissions]);
  }

  section('tenure — submissions');
  {
    const { openForSubmissions } = (await call('GET', '/tenure')).body;

    const f = new FormData();
    f.set('name', 'Zz Smoke Tenure Submitter');
    f.set('role', 'Volunteer');
    f.set('category', 'community');
    f.set('email', 'zz-smoke-tenure@example.invalid');
    f.set('tenure', '1999/2000');
    const rejectedField = await submitCall('POST', '/team/submissions', { raw: f });
    eq('a submitter cannot choose the session -> 400', rejectedField.status, 400);

    const g = new FormData();
    g.set('name', 'Zz Smoke Tenure Submitter');
    g.set('role', 'Volunteer');
    g.set('category', 'community');
    g.set('email', 'zz-smoke-tenure@example.invalid');
    eq('a valid submission -> 201', (await submitCall('POST', '/team/submissions', { raw: g })).status, 201);

    const queued = (await call('GET', '/team/submissions', { headers: auth })).body.submissions
      .find((sub) => sub.email === 'zz-smoke-tenure@example.invalid');
    created.submissions.push(queued.id);
    eq('stamped with the session being collected', queued.tenure, openForSubmissions);

    const queue = await call('GET', '/team/submissions', { headers: auth });
    eq('the review queue spans every session by default', queue.body.tenure, null);
    ok('  and can be narrowed to one',
      (await call('GET', `/team/submissions?tenure=${encodeURIComponent(openForSubmissions)}`, { headers: auth }))
        .body.submissions.every((sub) => sub.tenure === openForSubmissions));
    eq('  a session with no submissions -> empty',
      (await call('GET', '/team/submissions?tenure=1999/2000', { headers: auth })).body.submissions, []);

    const approved = await call('POST', `/team/submissions/${queued.id}/approve`, { headers: json, body: {} });
    eq('approval carries the session to the member', approved.body.member.tenure, openForSubmissions);
    created.team.push(approved.body.member.id);

    const h = new FormData();
    h.set('name', 'Zz Smoke Tenure Override');
    h.set('role', 'Volunteer');
    h.set('category', 'programs');
    h.set('email', 'zz-smoke-tenure2@example.invalid');
    await submitCall('POST', '/team/submissions', { raw: h });
    const second = (await call('GET', '/team/submissions', { headers: auth })).body.submissions
      .find((sub) => sub.email === 'zz-smoke-tenure2@example.invalid');
    created.submissions.push(second.id);

    const overridden = await call('POST', `/team/submissions/${second.id}/approve`, {
      headers: json, body: { tenure: '2019/2020' },
    });
    eq('a lead may override the session at approval', overridden.body.member.tenure, '2019/2020');
    created.team.push(overridden.body.member.id);
  }

  section('error shapes');
  {
    const notJson = await call('POST', '/team', { headers: json, raw: '{not json' });
    eq('malformed JSON body -> 400', notJson.status, 400);
    const missing = await call('GET', '/nope');
    eq('unknown route -> 404', missing.status, 404);
    ok('  error body is always { error }', typeof missing.body.error === 'string');
    const methodNotRouted = await call('PUT', '/team');
    eq('unrouted method -> 404', methodNotRouted.status, 404);
  }

  section('rate limit (fresh app instance, 240/min)');
  {
    const limited = createApp();
    const limitedServer = limited.listen(0);
    await new Promise((r) => limitedServer.once('listening', r));
    const limitedBase = `http://127.0.0.1:${limitedServer.address().port}`;

    let status = 200;
    let sent = 0;
    while (sent < 260 && status !== 429) {
      status = (await fetch(`${limitedBase}/`)).status;
      sent += 1;
    }
    eq('a flood eventually gets 429', status, 429);
    ok(`  after ~240 requests (got ${sent})`, sent >= 240 && sent <= 245, String(sent));
    const res = await fetch(`${limitedBase}/`);
    ok('  sends Retry-After', res.headers.has('retry-after'), [...res.headers.keys()].join(','));
    limitedServer.close();
  }

  section('submission rate limit (5/hour, fresh instance)');
  {
    const fresh = createApp();
    const freshServer = fresh.listen(0);
    await new Promise((r) => freshServer.once('listening', r));
    const freshBase = `http://127.0.0.1:${freshServer.address().port}`;

    /**
     * Deliberately invalid bodies: the limiter runs before multer and before
     * validation, so these are counted without creating any submissions to
     * clean up afterwards.
     */
    const ip = nextClientIp();
    const statuses = [];
    for (let i = 0; i < 6; i += 1) {
      const f = new FormData();
      f.set('name', '');
      const res = await fetch(`${freshBase}/team/submissions`, {
        method: 'POST',
        headers: { 'X-Forwarded-For': ip },
        body: f,
      });
      statuses.push(res.status);
    }
    eq('the first five are let through to validation', statuses.slice(0, 5), [400, 400, 400, 400, 400]);
    eq('the sixth within the hour -> 429', statuses[5], 429);
    freshServer.close();
  }
} finally {
  section('cleanup');
  for (const id of created.team) {
    const res = await call('DELETE', `/team/${id}`, { headers: auth });
    console.log(`  team ${id}: ${res.status}`);
  }
  for (const id of created.events) {
    const res = await call('DELETE', `/events/${id}`, { headers: auth });
    console.log(`  event ${id}: ${res.status}`);
  }
  for (const slug of created.posts) {
    const res = await call('DELETE', `/posts/${slug}`, { headers: auth });
    console.log(`  post ${slug}: ${res.status}`);
  }
  for (const id of created.submissions) {
    const res = await call('DELETE', `/team/submissions/${id}`, { headers: auth });
    console.log(`  submission ${id}: ${res.status}`);
  }
  for (const url of created.images) {
    const id = publicIdFromUrl(url);
    try {
      const res = await cloudinary.uploader.destroy(id, { resource_type: 'image', invalidate: true });
      console.log(`  image ${id}: ${res.result}`);
    } catch (error) {
      console.log(`  image ${id}: FAILED TO DELETE — ${error.message}`);
    }
  }

  server.close();
  await closeDb();
}

console.log('\n' + '═'.repeat(64));
console.log(`${passed} passed, ${failures.length} failed`);
if (notes.length) {
  console.log('\nObservations (not failures):');
  for (const n of notes) console.log(`  · ${n}`);
}
if (failures.length) {
  console.log('\nFailed:');
  for (const f of failures) console.log(`  · ${f}`);
}
process.exit(failures.length ? 1 : 0);
