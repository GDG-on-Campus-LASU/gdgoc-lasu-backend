import { ObjectId, type ClientSession } from 'mongodb';
import { z } from 'zod';
import { COLLECTIONS, getCollection, isDuplicateKey, withTransaction } from '../../db.js';
import { ConflictError, NotFoundError } from '../../lib/errors.js';
import { ACCENTS, type Accent } from '../../lib/accents.js';
import { getTenureSettings, tenure as tenureSchema, tenureFilter } from '../tenure/repo.js';
import { renameImage, removeImage } from '../../lib/uploads.js';
import {
  TEAM_CATEGORIES,
  createTeamMember,
  getTeamMemberById,
  socialUrl,
  socialsSchema,
  updateTeamMember,
  type TeamCategory,
  type TeamMember,
  type TeamSocials,
} from './repo.js';

export const SUBMISSION_STATUSES = ['pending', 'approved', 'rejected'] as const;
export type SubmissionStatus = (typeof SUBMISSION_STATUSES)[number];

const TEAM_PREFIX = 'team';

export const submissionInput = z
  .object({
    name: z.string().trim().min(1).max(160),
    role: z.string().trim().min(1).max(160),
    category: z.enum(TEAM_CATEGORIES),
    email: z.email().max(200),
    note: z.string().trim().max(1000).optional(),
    social_linkedin: socialUrl.optional(),
    social_github: socialUrl.optional(),
    social_twitter: socialUrl.optional(),
    social_instagram: socialUrl.optional(),
    social_website: socialUrl.optional(),
  })
  .strict();

export type SubmissionInput = z.infer<typeof submissionInput>;

export function compactFields(body: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(body)) {
    if (typeof value === 'string' && value.trim() === '') continue;
    out[key] = value;
  }
  return out;
}

function toSocials(input: SubmissionInput): TeamSocials {
  const socials: TeamSocials = {};
  if (input.social_linkedin) socials.linkedin = input.social_linkedin;
  if (input.social_github) socials.github = input.social_github;
  if (input.social_twitter) socials.twitter = input.social_twitter;
  if (input.social_instagram) socials.instagram = input.social_instagram;
  if (input.social_website) socials.website = input.social_website;
  return socials;
}

export const approvalInput = z
  .object({
    slug: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Must be lowercase words joined by single hyphens')
      .optional(),
    accent: z.enum(ACCENTS).optional(),
    sortOrder: z.number().int().min(0).max(100_000).optional(),
    role: z.string().trim().min(1).max(160).optional(),
    tenure: tenureSchema.optional(),
  })
  .strict();

export const rejectionInput = z
  .object({ reviewNote: z.string().trim().max(1000).optional() })
  .strict();

export const statusQuery = z.enum([...SUBMISSION_STATUSES, 'all']).optional();

export const submissionTenureQuery = tenureFilter;

export interface SubmissionDoc {
  _id: ObjectId;
  memberId: ObjectId | null;
  name: string;
  role: string;
  category: TeamCategory;
  email: string;
  tenure: string;
  socials: TeamSocials;
  imageUrl: string | null;
  note: string;
  status: SubmissionStatus;
  reviewNote: string;
  reviewedAt: Date | null;
  reviewedBy: string | null;
  rejectedAt?: Date;
  submitterIp: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface Submission {
  id: string;
  memberId: string | null;
  name: string;
  role: string;
  category: string;
  email: string;
  tenure: string;
  socials: TeamSocials;
  imageUrl: string | null;
  note: string;
  status: SubmissionStatus;
  reviewNote: string;
  reviewedAt: string | null;
  reviewedBy: string | null;
  submitterIp: string | null;
  createdAt: string;
  updatedAt: string;
}

function fromDoc(doc: SubmissionDoc): Submission {
  return {
    id: doc._id.toHexString(),
    memberId: doc.memberId ? doc.memberId.toHexString() : null,
    name: doc.name,
    role: doc.role,
    category: doc.category,
    email: doc.email,
    tenure: doc.tenure,
    socials: doc.socials ?? {},
    imageUrl: doc.imageUrl ?? null,
    note: doc.note,
    status: doc.status,
    reviewNote: doc.reviewNote,
    reviewedAt: doc.reviewedAt ? doc.reviewedAt.toISOString() : null,
    reviewedBy: doc.reviewedBy ?? null,
    submitterIp: doc.submitterIp ?? null,
    createdAt: doc.createdAt.toISOString(),
    updatedAt: doc.updatedAt.toISOString(),
  };
}

const submissions = () => getCollection<SubmissionDoc>(COLLECTIONS.submissions);
const members = () => getCollection<{ _id: ObjectId; slug: string; tenure: string }>(COLLECTIONS.team);

function toObjectId(id: string): ObjectId | null {
  return ObjectId.isValid(id) ? ObjectId.createFromHexString(id) : null;
}

export function slugify(value: string): string {
  const base = value
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 90)
    .replace(/-+$/, '');
  return base || 'member';
}

async function availableSlug(
  base: string,
  tenure: string,
  session?: ClientSession,
): Promise<string> {
  const collection = await members();

  for (let suffix = 1; suffix <= 50; suffix += 1) {
    const candidate = suffix === 1 ? base : `${base}-${suffix}`;
    const taken = await collection.findOne({ tenure, slug: candidate }, { session });
    if (!taken) return candidate;
  }

  throw new ConflictError(
    `Could not derive a free slug from "${base}". Pass an explicit "slug" to approve this submission.`,
  );
}

async function balancedAccent(tenure: string, session?: ClientSession): Promise<Accent> {
  const count = await (await members()).countDocuments({ tenure }, { session });
  return ACCENTS[count % ACCENTS.length] ?? 'blue';
}

