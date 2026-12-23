/**
 * Does admin auth fail closed in every configuration?
 *
 *   npm run smoke:auth
 *
 * Separate from `npm run smoke` because it rewrites ADMIN_API_TOKEN,
 * GOOGLE_CLIENT_ID and ADMIN_EMAILS between requests, which would break every
 * later section of that suite. It writes nothing to the database.
 *
 * What it cannot check: that a genuine Google ID token for an allowlisted
 * address is admitted. Minting one needs a browser sign-in against a real
 * OAuth client, so the first live sign-in is what proves the happy path. What
 * is covered here is every way in which a request should be *refused* — which
 * is the half that matters if it is wrong.
 */
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

let loadEnv, createApp, closeDb, adminEmails, googleClientId;
try {
  ({ loadEnv, adminEmails, googleClientId } = await import(new URL('../dist/src/env.js', import.meta.url)));
  ({ createApp } = await import(new URL('../dist/src/app.js', import.meta.url)));
  ({ closeDb } = await import(new URL('../dist/src/db.js', import.meta.url)));
} catch (error) {
  console.error('Could not load the built app. Run `npm run build` first.\n', error.message);
  process.exit(1);
}

process.chdir(ROOT);
loadEnv();

const REAL_TOKEN = process.env.ADMIN_API_TOKEN;
if (!REAL_TOKEN || REAL_TOKEN.length < 24) {
  console.error('ADMIN_API_TOKEN is unset or under 24 characters.');
  process.exit(1);
}

const server = createApp().listen(0);
await new Promise((resolve) => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

/** Header and payload claiming an allowlisted address; signature is nonsense. */
const FORGED =
  'eyJhbGciOiJSUzI1NiJ9.eyJlbWFpbCI6ImxlYWRAZ21haWwuY29tIiwiZW1haWxfdmVyaWZpZWQiOnRydWV9.c2ln';

let passed = 0;
const failures = [];

function eq(label, got, want) {
  if (JSON.stringify(got) === JSON.stringify(want)) {
    passed += 1;
    console.log(`  ok   ${label}`);
  } else {
    failures.push(label);
    console.log(`  FAIL ${label}  — got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
  }
}

const bearer = (credential) => (credential ? { Authorization: `Bearer ${credential}` } : {});

async function identify(credential) {
  return (await fetch(`${base}/auth/me`, { headers: bearer(credential) })).status;
}

async function write(credential) {
  const res = await fetch(`${base}/team`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...bearer(credential) },
    body: '{}',
  });
  return res.status;
}

async function adminEventView(credential) {
  return (await fetch(`${base}/events?view=admin`, { headers: bearer(credential) })).status;
}

/** Absent keys are deleted, not set empty: an empty string is its own case. */
function configure({ token, clientId, emails }) {
  for (const [key, value] of [
    ['ADMIN_API_TOKEN', token],
    ['GOOGLE_CLIENT_ID', clientId],
    ['ADMIN_EMAILS', emails],
  ]) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

const CLIENT_ID = '123456.apps.googleusercontent.com';

try {
  console.log('\n── parsing ─────────────────────────────────────────────────');
  configure({ emails: ' Lead@Gmail.COM ,comms@gmail.com,, ' });
  eq('trimmed, lowercased, blanks dropped', adminEmails(), ['lead@gmail.com', 'comms@gmail.com']);
  configure({ clientId: '   ' });
  eq('a whitespace-only client id reads as unset', googleClientId(), null);

  console.log('\n── nothing configured ──────────────────────────────────────');
  configure({});
  eq('no credential -> 503, not 401', await identify(null), 503);
  eq('and a write is refused, not accepted', await write(REAL_TOKEN), 503);
  eq('admin event view without credentials -> 401', await adminEventView(null), 401);

  console.log('\n── the shared token only ───────────────────────────────────');
  configure({ token: REAL_TOKEN });
  eq('no credential -> 401', await identify(null), 401);
  eq('the token -> 200', await identify(REAL_TOKEN), 200);
  eq('admin event view without credentials -> 401', await adminEventView(null), 401);
  eq('admin event view with the token -> 200', await adminEventView(REAL_TOKEN), 200);
  eq('a JWT -> 401, since Google is not configured', await identify(FORGED), 401);

  configure({ token: 'too-short' });
  eq('a token under 24 characters is treated as unset -> 503', await identify('too-short'), 503);

  console.log('\n── Google only, no shared token ────────────────────────────');
  configure({ clientId: CLIENT_ID, emails: 'lead@gmail.com' });
  eq('not 503 — Google alone is a working configuration', await identify(null), 401);
  eq('admin event view with a forged Google token -> 401', await adminEventView(FORGED), 401);
  eq('the shared token no longer opens anything', await identify(REAL_TOKEN), 401);
  eq('a forged JWT claiming an allowlisted email -> 401', await identify(FORGED), 401);
  eq('and it cannot write either', await write(FORGED), 401);

  configure({ clientId: CLIENT_ID });
  eq('a client id with an empty allowlist -> 503, since nobody could sign in', await identify(null), 503);

  console.log('\n── both ────────────────────────────────────────────────────');
  configure({ token: REAL_TOKEN, clientId: CLIENT_ID, emails: 'lead@gmail.com' });
  eq('scripts keep working', await identify(REAL_TOKEN), 200);
  eq('a forged JWT is still refused', await identify(FORGED), 401);

  console.log('\n── blog contributors ───────────────────────────────────────');
  const contributor = async (path, credential) =>
    (await fetch(base + path, { headers: bearer(credential) })).status;
  eq('no credential -> 401', await contributor('/posts/submissions/mine', null), 401);
  eq('the machine token is not a user -> 401', await contributor('/posts/submissions/mine', REAL_TOKEN), 401);
  eq('a forged JWT -> 401', await contributor('/auth/user', FORGED), 401);
  eq('the review queue needs a credential', await contributor('/posts/submissions', null), 401);
  configure({ token: REAL_TOKEN });
  eq('no client id -> 503', await contributor('/posts/submissions/mine', FORGED), 503);
} finally {
  server.close();
  await closeDb();
}

console.log(`\n${'═'.repeat(60)}\n${passed} passed, ${failures.length} failed`);
if (failures.length) {
  for (const f of failures) console.log(`  · ${f}`);
  process.exit(1);
}
