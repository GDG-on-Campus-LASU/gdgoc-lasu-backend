/**
 * Which session the site shows, and which one is being collected.
 *
 * Two settings, not one, because they differ exactly when it matters: while
 * the 2026/2027 committee is still being collected, the team page must keep
 * showing the complete 2025/2026 team. See the note on the `settings`
 * collection in db/schema.mjs.
 */
import { z } from 'zod';
import { COLLECTIONS, getCollection } from '../../db.js';
import { DEFAULT_TENURE, isTenure, latestTenure, TENURE_PATTERN } from '../../lib/tenure.js';

/** The one document's key. */
const SETTINGS_ID = 'tenure';

export interface TenureSettings {
  /** What GET /team answers with when no tenure is asked for. */
  current: string;
  /** What a new submission is stamped with. */
  openForSubmissions: string;
}

export interface TenureOverview extends TenureSettings {
  /** Every session with members on record, newest first, with a count. */
  tenures: { tenure: string; members: number }[];
}

interface SettingsDoc {
  _id: string;
  current: string;
  openForSubmissions: string;
  updatedAt: Date;
}

const settings = () => getCollection<SettingsDoc>(COLLECTIONS.settings);
const members = () => getCollection<{ tenure: string }>(COLLECTIONS.team);

// ── validation ──────────────────────────────────────────────────────────────

/**
 * A session string, checked beyond its shape.
 *
 * The pattern alone accepts "2025/2027" and "2026/2025", which are typos
 * rather than sessions — and a typo here hides a whole team from the site,
 * filed under a tenure nothing ever asks for.
 */
export const tenure = z
  .string()
  .trim()
  .regex(new RegExp(TENURE_PATTERN), 'Expected an academic session, e.g. 2026/2027')
  .refine(isTenure, 'The second year must follow the first, e.g. 2026/2027');

export const tenureSettingsPatch = z
  .object({
    current: tenure.optional(),
    openForSubmissions: tenure.optional(),
  })
  .strict()
  .refine((body) => Object.keys(body).length > 0, 'Provide at least one field to update');

/**
 * What `?tenure=` accepts: a session, `current`, or `all`.
 *
 * `current` is spelled out as well as being the default so a client can be
 * explicit, and so a stored link does not silently mean a different thing once
 * the committee turns over.
 */
export const tenureFilter = z.union([z.literal('current'), z.literal('all'), tenure]).optional();

export type TenureFilter = z.infer<typeof tenureFilter>;

// ── reads ───────────────────────────────────────────────────────────────────

/**
 * The stored settings, or a derived answer when nothing is stored yet.
 *
 * The fallback reads rather than writes: a GET should not quietly create
 * state, and an empty deployment answering with the newest tenure it can see
 * is right often enough. `npm run db:seed` writes the document properly.
 */
export async function getTenureSettings(): Promise<TenureSettings> {
  const doc = await (await settings()).findOne({ _id: SETTINGS_ID });
  if (doc) return { current: doc.current, openForSubmissions: doc.openForSubmissions };

  const known = await knownTenures();
  const newest = latestTenure(known.map((entry) => entry.tenure)) ?? DEFAULT_TENURE;
  return { current: newest, openForSubmissions: newest };
}

/** Resolves `?tenure=` to a concrete session, or null for "every session". */
export async function resolveTenure(filter: TenureFilter): Promise<string | null> {
  if (filter === 'all') return null;
  if (filter && filter !== 'current') return filter;
  return (await getTenureSettings()).current;
}

/** Every session with members on record, newest first. */
export async function knownTenures(): Promise<{ tenure: string; members: number }[]> {
  const rows = await (await members())
    .aggregate<{ _id: string; members: number }>([
      { $group: { _id: '$tenure', members: { $sum: 1 } } },
      { $sort: { _id: -1 } },
    ])
    .toArray();

  return rows
    .filter((row) => typeof row._id === 'string')
    .map((row) => ({ tenure: row._id, members: row.members }));
}

export async function getTenureOverview(): Promise<TenureOverview> {
  const [current, tenures] = await Promise.all([getTenureSettings(), knownTenures()]);
  return { ...current, tenures };
}

// ── writes ──────────────────────────────────────────────────────────────────

/**
 * Changes one or both settings.
 *
 * Returns how many published members the new `current` session has, because
 * the usual mistake is flipping the site over before the new committee is
 * complete — and a team page that has gone empty is worth knowing about
 * immediately rather than hearing about from a visitor.
 */
export async function updateTenureSettings(
  patch: z.infer<typeof tenureSettingsPatch>,
): Promise<TenureOverview & { publishedInCurrent: number }> {
  const existing = await getTenureSettings();
  const next: TenureSettings = {
    current: patch.current ?? existing.current,
    openForSubmissions: patch.openForSubmissions ?? existing.openForSubmissions,
  };

  await (await settings()).updateOne(
    { _id: SETTINGS_ID },
    { $set: { ...next, updatedAt: new Date() } },
    { upsert: true },
  );

  const publishedInCurrent = await (await members()).countDocuments({
    tenure: next.current,
    published: true,
  });

  return { ...(await getTenureOverview()), publishedInCurrent };
}
