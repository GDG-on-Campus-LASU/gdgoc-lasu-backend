/**
 * Reads one path parameter as a string.
 *
 * Express types a param as `string | string[] | undefined`, because a route
 * pattern can repeat a name. Ours never do, but the type is honest and worth
 * handling: a segment that arrives missing or repeated cannot identify a
 * record, so it is a 404 rather than a cast.
 */
import type { Request } from 'express';
import { NotFoundError } from './errors.js';

export function pathParam(req: Request, name: string): string {
  const value = (req.params as Record<string, string | string[] | undefined>)[name];
  if (typeof value === 'string' && value.length > 0) return value;
  throw new NotFoundError('Not found.');
}
