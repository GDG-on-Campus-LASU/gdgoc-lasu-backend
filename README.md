# gdgoc-lasu-api

Content API for the GDGOC LASU website: the team directory, events and blog
posts. MongoDB for the records, Cloudinary for images.

It is a plain Express app. The website is a separate project and talks to this
one over HTTP.

## Setup

```bash
npm install
cp .env.example .env     # then fill in the values it documents
npm run db:setup         # create the collections and indexes, load content
npm run dev              # http://localhost:4000
```

`npm run db:setup` is `db:indexes` + `db:seed`, and both are safe to re-run.
`db:indexes` declares the collections, validators and indexes in
[db/schema.mjs](db/schema.mjs), so re-running it is also how you update one.
Seeding inserts only what is missing: once the committee is editing through the
API, `src/seed/*` is a historical snapshot and re-running the seeder will not
revert anyone's edits. Use `npm run db:seed -- --force` only if you genuinely
want the seed files to win.

`MONGODB_URI` must point at a replica set (Atlas is one): approving team and blog
submissions uses transactions, which a standalone `mongod` rejects. After
deploying, run `npm run db:setup` so new collections, indexes and validators exist.

Required environment: `MONGODB_URI`, and at least one admin credential —
`ADMIN_API_TOKEN` for scripts, `GOOGLE_CLIENT_ID` with `ADMIN_EMAILS` for
people. For uploads you also need `CLOUDINARY_URL`. For browser clients,
including the admin dashboard, set `CORS_ORIGINS`. See
[.env.example](.env.example) — every variable is documented there with why it
exists.

## How it is laid out

```
api/index.ts            Vercel entry point: exports the Express app
src/server.ts           local listener
src/app.ts              builds the app: CORS, JSON, rate limit, routers
src/db.ts               the MongoDB client and collection handles
src/env.ts              .env loading, CORS origins, port
src/lib/                errors, uploads, markdown helpers, accents, dates
src/middleware/          auth, error mapping, rate limit, async wrapper
src/modules/<name>/
  repo.ts               validation schemas + queries for that resource
  routes.ts             the HTTP layer for that resource
src/modules/team/
  submissions.repo.ts   the public submission queue
  submissions.routes.ts mounted BEFORE /team — see the note in app.ts
src/modules/tenure/     which session is shown, which is collected
src/lib/tenure.ts       the session vocabulary, imported by the scripts too
src/seed/               starting content, read only by scripts/seed.mjs
db/schema.mjs           collections, JSON Schema validators, indexes
scripts/                indexes.mjs, seed.mjs, smoke.mjs, backfill-tenure.mjs
```

Two rules keep this navigable: queries live only in `repo.ts` files, and HTTP
concerns live only in `routes.ts` files. A route never writes a query; a repo
never knows about a request.

## Endpoints

Interactive API documentation is available at `/docs`; the OpenAPI 3.0
document is served at `/openapi.json`. Swagger UI assets load from unpkg, so
the docs page needs a network connection in the browser.

