import { z } from 'zod';
import { COLLECTIONS, getCollection } from '../../db.js';
import { DEFAULT_TENURE, isTenure, latestTenure, TENURE_PATTERN } from '../../lib/tenure.js';

const SETTINGS_ID = 'tenure';

export interface TenureSettings {
  current: string;
  openForSubmissions: string;
}

export interface TenureOverview extends TenureSettings {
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

export const tenureFilter = z.union([z.literal('current'), z.literal('all'), tenure]).optional();

export type TenureFilter = z.infer<typeof tenureFilter>;

export async function getTenureSettings(): Promise<TenureSettings> {
  const doc = await (await settings()).findOne({ _id: SETTINGS_ID });
  if (doc) return { current: doc.current, openForSubmissions: doc.openForSubmissions };

  const known = await knownTenures();
  const newest = latestTenure(known.map((entry) => entry.tenure)) ?? DEFAULT_TENURE;
  return { current: newest, openForSubmissions: newest };
}

export async function resolveTenure(filter: TenureFilter): Promise<string | null> {
  if (filter === 'all') return null;
  if (filter && filter !== 'current') return filter;
  return (await getTenureSettings()).current;
}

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
