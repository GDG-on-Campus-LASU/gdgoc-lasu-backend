/**
 * Blog submissions content layer.
 *
 * A submission is not a post. It lives in its own collection; approval creates
 * the post. Every status change is guarded in the query filter, so two requests
 * racing each other cannot both win.
 */
import { ObjectId, type Filter } from 'mongodb';
import { z } from 'zod';
import { COLLECTIONS, getCollection, withTransaction } from '../../db.js';
import { ConflictError, HttpError, NotFoundError } from '../../lib/errors.js';
import {
  availablePostSlug,
  insertPost,
  renderMarkdown,
  slugField,
  type PostMeta,
} from './repo.js';

export const SUBMISSION_STATUSES = ['draft', 'pending', 'changes_requested', 'approved', 'rejected'] as const;
export type SubmissionStatus = (typeof SUBMISSION_STATUSES)[number];

/** Statuses that count towards the open-work cap, and that an author may delete. */
const OPEN: SubmissionStatus[] = ['draft', 'pending', 'changes_requested'];
const EDITABLE: SubmissionStatus[] = ['draft', 'changes_requested'];
const MAX_OPEN = 5;

// ── validation ──────────────────────────────────────────────────────────────

// `.optional()`, never `.default()`: a default would survive `.partial()` and
// reset fields on an empty PATCH.
const title = z.string().trim().min(1).max(250);
const excerpt = z.string().trim().max(600);
const category = z.string().trim().min(1).max(80);
const tags = z.array(z.string().trim().min(1).max(60)).max(25);
const markdown = z.string().min(1).max(200_000);

export const submissionInput = z
  .object({
    title,
    excerpt: excerpt.optional(),
    category,
    tags: tags.optional(),
    markdown,
    /** false (default) saves a draft; true saves and sends for review. */
    submit: z.boolean().optional(),
  })
  .strict();

export const submissionPatch = submissionInput
  .omit({ submit: true })
  .partial()
  .refine((b) => Object.keys(b).length > 0, 'Provide at least one field to update');

export const approvalInput = z
  .object({
    slug: slugField.optional(),
    category: category.optional(),
    tags: tags.optional(),
    excerpt: excerpt.optional(),
    date: z.iso.date().nullable().optional(),
    publish: z.boolean().optional(),
  })
  .strict();

export const changesInput = z.object({ reviewNote: z.string().trim().min(1).max(1000) }).strict();
export const rejectionInput = z.object({ reviewNote: z.string().trim().max(1000).optional() }).strict();
export const statusQuery = z.enum([...SUBMISSION_STATUSES, 'all']).optional();

// ── mapping ─────────────────────────────────────────────────────────────────

