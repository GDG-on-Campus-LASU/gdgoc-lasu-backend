/**
 * /posts/submissions — the contributor routes and the review queue behind them.
 *
 * MOUNTING ORDER MATTERS. This router must be registered before the /posts
 * router in src/app.ts, or `/posts/:slug` swallows /posts/submissions. Within
 * it, `/mine` must stay above `/:id`.
 *
 * Nothing here logs request bodies or emails.
 */
import { Router, type ErrorRequestHandler } from 'express';
import { ZodError } from 'zod';
import { asyncHandler } from '../../middleware/asyncHandler.js';
import { requireAdmin, requireUser, reviewer, userIdentity } from '../../middleware/auth.js';
import { rateLimit } from '../../middleware/rateLimit.js';
import { HttpError } from '../../lib/errors.js';
import { pathParam } from '../../lib/params.js';
import { revalidateSite } from '../../lib/revalidate.js';
import {
  approvalInput,
  approveSubmission,
  changesInput,
  createSubmission,
  deleteOwnSubmission,
  deleteSubmission,
  getOwnSubmission,
  getOwnSubmissions,
  getSubmission,
  getSubmissions,
  rejectionInput,
  rejectSubmission,
  requestChanges,
  statusQuery,
  submissionInput,
  submissionPatch,
  submitOwnSubmission,
  updateOwnSubmission,
  withdrawOwnSubmission,
} from './submissions.repo.js';

const HOUR = 60 * 60 * 1000;

export const postSubmissionsRouter = Router();

// Keyed by account, not IP: a campus network shares one IP. requireUser must
// run first so req.user exists.
const createLimit = rateLimit({ windowMs: HOUR, max: 10, key: (req) => userIdentity(req).email });
const editLimit = rateLimit({ windowMs: HOUR, max: 60, key: (req) => userIdentity(req).email });

// ── contributor ───────────────────────────────────────────────────────────

postSubmissionsRouter.post(
  '/',
  requireUser,
  createLimit,
  asyncHandler(async (req, res) => {
    const input = submissionInput.parse(req.body ?? {});
    res.status(201).json({ submission: await createSubmission(input, userIdentity(req)) });
  }),
);

postSubmissionsRouter.get(
  '/mine',
  requireUser,
  asyncHandler(async (req, res) => {
    res.json({ submissions: await getOwnSubmissions(userIdentity(req).email) });
  }),
);

postSubmissionsRouter.get(
  '/mine/:id',
  requireUser,
  asyncHandler(async (req, res) => {
    res.json({ submission: await getOwnSubmission(pathParam(req, 'id'), userIdentity(req).email) });
  }),
);

postSubmissionsRouter.patch(
  '/mine/:id',
  requireUser,
  editLimit,
  asyncHandler(async (req, res) => {
    const patch = submissionPatch.parse(req.body ?? {});
    res.json({ submission: await updateOwnSubmission(pathParam(req, 'id'), userIdentity(req).email, patch) });
  }),
);

postSubmissionsRouter.delete(
  '/mine/:id',
  requireUser,
  asyncHandler(async (req, res) => {
    await deleteOwnSubmission(pathParam(req, 'id'), userIdentity(req).email);
    res.json({ deleted: true });
  }),
);

postSubmissionsRouter.post(
  '/mine/:id/submit',
  requireUser,
  asyncHandler(async (req, res) => {
    res.json({ submission: await submitOwnSubmission(pathParam(req, 'id'), userIdentity(req).email) });
  }),
);

postSubmissionsRouter.post(
  '/mine/:id/withdraw',
  requireUser,
  asyncHandler(async (req, res) => {
    res.json({ submission: await withdrawOwnSubmission(pathParam(req, 'id'), userIdentity(req).email) });
  }),
);

// ── review, admin only ────────────────────────────────────────────────────

postSubmissionsRouter.get(
  '/',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const status = statusQuery.parse(req.query.status) ?? 'pending';
    res.json({ submissions: await getSubmissions(status) });
  }),
);

postSubmissionsRouter.get(
  '/:id',
  requireAdmin,
  asyncHandler(async (req, res) => {
    res.json({ submission: await getSubmission(pathParam(req, 'id')) });
  }),
);

postSubmissionsRouter.post(
  '/:id/approve',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const overrides = approvalInput.parse(req.body ?? {});
    const post = await approveSubmission(pathParam(req, 'id'), overrides, reviewer(req));
    await revalidateSite(['/blog', `/blog/${post.slug}`]);
    res.json({ post });
  }),
);

postSubmissionsRouter.post(
  '/:id/request-changes',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { reviewNote } = changesInput.parse(req.body ?? {});
    res.json({ submission: await requestChanges(pathParam(req, 'id'), reviewNote, reviewer(req)) });
  }),
);

postSubmissionsRouter.post(
  '/:id/reject',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { reviewNote } = rejectionInput.parse(req.body ?? {});
    await rejectSubmission(pathParam(req, 'id'), reviewNote ?? '', reviewer(req));
    res.json({ rejected: true });
  }),
);

postSubmissionsRouter.delete(
  '/:id',
  requireAdmin,
  asyncHandler(async (req, res) => {
    await deleteSubmission(pathParam(req, 'id'), reviewer(req));
    res.json({ deleted: true });
  }),
);

/**
 * These documents hold emails, and a driver error can quote the whole document,
 * so unexpected errors are reduced to name and code before anything logs them.
 */
const redact: ErrorRequestHandler = (error, _req, _res, next) => {
  if (error instanceof HttpError || error instanceof ZodError) {
    next(error);
    return;
  }
  console.error('[posts/submissions]', error?.name, error?.code ?? '');
  next(new HttpError(500, 'Something went wrong.'));
};
postSubmissionsRouter.use(redact);
