/**
 * Events content layer. Same contract as app/lib/team.ts: pages import from
 * here, never a query, and never learn whether a document came from MongoDB or
 * seeds.
 *
 * `GdgEvent` keeps the field names the pages and calendar already use
 * (`date`, `time`, `color`) while the document stores `dateText`, `timeText`
 * and an accent name. The mapping lives in `fromDoc`.
 *
 * `startDate`/`endDate` are stored as ISO day strings ("2026-03-14"), not BSON
 * dates. A calendar day is not an instant: stored as a Date it acquires a
 * midnight-UTC time that shifts the day for anyone reading it in another zone.
 * Strings also compare and sort correctly in this format, which is all the
 * calendar queries need.
 */
import { z } from 'zod';
import { COLLECTIONS, getCollection, isDuplicateKey } from '../../db.js';
import { ConflictError, HttpError } from '../../lib/errors.js';
import { accentColor, ACCENTS } from '../../lib/accents.js';
import { toIsoDay } from '../../lib/dates.js';

/** The shape app/data/events.ts supplies. */
export interface EventSeed {
  id: string;
  title: string;
  label: string;
  summary: string;
  dateText: string;
  dateNote: string;
  startDate: string | null;
  endDate: string | null;
  timeText: string | null;
  duration: string;
  format: string;
  venue: string;
  seats: string;
  accent: (typeof ACCENTS)[number];
  highlights: string[];
  cta: { label: string; href: string };
}

/** What components render. Unchanged from the original static interface. */
export interface GdgEvent {
  id: string;
  title: string;
  label: string;
  summary: string;
  /** Human status line, e.g. "Applications open now". */
  date: string;
  dateNote: string;
  /**
   * ISO day ("YYYY-MM-DD"). Required for the event to appear on the calendar;
   * absent for rolling programmes that have no single date.
   */
  startDate?: string;
  /** Last day of a multi-day event. Absent for single-day events. */
  endDate?: string;
  /** e.g. "4:00 PM WAT". */
  time?: string;
  duration: string;
  format: string;
  venue: string;
  seats: string;
  color: string;
  highlights: string[];
  cta: { label: string; href: string };
}

/** What the admin dashboard reads and can send back to PATCH unchanged. */
export interface AdminEvent {
  id: string;
  title: string;
  label: string;
  summary: string;
  dateText: string;
  dateNote: string;
  startDate: string | null;
  endDate: string | null;
  timeText: string | null;
  duration: string;
  format: string;
  venue: string;
  seats: string;
  accent: (typeof ACCENTS)[number];
  highlights: string[];
  cta: { label: string; href: string };
  sortOrder: number;
  published: boolean;
  createdAt: string;
  updatedAt: string;
}

// ── validation ──────────────────────────────────────────────────────────────

const isoDay = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected an ISO day, YYYY-MM-DD')
  .refine((d) => !Number.isNaN(Date.parse(`${d}T00:00:00Z`)), 'Not a real date');

// Internal path or http(s) URL — this lands in an href.
const ctaHref = z
  .string()
  .trim()
  .min(1)
  .max(1000)
  .refine(
    (h) => h.startsWith('/') || h.startsWith('#') || /^https?:\/\//.test(h),
    'Must be a site path, an anchor, or an http(s) URL',
  );

/**
 * Every optional field is `.optional()`, never `.default()`.
 *
 * That is load-bearing, not style: `.partial()` does NOT strip a `.default()`,
 * so a schema with defaults would turn `PATCH {}` into "set dateNote,
 * duration, format, venue, seats and highlights to empty" — silent data loss
 * on an empty body. Defaults are applied once, at insert, in `createEvent`.
 */
const eventFields = z.object({
  id: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Must be lowercase words joined by single hyphens'),
  title: z.string().trim().min(1).max(200),
  label: z.string().trim().min(1).max(100),
  summary: z.string().trim().min(1).max(2000),
  dateText: z.string().trim().min(1).max(200),
  dateNote: z.string().trim().max(300).optional(),
  startDate: isoDay.nullable().optional(),
  endDate: isoDay.nullable().optional(),
  timeText: z.string().trim().max(100).nullable().optional(),
  duration: z.string().trim().max(100).optional(),
  format: z.string().trim().max(150).optional(),
  venue: z.string().trim().max(200).optional(),
  seats: z.string().trim().max(150).optional(),
  accent: z.enum(ACCENTS),
  highlights: z.array(z.string().trim().min(1).max(500)).max(20).optional(),
  cta: z.object({ label: z.string().trim().min(1).max(120), href: ctaHref }),
  sortOrder: z.number().int().min(0).max(100_000).optional(),
  published: z.boolean().optional(),
}).strict();

