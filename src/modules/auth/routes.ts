/**
 * /auth — who the caller is.
 *
 * `/me` is the dashboard's first call after a lead signs in. It answers
 * the question the dashboard cannot answer for itself: does this API accept
 * this credential, and whose is it? A 403 here means the Google account is
 * real but not on ADMIN_EMAILS, which is the message worth showing a lead
 * rather than letting every later request fail on its own.
 *
 * The identity comes from the verified token, never from the request body, so
 * there is nothing here a caller can claim to be.
 */
import { Router } from 'express';
import { requireAdmin, requireUser, userIdentity } from '../../middleware/auth.js';
import { adminEmails } from '../../env.js';

export const authRouter = Router();

authRouter.get('/me', requireAdmin, (req, res) => {
  res.json({ admin: req.admin });
});

/**
 * For the website, which needs to know about non-admins too. `admin` only
 * decides whether to show a review link; it is never an access check.
 */
authRouter.get('/user', requireUser, (req, res) => {
  const user = userIdentity(req);
  res.json({ user, admin: adminEmails().includes(user.email) });
});