export async function getSubmissions(
  status: SubmissionStatus | 'all' = 'pending',
  tenure: string | null = null,
): Promise<Submission[]> {
  const docs = await (await submissions())
    .find({
      ...(status === 'all' ? {} : { status }),
      ...(tenure === null ? {} : { tenure }),
    })
    .sort({ createdAt: -1 })
    .toArray();
  return docs.map(fromDoc);
}

export async function getSubmissionById(id: string): Promise<Submission | null> {
  const _id = toObjectId(id);
  if (!_id) return null;

  const doc = await (await submissions()).findOne({ _id });
  return doc ? fromDoc(doc) : null;
}

export async function hasPendingSubmission(email: string): Promise<boolean> {
  const found = await (await submissions()).findOne(
    { email, status: 'pending' },
    { projection: { _id: 1 } },
  );
  return found !== null;
}

export async function createSubmission(
  input: SubmissionInput,
  extra: { imageUrl: string | null; submitterIp: string | null },
): Promise<void> {
  const now = new Date();

  const { openForSubmissions } = await getTenureSettings();

  const doc = {
    memberId: null,
    name: input.name,
    role: input.role,
    category: input.category,
    email: input.email,
    tenure: openForSubmissions,
    socials: toSocials(input),
    imageUrl: extra.imageUrl,
    note: input.note ?? '',
    status: 'pending' as const,
    reviewNote: '',
    reviewedAt: null,
    reviewedBy: null,
    submitterIp: extra.submitterIp,
    createdAt: now,
    updatedAt: now,
  };

  try {
    await (await submissions()).insertOne(doc as SubmissionDoc);
  } catch (error) {
    if (isDuplicateKey(error)) {
      throw new ConflictError('You already have a submission awaiting review.');
    }
    throw error;
  }
}

export interface ApprovalResult {
  member: TeamMember;
}

export async function approveSubmission(
  id: string,
  overrides: z.infer<typeof approvalInput>,
  reviewedBy: string,
): Promise<ApprovalResult> {
  const _id = toObjectId(id);
  if (!_id) throw new NotFoundError('No such submission.');

  const collection = await submissions();
  const existing = await collection.findOne({ _id });
  if (!existing) throw new NotFoundError('No such submission.');

  if (existing.status === 'approved') {
    throw new ConflictError('That submission has already been approved.');
  }

  const linked = existing.memberId ? await getTeamMemberById(existing.memberId.toHexString()) : null;

  const role = overrides.role ?? existing.role;
  const socials = existing.socials ?? {};
  const tenure = overrides.tenure ?? existing.tenure;

  const { member, previousImage } = await withTransaction(async (session) => {
    if (linked) {
      const patch = {
        name: existing.name,
        role,
        category: existing.category,
        tenure,
        socials,
        imageUrl: existing.imageUrl,
        ...(overrides.slug ? { slug: overrides.slug } : {}),
        ...(overrides.accent ? { accent: overrides.accent } : {}),
        ...(overrides.sortOrder !== undefined ? { sortOrder: overrides.sortOrder } : {}),
      };
      const updated = await updateTeamMember(linked.id, patch, { session });
      if (!updated) throw new NotFoundError('No such team member.');

      await markApproved(collection, _id, ObjectId.createFromHexString(updated.id), reviewedBy, session);
      return { member: updated, previousImage: linked.image ?? null };
    }

    const slug = overrides.slug ?? (await availableSlug(slugify(existing.name), tenure, session));
    const accent = overrides.accent ?? (await balancedAccent(tenure, session));

    const created = await createTeamMember(
      {
        slug,
        name: existing.name,
        role,
        category: existing.category,
        accent,
        tenure,
        imageUrl: existing.imageUrl,
        socials,
        sortOrder: overrides.sortOrder ?? 0,
        published: true,
      },
      { session },
    );

    await markApproved(collection, _id, ObjectId.createFromHexString(created.id), reviewedBy, session);
    return { member: created, previousImage: null };
  });

  const moved = await renameImage(member.image, TEAM_PREFIX);
  if (moved) {
    await updateTeamMember(member.id, { imageUrl: moved });
    await collection.updateOne({ _id }, { $set: { imageUrl: moved, updatedAt: new Date() } });
    member.image = moved;
  }

  if (previousImage && previousImage !== member.image) await removeImage(previousImage);

  return { member };
}

async function markApproved(
  collection: Awaited<ReturnType<typeof submissions>>,
  _id: ObjectId,
  memberId: ObjectId,
  reviewedBy: string,
  session: ClientSession,
): Promise<void> {
  await collection.updateOne(
    { _id },
    {
      $set: {
        status: 'approved',
        memberId,
        reviewedAt: new Date(),
        reviewedBy,
        updatedAt: new Date(),
        submitterIp: null,
      },
      $unset: { rejectedAt: '' },
    },
    { session },
  );
}

export async function rejectSubmission(
  id: string,
  reviewNote: string,
  reviewedBy: string,
): Promise<boolean> {
  const _id = toObjectId(id);
  if (!_id) return false;

  const now = new Date();
  const doc = await (await submissions()).findOneAndUpdate(
    { _id },
    {
      $set: {
        status: 'rejected',
        reviewNote,
        reviewedAt: now,
        reviewedBy,
        rejectedAt: now,
        updatedAt: now,
        imageUrl: null,
      },
    },
    { returnDocument: 'before' },
  );

  if (!doc) return false;
  await removeImage(doc.imageUrl);
  return true;
}

export async function deleteSubmission(id: string): Promise<boolean> {
  const _id = toObjectId(id);
  if (!_id) return false;

  const doc = await (await submissions()).findOneAndDelete({ _id }, { projection: { imageUrl: 1 } });
  if (!doc) return false;

  await removeImage(doc.imageUrl);
  return true;
}
