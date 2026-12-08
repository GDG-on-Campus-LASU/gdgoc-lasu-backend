/**
 * Vercel entry point.
 *
 * Every path is rewritten here by vercel.json, so this one function serves the
 * whole API and Express does the routing — the same code that runs locally.
 *
 * An Express app is a (req, res) handler, which is exactly what Vercel's Node
 * runtime expects, so it can be exported directly with no adapter.
 */
import { loadEnv } from '../src/env.js';
import { createApp } from '../src/app.js';

loadEnv();

export default createApp();
