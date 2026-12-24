/**
 * Builds the Express app.
 *
 * Kept separate from the listener so the same app object serves both the local
 * server (src/server.ts) and the serverless entry point (api/index.ts). Only
 * the transport differs between them.
 */
import express, { type Express } from 'express';
import cors from 'cors';
import { corsOrigins } from './env.js';
import { errorHandler, notFoundHandler } from './middleware/errors.js';
import { rateLimit } from './middleware/rateLimit.js';
import { teamRouter } from './modules/team/routes.js';
import { submissionsRouter } from './modules/team/submissions.routes.js';
import { eventsRouter } from './modules/events/routes.js';
import { postsRouter } from './modules/posts/routes.js';
import { postSubmissionsRouter } from './modules/posts/submissions.routes.js';
import { uploadsRouter } from './modules/uploads/routes.js';
import { healthRouter } from './modules/health/routes.js';
import { authRouter } from './modules/auth/routes.js';
import { tenureRouter } from './modules/tenure/routes.js';
import { openapi } from './openapi.js';

export function createApp(): Express {
  const app = express();

  // Behind Vercel's proxy, so req.ip should be the caller rather than the edge.
  app.set('trust proxy', 1);

  // No Express version banner in response headers.
  app.disable('x-powered-by');

  const origins = corsOrigins();

  app.use(
    cors({
      /**
       * With CORS_ORIGINS unset, no browser origin is allowed and only
       * server-to-server callers (which do not enforce CORS) get through.
       * That is the safe default: a misconfigured deployment refuses browser
       * writes rather than accepting them from anywhere.
       */
      origin: origins.length > 0 ? origins : false,
      methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization'],
      maxAge: 86_400,
    }),
  );

  // 1 MB is generous for these records and keeps a huge body from tying up the
  // process. Images do not come through here; they go to /uploads as multipart.
  app.use(express.json({ limit: '1mb' }));

  app.use(rateLimit({ windowMs: 60_000, max: 240 }));

  app.use('/health', healthRouter);
  app.use('/auth', authRouter);

  /**
   * Before /team, and it has to stay that way: `/team/:id` accepts a slug, so
   * the team router would match /team/submissions and look for a member whose
   * slug is "submissions".
   */
  app.use('/team/submissions', submissionsRouter);
  app.use('/team', teamRouter);
  app.use('/tenure', tenureRouter);
  app.use('/events', eventsRouter);
  // Must stay above /posts, or `/posts/:slug` swallows "submissions".
  app.use('/posts/submissions', postSubmissionsRouter);
  app.use('/posts', postsRouter);
  app.use('/uploads', uploadsRouter);

  // The OpenAPI JSON is also useful to generators and API clients. Swagger UI
  // is served at /docs and loads its static assets from the Swagger CDN.
  app.get('/openapi.json', (_req, res) => res.json(openapi));
  app.get('/docs', (_req, res) => {
    res.type('html').send(`<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>GDGOC LASU API — Swagger UI</title><link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@5/swagger-ui.css"></head>
<body><div id="swagger-ui"></div><script src="https://unpkg.com/swagger-ui-dist@5/swagger-ui-bundle.js"></script>
<script>SwaggerUIBundle({ url: '/openapi.json', dom_id: '#swagger-ui', deepLinking: true });</script></body></html>`);
  });

  app.get('/', (_req, res) => {
    res.json({
      name: 'gdgoc-lasu-api',
      endpoints: [
        '/health',
        '/auth/me',
        '/team',
        '/team/submissions',
        '/tenure',
        '/events',
        '/posts',
        '/posts/submissions',
        '/uploads',
        '/docs',
        '/openapi.json',
      ],
    });
  });

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
