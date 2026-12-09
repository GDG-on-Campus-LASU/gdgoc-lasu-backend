/**
 * /team/submissions — the one public write in this service, plus the review
 * queue behind it.
 *
 * MOUNTING ORDER MATTERS. This router must be registered before the /team
 * router in src/app.ts. `/team/:id` accepts a slug, so if /team came first it
 * would match /team/submissions and go looking for a member with the slug
 * "submissions". Do not reorder them.
 */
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

/** Unreviewed photos are not team photos; approval moves them to `team/`. */
const SUBMISSION_PREFIX = 'submissions';

/**
 * Memory storage, as /uploads uses: the bytes have to be in hand to sniff the
 * file's real type, and the cap makes buffering safe.
 *
 * Note the platform ceiling underneath this one. A Vercel function rejects a
 * request body over 4.5 MB before any of this code runs, so the effective
 * limit here is lower than MAX_UPLOAD_BYTES. The form downscales to 1200px
 * client-side, which keeps submissions far below either number; if that resize
 * is ever dropped, move to a signed direct-to-Cloudinary upload from the
 * browser so the bytes never pass through the function.
 */
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 },
});

/**
 * Five an hour per IP, against the global 240/min.
 *
 * A public write needs its own ceiling. Be clear about what this is worth: the
 * counters live in process memory, so on serverless each instance has its own
 * and the real ceiling is this times however many are warm. It stops a loose
 * script, not a determined flood.
 */
const submitLimit = rateLimit({ windowMs: 60 * 60 * 1000, max: 5 });

export const submissionsRouter = Router();

// ── public ──────────────────────────────────────────────────────────────────

submissionsRouter.post(
  '/',
  submitLimit,
  upload.single('photo'),
  asyncHandler(async (req, res) => {
    const fields = compactFields((req.body ?? {}) as Record<string, unknown>);

    /**
     * Honeypot. The field is hidden in the form, so a human never fills it.
     *
     * Answer 201 and write nothing: a 400 would tell the bot which field gave
     * it away. This is checked before validation for the same reason —
     * reporting a validation error first would also be a signal.
     */
    if (typeof fields.hp_website === 'string' && fields.hp_website.length > 0) {
      res.status(201).json({ submitted: true });
      return;
    }
    delete fields.hp_website;

    const input = submissionInput.parse(fields);

    /**
     * Checked before the photo is uploaded, so a duplicate submission does not
     * leave an orphaned image behind. The partial unique index in
     * db/schema.mjs is what makes it true under a race; this is what makes the
     * message friendly.
     */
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
        // Only for rate limiting and abuse triage, and cleared on approval.
        submitterIp: req.ip ?? null,
      });
    } catch (error) {
      // The insert lost a race, so the image it uploaded has nothing to belong
      // to. Bin it rather than leave it orphaned in the store.
      if (imageUrl) await removeImage(imageUrl);
      throw error;
    }

    /**
     * No record in the response. Echoing the stored submission back would turn
     * this into a way to read other people's submissions by guessing ids, and
     * it holds an email address.
     *
     * Nothing is logged here either, for the same reason: logs are the easiest
     * place for personal data to end up somewhere nobody is thinking about it.
     */
    res.status(201).json({ submitted: true });
  }),
);

// ── review, admin only ──────────────────────────────────────────────────────

submissionsRouter.get(
  '/',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const status = statusQuery.parse(req.query.status ?? undefined) ?? 'pending';

    /**
     * Unlike /team, this defaults to every session rather than the current
     * one: a reviewer wants to see what is waiting, and what is waiting is by
     * definition for the session being collected rather than the one on the
     * site. `?tenure=` narrows it once there is more than one year of history.
     */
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
