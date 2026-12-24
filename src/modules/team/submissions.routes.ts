import { Router } from 'express';
import multer from 'multer';
import { asyncHandler } from '../../middleware/asyncHandler.js';
import { requireAdmin, reviewer } from '../../middleware/auth.js';
import { rateLimit } from '../../middleware/rateLimit.js';
import { NotFoundError } from '../../lib/errors.js';
import { pathParam } from '../../lib/params.js';
import { revalidateSite } from '../../lib/revalidate.js';
import { resolveTenure } from '../tenure/repo.js';
import { MAX_UPLOAD_BYTES, removeImage, storeImage } from '../../lib/uploads.js';
import {
  approvalInput,
  approveSubmission,
  compactFields,
  createSubmission,
  deleteSubmission,
  getSubmissionById,
  getSubmissions,
  hasPendingSubmission,
  rejectionInput,
  rejectSubmission,
  statusQuery,
  submissionInput,
  submissionTenureQuery,
} from './submissions.repo.js';

const SUBMISSION_PREFIX = 'submissions';

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 },
});

const submitLimit = rateLimit({ windowMs: 60 * 60 * 1000, max: 5 });

export const submissionsRouter = Router();

submissionsRouter.post(
  '/',
  submitLimit,
  upload.single('photo'),
  asyncHandler(async (req, res) => {
    const fields = compactFields((req.body ?? {}) as Record<string, unknown>);

    if (typeof fields.hp_website === 'string' && fields.hp_website.length > 0) {
      res.status(201).json({ submitted: true });
      return;
    }
    delete fields.hp_website;

    const input = submissionInput.parse(fields);

    if (await hasPendingSubmission(input.email)) {
      res.status(409).json({ error: 'You already have a submission awaiting review.' });
      return;
    }

    let imageUrl: string | null = null;
    if (req.file) {
      const stored = await storeImage(req.file.buffer, req.file.originalname, SUBMISSION_PREFIX);
      imageUrl = stored.url;
    }

    try {
      await createSubmission(input, {
        imageUrl,
        submitterIp: req.ip ?? null,
      });
    } catch (error) {
      if (imageUrl) await removeImage(imageUrl);
      throw error;
    }

    res.status(201).json({ submitted: true });
  }),
);

submissionsRouter.get(
  '/',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const status = statusQuery.parse(req.query.status ?? undefined) ?? 'pending';

    const tenure = await resolveTenure(submissionTenureQuery.parse(req.query.tenure ?? 'all'));

    res.json({ tenure, submissions: await getSubmissions(status, tenure) });
  }),
);

submissionsRouter.get(
  '/:id',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const submission = await getSubmissionById(pathParam(req, 'id'));
    if (!submission) throw new NotFoundError('No such submission.');
    res.json({ submission });
  }),
);

submissionsRouter.post(
  '/:id/approve',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const overrides = approvalInput.parse(req.body ?? {});
    const { member } = await approveSubmission(pathParam(req, 'id'), overrides, reviewer(req));

    await revalidateSite(['/team', '/']);
    res.json({ member });
  }),
);

submissionsRouter.post(
  '/:id/reject',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { reviewNote } = rejectionInput.parse(req.body ?? {});
    const rejected = await rejectSubmission(pathParam(req, 'id'), reviewNote ?? '', reviewer(req));
    if (!rejected) throw new NotFoundError('No such submission.');

    res.json({ rejected: true });
  }),
);

submissionsRouter.delete(
  '/:id',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const deleted = await deleteSubmission(pathParam(req, 'id'));
    if (!deleted) throw new NotFoundError('No such submission.');

    res.json({ deleted: true });
  }),
);
