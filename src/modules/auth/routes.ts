import { Router } from 'express';
import { requireAdmin } from '../../middleware/auth.js';

export const authRouter = Router();

authRouter.get('/me', requireAdmin, (req, res) => {
  res.json({ admin: req.admin });
});
