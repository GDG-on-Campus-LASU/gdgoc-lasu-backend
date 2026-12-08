/**
 * Environment loading.
 *
 * On Vercel the variables are injected into the process, so nothing is read
 * from disk. Locally we parse .env ourselves rather than depend on dotenv —
 * it is a dozen lines and keeps the dependency list honest.
 *
 * Values already present in process.env always win, so `DATABASE_URL=... npm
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
