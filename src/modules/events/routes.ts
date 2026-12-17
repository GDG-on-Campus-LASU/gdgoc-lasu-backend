/**
 * /events — what we are running.
 *
 * Event ids are human-written slugs ("bootcamp-2026") rather than generated
 * uuids, because they appear in links and in the calendar the website builds.
 */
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

/**
 * GET /events
 *
 * Returns published events in the site-facing shape by default. `?view=admin`
 * requires admin credentials and returns all events in the stored-field shape.
 * Neither read mode asks the website to revalidate.
 */
eventsRouter.get(
  '/',
  asyncHandler(async (req, res) => {
    const admin = await adminView(req);
    res.json({ events: await getEvents({ admin }) });
  }),
);

/**
 * POST /events
 *
 * Creates a published event record from a validated JSON body. It requires
 * admin authentication, communicates the record to the events repository for
 * insertion into MongoDB, and asks the website revalidation endpoint to
 * refresh the /events and / pages after the write succeeds.
 */
eventsRouter.post(
  '/',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const event = await createEvent(eventInput.parse(req.body));
    await revalidateSite(AFFECTED);
    res.status(201).json({ event });
  }),
);

/**
 * GET /events/:id
 *
 * Returns a published event by its human-readable slug in the public shape.
 * `?view=admin` requires admin credentials and can return unpublished events in
 * the stored-field shape. Missing or unpublished public events return 404.
 */
eventsRouter.get(
  '/:id',
  asyncHandler(async (req, res) => {
    const admin = await adminView(req);
    const event = await getEventById(pathParam(req, 'id'), { admin });
    if (!event) throw new NotFoundError('No such event.');
    res.json({ event });
  }),
);

/**
 * PATCH /events/:id
 *
 * Updates selected fields of an existing event by slug. It requires admin
 * authentication, validates the partial JSON body and communicates the patch
 * to the events repository, which checks date ordering and updates MongoDB.
 * After a successful change, it asks the website revalidation endpoint to
 * refresh /events and /.
 */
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

/**
 * DELETE /events/:id
 *
 * Deletes an event by slug. It requires admin authentication and communicates
 * with the events repository to remove the matching MongoDB document. A missing
 * event becomes a 404; after a successful deletion, it asks the website
 * revalidation endpoint to refresh /events and /.
 */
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
