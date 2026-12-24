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

    await revalidateSite(['/team', '/']);
    res.json(result);
  }),
);
