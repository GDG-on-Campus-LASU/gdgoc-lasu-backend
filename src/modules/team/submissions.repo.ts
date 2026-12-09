/**
 * Team submissions content layer.
 *
 * A submission is not a team member. It lands in its own collection, and a
 * lead publishes it — see the comment on `team_submissions` in db/schema.mjs
 * for why mixing unreviewed public input into `team_members` is a trap.
 *
 * Approval is deliberately a copy rather than a translation: the socials are
 * stored under the same bare names a member uses, so nothing has to be
 * remapped at the point where a mistake would publish the wrong thing.
 */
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

/** Where an approved photo ends up. */
const TEAM_PREFIX = 'team';

// ── validation ──────────────────────────────────────────────────────────────

/**
 * The form posts multipart, so every value arrives as a string and the socials
 * arrive flattened as `social_github` and friends.
 *
 * `socialUrl` is reused from the member schema rather than rewritten: it
 * rejects `javascript:` URLs, which Zod's `.url()` on its own does not, and
 * these end up in href attributes on a public page.
 */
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

/**
 * Drops empty strings before validation.
 *
 * An untouched optional input posts as `""`, which is neither absent nor a
 * valid URL — without this, leaving the LinkedIn field blank would be a 400.
 * Storing `""` instead would put an empty href on the page.
 */
export function compactFields(body: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(body)) {
    if (typeof value === 'string' && value.trim() === '') continue;
    out[key] = value;
  }
  return out;
}

/** `social_github` -> `socials.github`, matching the member shape exactly. */
function toSocials(input: SubmissionInput): TeamSocials {
  const socials: TeamSocials = {};
  if (input.social_linkedin) socials.linkedin = input.social_linkedin;
  if (input.social_github) socials.github = input.social_github;
  if (input.social_twitter) socials.twitter = input.social_twitter;
  if (input.social_instagram) socials.instagram = input.social_instagram;
  if (input.social_website) socials.website = input.social_website;
  return socials;
}

/** What a lead may override at approval — what the submitter could not set. */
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
    /**
     * Normally the session the submission was stamped with. Overridable for
     * the case where somebody submitted while the wrong session was open.
     */
    tenure: tenureSchema.optional(),
  })
  .strict();

export const rejectionInput = z
  .object({ reviewNote: z.string().trim().max(1000).optional() })
  .strict();

export const statusQuery = z.enum([...SUBMISSION_STATUSES, 'all']).optional();

/** The review queue is filtered by session too, once there is more than one. */
export const submissionTenureQuery = tenureFilter;

// ── mapping ─────────────────────────────────────────────────────────────────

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

/**
 * The admin view of a submission.
 *
 * `email`, `submitterIp` and `reviewedBy` are in here, which is why every
 * route that returns this shape is admin-only. The public endpoint answers
 * with `{ submitted: true }` and never this.
 */
export interface Submission {
  id: string;
  memberId: string | null;
  name: string;
  role: string;
  category: string;
  email: string;
  /** The session this submission is for, stamped by the API. */
  tenure: string;
  socials: TeamSocials;
  imageUrl: string | null;
  note: string;
  status: SubmissionStatus;
  reviewNote: string;
  reviewedAt: string | null;
  /** The admin who reviewed it: their email, or `api-token` for a script. */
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

// ── slug and accent, assigned at approval ───────────────────────────────────

/** A name to a slug candidate: "Adá Lovelace!" -> "ada-lovelace". */
export function slugify(value: string): string {
  const base = value
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 90)
    // The slice can leave a trailing hyphen, which the slug pattern rejects.
    .replace(/-+$/, '');
  return base || 'member';
}

/**
 * The first free slug in the `base`, `base-2`, `base-3` … sequence.
 *
 * Deriving silently is fine; refusing an approval because two people share a
 * name is not. The unique index is still the backstop — two approvals racing
 * here would both see the same slug free, and the loser gets a 409.
 *
 * Only collisions *within the session* count. Somebody re-elected keeps their
 * slug in the new session rather than becoming "ada-lovelace-2".
 */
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

