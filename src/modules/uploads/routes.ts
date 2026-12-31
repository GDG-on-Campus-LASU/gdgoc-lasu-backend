import { Router } from 'express';
import multer from 'multer';
import { asyncHandler } from '../../middleware/asyncHandler.js';
import { requireAdmin, requireUser, userIdentity } from '../../middleware/auth.js';
import { rateLimit } from '../../middleware/rateLimit.js';
import { UploadRejectedError } from '../../lib/errors.js';
import { ALLOWED_IMAGE_TYPES, MAX_UPLOAD_BYTES, storeImage } from '../../lib/uploads.js';

const ALLOWED_PREFIXES = ['team', 'events', 'blog', 'submissions'] as const;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 },
});

const HOUR = 60 * 60 * 1000;
// Keyed by account, not IP: a campus network shares one IP. requireUser must run first.
const writerLimit = rateLimit({ windowMs: HOUR, max: 30, key: (req) => userIdentity(req).email });

export const uploadsRouter = Router();

uploadsRouter.get('/', (_req, res) => {
  res.json({
    maxBytes: MAX_UPLOAD_BYTES,
    allowedTypes: ALLOWED_IMAGE_TYPES,
    allowedPrefixes: ALLOWED_PREFIXES,
  });
});

uploadsRouter.post(
  '/',
  requireAdmin,
  upload.single('file'),
  asyncHandler(async (req, res) => {
    if (!req.file) {
      throw new UploadRejectedError('Attach the image as a multipart "file" field.');
    }

    const requested = typeof req.body?.prefix === 'string' ? req.body.prefix : 'team';
    if (!ALLOWED_PREFIXES.includes(requested as (typeof ALLOWED_PREFIXES)[number])) {
      throw new UploadRejectedError(`"prefix" must be one of: ${ALLOWED_PREFIXES.join(', ')}.`);
    }

    const stored = await storeImage(req.file.buffer, req.file.originalname, requested);
    res.status(201).json(stored);
  }),
);

/** Pictures for a contributor's article. The folder is fixed, so writers can't put files among team or event photos. */
uploadsRouter.post(
  '/blog',
  requireUser,
  writerLimit,
  upload.single('file'),
  asyncHandler(async (req, res) => {
    if (!req.file) {
      throw new UploadRejectedError('Attach the image as a multipart "file" field.');
    }
    res.status(201).json(await storeImage(req.file.buffer, req.file.originalname, 'blog'));
  }),
);
