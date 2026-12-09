/**
 * Team content layer.
 *
 * Pages and route handlers import from here and nothing else — they never see
 * a query or know whether a document came from MongoDB or the bundled seed.
 * Same contract app/lib/posts.ts has always had.
 *
 * Documents store an accent *name*; `color` and `glowColor` on the returned
 * object are derived in `fromDoc`, so components keep the shape they already
 * use.
 */
import { ObjectId, type ClientSession, type OptionalUnlessRequiredId } from 'mongodb';
import { z } from 'zod';
import { COLLECTIONS, getCollection, isDuplicateKey } from '../../db.js';
import { ConflictError } from '../../lib/errors.js';
import { accentColor, accentGlow, ACCENTS } from '../../lib/accents.js';
import { getTenureSettings, tenure as tenureSchema } from '../tenure/repo.js';

/**
 * The committee's teams, in the order the site lists them.
 *
 * `leads` is the campus leadership — Campus Lead and the Community Co-Leads —
 * and is a category rather than a team so that those four are not filed under
 * whichever team they also help with.
 *
 * This replaced a single `outreach` category that held three distinct teams at
 * once: community management, content and mentorship. They were impossible to
 * tell apart in a filter, and someone on the content team had no option that
 * described them. Splitting them is what scripts/recategorise-outreach.mjs
 * migrated the existing records for.
 */
export const TEAM_CATEGORIES = [
  'leads',
  'programs',
  'technical',
  'community',
  'content',
  'mentorship',
  'design',
] as const;
export type TeamCategory = (typeof TEAM_CATEGORIES)[number];

/**
 * `instagram` and `website` are accepted and stored but not yet rendered by
 * the website, whose directory component only has icons for the first three.
 * They are here because the public submission form collects all five, and
 * approval is meant to be a copy rather than a translation.
 */
export interface TeamSocials {
  linkedin?: string;
  twitter?: string;
  github?: string;
  instagram?: string;
  website?: string;
}

/** The shape app/data/team.ts supplies, and what a write accepts. */
export interface TeamMemberSeed {
  slug: string;
  name: string;
  role: string;
  category: TeamCategory;
  accent: (typeof ACCENTS)[number];
  imageUrl: string | null;
  socials: TeamSocials;
}

/** What components render. `color`/`glowColor` are derived, not stored. */
export interface TeamMember {
  id: string;
  slug: string;
  /** The academic session this person served in, e.g. "2025/2026". */
  tenure: string;
  name: string;
  role: string;
  category: string;
  color: string;
  glowColor: string;
  image?: string;
  socials: TeamSocials;
  sortOrder: number;
}

// ── validation ──────────────────────────────────────────────────────────────

// http(s) only: these land in href attributes, so javascript: and data: URLs
// must never survive validation.
export const socialUrl = z
  .string()
  .trim()
  .url()
  .refine((u) => /^https?:$/.test(new URL(u).protocol), 'Must be an http(s) URL')
  .max(500);

export const socialsSchema = z
  .object({
    linkedin: socialUrl.optional(),
    twitter: socialUrl.optional(),
    github: socialUrl.optional(),
    instagram: socialUrl.optional(),
    website: socialUrl.optional(),
  })
  .strict();

/**
 * Every optional field is `.optional()`, never `.default()`.
 *
 * `.partial()` does not strip a `.default()`, so a schema with defaults would
 * turn `PATCH {}` into "set socials to {}" — silently deleting every social
 * link on an empty body. Defaults are applied once, at insert.
 */
const teamMemberFields = z
  .object({
    slug: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Must be lowercase words joined by single hyphens'),
    name: z.string().trim().min(1).max(160),
    role: z.string().trim().min(1).max(160),
    category: z.enum(TEAM_CATEGORIES),
    accent: z.enum(ACCENTS),
    /**
     * Optional on create: it defaults to the session currently open for
     * submissions, which is what adding somebody almost always means.
     */
    tenure: tenureSchema.optional(),
    // Either an uploaded Cloudinary URL or a /public path from the original import.
    imageUrl: z.string().trim().max(1000).nullable().optional(),
    socials: socialsSchema.optional(),
    sortOrder: z.number().int().min(0).max(100_000).optional(),
    published: z.boolean().optional(),
  })
  .strict();