export interface SubmissionDoc {
  _id: ObjectId;
  title: string;
  excerpt: string;
  category: string;
  tags: string[];
  markdown: string;
  authorEmail: string;
  authorName: string;
  status: SubmissionStatus;
  reviewNote: string;
  submittedAt: Date | null;
  reviewedAt: Date | null;
  reviewedBy: string | null;
  postSlug: string | null;
  rejectedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

/** What an author sees. No email, and no word on which admin decided. */
function toOwn(doc: SubmissionDoc, withMarkdown: boolean) {
  return {
    id: doc._id.toHexString(),
    title: doc.title,
    excerpt: doc.excerpt,
    category: doc.category,
    tags: doc.tags,
    ...(withMarkdown ? { markdown: doc.markdown } : {}),
    status: doc.status,
    reviewNote: doc.reviewNote,
    postSlug: doc.postSlug ?? null,
    submittedAt: doc.submittedAt?.toISOString() ?? null,
    createdAt: doc.createdAt.toISOString(),
    updatedAt: doc.updatedAt.toISOString(),
  };
}

/** Admin-only: carries the author's and reviewer's emails. */
function toAdmin(doc: SubmissionDoc, withMarkdown: boolean, words = wordCount(doc.markdown)) {
  return {
    ...toOwn(doc, withMarkdown),
    authorName: doc.authorName,
    authorEmail: doc.authorEmail,
    reviewedAt: doc.reviewedAt?.toISOString() ?? null,
    reviewedBy: doc.reviewedBy ?? null,
    readingTime: Math.max(1, Math.round(words / 200)),
  };
}

const LIST_LIMIT = 100;

function wordCount(markdown: string): number {
  return markdown.trim().split(/\s+/).filter(Boolean).length;
}

const submissions = () => getCollection<SubmissionDoc>(COLLECTIONS.postSubmissions);

const missing = () => new NotFoundError('No such submission.');

function toObjectId(id: string): ObjectId {
  if (!/^[a-f0-9]{24}$/i.test(id)) throw missing();
  return ObjectId.createFromHexString(id);
}

function describe(status: SubmissionStatus): string {
  return {
    draft: 'still a draft',
    pending: 'awaiting review',
    changes_requested: 'waiting for changes',
    approved: 'already approved',
    rejected: 'rejected',
  }[status];
}

/**
 * A guarded update matched nothing. Works out why: not there (or not theirs),
 * which is a 404, or in the wrong state, which is a 409.
 */
async function refusal(filter: Filter<SubmissionDoc>, action: string): Promise<HttpError> {
  const doc = await (await submissions()).findOne(filter, { projection: { status: 1 } });
  return doc ? new ConflictError(`That post is ${describe(doc.status)} and can't be ${action}.`) : missing();
}

// ── author ──────────────────────────────────────────────────────────────────

export async function createSubmission(
  input: z.infer<typeof submissionInput>,
  user: { email: string; name: string },
) {
  const collection = await submissions();

  // Count then insert: two simultaneous creates could both pass. The write rate
  // limit keeps the overshoot small.
  const open = await collection.countDocuments({ authorEmail: user.email, status: { $in: OPEN } });
  if (open >= MAX_OPEN) {
    throw new ConflictError(`You already have ${MAX_OPEN} unfinished posts. Finish or delete one first.`);
  }

  const now = new Date();
  const doc: SubmissionDoc = {
    _id: new ObjectId(),
    title: input.title,
    excerpt: input.excerpt ?? '',
    category: input.category,
    tags: input.tags ?? [],
    markdown: input.markdown,
    authorEmail: user.email,
    authorName: user.name,
    status: input.submit ? 'pending' : 'draft',
    reviewNote: '',
    submittedAt: input.submit ? now : null,
    reviewedAt: null,
    reviewedBy: null,
    postSlug: null,
    createdAt: now,
    updatedAt: now,
  };
  await collection.insertOne(doc);
  return toOwn(doc, true);
}

export async function getOwnSubmissions(email: string) {
  const docs = await (await submissions())
    .find({ authorEmail: email }, { projection: { markdown: 0 } })
    .sort({ updatedAt: -1 })
    .limit(LIST_LIMIT)
    .toArray();
  return docs.map((doc) => toOwn(doc, false));
}

export async function getOwnSubmission(id: string, email: string) {
  const doc = await (await submissions()).findOne({ _id: toObjectId(id), authorEmail: email });
  if (!doc) throw missing();
  return toOwn(doc, true);
}

export async function updateOwnSubmission(id: string, email: string, patch: z.infer<typeof submissionPatch>) {
  const own = { _id: toObjectId(id), authorEmail: email };
  const doc = await (await submissions()).findOneAndUpdate(
    { ...own, status: { $in: EDITABLE } },
    { $set: { ...patch, updatedAt: new Date() } },
    { returnDocument: 'after' },
  );
  if (!doc) throw await refusal(own, 'edited. Withdraw it first if it is awaiting review');
  return toOwn(doc, true);
}

export async function submitOwnSubmission(id: string, email: string) {
  const own = { _id: toObjectId(id), authorEmail: email };
  const now = new Date();
  const doc = await (await submissions()).findOneAndUpdate(
    // Completeness is part of the filter: a blank title or body cannot be sent.
    { ...own, status: { $in: EDITABLE }, title: /\S/, markdown: /\S/ },
    { $set: { status: 'pending', submittedAt: now, reviewNote: '', updatedAt: now } },
    { returnDocument: 'after' },
  );
  if (doc) return toOwn(doc, false);

  const current = await (await submissions()).findOne(own);
  if (current && EDITABLE.includes(current.status)) {
    throw new HttpError(400, 'Add a title and some content before submitting.');
  }
  throw await refusal(own, 'submitted');
}

/** Pulls a post out of the review queue, back to draft. Nothing is deleted. */
export async function withdrawOwnSubmission(id: string, email: string) {
  const own = { _id: toObjectId(id), authorEmail: email };
  const doc = await (await submissions()).findOneAndUpdate(
    { ...own, status: 'pending' },
    { $set: { status: 'draft', submittedAt: null, updatedAt: new Date() } },
    { returnDocument: 'after' },
  );
  if (!doc) throw await refusal(own, 'withdrawn');
  return toOwn(doc, false);
}

export async function deleteOwnSubmission(id: string, email: string): Promise<void> {
  const own = { _id: toObjectId(id), authorEmail: email };
  const { deletedCount } = await (await submissions()).deleteOne({ ...own, status: { $in: OPEN } });
  if (!deletedCount) throw await refusal(own, 'deleted');
}

// ── admin ───────────────────────────────────────────────────────────────────

export async function getSubmissions(status: SubmissionStatus | 'all') {
  const docs = await (await submissions())
    .aggregate<SubmissionDoc & { words: number }>([
      { $match: status === 'all' ? {} : { status } },
      { $sort: { submittedAt: -1, updatedAt: -1 } },
      { $limit: LIST_LIMIT },
      { $addFields: { words: { $size: { $regexFindAll: { input: '$markdown', regex: /\S+/ } } } } },
      { $project: { markdown: 0 } },
    ])
    .toArray();
  return docs.map((doc) => toAdmin(doc, false, doc.words));
}

export async function getSubmission(id: string) {
  const doc = await (await submissions()).findOne({ _id: toObjectId(id) });
  if (!doc) throw missing();
  return { ...toAdmin(doc, true), html: renderMarkdown(doc.markdown) };
}

/**
 * On their own post an admin is an ordinary author: no approving, rejecting,
 * requesting changes or admin-deleting. The machine token ("api-token") never
 * matches an email, so scripts are exempt. authorEmail never changes, so
 * reading it ahead of the guarded write is safe.
 */
async function assertNotOwn(_id: ObjectId, reviewedBy: string): Promise<void> {
  const doc = await (await submissions()).findOne({ _id }, { projection: { authorEmail: 1 } });
  if (!doc) throw missing();
  if (doc.authorEmail === reviewedBy) throw new HttpError(403, 'You cannot review your own post.');
}

/** A title to a slug candidate. */
function slugify(value: string): string {
  const base = value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '') // drop accents, so "Adá" stays "ada"
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 90)
    .replace(/-+$/, '');
  return base || 'post';
}

