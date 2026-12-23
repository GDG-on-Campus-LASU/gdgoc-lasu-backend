/**
 * End-to-end check of blog submissions.
 *
 *   npm run smoke:blog
 *
 * Runs against a throwaway database that is dropped afterwards, never the one
 * in .env. Tokens are signed with a test key: only Google's public certificates
 * are swapped, so signature, audience and expiry checks are the library's own.
 * A real Google sign-in is still worth trying once by hand.
 */
import { generateKeyPairSync, createSign, randomUUID } from 'node:crypto';
import process from 'node:process';
import { OAuth2Client } from 'google-auth-library';
import { MongoClient } from 'mongodb';
import { collections } from '../db/schema.mjs';

const { loadEnv } = await import(new URL('../dist/src/env.js', import.meta.url));
loadEnv();
if (!process.env.MONGODB_URI) {
  console.error('MONGODB_URI is not set.');
  process.exit(1);
}
Object.assign(process.env, {
  MONGODB_DB: `blog_smoke_${randomUUID().slice(0, 8)}`,
  GOOGLE_CLIENT_ID: 'test-client',
  ADMIN_EMAILS: 'admin@x.com,admin2@x.com',
  ADMIN_API_TOKEN: 'machine-token-for-blog-smoke-only',
  SITE_REVALIDATE_URL: '',
});

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = publicKey.export({ type: 'spki', format: 'pem' });
OAuth2Client.prototype.getFederatedSignonCertsAsync = async () => ({ certs: { test: pem }, format: 'PEM' });

const b64 = (v) => Buffer.from(JSON.stringify(v)).toString('base64url');
function token(email, claims = {}) {
  const now = Math.floor(Date.now() / 1000);
  const body = `${b64({ alg: 'RS256', kid: 'test' })}.${b64({
    iss: 'https://accounts.google.com', aud: 'test-client', sub: email, email,
    email_verified: true, name: `Name ${email.split('@')[0]}`, iat: now, exp: now + 3600, ...claims,
  })}`;
  return `${body}.${createSign('RSA-SHA256').update(body).sign(privateKey, 'base64url')}`;
}

const client = new MongoClient(process.env.MONGODB_URI);
const db = client.db(process.env.MONGODB_DB);
for (const spec of collections.filter((c) => ['posts', 'post_submissions'].includes(c.name))) {
  await db.createCollection(spec.name, { validator: spec.validator });
  for (const { key, ...options } of spec.indexes) await db.collection(spec.name).createIndex(key, options);
}