/** Keeps the four brand colours roughly even across the session's directory. */
async function balancedAccent(tenure: string, session?: ClientSession): Promise<Accent> {
  const count = await (await members()).countDocuments({ tenure }, { session });
  return ACCENTS[count % ACCENTS.length] ?? 'blue';
}

// ── reads ───────────────────────────────────────────────────────────────────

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

/** For the friendly 409 before anything is uploaded or written. */
export async function hasPendingSubmission(email: string): Promise<boolean> {
  const found = await (await submissions()).findOne(
    { email, status: 'pending' },
    { projection: { _id: 1 } },
  );
  return found !== null;
}

// ── writes ──────────────────────────────────────────────────────────────────

/** Records a submission. Returns nothing: the caller must not echo it back. */
export async function createSubmission(
  input: SubmissionInput,
  extra: { imageUrl: string | null; submitterIp: string | null },
): Promise<void> {
  const now = new Date();

  /**
   * Stamped from the setting, never taken from the request. Which year's team
   * is being collected is not the submitter's call, for the same reason the
   * slug and the accent are not.
   */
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
    // The partial unique index on (email) where status = pending. Two requests
    // can pass hasPendingSubmission() at once; only one gets to insert.
    if (isDuplicateKey(error)) {
      throw new ConflictError('You already have a submission awaiting review.');
    }
    throw error;
  }
}

export interface ApprovalResult {
  member: TeamMember;
}

/**
 * Approves a submission: creates or updates the member, and marks the
 * submission, in one transaction.
 *
 * Those two writes have to agree. A member created without the submission
 * being marked approved could be approved again, and the second approval would
 * create a duplicate person on the team page.
 *
 * The photo is moved *after* the transaction commits, not inside it. Cloudinary
 * is not part of the transaction, so a rename done first would leave the
 * submission pointing at a path that no longer exists if the commit then
 * failed. Doing it afterwards means the worst case is an approved member whose
 * photo is still filed under `submissions/` — untidy, but it serves.
 */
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

  // A memberId can dangle: Mongo has no foreign keys, so a member deleted
  // since the lead linked them leaves the id pointing at nothing. Treat that
  // as "add a new member", which is what ON DELETE SET NULL did in SQL.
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

  // Tidy-up, all best-effort and none of it able to fail the approval.
  const moved = await renameImage(member.image, TEAM_PREFIX);
  if (moved) {
    await updateTeamMember(member.id, { imageUrl: moved });
    await collection.updateOne({ _id }, { $set: { imageUrl: moved, updatedAt: new Date() } });
    member.image = moved;
  }

  // Replacing a linked member's photo orphans the old one, exactly as a PATCH
  // through /team would.
  if (previousImage && previousImage !== member.image) await removeImage(previousImage);

  return { member };
}

/** Stamps the submission as approved and links it to the member it produced. */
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
        // It was only ever there for rate limiting, and the submission is no
        // longer a candidate for abuse triage once it is accepted.
        submitterIp: null,
      },
      // A previously rejected submission would otherwise keep expiring.
      $unset: { rejectedAt: '' },
    },
    { session },
  );
}

/**
 * Rejects a submission and deletes its photo.
 *
 * `rejectedAt` starts the 30-day TTL described in db/schema.mjs, so the email
 * address does not sit here indefinitely.
 */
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
        // The image is about to be deleted, so the record must not keep
        // pointing at a URL that no longer serves.
        imageUrl: null,
      },
    },
    { returnDocument: 'before' },
  );

  if (!doc) return false;
  await removeImage(doc.imageUrl);
  return true;
}

/** Hard delete, for clearing out spam. */
export async function deleteSubmission(id: string): Promise<boolean> {
  const _id = toObjectId(id);
  if (!_id) return false;

  const doc = await (await submissions()).findOneAndDelete({ _id }, { projection: { imageUrl: 1 } });
  if (!doc) return false;

  await removeImage(doc.imageUrl);
  return true;
}
