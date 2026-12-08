/**
 * Blog content layer.
 *
 * Markdown is what gets stored; HTML is rendered on read. That ordering is
 * deliberate — a fix to the sanitiser then applies retroactively to every post
 * already stored, which would not be true if rendered HTML were stored.
 *
 * SECURITY: clients drop `html` straight into a page (the website uses
 * dangerouslySetInnerHTML). Markdown permits raw HTML, so without the
 * rehype-sanitize step below, any post author — or anyone who got hold of the
 * admin token — could store a <script> tag and run it on every visitor. The
 * API sanitises centrally so that every client, present and future, inherits
 * the protection rather than each having to remember it.
 */
import { z } from 'zod';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import remarkRehype from 'remark-rehype';
import rehypeSanitize, { defaultSchema, type Options as SanitizeSchema } from 'rehype-sanitize';
import rehypeStringify from 'rehype-stringify';
import { COLLECTIONS, getCollection, isDuplicateKey } from '../../db.js';
import { ConflictError } from '../../lib/errors.js';
import { toIsoDay } from '../../lib/dates.js';

export interface PostMeta {
  slug: string;
  title: string;
  excerpt: string;
  /** ISO date string, e.g. "2026-11-28". */
  date: string;
  author: string;
  category: string;
  tags: string[];
  /** Minutes, estimated from word count. */
  readingTime: number;
  /** Hidden from listings and from the sitemap while true. */
  draft: boolean;
}

export interface Post extends PostMeta {
  html: string;
}

// ── rendering ───────────────────────────────────────────────────────────────

/**
 * rehype-sanitize's default schema, which already drops <script>, event
 * handlers and javascript: URLs, plus the few extras our own posts use.
 */
const sanitizeSchema: SanitizeSchema = {
  ...defaultSchema,
  attributes: {
    ...defaultSchema.attributes,
    // Syntax-highlighting and GFM task lists need these through.
    code: [...(defaultSchema.attributes?.code ?? []), ['className', /^language-./]],
    input: [...(defaultSchema.attributes?.input ?? []), 'checked', 'disabled', 'type'],
  },
};

const processor = unified()
  .use(remarkParse)
  .use(remarkGfm)
  // allowDangerousHtml lets raw HTML through remark so that rehype-sanitize
  // can inspect and strip it. Without it, raw HTML is silently dropped — safe,
  // but it would also eat legitimate inline markup in older posts.
  .use(remarkRehype, { allowDangerousHtml: true })
  .use(rehypeSanitize, sanitizeSchema)
  .use(rehypeStringify);

/** Markdown to sanitised HTML. */
export function renderMarkdown(markdown: string): string {
  return String(processor.processSync(markdown));
}

function estimateReadingTime(markdown: string): number {
  const words = markdown.trim().split(/\s+/).filter(Boolean).length;
  return Math.max(1, Math.round(words / 200));
}

// ── validation ──────────────────────────────────────────────────────────────

const postFields = z
  .object({
    slug: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Must be lowercase words joined by single hyphens'),
    title: z.string().trim().min(1).max(250),
    excerpt: z.string().trim().max(600).optional(),
    date: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected an ISO day, YYYY-MM-DD')
      .nullable()
      .optional(),
    author: z.string().trim().min(1).max(160).optional(),
    category: z.string().trim().min(1).max(80).optional(),
    tags: z.array(z.string().trim().min(1).max(60)).max(25).optional(),
    markdown: z.string().min(1).max(200_000),
    draft: z.boolean().optional(),
  })
  .strict();

export const postInput = postFields;

/** PATCH: every field optional; `slug` is the document key and is not movable. */
export const postPatch = postFields
  .omit({ slug: true })
  .partial()
  .refine((body) => Object.keys(body).length > 0, 'Provide at least one field to update');

export type PostInput = z.infer<typeof postFields>;

// ── mapping ─────────────────────────────────────────────────────────────────

/**
 * The stored document. `_id` is the slug.
 *
 * `publishedOn` is an ISO day string rather than a BSON date, for the same
 * reason the event dates are: a publication day is a calendar day, and storing
 * it as an instant shifts it across time zones. Descending sort puts missing
 * dates last on its own, which is the ordering the listing wants.
 */
