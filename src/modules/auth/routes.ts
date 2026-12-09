/**
 * /auth — who the caller is.
 *
 * One route, and the dashboard's first call after a lead signs in. It answers
 * the question the dashboard cannot answer for itself: does this API accept
 * this credential, and whose is it? A 403 here means the Google account is
 * real but not on ADMIN_EMAILS, which is the message worth showing a lead
 * rather than letting every later request fail on its own.
 *
 * The identity comes from the verified token, never from the request body, so
 * there is nothing here a caller can claim to be.
 */
import { Router } from 'express';
import { requireAdmin } from '../../middleware/auth.js';

export const authRouter = Router();

authRouter.get('/me', requireAdmin, (req, res) => {
  res.json({ admin: req.admin });
});
