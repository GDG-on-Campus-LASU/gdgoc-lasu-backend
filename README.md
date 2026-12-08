# gdgoc-lasu-api

Content API for the GDGOC LASU website: the team directory, events and blog
posts. Postgres for the records, Vercel Blob for images.

It is a plain Express app. The website is a separate project and talks to this
one over HTTP.

## Setup

```bash
npm install
cp .env.example .env     # then fill in the values it documents
npm run db:setup         # create the tables, load the starting content
npm run dev              # http://localhost:4000
```

`npm run db:setup` is migrate + seed, and both are safe to re-run: migrations
are applied once each and recorded, and seeding inserts only what is missing.
Once the committee is editing through the API, `src/seed/*` is a historical
snapshot — re-running the seeder will not revert anyone's edits. Use
`npm run db:seed -- --force` only if you genuinely want the seed files to win.

Required environment: `DATABASE_URL`, `ADMIN_API_TOKEN`. For uploads you also
need `BLOB_READ_WRITE_TOKEN` from a **public** Blob store. For browser clients,
set `CORS_ORIGINS`. See [.env.example](.env.example) — every variable is
documented there with why it exists.

## How it is laid out

```
api/index.ts            Vercel entry point: exports the Express app
src/server.ts           local listener
src/app.ts              builds the app: CORS, JSON, rate limit, routers
src/db.ts               the Postgres pool
src/env.ts              .env loading, CORS origins, port
src/lib/                errors, uploads, markdown helpers, accents, dates
src/middleware/          auth, error mapping, rate limit, async wrapper
src/modules/<name>/
  repo.ts               validation schemas + SQL for that resource
  routes.ts             the HTTP layer for that resource
src/seed/               starting content, read only by scripts/seed.mjs
db/migrations/          append-only .sql, applied in filename order
scripts/                migrate.mjs, seed.mjs
```

Two rules keep this navigable: SQL lives only in `repo.ts` files, and HTTP
concerns live only in `routes.ts` files. A route never writes a query; a repo
never knows about a request.

## Endpoints

Reads are public. Writes need `Authorization: Bearer $ADMIN_API_TOKEN`.

| Method | Path | Auth | Notes |
|---|---|---|---|
| GET | `/health` | – | Booleans and a latency, for status checks |
| GET | `/team` | – | `?category=leads\|technical\|design\|programs\|outreach` |
| POST | `/team` | ✓ | |
| GET | `/team/{id\|slug}` | – | Either identifier works |
| PATCH | `/team/{id\|slug}` | ✓ | |
| DELETE | `/team/{id\|slug}` | ✓ | Also deletes the member's photo |
| GET | `/events` | – | |
| POST | `/events` | ✓ | |
| GET | `/events/{id}` | – | |
| PATCH | `/events/{id}` | ✓ | |
| DELETE | `/events/{id}` | ✓ | |
| GET | `/posts` | – | `?includeDrafts=1` needs the token |
| POST | `/posts` | ✓ | |
| GET | `/posts/{slug}` | – | Sanitised HTML; drafts 404 without the token |
| GET | `/posts/{slug}?source=1` | ✓ | Raw Markdown, for an edit form |
| PATCH | `/posts/{slug}` | ✓ | |
| DELETE | `/posts/{slug}` | ✓ | |
| GET | `/uploads` | – | The current limits |
| POST | `/uploads` | ✓ | multipart `file`, optional `prefix` |

Errors are always `{ "error": "..." }`, with `details` on a validation failure:
`400` invalid, `401` missing or wrong token, `404` no such record, `409`
duplicate, `429` rate limited, `503` not configured.

### PATCH replaces, it does not merge

Send only the fields you want to change — but a field you do send is written
whole. `socials` is one JSON column, so patching it replaces every link rather
than merging into the existing set. Send the complete object you want stored.

An empty `PATCH {}` is a `400`, not a silent no-op.

### Adding a member with a photo

```bash
SITE=http://localhost:4000
TOKEN=...

# 1. Upload the image
curl -X POST "$SITE/uploads" \
  -H "Authorization: Bearer $TOKEN" \
  -F "file=@/path/to/photo.jpg" \
  --form-string prefix=team
# -> {"url":"https://....public.blob.vercel-storage.com/team/photo-abc123.jpg", ...}

# 2. Create the record, pointing at the returned URL
curl -X POST "$SITE/team" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "slug": "ada-lovelace",
    "name": "Ada Lovelace",
    "role": "Technical Team",
    "category": "technical",
    "accent": "green",
    "imageUrl": "https://....public.blob.vercel-storage.com/team/photo-abc123.jpg",
    "socials": { "github": "https://github.com/ada" }
  }'
```

Upload and record are two steps on purpose: a failed upload leaves no
half-written row, and a failed write leaves only an unreferenced blob.
Replacing or deleting a member's photo deletes the old blob automatically.

Images must be JPEG, PNG, WebP, GIF or AVIF, at most 6 MB. The type is
determined by reading the file's leading bytes, not by trusting its name or
declared Content-Type, and the stored extension comes from what was actually
found — so `avatar.jpg.html` cannot end up served as HTML.

## Deploying to Vercel

```bash
vercel link        # once
vercel --prod
```

`vercel.json` rewrites every path to `api/index.ts`, so one function serves the
whole API and Express does the routing — the same code that runs locally.

Set `DATABASE_URL`, `ADMIN_API_TOKEN`, `BLOB_READ_WRITE_TOKEN` and
`CORS_ORIGINS` under Project → Settings → Environment Variables. Use the
**pooled** Postgres host (the one with `-pooler`): each serverless instance
opens its own pool, and an unpooled host runs out of connections under load.

## Connecting the website

The website renders pages on the server, so it calls this API server-to-server
and CORS does not apply. `CORS_ORIGINS` matters only for calls made from a
browser, such as a future admin dashboard — list its origins there.

The site caches its pages for a few minutes, so a change made here will not
appear instantly. To make it immediate, have the website expose an endpoint
that calls Next's `revalidatePath`, then point `SITE_REVALIDATE_URL` (and
`SITE_REVALIDATE_SECRET`) at it. This API already pokes that endpoint after
every successful write; with the variable unset it is a no-op.

## Security notes

- **The admin token is shared.** It identifies nobody, so the logs cannot tell
  you who changed a record, and rotating it cuts off every client at once. If
  you need per-person accounts or an audit trail, `src/middleware/auth.ts` is
  the seam to replace.
- **Writes fail closed.** With `ADMIN_API_TOKEN` unset or under 24 characters,
  every write is refused with a `503` rather than accepted.
- **Post HTML is sanitised here**, centrally, so every client inherits the
  protection instead of each having to remember it. Markdown is what gets
  stored, so a fix to the sanitiser applies retroactively to existing posts.
- **The rate limiter is a speed bump, not a control.** Its counters live in
  process memory, so on serverless each instance has its own. For a real limit,
  put a WAF or an external store in front.
- Never commit `.env`. Only `.env.example` belongs in git.
