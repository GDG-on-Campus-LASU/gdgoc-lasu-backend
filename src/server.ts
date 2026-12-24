import { loadEnv, port } from './env.js';
import { closeDb } from './db.js';
import { createApp } from './app.js';

loadEnv();

const app = createApp();
const server = app.listen(port(), () => {
  console.log(`gdgoc-lasu-api listening on http://localhost:${port()}`);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    server.close(() => {
      void closeDb().finally(() => process.exit(0));
    });
  });
}
