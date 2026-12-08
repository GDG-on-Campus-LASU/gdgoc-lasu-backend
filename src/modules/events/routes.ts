/**
 * /events — what we are running.
 *
 * Event ids are human-written slugs ("bootcamp-2026") rather than generated
 * uuids, because they appear in links and in the calendar the website builds.
 */
import { Router } from 'express';
import { asyncHandler } from '../../middleware/asyncHandler.js';
import { requireAdmin } from '../../middleware/auth.js';
import { NotFoundError } from '../../lib/errors.js';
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

eventsRouter.get(
  '/',
  asyncHandler(async (_req, res) => {
    res.json({ events: await getEvents() });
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
    const event = await getEventById(pathParam(req, 'id'));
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
