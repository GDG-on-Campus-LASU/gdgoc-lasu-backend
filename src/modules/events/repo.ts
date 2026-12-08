/**
 * Events content layer. Same contract as app/lib/team.ts: pages import from
 * here, never SQL, and never learn whether a row came from Postgres or seeds.
 *
 * `GdgEvent` keeps the field names the pages and calendar already use
 * (`date`, `time`, `color`) while the table stores `date_text`, `time_text`
 * and an accent name. The mapping lives in `fromRow`.
 */
import { z } from 'zod';
import { getSql, isUniqueViolation } from '../../db.js';
import { ConflictError } from '../../lib/errors.js';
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

/**
 * Mirrors the events_dates_ordered CHECK, so a bad range is a readable 400
 * instead of a Postgres constraint violation surfacing as a 500.
 *
 * Note this only catches a range sent in one request. Patching just
 * `startDate` to after an existing `endDate` is still caught by the database.
 */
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
 * primary key and /events anchors link to it).
 *
 * `highlights` and `cta` replace wholesale rather than merging — they are a
 * single column each, so there is no partial update to express.
 */
export const eventPatch = eventFields
  .omit({ id: true })
  .partial()
  .refine((body) => Object.keys(body).length > 0, 'Provide at least one field to update')
  .refine(datesOrdered, DATE_ORDER_ISSUE);

export type EventInput = z.infer<typeof eventFields>;

// ── mapping ─────────────────────────────────────────────────────────────────

interface EventRow {
  id: string;
  title: string;
  label: string;
  summary: string;
  date_text: string;
  date_note: string;
  start_date: Date | null;
  end_date: Date | null;
  time_text: string | null;
  duration: string;
  format: string;
  venue: string;
  seats: string;
  accent: string;
  highlights: string[];
  cta_label: string;
  cta_href: string;
}

function fromRow(row: EventRow): GdgEvent {
  return {
    id: row.id,
    title: row.title,
    label: row.label,
    summary: row.summary,
    date: row.date_text,
    dateNote: row.date_note,
    startDate: toIsoDay(row.start_date),
    endDate: toIsoDay(row.end_date),
    time: row.time_text ?? undefined,
    duration: row.duration,
    format: row.format,
    venue: row.venue,
    seats: row.seats,
    color: accentColor(row.accent),
    highlights: row.highlights ?? [],
    cta: { label: row.cta_label, href: row.cta_href },
  };
}

// ── reads ───────────────────────────────────────────────────────────────────

export async function getEvents(): Promise<GdgEvent[]> {

  const sql = getSql();
  const rows = await sql<EventRow[]>`
    SELECT id, title, label, summary, date_text, date_note, start_date, end_date,
           time_text, duration, format, venue, seats, accent, highlights, cta_label, cta_href
    FROM events
    WHERE published = true
    ORDER BY sort_order ASC, start_date ASC NULLS LAST, title ASC
  `;
  return rows.map(fromRow);
}

export async function getEventById(id: string): Promise<GdgEvent | null> {

  const sql = getSql();
  const [row] = await sql<EventRow[]>`
    SELECT id, title, label, summary, date_text, date_note, start_date, end_date,
           time_text, duration, format, venue, seats, accent, highlights, cta_label, cta_href
    FROM events WHERE id = ${id} LIMIT 1
  `;
  return row ? fromRow(row) : null;
}

// ── writes ──────────────────────────────────────────────────────────────────

export async function createEvent(input: EventInput): Promise<GdgEvent> {
  const sql = getSql();
  try {
    const [row] = await sql<EventRow[]>`
      INSERT INTO events
        (id, title, label, summary, date_text, date_note, start_date, end_date, time_text,
         duration, format, venue, seats, accent, highlights, cta_label, cta_href,
         sort_order, published)
      VALUES (
        ${input.id}, ${input.title}, ${input.label}, ${input.summary}, ${input.dateText},
        ${input.dateNote ?? ''}, ${input.startDate ?? null}, ${input.endDate ?? null},
        ${input.timeText ?? null}, ${input.duration ?? ''}, ${input.format ?? ''}, ${input.venue ?? ''},
        ${input.seats ?? ''}, ${input.accent}, ${input.highlights ?? []}, ${input.cta.label},
        ${input.cta.href}, ${input.sortOrder ?? 0}, ${input.published ?? true}
      )
      RETURNING id, title, label, summary, date_text, date_note, start_date, end_date,
                time_text, duration, format, venue, seats, accent, highlights,
                cta_label, cta_href
    `;
    if (!row) throw new Error('INSERT returned no row');
    return fromRow(row);
  } catch (error) {
    if (isUniqueViolation(error)) throw new ConflictError(`An event with the id "${input.id}" already exists.`);
    throw error;
  }
}

export async function updateEvent(
  id: string,
  patch: Partial<EventInput>,
): Promise<GdgEvent | null> {
  const sql = getSql();

  const columns: Record<string, unknown> = {};
  if (patch.title !== undefined) columns.title = patch.title;
  if (patch.label !== undefined) columns.label = patch.label;
  if (patch.summary !== undefined) columns.summary = patch.summary;
  if (patch.dateText !== undefined) columns.date_text = patch.dateText;
  if (patch.dateNote !== undefined) columns.date_note = patch.dateNote;
  if (patch.startDate !== undefined) columns.start_date = patch.startDate;
  if (patch.endDate !== undefined) columns.end_date = patch.endDate;
  if (patch.timeText !== undefined) columns.time_text = patch.timeText;
  if (patch.duration !== undefined) columns.duration = patch.duration;
  if (patch.format !== undefined) columns.format = patch.format;
  if (patch.venue !== undefined) columns.venue = patch.venue;
  if (patch.seats !== undefined) columns.seats = patch.seats;
  if (patch.accent !== undefined) columns.accent = patch.accent;
  if (patch.highlights !== undefined) columns.highlights = patch.highlights;
  if (patch.cta !== undefined) {
    columns.cta_label = patch.cta.label;
    columns.cta_href = patch.cta.href;
  }
  if (patch.sortOrder !== undefined) columns.sort_order = patch.sortOrder;
  if (patch.published !== undefined) columns.published = patch.published;

  if (Object.keys(columns).length === 0) return getEventById(id);

  const [row] = await sql<EventRow[]>`
    UPDATE events SET ${sql(columns)}
    WHERE id = ${id}
    RETURNING id, title, label, summary, date_text, date_note, start_date, end_date,
              time_text, duration, format, venue, seats, accent, highlights,
              cta_label, cta_href
  `;
  return row ? fromRow(row) : null;
}

export async function deleteEvent(id: string): Promise<boolean> {
  const sql = getSql();
  const rows = await sql`DELETE FROM events WHERE id = ${id} RETURNING id`;
  return rows.length > 0;
}
