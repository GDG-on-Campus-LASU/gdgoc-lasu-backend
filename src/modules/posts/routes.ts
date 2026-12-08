/**
 * /posts — the blog.
 *
 * Two things worth knowing:
 *
 * - Drafts are not public. They are excluded from the list and 404 on direct
 *   access unless the caller holds the admin token. Pass `?includeDrafts=1`
 *   with the token to see them.
 * - `html` is sanitised server-side on every read, so a client can drop it
 *   into a page. `?source=1` returns the raw Markdown instead, for an edit
 *   form, and is admin-only — unsanitised input should never reach a browser
 *   that might render it.
 */
import { Router } from 'express';
import { asyncHandler } from '../../middleware/asyncHandler.js';
import { isAdmin, requireAdmin } from '../../middleware/auth.js';
import { HttpError, NotFoundError } from '../../lib/errors.js';
import { pathParam } from '../../lib/params.js';
import { revalidateSite } from '../../lib/revalidate.js';
import {
  createPost,
  deletePost,
  getAllPosts,
  getCategories,
  getPostBySlug,
  getPostSource,
  postInput,
  postPatch,
  updatePost,
} from './repo.js';

export const postsRouter = Router();

function affected(slug: string): string[] {
  return ['/blog', `/blog/${slug}`];
}

function truthy(value: unknown): boolean {
  return value === '1' || value === 'true';
}

postsRouter.get(
  '/',
  asyncHandler(async (req, res) => {
    const wantsDrafts = truthy(req.query.includeDrafts);

    if (wantsDrafts && !isAdmin(req)) {
      throw new HttpError(401, 'Drafts require the admin token.');
    }

    const posts = await getAllPosts({ includeDrafts: wantsDrafts });
    res.json({ posts, categories: await getCategories() });
  }),
);

postsRouter.post(
  '/',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const post = await createPost(postInput.parse(req.body));
    await revalidateSite(affected(post.slug));
    res.status(201).json({ post });
  }),
);

postsRouter.get(
  '/:slug',
  asyncHandler(async (req, res) => {
    const admin = isAdmin(req);

    if (truthy(req.query.source)) {
      if (!admin) throw new HttpError(401, 'The Markdown source requires the admin token.');

      const source = await getPostSource(pathParam(req, 'slug'));
      if (!source) throw new NotFoundError('No such post.');
      res.json({ post: source });
      return;
    }

    const post = await getPostBySlug(pathParam(req, 'slug'));

    // A draft is indistinguishable from a missing post to the public: saying
    // "this exists but you may not see it" leaks the slug of unreleased work.
    if (!post || (post.draft && !admin)) throw new NotFoundError('No such post.');

    res.json({ post });
  }),
);

postsRouter.patch(
  '/:slug',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const post = await updatePost(pathParam(req, 'slug'), postPatch.parse(req.body));
    if (!post) throw new NotFoundError('No such post.');
    await revalidateSite(affected(post.slug));
    res.json({ post });
  }),
);

postsRouter.delete(
  '/:slug',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const deleted = await deletePost(pathParam(req, 'slug'));
    if (!deleted) throw new NotFoundError('No such post.');
    await revalidateSite(affected(pathParam(req, 'slug')));
    res.json({ deleted: true });
  }),
);
