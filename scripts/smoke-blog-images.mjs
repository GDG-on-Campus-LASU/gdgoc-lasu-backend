/**
 * Check of contributor picture uploads.
 *
 *   npm run smoke:blog-images
 *
 * Needs no database, and never contacts Cloudinary or Google: storage is
 * replaced with a recorder and tokens are signed with a test key, so everything
 * else is the real route. Pass --serve <port> to keep it running for the site,
 * which prints a sign-in token to use.
 */
import { generateKeyPairSync, createSign } from 'node:crypto';
import process from 'node:process';
import { v2 as cloudinary } from 'cloudinary';
import { OAuth2Client } from 'google-auth-library';

const port = process.argv[2] === '--serve' ? Number(process.argv[3]) : 0;
Object.assign(process.env, {
  GOOGLE_CLIENT_ID: 'test-client',
  ADMIN_EMAILS: 'admin@x.com',
  CLOUDINARY_URL: 'cloudinary://key:secret@test-cloud',
  ...(port ? { CORS_ORIGINS: `http://localhost:${process.argv[4]}` } : {}),
});

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = publicKey.export({ type: 'spki', format: 'pem' });
OAuth2Client.prototype.getFederatedSignonCertsAsync = async () => ({ certs: { test: pem }, format: 'PEM' });
const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
function token(email, claims = {}) {
  const now = Math.floor(Date.now() / 1000);
  const body = `${b64({ alg: 'RS256', kid: 'test' })}.${b64({
    iss: 'https://accounts.google.com', aud: 'test-client', sub: email, email,
    email_verified: true, name: 'Ada', iat: now, exp: now + 3600, ...claims,
  })}`;
  return `${body}.${createSign('RSA-SHA256').update(body).sign(privateKey, 'base64url')}`;
}

const stored = [];
cloudinary.uploader.upload_stream = (options, done) => ({
  end(buffer) {
    stored.push({ ...options, buffer });
    done(undefined, { secure_url: `https://res.cloudinary.com/test-cloud/image/upload/v1/${options.folder}/${options.public_id}.${options.format}` });
  },
});

const { createApp } = await import(new URL('../dist/src/app.js', import.meta.url));
const server = createApp().listen(port);
await new Promise((resolve) => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64)]);
async function send(path, credential, bytes, fields = {}) {
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) form.set(name, value);
  if (bytes) form.set('file', new Blob([bytes], { type: 'image/png' }), 'My photo.png');
  const res = await fetch(base + path, { method: 'POST', headers: credential ? { Authorization: `Bearer ${credential}` } : {}, body: form });
  return { status: res.status, body: await res.json() };
}

let failed = 0;
function check(label, ok, extra) {
  if (!ok) failed += 1;
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${label}${ok ? '' : ` — ${JSON.stringify(extra)}`}`);
}

const ada = token('ada@x.com');
let r = await send('/uploads/blog', null, png);
check('signed out -> 401', r.status === 401, r);
r = await send('/uploads/blog', token('ada@x.com', { aud: 'someone-else' }), png);
check('sign-in for another site -> 401', r.status === 401, r);
r = await send('/uploads', ada, png);
check('writers still cannot use the admin upload', r.status === 403, r);
r = await send('/uploads/blog', ada, png, { prefix: 'team' });
check('writer upload lands in blog, whatever folder is asked for', r.status === 201 && r.body.url.includes('/blog/my-photo-') && stored.at(-1).folder === 'blog', r);
check('the picture arrives whole', stored.at(-1).buffer.equals(png));
r = await send('/uploads/blog', ada, Buffer.from('<svg onload="alert(1)"/>'));
check('not a picture -> 400', r.status === 400, r);
r = await send('/uploads/blog', ada, null);
check('no file -> 400', r.status === 400, r);
r = await send('/uploads/blog', ada, Buffer.concat([png, Buffer.alloc(6 * 1024 * 1024)]));
check('too large -> 400', r.status === 400, r);
const busy = token('busy@x.com');
for (let i = 0; i < 30; i += 1) r = await send('/uploads/blog', busy, png);
check('30 an hour are fine', r.status === 201, r);
r = await send('/uploads/blog', busy, png);
check('the 31st -> 429', r.status === 429, r);
r = await send('/uploads/blog', ada, png);
check('one account never blocks another', r.status === 201, r);

console.log(failed ? `\n${failed} failed` : '\nAll passed');
if (port && !failed) console.log(`TOKEN ${ada}`);
else {
  server.close();
  process.exit(failed ? 1 : 0);
}
