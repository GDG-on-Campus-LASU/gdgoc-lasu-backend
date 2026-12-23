/**
 * Admin auth. Two credentials, one gate.
 *
 * - **A lead signs in with Google.** The dashboard sends the ID token Google
 *   issued it, and this verifies it and checks the email against ADMIN_EMAILS.
 *   Humans get this one: no shared secret in a browser, and the request knows
 *   who made it, so a review can be attributed.
 * - **A script sends ADMIN_API_TOKEN.** Seeding, the smoke suite, curl —
 *   anything with no browser to sign in from.
 *
 * Why the allowlist is enforced *here* and not only in the dashboard: this API
 * is on the public internet. A dashboard that checks who signed in is being
 * polite to the user; it stops nobody who calls the API directly. The check
 * that matters is the one in front of the data.
 *
 * It fails closed. With neither credential configured, every write is refused
 * with 503 rather than silently accepting anything.
 */
import { timingSafeEqual } from 'node:crypto';
import type { Request, RequestHandler } from 'express';
import { OAuth2Client } from 'google-auth-library';
import { HttpError } from '../lib/errors.js';
import { adminEmails, googleClientId } from '../env.js';

const MIN_TOKEN_LENGTH = 24;

/** What `reviewedBy` records when the caller was a script, not a person. */
export const MACHINE_LABEL = 'api-token';

export type AdminIdentity =
  | { kind: 'person'; email: string; name: string }
  | { kind: 'machine' };

/** Any verified Google account. `name` becomes the byline on their posts. */
export type UserIdentity = { email: string; name: string };

declare global {
  namespace Express {
    interface Request {
      /** Set by requireAdmin. Absent on every route that does not use it. */
      admin?: AdminIdentity;
      /** Set by requireUser. */
      user?: UserIdentity;
    }
  }
}

/**
 * One client for the process, so Google's signing certificates are fetched
 * once per warm instance rather than once per request. A cold start pays a
 * single round trip.
 */
const google = new OAuth2Client();

// ── the shared token ────────────────────────────────────────────────────────

function configuredToken(): string | null {
  const expected = process.env.ADMIN_API_TOKEN;
  return expected && expected.length >= MIN_TOKEN_LENGTH ? expected : null;
}

function tokensMatch(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');

  // timingSafeEqual throws on a length mismatch, and that throw would itself
  // leak the expected length, so compare lengths first and in constant time
  // only when they agree.
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

// ── Google ID tokens ────────────────────────────────────────────────────────

/** Three base64url segments. Cheap enough to decide which path to try. */
function looksLikeJwt(credential: string): boolean {
  return /^[\w-]+\.[\w-]+\.[\w-]+$/.test(credential);
}

/**
 * Verifies a Google ID token. Shared by contributors and admins, so the
 * audience, expiry and email_verified checks cannot drift apart.
 *
 * `audience` is the load-bearing argument. Without it any ID token Google ever
 * issued — to any app, for any user — would verify, because the signature is
 * genuinely Google's. The audience is what makes it a token for *us*.
 */
async function verifyGoogleIdentity(
  credential: string,
  clientId: string,
): Promise<{ email: string; name: string }> {
  let payload;
  try {
    const ticket = await google.verifyIdToken({ idToken: credential, audience: clientId });
    payload = ticket.getPayload();
  } catch {
    // Expired, wrong audience, bad signature — all the same to the caller, who
    // should do the same thing in every case.
    throw new HttpError(401, 'Google sign-in is invalid or has expired. Sign in again.');
  }

  if (!payload?.email) {
    throw new HttpError(403, 'That Google account exposes no email address.');
  }

  // An unverified address proves nothing: it is a string the account holder
  // typed, so matching it against the allowlist would match on a claim.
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

  /**
   * 403 rather than 401, and it says so plainly. They are who they say they
   * are; they are simply not on the list. Telling them which account was
   * refused is the difference between "ask a lead to add this address" and a
   * dashboard that just fails.
   */
  if (!allowed.includes(email)) {
    throw new HttpError(403, `${email} is not on the admin list.`);
  }

  return { kind: 'person', email, name: name || email };
}

// ── the gate ────────────────────────────────────────────────────────────────

function bearer(req: Pick<Request, 'get'>): string | null {
  const [scheme, credential] = (req.get('authorization') ?? '').split(' ');
  if (scheme?.toLowerCase() !== 'bearer' || !credential) return null;
  return credential;
}

/**
 * Resolves the caller, or throws the HttpError the response should carry.
 *
 * The shared token is tried first: it is a string compare, so a script costs
 * nothing, and a Google token cannot match it by accident.
 */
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

/**
 * Any verified Google account, admin or not. Never ADMIN_API_TOKEN: a script
 * has no author identity, so ownership checks would be meaningless.
 */
async function authenticateUser(req: Request): Promise<UserIdentity> {
  const clientId = googleClientId();
  // Fails closed.
  if (!clientId) throw new HttpError(503, 'Writing posts is disabled: GOOGLE_CLIENT_ID is not set.');

  const credential = bearer(req);
  if (!credential) throw new HttpError(401, 'Send an Authorization: Bearer <token> header.');
  if (!looksLikeJwt(credential)) throw new HttpError(401, 'Invalid token.');

  const { email, name } = await verifyGoogleIdentity(credential, clientId);
  // The name is published as the byline, so the fallback must not be the whole
  // email address. 160 is what the database accepts.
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

/** The signed-in contributor. Only for routes behind requireUser. */
export function userIdentity(req: Request): UserIdentity {
  if (!req.user) throw new HttpError(401, 'Sign in required.');
  return req.user;
}

/**
 * The caller's identity, or null if they are not an admin.
 *
 * For routes that serve both the public and a lead from one handler, where a
 * missing credential is not an error. Async because verifying a Google token
 * is: it checks a signature against keys that may need fetching.
 */
export async function adminIdentity(req: Request): Promise<AdminIdentity | null> {
  try {
    return await authenticate(req);
  } catch {
    return null;
  }
}

/** True when the caller is an admin, by either credential. */
export async function isAdmin(req: Request): Promise<boolean> {
  return (await adminIdentity(req)) !== null;
}

/**
 * Who to record against a review.
 *
 * An email for a person, a fixed label for a script. Only ever stored on a
 * submission, which is admin-only to read — a lead's address is no more
 * publishable than a submitter's.
 */
export function reviewer(req: Request): string {
  return req.admin?.kind === 'person' ? req.admin.email : MACHINE_LABEL;
}
