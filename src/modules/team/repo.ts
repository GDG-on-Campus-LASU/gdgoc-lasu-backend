import { ObjectId, type ClientSession, type OptionalUnlessRequiredId } from 'mongodb';
import { z } from 'zod';
import { COLLECTIONS, getCollection, isDuplicateKey } from '../../db.js';
import { ConflictError } from '../../lib/errors.js';
import { accentColor, accentGlow, ACCENTS } from '../../lib/accents.js';
import { getTenureSettings, tenure as tenureSchema } from '../tenure/repo.js';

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

export interface TeamSocials {
  linkedin?: string;
  twitter?: string;
  github?: string;
  instagram?: string;
  website?: string;
}

export interface TeamMemberSeed {
  slug: string;
  name: string;
  role: string;
  category: TeamCategory;
  accent: (typeof ACCENTS)[number];
  imageUrl: string | null;
  socials: TeamSocials;
}

export interface TeamMember {
  id: string;
  slug: string;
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
    tenure: tenureSchema.optional(),
    imageUrl: z.string().trim().max(1000).nullable().optional(),
    socials: socialsSchema.optional(),
    sortOrder: z.number().int().min(0).max(100_000).optional(),
    published: z.boolean().optional(),
  })
  .strict();

export const teamMemberInput = teamMemberFields;

export const teamMemberPatch = teamMemberFields
  .partial()
  .refine((body) => Object.keys(body).length > 0, 'Provide at least one field to update');

export type TeamMemberInput = z.infer<typeof teamMemberFields>;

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

function toObjectId(id: string): ObjectId | null {
  return ObjectId.isValid(id) ? ObjectId.createFromHexString(id) : null;
}

export interface TenureScope {
  tenure: string | null;
}

function scoped(scope: TenureScope): Record<string, unknown> {
  return scope.tenure === null ? {} : { tenure: scope.tenure };
}

export async function getTeamMembers(scope: TenureScope): Promise<TeamMember[]> {
  const docs = await (await team())
    .find({ ...scoped(scope), published: true })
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

export async function createTeamMember(
  input: TeamMemberInput,
  { session }: { session?: ClientSession } = {},
): Promise<TeamMember> {
  const now = new Date();
  const doc = {
    slug: input.slug,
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

export async function deleteTeamMember(id: string): Promise<{ imageUrl: string | null } | null> {
  const _id = toObjectId(id);
  if (!_id) return null;

  const doc = await (await team()).findOneAndDelete(
    { _id },
    { projection: { imageUrl: 1 } },
  );
  return doc ? { imageUrl: doc.imageUrl ?? null } : null;
}