const { createApp } = await import(new URL('../dist/src/app.js', import.meta.url));
const { closeDb } = await import(new URL('../dist/src/db.js', import.meta.url));
const server = createApp().listen(0);
await new Promise((resolve) => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

let ip = 0;
async function call(method, path, credential, body) {
  ip += 1; // a new IP each time, so the global limit stays out of the way
  const res = await fetch(base + path, {
    method,
    headers: {
      'X-Forwarded-For': `10.0.${(ip >> 8) & 255}.${ip & 255}`,
      ...(credential ? { Authorization: `Bearer ${credential === 'machine-token' ? process.env.ADMIN_API_TOKEN : credential}` } : {}),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

let passed = 0;
let failed = 0;
function check(label, ok, extra) {
  if (ok) passed += 1;
  else failed += 1;
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${label}${!ok && extra ? ` — ${JSON.stringify(extra).slice(0, 300)}` : ''}`);
}

try {
const S = '/posts/submissions';
const ada = token('ada@x.com');
const bob = token('bob@x.com');
const admin = token('admin@x.com');
const admin2 = token('admin2@x.com');
const post = (title, extra = {}) => ({ title, category: 'Tech', markdown: 'Hello world', ...extra });
const create = async (who, body) => (await call('POST', S, who, body)).body.submission;
let r;

// sign-in
const claim = async (claims) => (await call('GET', '/auth/user', token('ada@x.com', claims))).status;
check('wrong audience -> 401', (await claim({ aud: 'someone-else' })) === 401);
check('expired -> 401', (await claim({ iat: 1000, exp: 2000 })) === 401);
check('unverified email -> 403', (await claim({ email_verified: false })) === 403);
r = await call('GET', '/auth/user', token('noname@x.com', { name: undefined }));
check('byline is never the email', r.body.user?.name === 'noname', r);
r = await call('GET', '/auth/user', admin);
check('auth/user marks admins', r.body.admin === true, r);
r = await call('GET', S, ada);
check('contributor cannot see the queue', r.status === 403, r);

// validation
r = await call('POST', S, ada, { title: 'x', markdown: 'y' });
check('category required', r.status === 400, r);
r = await call('POST', S, ada, post('x', { authorEmail: 'evil@x.com' }));
check('authorEmail rejected', r.status === 400, r);
r = await call('POST', S, ada, post('x', { status: 'approved' }));
check('status rejected', r.status === 400, r);
r = await call('POST', S, ada, '{bad json');
check('bad JSON -> 400', r.status === 400, r);

// draft, ownership
const draft = await create(ada, post('My First Post'));
check('create -> draft', draft.status === 'draft' && !('authorEmail' in draft), draft);
for (const [m, p] of [['GET', ''], ['PATCH', ''], ['DELETE', ''], ['POST', '/submit'], ['POST', '/withdraw']]) {
  r = await call(m, `${S}/mine/${draft.id}${p}`, bob, m === 'PATCH' ? { title: 'z' } : undefined);
  check(`other user ${m}${p} -> 404`, r.status === 404, r);
}
r = await call('GET', `${S}/mine/not-an-id`, ada);
check('bad id -> 404', r.status === 404, r);
r = await call('PATCH', `${S}/mine/${draft.id}`, ada, {});
check('empty patch -> 400', r.status === 400, r);
r = await call('PATCH', `${S}/mine/${draft.id}`, ada, { title: 'My First Post', tags: ['a'] });
check('patch draft', r.status === 200 && r.body.submission.category === 'Tech', r);
r = await call('GET', `${S}/mine`, ada);
check('list has no markdown', r.body.submissions.length === 1 && !('markdown' in r.body.submissions[0]), r);

// submit, withdraw
r = await call('POST', `${S}/mine/${draft.id}/submit`, ada);
check('submit -> pending', r.body.submission.status === 'pending' && r.body.submission.submittedAt, r);
r = await call('PATCH', `${S}/mine/${draft.id}`, ada, { title: 'z' });
check('patch pending -> 409', r.status === 409, r);
r = await call('POST', `${S}/mine/${draft.id}/withdraw`, ada);
check('withdraw -> draft', r.body.submission.status === 'draft' && r.body.submission.submittedAt === null, r);
r = await call('POST', `${S}/mine/${draft.id}/withdraw`, ada);
check('withdraw draft -> 409', r.status === 409, r);
await call('POST', `${S}/mine/${draft.id}/submit`, ada);

// request changes
r = await call('POST', `${S}/${draft.id}/request-changes`, admin, {});
check('changes need a note', r.status === 400, r);
r = await call('POST', `${S}/${draft.id}/request-changes`, admin, { reviewNote: 'More detail' });
check('request changes', r.body.submission?.status === 'changes_requested', r);
r = await call('GET', `${S}/mine/${draft.id}`, ada);
check('author sees note, not reviewer', r.body.submission.reviewNote === 'More detail' && !('reviewedBy' in r.body.submission), r);
r = await call('PATCH', `${S}/mine/${draft.id}`, ada, { markdown: 'Better' });
check('patch after changes', r.status === 200, r);
r = await call('POST', `${S}/mine/${draft.id}/submit`, ada);
check('resubmit clears note', r.body.submission.reviewNote === '', r);

// approval
r = await call('GET', S, admin);
check('queue', r.body.submissions.length === 1 && r.body.submissions[0].authorEmail === 'ada@x.com' && !('markdown' in r.body.submissions[0]), r);
const [a, b] = await Promise.all([
  call('POST', `${S}/${draft.id}/approve`, admin, {}),
  call('POST', `${S}/${draft.id}/approve`, admin2, {}),
]);
check('concurrent approvals: one 200, one 409', [a.status, b.status].sort().join() === '200,409', [a, b]);
check('exactly one post', (await db.collection('posts').countDocuments()) === 1);
const doc = await db.collection('posts').findOne({ _id: 'my-first-post' });
check('post fields', doc?.author === 'Name ada' && doc.draft === false && String(doc.submissionId) === draft.id && !JSON.stringify(doc).includes('ada@x.com'), doc);
r = await call('POST', `${S}/${draft.id}/approve`, admin, {});
check('approve again -> 409', r.status === 409, r);
r = await call('GET', '/posts/my-first-post');
check('public post', r.status === 200 && r.body.post.html.includes('Better'), r);
for (const [m, p] of [['PATCH', ''], ['DELETE', ''], ['POST', '/withdraw']]) {
  r = await call(m, `${S}/mine/${draft.id}${p}`, ada, m === 'PATCH' ? { title: 'z' } : undefined);
  check(`approved ${m}${p} -> 409`, r.status === 409, r);
}

// slugs
const same = await create(ada, post('My First Post', { submit: true }));
check('submit on create', same.status === 'pending', same);
r = await call('POST', `${S}/${same.id}/approve`, admin, { slug: 'my-first-post' });
check('explicit taken slug -> 409', r.status === 409, r);
r = await call('GET', `${S}/${same.id}`, admin);
check('failed approval rolled back', r.body.submission.status === 'pending', r);
r = await call('POST', `${S}/${same.id}/approve`, admin, { publish: false, date: '2026-01-02' });
check('derived -2 slug, draft post', r.body.post?.slug === 'my-first-post-2' && r.body.post.draft === true && r.body.post.date === '2026-01-02', r);
r = await call('GET', '/posts/my-first-post-2');
check('draft hidden from public', r.status === 404, r);
r = await call('GET', '/posts/my-first-post-2', admin);
check('draft visible to admin', r.status === 200, r);
const reserved = await create(ada, post('Submissions', { submit: true }));
r = await call('POST', `${S}/${reserved.id}/approve`, admin, {});
check('reserved title gets -2', r.body.post?.slug === 'submissions-2', r);
r = await call('POST', '/posts', 'machine-token', { slug: 'submissions', title: 't', category: 'c', markdown: 'm' });
check('reserved slug rejected', r.status === 400, r);

// admin's own post
const mine = await create(admin, post('Admin Post', { submit: true }));
for (const [m, p, body] of [['POST', '/approve', {}], ['POST', '/request-changes', { reviewNote: 'n' }], ['POST', '/reject', {}], ['DELETE', '', undefined]]) {
  r = await call(m, `${S}/${mine.id}${p}`, admin, body);
  check(`own ${m}${p} -> 403`, r.status === 403, r);
}
r = await call('GET', `${S}/${mine.id}`, admin);
check('own readable in review', r.status === 200, r);
r = await call('POST', `${S}/${mine.id}/approve`, admin2, {});
check('another admin approves', r.status === 200 && r.body.post.author === 'Name admin', r);
const script = await create(bob, post('Seeded', { submit: true }));
r = await call('POST', `${S}/${script.id}/approve`, 'machine-token', {});
check('machine token approves', r.status === 200, r);

// reject, delete
const bad = await create(bob, post('Spam', { submit: true }));
r = await call('POST', `${S}/${bad.id}/reject`, admin, {});
check('reject', r.body.rejected === true, r);
const rows = db.collection('post_submissions');
check('rejected has rejectedAt', (await rows.findOne({ title: 'Spam' }))?.rejectedAt instanceof Date);
check('approved has none', !(await rows.findOne({ title: 'Seeded' }))?.rejectedAt);
r = await call('POST', `${S}/${bad.id}/reject`, admin, {});
check('reject twice -> 409', r.status === 409, r);
r = await call('DELETE', `${S}/mine/${bad.id}`, bob);
check('author cannot delete rejected', r.status === 409, r);
r = await call('DELETE', `${S}/${bad.id}`, admin);
check('admin delete', r.body.deleted === true, r);
const temp = await create(bob, post('Temp', { submit: true }));
r = await call('DELETE', `${S}/mine/${temp.id}`, bob);
check('author deletes pending', r.body.deleted === true, r);

// sanitising
const xss = await create(bob, post('XSS', {
  submit: true,
  markdown: '<script>alert(1)</script>\n\n<img src=x onerror="alert(2)">\n\n[a](javascript:alert(3))\n\n[b](https://example.com)',
}));
r = await call('GET', `${S}/${xss.id}`, admin);
const clean = (html) => !/<script|onerror|javascript:/i.test(html) && html.includes('rel="nofollow ugc noopener"');
check('review html sanitised', clean(r.body.submission.html), r.body.submission.html);
r = await call('POST', `${S}/${xss.id}/approve`, admin, {});
r = await call('GET', `/posts/${r.body.post.slug}`);
check('published html sanitised', clean(r.body.post.html), r.body.post.html);

// limits (fresh accounts)
const cap = token('cap@x.com');
const statuses = [];
for (let i = 0; i < 11; i += 1) statuses.push((await call('POST', S, cap, post(`Cap ${i}`))).status);
check('6th open -> 409', statuses.slice(0, 6).join() === '201,201,201,201,201,409', statuses);
check('11th create in an hour -> 429', statuses[10] === 429 && statuses[9] === 409, statuses);

} finally {
  server.close();
  await db.dropDatabase();
  await client.close();
  await closeDb();
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
