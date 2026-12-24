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

    if (wantsDrafts && !(await isAdmin(req))) {
      throw new HttpError(401, 'Drafts are admin-only.');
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
    const admin = await isAdmin(req);

    if (truthy(req.query.source)) {
      if (!admin) throw new HttpError(401, 'The Markdown source is admin-only.');

      const source = await getPostSource(pathParam(req, 'slug'));
      if (!source) throw new NotFoundError('No such post.');
      res.json({ post: source });
      return;
    }

    const post = await getPostBySlug(pathParam(req, 'slug'));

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
