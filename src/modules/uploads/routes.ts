/**
 * /uploads — put an image in the Blob store and get a URL back.
 *
 * Upload and record are two steps on purpose: upload first, then send the
 * returned URL when creating or patching the record. A failed upload then
 * leaves no half-written row, and a failed write leaves only an unreferenced
 * blob, which is cheap and harmless.
 */
import { Router } from 'express';
import multer from 'multer';
import { asyncHandler } from '../../middleware/asyncHandler.js';
import { requireAdmin } from '../../middleware/auth.js';
import { UploadRejectedError } from '../../lib/errors.js';
import { ALLOWED_IMAGE_TYPES, MAX_UPLOAD_BYTES, storeImage } from '../../lib/uploads.js';

/**
 * Folders a caller may write to. Anything else, including a path with "..", is
 * refused.
 *
 * `submissions` holds photos from the public submission form until a lead
 * approves them, at which point the image is moved to `team`.
 */
const ALLOWED_PREFIXES = ['team', 'events', 'blog', 'submissions'] as const;

/**
 * Memory storage, not disk: serverless filesystems are ephemeral, the 6 MB cap
 * makes buffering safe, and the bytes have to be in hand anyway to sniff the
 * file's real type before it is stored.
 */
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 },
});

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