Reads are public. Writes need an admin credential in an `Authorization:
Bearer …` header — either a lead's Google ID token or `ADMIN_API_TOKEN`. See
[Admin access](#admin-access).

| Method | Path | Auth | Notes |
|---|---|---|---|
| GET | `/health` | – | Booleans and a latency, for status checks |
| GET | `/auth/me` | ✓ | Who the credential belongs to |
| GET | `/team` | – | `?category=…`, `?tenure=current\|all\|2026/2027` |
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
| GET | `/auth/user` | Google | Any verified account |
| POST | `/posts/submissions` | Google | New draft, or `submit: true` |
| GET | `/posts/submissions/mine` | Google | Your own posts |
| GET, PATCH, DELETE | `/posts/submissions/mine/{id}` | Google | Delete is permanent |
| POST | `/posts/submissions/mine/{id}/submit` | Google | Send for review |
| POST | `/posts/submissions/mine/{id}/withdraw` | Google | Pending back to draft |
| GET | `/posts/submissions` | ✓ | `?status=pending\|draft\|changes_requested\|approved\|rejected\|all` |
| GET, DELETE | `/posts/submissions/{id}` | ✓ | Includes sanitised `html` |
| POST | `/posts/submissions/{id}/approve` | ✓ | Creates the post |
| POST | `/posts/submissions/{id}/request-changes` | ✓ | `reviewNote` required |
| POST | `/posts/submissions/{id}/reject` | ✓ | Kept 30 days |
| POST | `/team/submissions` | – | **Public.** multipart; the only unauthenticated write |
| GET | `/team/submissions` | ✓ | `?status=pending\|approved\|rejected\|all` |
| GET | `/team/submissions/{id}` | ✓ | |
| POST | `/team/submissions/{id}/approve` | ✓ | Creates or updates the member |
| POST | `/team/submissions/{id}/reject` | ✓ | Deletes the submitted photo |
| DELETE | `/team/submissions/{id}` | ✓ | Hard delete, for spam |
| GET | `/tenure` | – | Which session is shown, which is being collected |
| PATCH | `/tenure` | ✓ | Turn the site over to a new committee |
| GET | `/uploads` | – | The current limits |
| POST | `/uploads` | ✓ | multipart `file`, optional `prefix` |
| POST | `/uploads/blog` | Google sign-in | multipart `file`, for contributors' articles; 30 an hour per account |

A team member can be addressed by either identifier. The id is a 24-character
hex ObjectId (`6752f1a9c3d4e5f607182930`); events and posts are keyed by their
slug, which is also what the website links to. A member slug is unique within
an academic session rather than globally — see [Tenures](#tenures).

Errors are always `{ "error": "..." }`, with `details` on a validation failure:
`400` invalid, `401` missing or wrong token, `404` no such record, `409`
duplicate, `429` rate limited, `503` not configured.

### PATCH replaces, it does not merge

Send only the fields you want to change — but a field you do send is written
whole. `socials` is one embedded object, so patching it replaces every link
rather than merging into the existing set. Send the complete object you want
stored.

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
# -> {"url":"https://res.cloudinary.com/<cloud>/image/upload/v1/team/photo-abc123.jpg", ...}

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
    "imageUrl": "https://res.cloudinary.com/<cloud>/image/upload/v1/team/photo-abc123.jpg",
    "socials": { "github": "https://github.com/ada" }
  }'
```

Upload and record are two steps on purpose: a failed upload leaves no
half-written document, and a failed write leaves only an unreferenced image.
Replacing or deleting a member's photo deletes the old Cloudinary asset
automatically — the public id is read back out of the stored URL, so only the
URL has to be kept.

Images must be JPEG, PNG, WebP, GIF or AVIF, at most 6 MB. The type is
determined by reading the file's leading bytes, not by trusting its name or
declared Content-Type; the upload is pinned to Cloudinary's `image` resource
type and the delivery extension comes from what was actually found — so
`avatar.jpg.html` cannot end up served as HTML.

## Admin access

Every write needs an admin credential. There are two, and `requireAdmin`
accepts either:

- **A lead signs in with Google.** The dashboard sends the ID token Google
  issued it, and the API verifies that token and checks the email against
  `ADMIN_EMAILS`. Humans use this one — no shared secret in a browser, and the
  request knows who made it.
- **A script sends `ADMIN_API_TOKEN`.** Seeding, the smoke suite, curl —
  anything with no browser to sign in from.

`GET /auth/me` answers with whichever it was:

```bash
curl -H "Authorization: Bearer $ADMIN_API_TOKEN" localhost:4000/auth/me
# -> { "admin": { "kind": "machine" } }

# with a lead's Google ID token
# -> { "admin": { "kind": "person", "email": "lead@gmail.com", "name": "…" } }
```

### The allowlist is enforced here, not in the dashboard

A dashboard that checks who signed in is being polite to the user. It stops
nobody who calls this API directly, and this API is on the public internet. The
check that counts is the one in front of the data, which is why
`src/middleware/auth.ts` verifies the token and the email on every request.

Check it in the dashboard too, but for a different reason: so an unlisted
person sees "you are not on the admin list" once, instead of a dashboard where
every request quietly fails.

### Setting up Google sign-in

1. [console.cloud.google.com](https://console.cloud.google.com) → APIs &
   Services → Credentials → Create credentials → OAuth client ID → Web
   application.
2. Under **Authorised JavaScript origins**, add the dashboard's origin —
   `http://localhost:3000` for development, and the deployed URL.
3. Set `GOOGLE_CLIENT_ID` here. The client **id**, not the secret: this API
   only verifies tokens, so the id is all it needs, and the id is not a secret.
   The client secret belongs to the dashboard.
4. Set `ADMIN_EMAILS` to the committee's addresses, comma-separated.
5. Add the dashboard's origin to `CORS_ORIGINS`, or sign-in will work and every
   API call after it will be blocked by the browser.

An explicit list of addresses rather than a domain rule, because the committee
is on `gmail.com` — there is no Workspace domain to check the token's `hd`
claim against. Use the exact address on each person's Google account: Gmail
treats `john.doe@` and `johndoe@` as the same account, and this comparison does
not.

At handover, removing an outgoing lead is one line in `ADMIN_EMAILS`. That is
the point of it — a shared token sitting in four browsers and three scripts
cannot be revoked for one person.

### What the statuses mean

| Status | Meaning | What the dashboard should do |
|---|---|---|
| `401` | No credential, or the sign-in expired | Send them through Google again |
| `403` | Real Google account, not on `ADMIN_EMAILS` | Show the address and say to ask a lead |
| `503` | Neither credential is configured | The deployment is broken, not the user |

Google ID tokens last about an hour. If the dashboard is a Next.js app using
Auth.js, it keeps the refresh token server-side and mints a fresh ID token
silently, so a lead signs in once and forgets. A purely client-side dashboard
has to re-prompt, or the API needs an endpoint that trades a verified ID token
for a longer-lived session.

### Keep the token out of the dashboard

`ADMIN_API_TOKEN` is for scripts. In browser JavaScript it is readable from
devtools and by any XSS, it identifies nobody in the audit trail, and rotating
it signs everyone out at once. Google sign-in exists so the browser never needs
it.

### The audience check is the load-bearing one

Verifying the signature is not enough. The API also requires the token's `aud`
claim to equal `GOOGLE_CLIENT_ID`. Without that, an ID token minted for *any*
other Google app on the internet would verify — the signature really is
Google's, it was just issued to somebody else. `verifyIdToken({ idToken,
audience })` is what checks both; do not replace it with a bare JWT decode.

## Team submissions

A committee member fills in their own profile at `/team/submit` on the website
instead of someone editing `src/seed/team.ts` by hand. A submission is **not** a
team member: it lands in a pending queue and a lead publishes it.

That separation is the point. A member slug is unique, so letting the form write
into `team_members` would mean the first spammer to submit "ada-lovelace" blocks
the real Ada from ever claiming it. `team_members` documents are trusted — they
are what the site renders — so mixing unreviewed input in would make every
future query responsible for remembering `published`, and one forgotten filter
publishes spam. A submission also carries things a member record should not
keep: the submitter's email, a note to the leads, a review decision.

Submitters cannot set a `slug` or an `accent`. A slug is a URL the leads own and
an accent is a design decision, so both are assigned at approval — the slug
derived from the name (`-2`, `-3` on collision) and the accent chosen to keep
the four brand colours balanced, unless a lead overrides either.

```bash
# Approve, taking the derived slug and a balanced accent
curl -X POST "$SITE/team/submissions/$ID/approve" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" -d '{}'