/** Creates the post and marks the submission approved, in one transaction. */
export async function approveSubmission(
  id: string,
  overrides: z.infer<typeof approvalInput>,
  reviewedBy: string,
): Promise<PostMeta> {
  const _id = toObjectId(id);
  await assertNotOwn(_id, reviewedBy);
  const collection = await submissions();

  return withTransaction(async (session) => {
    const now = new Date();
    // Claim it first. A second approval conflicts here, is retried by the
    // driver, then finds it is no longer pending.
    const submission = await collection.findOneAndUpdate(
      { _id, status: 'pending' },
      {
        $set: { status: 'approved', reviewedAt: now, reviewedBy, updatedAt: now },
        $unset: { rejectedAt: '' },
      },
      { session, returnDocument: 'after' },
    );
    if (!submission) throw await refusal({ _id }, 'approved');

    const slug = overrides.slug ?? (await availablePostSlug(slugify(submission.title), session));

    // Throwing here aborts the transaction, so the claim is undone too.
    const post = await insertPost(
      {
        _id: slug,
        title: submission.title,
        excerpt: overrides.excerpt ?? submission.excerpt,
        category: overrides.category ?? submission.category,
        tags: overrides.tags ?? submission.tags,
        markdown: submission.markdown,
        author: submission.authorName,
        draft: overrides.publish === false,
        publishedOn: overrides.date ?? new Date().toISOString().slice(0, 10),
        submissionId: _id,
        createdAt: now,
        updatedAt: now,
      },
      session,
    );

    await collection.updateOne({ _id }, { $set: { postSlug: slug } }, { session });
    return post;
  });
}

export async function requestChanges(id: string, reviewNote: string, reviewedBy: string) {
  const _id = toObjectId(id);
  await assertNotOwn(_id, reviewedBy);
  const now = new Date();
  const doc = await (await submissions()).findOneAndUpdate(
    { _id, status: 'pending' },
    { $set: { status: 'changes_requested', reviewNote, reviewedAt: now, reviewedBy, updatedAt: now } },
    { returnDocument: 'after' },
  );
  if (!doc) throw await refusal({ _id }, 'sent back for changes');
  return toAdmin(doc, false);
}

/** `rejectedAt` starts the 30-day TTL, so the email does not sit here forever. */
export async function rejectSubmission(id: string, reviewNote: string, reviewedBy: string): Promise<void> {
  const _id = toObjectId(id);
  await assertNotOwn(_id, reviewedBy);
  const now = new Date();
  const { matchedCount } = await (await submissions()).updateOne(
    { _id, status: 'pending' },
    { $set: { status: 'rejected', reviewNote, reviewedAt: now, reviewedBy, rejectedAt: now, updatedAt: now } },
  );
  if (!matchedCount) throw await refusal({ _id }, 'rejected');
}

/** Hard delete, for clearing out spam. */
export async function deleteSubmission(id: string, reviewedBy: string): Promise<void> {
  const _id = toObjectId(id);
  await assertNotOwn(_id, reviewedBy);
  const { deletedCount } = await (await submissions()).deleteOne({ _id });
  if (!deletedCount) throw missing();
}
