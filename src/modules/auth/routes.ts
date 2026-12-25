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
