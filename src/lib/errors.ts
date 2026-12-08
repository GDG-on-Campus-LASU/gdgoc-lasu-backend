/**
 * The error vocabulary. Every one carries the HTTP status it should become, so
 * the error middleware stays a lookup rather than a pile of instanceof checks
 * that has to be kept in step with the routes.
 */
export class HttpError extends Error {
  readonly status: number;
  readonly details?: { path: string; message: string }[];

  constructor(status: number, message: string, details?: { path: string; message: string }[]) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    if (details) this.details = details;
  }
}

export class NotFoundError extends HttpError {
  constructor(message = 'Not found.') {
    super(404, message);
    this.name = 'NotFoundError';
  }
}

export class ConflictError extends HttpError {
  constructor(message: string) {
    super(409, message);
    this.name = 'ConflictError';
  }
}

export class UploadRejectedError extends HttpError {
  constructor(message: string) {
    super(400, message);
    this.name = 'UploadRejectedError';
  }
}

/**
 * The image store itself is misconfigured or unreachable — not the caller's
 * fault, so 503 rather than 400. The usual cause is missing or wrong
 * Cloudinary credentials on the deployment.
 */
export class UploadStoreError extends HttpError {
  constructor(message: string) {
    super(503, message);
    this.name = 'UploadStoreError';
  }
}