# Or decide for yourself
curl -X POST "$SITE/team/submissions/$ID/approve" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{ "slug": "ada-lovelace", "accent": "green", "role": "Technical Lead" }'
```

Approval writes the member and marks the submission in **one transaction** —
a member created without the submission being marked approved could be approved
again, putting the same person on the team page twice. The photo moves from
`submissions/` to `team/` just after the transaction commits, so the worst
failure leaves an approved member whose photo is still filed under
`submissions/`, which still serves.

Three things guard the public endpoint: a hidden honeypot field (answered with
`201` as though it worked, because a `400` tells a bot which field caught it),
a 5-per-hour-per-IP limit on top of the global one, and a unique index that
permits one pending submission per email address.

### Personal data

`email` and `submitterIp` never appear in a public response — `GET /team` and
`GET /team/{id}` are checked for it in the smoke suite. Approval copies the
name, role, category, socials and photo across, not the email, and clears
`submitterIp` since it was only ever there for rate limiting. A rejected
submission deletes itself after **30 days**, enforced by a TTL index rather
than left as a policy nobody remembers to run. The email is never logged.

`reviewedBy` holds the reviewing lead's own address, taken from their verified
Google token — or the literal `api-token` when a script did it with the shared
credential. It is on the submission, so only the admin routes ever return it.

## Tenures

The committee turns over every year, so a team member belongs to an academic
session — `2025/2026` — rather than to the organisation in general. Last year's
team is not deleted when this year's arrives; it is still true, and an archive
page can show it.

**`GET /team` answers for one session at a time.** With no `?tenure=`, that is
the session the leads have marked current, so the website keeps calling
`GET /team` unchanged and turning the site over to a new committee is a single
`PATCH /tenure`, not a deploy.

```
GET /team                    the current session
GET /team?tenure=current     the same, spelled out
GET /team?tenure=2025/2026   one named session
GET /team?tenure=all         every session, newest first, for an archive
```

The response echoes which session it answered for (`null` for `all`).

### Two settings, not one

```bash
curl "$SITE/tenure"
# { "current": "2025/2026", "openForSubmissions": "2026/2027", "tenures": [ … ] }
```

- **`current`** — what `GET /team` shows. The team on the site.
- **`openForSubmissions`** — what a new submission is stamped with.

They differ exactly when it matters. While the 2026/2027 committee is still
being collected, the site must keep showing the complete 2025/2026 team. This
is also why `current` is stored rather than derived: "the newest session on
record" would flip the team page to a half-empty new committee the moment the
first person was approved.

When the new team is complete, hand the site over:

```bash
curl -X PATCH "$SITE/tenure" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{ "current": "2026/2027", "openForSubmissions": "2027/2028" }'
# -> { …, "publishedInCurrent": 24 }
```

`publishedInCurrent` is returned because the usual mistake is flipping too
early: a team page that has gone empty is worth knowing about straight away
rather than hearing about from a visitor.

### What this means elsewhere

- **A slug is unique per session, not globally.** Somebody re-elected for a
  second year is two documents sharing one slug, which a global unique index
  would have forced to `ada-lovelace-2`. `GET /team/{slug}` resolves to the
  most recent session the slug appears in.
- **`POST /team` defaults to `openForSubmissions`**, since adding somebody by
  hand almost always means the team being built. Pass `tenure` to override.
- **Submitters cannot choose a session** — the API stamps it, exactly as it
  does the slug and the accent. A lead can override it at approval.
- **The review queue spans every session by default**, unlike `/team`: what is
  waiting is by definition for the session being collected. `?tenure=` narrows
  it once there is more than one year of history.
- A session is validated beyond its shape: the second year must follow the
  first, so `2025/2027` is a `400`. A typo there would file a whole team under
  a session nothing ever asks for.

### Moving an existing database onto tenures

[scripts/backfill-tenure.mjs](scripts/backfill-tenure.mjs) gives documents
written before tenures existed one. It is a dry run unless you pass `--write`,
and it only touches documents with no session recorded, so it is safe to
re-run.

```bash
npm run db:indexes                           # the validator and indexes first
node scripts/backfill-tenure.mjs             # see what it would do
node scripts/backfill-tenure.mjs --write
```

Members on record become the existing session (`--tenure`, default
`2025/2026`). *Pending* submissions become the one being collected (`--open`,
default the following year) — nobody submits to join a committee that has
already finished, and filing them under the old session would hide them from
the queue.

## Checking it works

```bash
npm run smoke
```

Runs every endpoint against the real database and the real Cloudinary account
named in `.env`: CRUD on all three resources, the auth and validation refusals,
Markdown sanitisation, draft visibility, event ordering, both rate limits,
tenure filtering and handover, the submission → review → approve/reject flow,
and the upload → attach → replace → delete cycle including whether the replaced
image really left Cloudinary.

Safe to run anywhere, including against live content. Every record it creates is
prefixed `zz-smoke-` and deleted again in a `finally`, every image it uploads is
removed, and nothing it asserts depends on the seed content being present. To
keep it off your real data entirely, point it at a scratch database:

```bash
MONGODB_DB=gdg-lasu-db-smoke npm run db:indexes   # once, so the validators exist
MONGODB_DB=gdg-lasu-db-smoke npm run smoke
```

### Checking admin auth fails closed

```bash
npm run smoke:auth
```

Separate because it rewrites `ADMIN_API_TOKEN`, `GOOGLE_CLIENT_ID` and
`ADMIN_EMAILS` between requests, which would break every later section of the
main suite. It touches no data. It walks every configuration — neither
credential, token only, Google only, both, a too-short token, a client id with
an empty allowlist — and asserts each one refuses what it should.

One thing neither suite can cover: a **genuine** Google ID token being
admitted. Minting one needs a browser signing in against a real OAuth client,
so the first live sign-in is what proves the happy path. Everything that should
be *refused* is covered, which is the half that matters if it is wrong.

### Checking blog submissions

```bash
npm run smoke:blog
```

Needs `MONGODB_URI` pointing at a replica set (Atlas is one). It creates a
throwaway `blog_smoke_*` database and drops it afterwards, and signs its own
test tokens, so it needs no Google account or Cloudinary. Admins cannot review
or admin-delete their own post. After deploying, run `npm run db:indexes`.

## Deploying to Vercel

```bash
vercel link        # once
vercel --prod
```

`vercel.json` rewrites every path to `api/index.ts`, so one function serves the
whole API and Express does the routing — the same code that runs locally.

Set `MONGODB_URI`, `ADMIN_API_TOKEN`, `GOOGLE_CLIENT_ID`, `ADMIN_EMAILS`,
`CLOUDINARY_URL` and `CORS_ORIGINS` under Project → Settings → Environment
Variables.

`ADMIN_EMAILS` is read from the environment, so adding or removing a lead
needs a redeploy to take effect.

Two things to get right on Atlas:

- **Network access.** A Vercel function has no fixed IP, so either allow
  `0.0.0.0/0` and rely on the database user's password, or use static egress
  IPs if your plan provides them. A connection that hangs until it times out is
  usually this.
- **Connections.** Each instance opens its own pool (5 by default,
  `DATABASE_POOL_MAX`), and a shared-tier cluster caps the total at 500. The
  client is cached per instance so a warm function reuses its sockets.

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

- **People sign in with Google; scripts use the shared token.** See
  [Admin access](#admin-access). A review records the email from the verified
  token in `reviewedBy`, so the queue says who approved what.
- **The shared token still identifies nobody.** Anything done with it is logged
  as `api-token`, and rotating it cuts off every script at once. That is fine
  for seeding; it is why humans do not use it.
- **Writes fail closed.** With neither `ADMIN_API_TOKEN` (at least 24
  characters) nor `GOOGLE_CLIENT_ID` with a non-empty `ADMIN_EMAILS`, every
  write is refused with a `503` rather than accepted. Setting
  `GOOGLE_CLIENT_ID` but leaving `ADMIN_EMAILS` empty is also a `503` — nobody
  could ever sign in, so it is treated as unconfigured rather than as a lockout.
- **Admin emails are personal data too.** `ADMIN_EMAILS` is configuration, but
  `reviewedBy` stores a lead's address on the submission, and submissions are
  admin-only to read. No public response carries it.
- **Post HTML is sanitised here**, centrally, so every client inherits the
  protection instead of each having to remember it. Markdown is what gets
  stored, so a fix to the sanitiser applies retroactively to existing posts.
- **Documents are schema-validated** by the collection validators in
  [db/schema.mjs](db/schema.mjs), which is where the old SQL column types and
  CHECK constraints went. One rule could not move there — JSON Schema cannot
  compare two fields, so "an event's `endDate` is not before its `startDate`"
  is enforced in `updateEvent()` instead.
- **Image uploads go through this API**, so the Cloudinary secret stays
  server-side and there is no unsigned upload preset for anyone to abuse.
- **The rate limiter is a speed bump, not a control.** Its counters live in
  process memory, so on serverless each instance has its own. For a real limit,
  put a WAF or an external store in front.
- Never commit `.env`. Only `.env.example` belongs in git.
