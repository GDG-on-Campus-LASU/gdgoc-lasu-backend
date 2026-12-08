/**
 * Local development server.
 *
 * On Vercel this file is not used: api/index.ts hands the app to the platform,
 * which owns the listener.
 */
import { loadEnv, port } from './env.js';
import { closeDb } from './db.js';
import { createApp } from './app.js';

loadEnv();

const app = createApp();
const server = app.listen(port(), () => {
  console.log(`gdgoc-lasu-api listening on http://localhost:${port()}`);
});

// Close the pool on the way out, so a restart does not leave connections
// occupied until the cluster times them out.
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    server.close(() => {
      void closeDb().finally(() => process.exit(0));
    });
  });
}