export interface PostDoc {
  _id: string;
  title: string;
  excerpt: string;
  publishedOn: string | null;
  author: string;
  category: string;
  tags: string[];
  markdown: string;
  draft: boolean;
  createdAt: Date;
  updatedAt: Date;
}

function metaFromDoc(doc: PostDoc): PostMeta {
  return {
    slug: doc._id,
    title: doc.title,
    excerpt: doc.excerpt,
    date: toIsoDay(doc.publishedOn) ?? '',
    author: doc.author,
    category: doc.category,
    tags: doc.tags ?? [],
    readingTime: estimateReadingTime(doc.markdown),
    draft: doc.draft,
  };
}

const posts = () => getCollection<PostDoc>(COLLECTIONS.posts);

// ── reads ───────────────────────────────────────────────────────────────────

/** Published posts, newest first. Drafts excluded unless `includeDrafts`. */
export async function getAllPosts({ includeDrafts = false } = {}): Promise<PostMeta[]> {
  const docs = await (await posts())
    .find(includeDrafts ? {} : { draft: false })
    .sort({ publishedOn: -1, title: 1 })
    .toArray();
  return docs.map(metaFromDoc);
}

export async function getPostBySlug(slug: string): Promise<Post | null> {
  const doc = await (await posts()).findOne({ _id: slug });
  return doc ? { ...metaFromDoc(doc), html: renderMarkdown(doc.markdown) } : null;
}

/** Every slug, drafts included, for sitemap or static-params use by clients. */
export async function getAllSlugs(): Promise<string[]> {
  const docs = await (await posts()).find({}, { projection: { _id: 1 } }).toArray();
  return docs.map((doc) => doc._id);
}

/** Distinct categories across published posts, most used first. */
export async function getCategories(): Promise<string[]> {
  const counts = new Map<string, number>();
  for (const post of await getAllPosts()) {
    counts.set(post.category, (counts.get(post.category) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([name]) => name);
}

export function formatPostDate(iso: string): string {
  if (!iso) return '';
  const date = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

// ── writes ──────────────────────────────────────────────────────────────────

export async function createPost(input: PostInput): Promise<Post> {
  const now = new Date();
  const doc: PostDoc = {
    _id: input.slug,
    title: input.title,
    excerpt: input.excerpt ?? '',
    publishedOn: input.date ?? null,
    author: input.author ?? 'GDGOC LASU',
    category: input.category ?? 'Updates',
    tags: input.tags ?? [],
    markdown: input.markdown,
    draft: input.draft ?? false,
    createdAt: now,
    updatedAt: now,
  };

  try {
    await (await posts()).insertOne(doc);
    return { ...metaFromDoc(doc), html: renderMarkdown(doc.markdown) };
  } catch (error) {
    if (isDuplicateKey(error)) {
      throw new ConflictError(`A record with the slug "${input.slug}" already exists.`);
    }
    throw error;
  }
}

export async function updatePost(slug: string, patch: Partial<PostInput>): Promise<Post | null> {
  const fields: Partial<PostDoc> = {};
  if (patch.title !== undefined) fields.title = patch.title;
  if (patch.excerpt !== undefined) fields.excerpt = patch.excerpt;
  if (patch.date !== undefined) fields.publishedOn = patch.date;
  if (patch.author !== undefined) fields.author = patch.author;
  if (patch.category !== undefined) fields.category = patch.category;
  if (patch.tags !== undefined) fields.tags = patch.tags;
  if (patch.markdown !== undefined) fields.markdown = patch.markdown;
  if (patch.draft !== undefined) fields.draft = patch.draft;

  if (Object.keys(fields).length === 0) return getPostBySlug(slug);

  const doc = await (await posts()).findOneAndUpdate(
    { _id: slug },
    { $set: fields, $currentDate: { updatedAt: true } },
    { returnDocument: 'after' },
  );
  return doc ? { ...metaFromDoc(doc), html: renderMarkdown(doc.markdown) } : null;
}

export async function deletePost(slug: string): Promise<boolean> {
  const result = await (await posts()).deleteOne({ _id: slug });
  return result.deletedCount > 0;
}

/** The raw Markdown, for an edit form to load into a textarea. */
export async function getPostSource(slug: string): Promise<(PostMeta & { markdown: string }) | null> {
  const doc = await (await posts()).findOne({ _id: slug });
  return doc ? { ...metaFromDoc(doc), markdown: doc.markdown } : null;
}
