/**
 * /health — is this deployment wired up correctly?
 *
 * Deliberately public but contentless: booleans and a latency, never
 * connection strings, versions or collection names. Enough for a status check
 * or a deploy smoke test, useless to someone probing the service.
 */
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
      /**
       * The length matters: requireAdmin treats a short token as unset, so
       * reporting a truthy value for one would say "configured" about a
       * deployment that refuses every write. Catching exactly that is what
       * this endpoint is for.
       */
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
      // ping is the cheapest round trip that proves the pool is live; it needs
      // no read privileges on any collection.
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
