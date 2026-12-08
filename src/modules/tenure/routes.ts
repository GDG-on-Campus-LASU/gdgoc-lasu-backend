/**
 * /tenure — which session the site shows, and which one is being collected.
 *
 * Reading is public: it is a pair of year strings, and an archive page needs
 * to know which sessions exist. Changing it is the act of turning the site
 * over to a new committee, so it needs the admin token.
 */
import { Router } from 'express';
import { asyncHandler } from '../../middleware/asyncHandler.js';
import { requireAdmin } from '../../middleware/auth.js';
import { revalidateSite } from '../../lib/revalidate.js';
import { getTenureOverview, tenureSettingsPatch, updateTenureSettings } from './repo.js';

export const tenureRouter = Router();

tenureRouter.get(
  '/',
  asyncHandler(async (_req, res) => {
    res.json(await getTenureOverview());
  }),
);

tenureRouter.patch(
  '/',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const result = await updateTenureSettings(tenureSettingsPatch.parse(req.body));

    // Changing `current` changes what every team listing answers with.
    await revalidateSite(['/team', '/']);
    res.json(result);
  }),
);