const datesOrdered = (e: { startDate?: string | null; endDate?: string | null }) =>
  !e.startDate || !e.endDate || e.endDate >= e.startDate;

const DATE_ORDER_ISSUE = {
  message: 'endDate must be on or after startDate',
  path: ['endDate'],
};

/** POST: the full record. */
export const eventInput = eventFields.refine(datesOrdered, DATE_ORDER_ISSUE);

/**
 * PATCH: every field optional, and `id` is not rewritable once set (it is the
 * document key and /events anchors link to it).
 *
 * `highlights` and `cta` replace wholesale rather than merging — they are a
 * single field each, so there is no partial update to express.
 *
 * This refinement only catches a bad range sent in one request. Patching just
 * `startDate` to after an existing `endDate` is caught in `updateEvent`, which
 * compares against the stored document — MongoDB's schema validation cannot
 * compare two fields to each other, so the old SQL CHECK lives in code now.
 */
export const eventPatch = eventFields
  .omit({ id: true })
  .partial()
  .refine((body) => Object.keys(body).length > 0, 'Provide at least one field to update')
  .refine(datesOrdered, DATE_ORDER_ISSUE);

export type EventInput = z.infer<typeof eventFields>;

// ── mapping ─────────────────────────────────────────────────────────────────

/** The stored document. `_id` is the human-readable event id. */
export interface EventDoc {
  _id: string;
  title: string;
  label: string;
  summary: string;
  dateText: string;
  dateNote: string;
  startDate: string | null;
  endDate: string | null;
  timeText: string | null;
  duration: string;
  format: string;
  venue: string;
  seats: string;
  accent: (typeof ACCENTS)[number];
  highlights: string[];
  cta: { label: string; href: string };
  sortOrder: number;
  published: boolean;
  createdAt: Date;
  updatedAt: Date;
}

function toAdminEvent(doc: EventDoc): AdminEvent {
  return {
    id: doc._id,
    title: doc.title,
    label: doc.label,
    summary: doc.summary,
    dateText: doc.dateText,
    dateNote: doc.dateNote,
    startDate: toIsoDay(doc.startDate) ?? null,
    endDate: toIsoDay(doc.endDate) ?? null,
    timeText: doc.timeText,
    duration: doc.duration,
    format: doc.format,
    venue: doc.venue,
    seats: doc.seats,
    accent: doc.accent,
    highlights: doc.highlights ?? [],
    cta: { label: doc.cta?.label ?? '', href: doc.cta?.href ?? '#' },
    sortOrder: doc.sortOrder,
    published: doc.published,
    createdAt: doc.createdAt.toISOString(),
    updatedAt: doc.updatedAt.toISOString(),
  };
}

function fromDoc(doc: EventDoc): GdgEvent {
  return {
    id: doc._id,
    title: doc.title,
    label: doc.label,
    summary: doc.summary,
    date: doc.dateText,
    dateNote: doc.dateNote,
    startDate: toIsoDay(doc.startDate),
    endDate: toIsoDay(doc.endDate),
    time: doc.timeText ?? undefined,
    duration: doc.duration,
    format: doc.format,
    venue: doc.venue,
    seats: doc.seats,
    color: accentColor(doc.accent),
    highlights: doc.highlights ?? [],
    cta: { label: doc.cta?.label ?? '', href: doc.cta?.href ?? '#' },
  };
}

const events = () => getCollection<EventDoc>(COLLECTIONS.events);

// ── reads ───────────────────────────────────────────────────────────────────

export async function getEvents(
  { admin = false }: { admin?: boolean } = {},
): Promise<(GdgEvent | AdminEvent)[]> {
  /**
   * The old query ended `ORDER BY sort_order, start_date ASC NULLS LAST`. In
   * BSON sort order null comes *first* ascending, so a dateless programme
   * would jump to the top of the list. `_undated` restores "nulls last"
   * without changing the stored documents.
   */
  const docs = await (await events())
    .aggregate<EventDoc>([
      { $match: admin ? {} : { published: true } },
      { $addFields: { _undated: { $cond: [{ $ifNull: ['$startDate', false] }, 0, 1] } } },
      { $sort: { sortOrder: 1, _undated: 1, startDate: 1, title: 1 } },
      { $unset: '_undated' },
    ])
    .toArray();

  return admin ? docs.map(toAdminEvent) : docs.map(fromDoc);
}