/** POST: the full record. */
export const teamMemberInput = teamMemberFields;

/**
 * PATCH: same rules, every field optional, but an empty body is a 400 rather
 * than a no-op write.
 *
 * `socials` replaces wholesale rather than merging — it is one embedded
 * object, so send the complete object you want stored.
 */
export const teamMemberPatch = teamMemberFields
  .partial()
  .refine((body) => Object.keys(body).length > 0, 'Provide at least one field to update');

export type TeamMemberInput = z.infer<typeof teamMemberFields>;

// ── mapping ─────────────────────────────────────────────────────────────────

/** The stored document. Field names are camelCase, as they are read back. */
export interface TeamDoc {
  _id: ObjectId;
  slug: string;
  tenure: string;
  name: string;
  role: string;
  category: string;
  accent: string;
  imageUrl: string | null;
  socials: TeamSocials;
  sortOrder: number;
  published: boolean;
  createdAt: Date;
  updatedAt: Date;
}

function fromDoc(doc: TeamDoc): TeamMember {
  return {
    id: doc._id.toHexString(),
    slug: doc.slug,
    tenure: doc.tenure,
    name: doc.name,
    role: doc.role,
    category: doc.category,
    color: accentColor(doc.accent),
    glowColor: accentGlow(doc.accent),
    image: doc.imageUrl ?? undefined,
    socials: doc.socials ?? {},
    sortOrder: doc.sortOrder,
  };
}

const team = () => getCollection<TeamDoc>(COLLECTIONS.team);

/**
 * A hex string to an ObjectId, or null.
 *
 * Checked rather than constructed blindly: `new ObjectId('nope')` throws, and
 * an unknown id is a 404, not a 500.
 */
function toObjectId(id: string): ObjectId | null {
  return ObjectId.isValid(id) ? ObjectId.createFromHexString(id) : null;
}

// ── reads ───────────────────────────────────────────────────────────────────

/**
 * How a read picks a session.
 *
 * `tenure: null` means every session, which is what `?tenure=all` resolves to.
 * Omitting the option entirely is not the same as null — callers are expected
 * to have resolved the filter already, and defaulting silently to "everything"
 * would put two committees on the team page at once.
 */
export interface TenureScope {
  tenure: string | null;
}

function scoped(scope: TenureScope): Record<string, unknown> {
  return scope.tenure === null ? {} : { tenure: scope.tenure };
}

/** Published members of one session, in display order. */
export async function getTeamMembers(scope: TenureScope): Promise<TeamMember[]> {
  const docs = await (await team())
    .find({ ...scoped(scope), published: true })
    // Across sessions, newest first, so an "all" listing does not interleave
    // two committees.
    .sort({ tenure: -1, sortOrder: 1, name: 1 })
    .toArray();
  return docs.map(fromDoc);
}

export async function getTeamMembersByCategory(
  category: TeamCategory,
  scope: TenureScope,
): Promise<TeamMember[]> {
  return (await getTeamMembers(scope)).filter((m) => m.category === category);
}

/**
 * One member by slug, within a session.
 *
 * A slug is unique per tenure, not globally — somebody serving two years is
 * two documents with the same slug — so an unscoped lookup has to choose. It
 * takes the most recent session the slug appears in, which is the person the
 * site is currently about.
 */
export async function getTeamMemberBySlug(
  slug: string,
  scope: TenureScope,
): Promise<TeamMember | null> {
  const doc = await (await team()).findOne(
    { ...scoped(scope), slug },
    { sort: { tenure: -1 } },
  );
  return doc ? fromDoc(doc) : null;
}

