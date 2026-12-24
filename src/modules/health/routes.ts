import { Router } from 'express';
import { asyncHandler } from '../../middleware/asyncHandler.js';
import { getDb, hasDatabase } from '../../db.js';
import { isUploadConfigured } from '../../lib/uploads.js';
import { adminEmails, googleClientId } from '../../env.js';

export const healthRouter = Router();

healthRouter.get(
  '/',
  asyncHandler(async (_req, res) => {
    const configured = {
      database: hasDatabase(),
      images: isUploadConfigured(),
      adminToken: (process.env.ADMIN_API_TOKEN ?? '').length >= 24,
      googleSignIn: googleClientId() !== null && adminEmails().length > 0,
      siteRevalidation: Boolean(process.env.SITE_REVALIDATE_URL),
    };

    if (!configured.database) {
      res.status(503).json({ status: 'error', configured, database: 'not configured' });
      return;
    }

    const startedAt = Date.now();
    try {
      await (await getDb()).command({ ping: 1 });
      res.json({
        status: 'ok',
        configured,
        database: 'reachable',
        latencyMs: Date.now() - startedAt,
      });
    } catch (error) {
      console.error('[health] database unreachable', error);
      res.status(503).json({ status: 'error', configured, database: 'unreachable' });
    }
  }),
);
