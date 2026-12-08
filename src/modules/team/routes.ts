/**
 * /team — the committee directory.
 *
 * `:id` accepts either a document id or a slug, so callers can use whichever
 * they hold. Clients that keep URLs (the website) have the slug; clients that
 * keep records (an admin UI) have the id.
 */
import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../middleware/asyncHandler.js';
import { requireAdmin } from '../../middleware/auth.js';
import { NotFoundError } from '../../lib/errors.js';
import { pathParam } from '../../lib/params.js';
import { removeImage } from '../../lib/uploads.js';
import { revalidateSite } from '../../lib/revalidate.js';
import {
  TEAM_CATEGORIES,
  createTeamMember,
  deleteTeamMember,
  getTeamMemberById,
  getTeamMemberBySlug,
  getTeamMembers,
  getTeamMembersByCategory,
  teamMemberInput,
  teamMemberPatch,
  updateTeamMember,
  type TeamMember,
} from './repo.js';

/**
 * A 24-character hex ObjectId. Slugs are lowercase words joined by hyphens, so
 * the two forms cannot collide: a slug would need to be 24 hex characters with
 * no hyphen.
 */
const OBJECT_ID = /^[0-9a-f]{24}$/i;

/** Resolve the `:id` segment, whichever form it is in. */
async function findMember(idOrSlug: string): Promise<TeamMember | null> {
  return OBJECT_ID.test(idOrSlug) ? getTeamMemberById(idOrSlug) : getTeamMemberBySlug(idOrSlug);
}

const categoryQuery = z.enum(TEAM_CATEGORIES).optional();

export const teamRouter = Router();

teamRouter.get(
  '/',
  asyncHandler(async (req, res) => {
    const category = categoryQuery.parse(req.query.category ?? undefined);
    const members = category ? await getTeamMembersByCategory(category) : await getTeamMembers();
    res.json({ members });
  }),
);

teamRouter.post(
  '/',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const member = await createTeamMember(teamMemberInput.parse(req.body));
    await revalidateSite(['/team', '/']);
    res.status(201).json({ member });
  }),
);

teamRouter.get(
  '/:id',
  asyncHandler(async (req, res) => {
    const member = await findMember(pathParam(req, 'id'));
    if (!member) throw new NotFoundError('No such team member.');
    res.json({ member });
  }),
);

teamRouter.patch(
  '/:id',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const existing = await findMember(pathParam(req, 'id'));
    if (!existing) throw new NotFoundError('No such team member.');

    const patch = teamMemberPatch.parse(req.body);
    const member = await updateAndTidy(existing, patch);

    await revalidateSite(['/team', '/']);
    res.json({ member });
  }),
);

teamRouter.delete(
  '/:id',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const existing = await findMember(pathParam(req, 'id'));
    if (!existing) throw new NotFoundError('No such team member.');

    const removed = await deleteTeamMember(existing.id);
    // Bin the photo too, or the store fills with images nothing points at.
    if (removed) await removeImage(removed.imageUrl);

    await revalidateSite(['/team', '/']);
    res.json({ deleted: true });
  }),
);

/**
 * Applies the patch, then deletes the photo it replaced.
 *
 * Order matters: the row is updated first, so a failure to delete the old blob
 * leaves an orphaned file rather than a record pointing at a deleted image.
 */
async function updateAndTidy(
  existing: TeamMember,
  patch: z.infer<typeof teamMemberPatch>,
): Promise<TeamMember> {
  const member = await updateTeamMember(existing.id, patch);
  if (!member) throw new NotFoundError('No such team member.');

  const replacedPhoto =
    patch.imageUrl !== undefined && existing.image && existing.image !== member.image;
  if (replacedPhoto) await removeImage(existing.image);

  return member;
}