export async function getTeamMemberById(id: string): Promise<TeamMember | null> {
  const _id = toObjectId(id);
  if (!_id) return null;

  const doc = await (await team()).findOne({ _id });
  return doc ? fromDoc(doc) : null;
}

// ── writes ──────────────────────────────────────────────────────────────────

/**
 * `session` is passed when the write has to be part of a larger transaction —
 * approving a submission writes the member and marks the submission together.
 */
export async function createTeamMember(
  input: TeamMemberInput,
  { session }: { session?: ClientSession } = {},
): Promise<TeamMember> {
  const now = new Date();
  const doc = {
    slug: input.slug,
    // Adding somebody by hand almost always means the session being collected,
    // not the one the site is currently showing.
    tenure: input.tenure ?? (await getTenureSettings()).openForSubmissions,
    name: input.name,
    role: input.role,
    category: input.category,
    accent: input.accent,
    imageUrl: input.imageUrl ?? null,
    socials: input.socials ?? {},
    sortOrder: input.sortOrder ?? 0,
    published: input.published ?? true,
    createdAt: now,
    updatedAt: now,
  } satisfies Omit<TeamDoc, '_id'>;

  try {
    const result = await (await team()).insertOne(doc as OptionalUnlessRequiredId<TeamDoc>, { session });
    return fromDoc({ ...doc, _id: result.insertedId });
  } catch (error) {
    if (isDuplicateKey(error)) {
      throw new ConflictError(
        `A member with the slug "${input.slug}" already exists in ${doc.tenure}.`,
      );
    }
    throw error;
  }
}

/**
 * Partial update by id. Returns null if no such document.
 *
 * Builds `$set` from the keys actually present, so omitting a field leaves it
 * alone and sending `imageUrl: null` genuinely clears the photo. `updatedAt`
 * is maintained here because Mongo has no equivalent of a row-level trigger.
 */
export async function updateTeamMember(
  id: string,
  patch: Partial<TeamMemberInput>,
  { session }: { session?: ClientSession } = {},
): Promise<TeamMember | null> {
  const _id = toObjectId(id);
  if (!_id) return null;

  const fields: Partial<TeamDoc> = {};
  if (patch.slug !== undefined) fields.slug = patch.slug;
  if (patch.tenure !== undefined) fields.tenure = patch.tenure;
  if (patch.name !== undefined) fields.name = patch.name;
  if (patch.role !== undefined) fields.role = patch.role;
  if (patch.category !== undefined) fields.category = patch.category;
  if (patch.accent !== undefined) fields.accent = patch.accent;
  if (patch.imageUrl !== undefined) fields.imageUrl = patch.imageUrl;
  if (patch.socials !== undefined) fields.socials = patch.socials;
  if (patch.sortOrder !== undefined) fields.sortOrder = patch.sortOrder;
  if (patch.published !== undefined) fields.published = patch.published;

  if (Object.keys(fields).length === 0) return getTeamMemberById(id);

  try {
    const doc = await (await team()).findOneAndUpdate(
      { _id },
      { $set: fields, $currentDate: { updatedAt: true } },
      { returnDocument: 'after', session },
    );
    return doc ? fromDoc(doc) : null;
  } catch (error) {
    if (isDuplicateKey(error) && (patch.slug || patch.tenure)) {
      throw new ConflictError(
        `A member with that slug already exists in ${patch.tenure ?? 'that session'}.`,
      );
    }
    throw error;
  }
}

/** Returns the deleted document's imageUrl so the caller can bin the asset too. */
export async function deleteTeamMember(id: string): Promise<{ imageUrl: string | null } | null> {
  const _id = toObjectId(id);
  if (!_id) return null;

  const doc = await (await team()).findOneAndDelete(
    { _id },
    { projection: { imageUrl: 1 } },
  );
  return doc ? { imageUrl: doc.imageUrl ?? null } : null;
}
