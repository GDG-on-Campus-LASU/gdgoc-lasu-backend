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

  app.set('trust proxy', 1);

  app.disable('x-powered-by');

  const origins = corsOrigins();

  app.use(
    cors({
      origin: origins.length > 0 ? origins : false,
      methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization'],
      maxAge: 86_400,
    }),
  );

  app.use(express.json({ limit: '1mb' }));

  app.use(rateLimit({ windowMs: 60_000, max: 240 }));

  app.use('/health', healthRouter);
  app.use('/auth', authRouter);

  app.use('/team/submissions', submissionsRouter);
  app.use('/team', teamRouter);
  app.use('/tenure', tenureRouter);
  app.use('/events', eventsRouter);
  // Must stay above /posts, or `/posts/:slug` swallows "submissions".
  app.use('/posts/submissions', postSubmissionsRouter);
  app.use('/posts', postsRouter);
  app.use('/uploads', uploadsRouter);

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
