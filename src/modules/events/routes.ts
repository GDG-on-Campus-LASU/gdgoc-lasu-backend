import { Router, type Request } from 'express';
import { asyncHandler } from '../../middleware/asyncHandler.js';
import { isAdmin, requireAdmin } from '../../middleware/auth.js';
import { HttpError, NotFoundError } from '../../lib/errors.js';
import { pathParam } from '../../lib/params.js';
import { revalidateSite } from '../../lib/revalidate.js';
import {
  createEvent,
  deleteEvent,
  eventInput,
  eventPatch,
  getEventById,
  getEvents,
  updateEvent,
} from './repo.js';

export const eventsRouter = Router();

const AFFECTED = ['/events', '/'];

async function adminView(req: Request): Promise<boolean> {
  const view = req.query.view;
  if (view === undefined) return false;
  if (view !== 'admin') {
    throw new HttpError(400, 'view must be "admin" or omitted.');
  }
  if (!(await isAdmin(req))) {
    throw new HttpError(401, 'The admin view needs an admin credential.');
  }
  return true;
}

eventsRouter.get(
  '/',
  asyncHandler(async (req, res) => {
    const admin = await adminView(req);
    res.json({ events: await getEvents({ admin }) });
  }),
);

eventsRouter.post(
  '/',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const event = await createEvent(eventInput.parse(req.body));
    await revalidateSite(AFFECTED);
    res.status(201).json({ event });
  }),
);

eventsRouter.get(
  '/:id',
  asyncHandler(async (req, res) => {
    const admin = await adminView(req);
    const event = await getEventById(pathParam(req, 'id'), { admin });
    if (!event) throw new NotFoundError('No such event.');
    res.json({ event });
  }),
);

eventsRouter.patch(
  '/:id',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const event = await updateEvent(pathParam(req, 'id'), eventPatch.parse(req.body));
    if (!event) throw new NotFoundError('No such event.');
    await revalidateSite(AFFECTED);
    res.json({ event });
  }),
);

eventsRouter.delete(
  '/:id',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const deleted = await deleteEvent(pathParam(req, 'id'));
    if (!deleted) throw new NotFoundError('No such event.');
    await revalidateSite(AFFECTED);
    res.json({ deleted: true });
  }),
);
