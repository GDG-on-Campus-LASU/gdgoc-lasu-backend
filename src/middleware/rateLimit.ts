/**
 * A small fixed-window limiter, mostly to stop a loose script hammering the
 * public reads.
 *
 * Understand the limit before relying on it: the counters live in this
 * process's memory. On Vercel each serverless instance keeps its own, so the
 * effective ceiling is this number times however many instances are warm, and
 * it resets whenever an instance is recycled. It is a speed bump, not a
 * security control. For a real one, put a WAF or an external store (Upstash,
 * Redis) in front.
 */
import type { Request, RequestHandler } from 'express';
import { HttpError } from '../lib/errors.js';

interface Bucket {
  count: number;
  resetAt: number;
}

export function rateLimit(options: {
  windowMs: number;
  max: number;
  /** What to count by. Defaults to the caller's IP. */
  key?: (req: Request) => string;
}): RequestHandler {
  const buckets = new Map<string, Bucket>();

  return (req, res, next) => {
    const now = Date.now();

    // Bound the map so a flood of distinct IPs cannot grow it without limit.
    if (buckets.size > 10_000) {
      for (const [key, bucket] of buckets) {
        if (bucket.resetAt <= now) buckets.delete(key);
      }
    }

    const key = options.key ? options.key(req) : (req.ip ?? 'unknown');
    const bucket = buckets.get(key);

    if (!bucket || bucket.resetAt <= now) {
      buckets.set(key, { count: 1, resetAt: now + options.windowMs });
      next();
      return;
    }

    bucket.count += 1;

    if (bucket.count > options.max) {
      const retryAfter = Math.ceil((bucket.resetAt - now) / 1000);
      res.set('Retry-After', String(retryAfter));
      next(new HttpError(429, 'Too many requests. Try again shortly.'));
      return;
    }

    next();
  };
}
