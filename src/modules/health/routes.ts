/**
 * /health — is this deployment wired up correctly?
 *
 * Deliberately public but contentless: booleans and a latency, never
 * connection strings, versions or table names. Enough for a status check or a
 * deploy smoke test, useless to someone probing the service.
 */
import { Router } from 'express';
import { asyncHandler } from '../../middleware/asyncHandler.js';
import { getSql, hasDatabase } from '../../db.js';

export const healthRouter = Router();

healthRouter.get(
  '/',
  asyncHandler(async (_req, res) => {
    const configured = {
      database: hasDatabase(),
      blob: Boolean(process.env.BLOB_READ_WRITE_TOKEN),
      adminToken: Boolean(process.env.ADMIN_API_TOKEN),
      siteRevalidation: Boolean(process.env.SITE_REVALIDATE_URL),
    };

    if (!configured.database) {
      res.status(503).json({ status: 'error', configured, database: 'not configured' });
      return;
    }

    const startedAt = Date.now();
    try {
      await getSql()`SELECT 1`;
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
