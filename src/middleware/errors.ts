/**
 * One place that decides what an exception becomes.
 *
 * Error policy: the caller gets a stable `{ error, details? }` body and
 * nothing about our internals. Unexpected exceptions are logged server-side
 * and answered with a bare 500 — driver errors carry collection names, index
 * definitions and sometimes the offending document, none of which belongs in
 * a public response.
 */
import type { ErrorRequestHandler, RequestHandler } from 'express';
import { ZodError } from 'zod';
import { HttpError } from '../lib/errors.js';
import { MissingDatabaseUriError, isDuplicateKey, isMalformedId } from '../db.js';

export interface ErrorBody {
  error: string;
  details?: { path: string; message: string }[];
}

function zodDetails(error: ZodError): { path: string; message: string }[] {
  return error.issues.map((issue) => ({
    path: issue.path.length ? issue.path.join('.') : '(root)',
    message: issue.message,
  }));
}

export const notFoundHandler: RequestHandler = (req, res) => {
  res.status(404).json({ error: `No route for ${req.method} ${req.path}.` } satisfies ErrorBody);
};

export const errorHandler: ErrorRequestHandler = (error, _req, res, _next) => {
  if (error instanceof ZodError) {
    res.status(400).json({ error: 'Validation failed.', details: zodDetails(error) });
    return;
  }

  if (error instanceof HttpError) {
    const body: ErrorBody = { error: error.message };
    if (error.details) body.details = error.details;
    res.status(error.status).json(body);
    return;
  }

  if (error instanceof MissingDatabaseUriError) {
    console.error('[api] MONGODB_URI is not configured');
    res.status(503).json({ error: 'The database is not configured on this deployment.' });
    return;
  }

  if (isDuplicateKey(error)) {
    res.status(409).json({ error: 'That record already exists.' });
    return;
  }

  // A malformed document id in a path means the record cannot exist, which is
  // a 404 to the caller rather than a database error.
  if (isMalformedId(error)) {
    res.status(404).json({ error: 'Not found.' });
    return;
  }

  // multer's own size guard, in case a request slips past the route check.
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: string }).code;
    if (code === 'LIMIT_FILE_SIZE') {
      res.status(400).json({ error: 'File is larger than the upload limit.' });
      return;
    }
    if (code === 'LIMIT_UNEXPECTED_FILE') {
      res.status(400).json({ error: 'Send the image as a single "file" field.' });
      return;
    }
  }

  if (error instanceof SyntaxError && 'body' in error) {
    res.status(400).json({ error: 'Request body is not valid JSON.' });
    return;
  }

  console.error('[api] unhandled error', error);
  res.status(500).json({ error: 'Something went wrong.' });
};