export async function getEventById(
  id: string,
  { admin = false }: { admin?: boolean } = {},
): Promise<GdgEvent | AdminEvent | null> {
  const filter = admin ? { _id: id } : { _id: id, published: true };
  const doc = await (await events()).findOne(filter);
  if (!doc) return null;
  return admin ? toAdminEvent(doc) : fromDoc(doc);
}

// ── writes ──────────────────────────────────────────────────────────────────

export async function createEvent(input: EventInput): Promise<GdgEvent> {
  const now = new Date();
  const doc: EventDoc = {
    _id: input.id,
    title: input.title,
    label: input.label,
    summary: input.summary,
    dateText: input.dateText,
    dateNote: input.dateNote ?? '',
    startDate: input.startDate ?? null,
    endDate: input.endDate ?? null,
    timeText: input.timeText ?? null,
    duration: input.duration ?? '',
    format: input.format ?? '',
    venue: input.venue ?? '',
    seats: input.seats ?? '',
    accent: input.accent,
    highlights: input.highlights ?? [],
    cta: { label: input.cta.label, href: input.cta.href },
    sortOrder: input.sortOrder ?? 0,
    published: input.published ?? true,
    createdAt: now,
    updatedAt: now,
  };

  try {
    await (await events()).insertOne(doc);
    return fromDoc(doc);
  } catch (error) {
    if (isDuplicateKey(error)) {
      throw new ConflictError(`An event with the id "${input.id}" already exists.`);
    }
    throw error;
  }
}

export async function updateEvent(
  id: string,
  patch: Partial<EventInput>,
): Promise<GdgEvent | null> {
  const collection = await events();

  const existing = await collection.findOne({ _id: id });
  if (!existing) return null;

  // The range has to be checked against what is already stored: a patch that
  // moves only one end can still invert the range, and no database-level
  // constraint is watching for it any more.
  const startDate = patch.startDate !== undefined ? patch.startDate : existing.startDate;
  const endDate = patch.endDate !== undefined ? patch.endDate : existing.endDate;
  if (startDate && endDate && endDate < startDate) {
    throw new HttpError(400, 'Validation failed.', [
      { path: 'endDate', message: 'endDate must be on or after startDate' },
    ]);
  }

  const fields: Partial<EventDoc> = {};
  if (patch.title !== undefined) fields.title = patch.title;
  if (patch.label !== undefined) fields.label = patch.label;
  if (patch.summary !== undefined) fields.summary = patch.summary;
  if (patch.dateText !== undefined) fields.dateText = patch.dateText;
  if (patch.dateNote !== undefined) fields.dateNote = patch.dateNote;
  if (patch.startDate !== undefined) fields.startDate = patch.startDate;
  if (patch.endDate !== undefined) fields.endDate = patch.endDate;
  if (patch.timeText !== undefined) fields.timeText = patch.timeText;
  if (patch.duration !== undefined) fields.duration = patch.duration;
  if (patch.format !== undefined) fields.format = patch.format;
  if (patch.venue !== undefined) fields.venue = patch.venue;
  if (patch.seats !== undefined) fields.seats = patch.seats;
  if (patch.accent !== undefined) fields.accent = patch.accent;
  if (patch.highlights !== undefined) fields.highlights = patch.highlights;
  if (patch.cta !== undefined) fields.cta = { label: patch.cta.label, href: patch.cta.href };
  if (patch.sortOrder !== undefined) fields.sortOrder = patch.sortOrder;
  if (patch.published !== undefined) fields.published = patch.published;

  if (Object.keys(fields).length === 0) return fromDoc(existing);

  const doc = await collection.findOneAndUpdate(
    { _id: id },
    { $set: fields, $currentDate: { updatedAt: true } },
    { returnDocument: 'after' },
  );
  return doc ? fromDoc(doc) : null;
}

export async function deleteEvent(id: string): Promise<boolean> {
  const result = await (await events()).deleteOne({ _id: id });
  return result.deletedCount > 0;
}
