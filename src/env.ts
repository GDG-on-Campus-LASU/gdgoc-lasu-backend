/**
 * Environment loading.
 *
 * On Vercel the variables are injected into the process, so nothing is read
 * from disk. Locally we parse .env ourselves rather than depend on dotenv —
 * it is a dozen lines and keeps the dependency list honest.
 *
 * Values already present in process.env always win, so `MONGODB_URI=... npm
 * run dev` overrides the file without editing it.
 */
import fs from 'node:fs';
import path from 'node:path';

let loaded = false;

export function loadEnv(cwd = process.cwd()): void {
  if (loaded) return;
  loaded = true;

  for (const file of ['.env.local', '.env']) {
    const full = path.join(cwd, file);
    if (!fs.existsSync(full)) continue;

    for (const line of fs.readFileSync(full, 'utf8').split('\n')) {
      const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (!match) continue;

      const [, key, rawValue] = match;
      if (!key || process.env[key] !== undefined) continue;
      process.env[key] = (rawValue ?? '').replace(/^["']|["']$/g, '');
    }
  }
}

/** Comma-separated browser origins allowed to call this API. */
export function corsOrigins(): string[] {
  return (process.env.CORS_ORIGINS ?? '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
}

export function port(): number {
  const parsed = Number(process.env.PORT);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 4000;
}

export function isProduction(): boolean {
  return process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL);
}

/**
 * The Google OAuth client id the admin dashboard signs in with.
 *
 * Also the audience an ID token must be issued for. Verifying the signature
 * alone is not enough: a token minted for any other Google app on the internet
 * carries a valid Google signature, and would pass. Only the `aud` check makes
 * it ours.
 */
export function googleClientId(): string | null {
  const value = (process.env.GOOGLE_CLIENT_ID ?? '').trim();
  return value.length > 0 ? value : null;
}

/**
 * Who may sign in, lowercased.
 *
 * An explicit list rather than a domain rule, because the committee is on
 * gmail.com addresses — there is no Workspace domain to check the `hd` claim
 * against. Anyone not named here is refused, Google account or not.
 */
export function adminEmails(): string[] {
  return (process.env.ADMIN_EMAILS ?? '')
    .split(',')
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean);
}
