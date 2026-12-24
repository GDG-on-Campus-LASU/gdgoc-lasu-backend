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

export class UploadStoreError extends HttpError {
  constructor(message: string) {
    super(503, message);
    this.name = 'UploadStoreError';
  }
}
