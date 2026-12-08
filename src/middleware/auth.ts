/**
 * Bearer-token auth for every write.
 *
 * This is deliberately the simplest thing that is actually safe for a small
 * committee: one shared token in the environment. Be aware of what that means
 * — a shared token identifies nobody, so the logs cannot tell you who changed
 * a record, and rotating it cuts off everyone at once. If you later need
 * per-person accounts or an audit trail, this is the seam to replace.
 *
 * It fails closed. If ADMIN_API_TOKEN is unset or implausibly short, every
 * write is refused with 503 rather than silently accepting anything.
 */
import { timingSafeEqual } from 'node:crypto';
import type { RequestHandler } from 'express';
import { HttpError } from '../lib/errors.js';

const MIN_TOKEN_LENGTH = 24;

function tokensMatch(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');

  // timingSafeEqual throws on a length mismatch, and that throw would itself
  // leak the expected length, so compare lengths first and in constant time
  // only when they agree.
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export const requireAdmin: RequestHandler = (req, _res, next) => {
  const expected = process.env.ADMIN_API_TOKEN;

  if (!expected || expected.length < MIN_TOKEN_LENGTH) {
    next(
      new HttpError(
        503,
        'Writes are disabled: ADMIN_API_TOKEN is unset or too short. Set it to at least 24 characters.',
      ),
    );
    return;
  }

  const header = req.get('authorization') ?? '';
  const [scheme, token] = header.split(' ');

  if (scheme?.toLowerCase() !== 'bearer' || !token) {
    next(new HttpError(401, 'Send an Authorization: Bearer <token> header.'));
    return;
  }

  if (!tokensMatch(token, expected)) {
    next(new HttpError(401, 'Invalid token.'));
    return;
  }

  next();
};

/** True when the caller holds the admin token, for routes that serve both. */
export function isAdmin(req: { get(name: string): string | undefined }): boolean {
  const expected = process.env.ADMIN_API_TOKEN;
  if (!expected || expected.length < MIN_TOKEN_LENGTH) return false;

  const [scheme, token] = (req.get('authorization') ?? '').split(' ');
  if (scheme?.toLowerCase() !== 'bearer' || !token) return false;

  return tokensMatch(token, expected);
}
