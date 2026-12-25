import { timingSafeEqual } from 'node:crypto';
import type { Request, RequestHandler } from 'express';
import { OAuth2Client } from 'google-auth-library';
import { HttpError } from '../lib/errors.js';
import { adminEmails, googleClientId } from '../env.js';

const MIN_TOKEN_LENGTH = 24;

export const MACHINE_LABEL = 'api-token';

export type AdminIdentity =
  | { kind: 'person'; email: string; name: string }
  | { kind: 'machine' };

/** Any verified Google account. `name` becomes the byline on their posts. */
export type UserIdentity = { email: string; name: string };

declare global {
  namespace Express {
    interface Request {
      admin?: AdminIdentity;
      /** Set by requireUser. */
      user?: UserIdentity;
    }
  }
}

const google = new OAuth2Client();

function configuredToken(): string | null {
  const expected = process.env.ADMIN_API_TOKEN;
  return expected && expected.length >= MIN_TOKEN_LENGTH ? expected : null;
}

function tokensMatch(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');

  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function looksLikeJwt(credential: string): boolean {
  return /^[\w-]+\.[\w-]+\.[\w-]+$/.test(credential);
}

async function verifyGoogleIdentity(
  credential: string,
  clientId: string,
): Promise<{ email: string; name: string }> {
  let payload;
  try {
    const ticket = await google.verifyIdToken({ idToken: credential, audience: clientId });
    payload = ticket.getPayload();
  } catch {
    throw new HttpError(401, 'Google sign-in is invalid or has expired. Sign in again.');
  }

  if (!payload?.email) {
    throw new HttpError(403, 'That Google account exposes no email address.');
  }

  if (payload.email_verified === false) {
    throw new HttpError(403, 'That Google account has no verified email address.');
  }

  return { email: payload.email.toLowerCase(), name: payload.name?.trim() ?? '' };
}

/** Admin only: the identity must also be on the allowlist. */
async function verifyGoogle(credential: string): Promise<AdminIdentity> {
  const clientId = googleClientId();
  const allowed = adminEmails();

  if (!clientId || allowed.length === 0) {
    throw new HttpError(401, 'Invalid token.');
  }

  const { email, name } = await verifyGoogleIdentity(credential, clientId);

  if (!allowed.includes(email)) {
    throw new HttpError(403, `${email} is not on the admin list.`);
  }

  return { kind: 'person', email, name: name || email };
}

function bearer(req: Pick<Request, 'get'>): string | null {
  const [scheme, credential] = (req.get('authorization') ?? '').split(' ');
  if (scheme?.toLowerCase() !== 'bearer' || !credential) return null;
  return credential;
}

async function authenticate(req: Request): Promise<AdminIdentity> {
  const expected = configuredToken();
  const googleReady = googleClientId() !== null && adminEmails().length > 0;

  if (!expected && !googleReady) {
    throw new HttpError(
      503,
      'Writes are disabled: configure GOOGLE_CLIENT_ID with ADMIN_EMAILS, or ADMIN_API_TOKEN (at least 24 characters).',
    );
  }

  const credential = bearer(req);
  if (!credential) {
    throw new HttpError(401, 'Send an Authorization: Bearer <token> header.');
  }

  if (expected && tokensMatch(credential, expected)) return { kind: 'machine' };
  if (googleReady && looksLikeJwt(credential)) return verifyGoogle(credential);

  throw new HttpError(401, 'Invalid token.');
}

export const requireAdmin: RequestHandler = (req, _res, next) => {
  authenticate(req)
    .then((admin) => {
      req.admin = admin;
      next();
    })
    .catch(next);
};

async function authenticateUser(req: Request): Promise<UserIdentity> {
  const clientId = googleClientId();
  if (!clientId) throw new HttpError(503, 'Writing posts is disabled: GOOGLE_CLIENT_ID is not set.');

  const credential = bearer(req);
  if (!credential) throw new HttpError(401, 'Send an Authorization: Bearer <token> header.');
  if (!looksLikeJwt(credential)) throw new HttpError(401, 'Invalid token.');

  const { email, name } = await verifyGoogleIdentity(credential, clientId);
  return { email, name: (name || email.split('@')[0]!).slice(0, 160) };
}

export const requireUser: RequestHandler = (req, _res, next) => {
  authenticateUser(req)
    .then((user) => {
      req.user = user;
      next();
    })
    .catch(next);
};

export function userIdentity(req: Request): UserIdentity {
  if (!req.user) throw new HttpError(401, 'Sign in required.');
  return req.user;
}

export async function adminIdentity(req: Request): Promise<AdminIdentity | null> {
  try {
    return await authenticate(req);
  } catch {
    return null;
  }
}

export async function isAdmin(req: Request): Promise<boolean> {
  return (await adminIdentity(req)) !== null;
}

export function reviewer(req: Request): string {
  return req.admin?.kind === 'person' ? req.admin.email : MACHINE_LABEL;
}
