> **Agreed changes (these override the text below).**
> 1. `category` is required on create. `PATCH` may leave it out.
> 2. Withdrawing is not deleting. `POST /posts/submissions/mine/:id/withdraw` moves
>    `pending` back to `draft` and clears `submittedAt`. `DELETE .../mine/:id` is
>    still a permanent delete.
> 3. On their own post an admin is an ordinary author: approve, request-changes,
>    reject and admin delete all answer `403 You cannot review your own post.`
>    Reading it in the queue is still allowed.

# Blog submissions — API implementation spec

Lets **anyone with a Google account** write blog posts — people outside the
committee and admins alike — and lets an admin review them before anything is
published. The admin dashboard half already exists (UI only, see §11); this
document is what the API has to provide for it, and for the website's "write
for us" form.

Admins write through the same queue as everybody else, **on the same public
page**, and have their work approved by a *different* admin. The dashboard has
no editor at all: it reviews, it does not write. That is a deliberate choice,
not an oversight; §3.5 says what it costs and what the escape hatch is.

The API side is implemented; `npm run smoke:blog` checks it.

Read `docs/team-submissions-spec.md` and `src/modules/team/submissions.*` first.
This feature is the same idea — a queue next to the trusted collection, a lead
approves, approval copies across — with three differences that drive most of the
decisions below:

1. A blog contributor must be able to **come back**: save a draft, see the
   verdict, revise after "changes requested". A team submission is fire and
   forget. So contributors need an identity, not just a honeypot.
2. A post is **long, untrusted, HTML-capable text** that ends up on every
   visitor's screen.
3. Review has a third outcome. Besides approve and reject there is
   **request changes**, which sends the post back to its author.

---

## 1. How this fits the existing structure

There are no "controllers" in this codebase. The split is:

| Layer | File | Holds |
|---|---|---|
| HTTP | `src/modules/<name>/*.routes.ts` | Routers, middleware order, status codes, calling the repo. **No queries.** |
| Domain + data | `src/modules/<name>/*.repo.ts` | zod schemas, document types, queries, transactions. **No `req`/`res`.** |
| Cross-cutting | `src/middleware/*`, `src/lib/*` | auth, errors, rate limit, uploads |

New files:

```
src/modules/posts/submissions.repo.ts     schemas, queries, approval transaction
src/modules/posts/submissions.routes.ts   contributor + admin routes
```

Edits to existing files:

| File | Change |
|---|---|
| `src/middleware/auth.ts` | add `requireUser` and `userIdentity` (§3) |
| `src/middleware/rateLimit.ts` | accept an optional `key(req)` so a limit can be per-user (§7) |
| `src/modules/auth/routes.ts` | add `GET /auth/user` (§3.3) |
| `src/modules/posts/repo.ts` | reserve the slug `submissions`; export `renderMarkdown` (already exported) and an `availablePostSlug()` helper; add optional `submissionId` to `PostDoc` |
| `src/app.ts` | mount `/posts/submissions` **before** `/posts` (§5) |
| `src/db.ts` | add `postSubmissions: 'post_submissions'` to `COLLECTIONS` |
| `db/schema.mjs` | new collection, indexes; `submissionId` on `posts` (§4) |
| `.env.example` | document the new variables (§9) |

Follow the established idioms: `asyncHandler` on every handler, `HttpError` /
`NotFoundError` / `ConflictError` for failures, zod `.strict()` on every input,
`pathParam(req, 'id')` for params, errors surface through the central
`errorHandler` as `{ error, details? }`. Do not return raw driver errors.

---

## 2. Why a separate collection

Same reasoning as team submissions, restated for posts:

- A post `_id` is its **slug**. If submissions wrote into `posts` with
  `draft: true`, the first person to submit `my-first-post` would own that URL,
  and a real post could never take it.
- Every public query on `posts` would then depend on remembering `draft: false`.
  One forgotten filter publishes unreviewed work from strangers.
- A submission carries things a post must never expose: the author's **email**,
  a reviewer's note, a review decision, an audit trail.

So: `post_submissions`. Approval **creates a document in `posts`**. The
submission is then frozen history.

---

## 3. Authentication and authorization

Three kinds of caller. Today the API knows two; this adds the middle one.

| Caller | Credential | Can do |
|---|---|---|
| Anonymous | none | read published posts; nothing else here |
| **Contributor** (new) | Google ID token for **any** verified Google account | write, edit and submit **their own** posts; read **their own** submissions |
| Admin | Google ID token on `ADMIN_EMAILS`, or `ADMIN_API_TOKEN` | everything above, plus review **anyone else's** submission (§3.5) |

An admin is a contributor who also happens to be on the allowlist. There is no
separate authoring path for them — see §3.5.

### 3.1 Why Google sign-in for contributors

A contributor has to return to their post, so "email in a form field" is not an
identity: anyone could type someone else's address and read or overwrite their
draft. A verified Google ID token is. It is also the mechanism this API already
verifies, so no new auth system, no passwords, no sessions table.

An email typed into a form must never be trusted as who the caller is. **The
author's email always comes from the verified token, never from the body.**

### 3.2 `requireUser` — the new middleware

Refactor `verifyGoogle` in `src/middleware/auth.ts` into two steps, so the
audience, expiry, and `email_verified` checks are shared and cannot drift:

```ts
// 1. verify signature + audience + exp + email_verified  → { email, name }
async function verifyGoogleIdentity(credential: string): Promise<{ email: string; name: string }>

// 2. admin only: that identity must also be on the allowlist
async function verifyGoogle(credential: string): Promise<AdminIdentity> {
  const who = await verifyGoogleIdentity(credential);
  if (!adminEmails().includes(who.email)) throw new HttpError(403, `${who.email} is not on the admin list.`);
  return { kind: 'person', ...who };
}
```

Then:

```ts
export type UserIdentity = { email: string; name: string };

declare global { namespace Express { interface Request { user?: UserIdentity } } }

/** Any verified Google account, admin or not. Sets req.user. */
export const requireUser: RequestHandler = ...
```

Rules:

- `requireUser` accepts **only Google ID tokens**, never `ADMIN_API_TOKEN`. A
  script has no author identity, and an ownership check against "api-token"
  would be meaningless. Scripts that need to create content use the admin routes.
- Keep the **audience check** exactly as it is. `google.verifyIdToken({ audience })`
  is what makes a token "for us". Do not loosen it for contributors.
- Keep the `email_verified === false` refusal.
- Lowercase the email, as the admin path does. All ownership comparisons use
  the lowercased value.
- Fails closed: if `GOOGLE_CLIENT_ID` is unset, `requireUser` answers `503`
  (contributor writing is disabled), not `200`.
- An admin is also a valid user. Admins hitting `/mine` routes see their own
  submissions like anyone else.

### 3.3 `GET /auth/user`

For the website to know who is signed in and whether to show a review link.
Add to `src/modules/auth/routes.ts`; do **not** change `GET /auth/me` — the
admin dashboard relies on its 403 meaning "real account, not on the list".

```
GET /auth/user          requireUser
200 { "user": { "email": "ada@gmail.com", "name": "Ada L." }, "admin": false }
```

`admin` is `adminEmails().includes(email)`. Informational only; never trust it
client-side for access.

### 3.4 Authorization matrix

| Route | Anonymous | Contributor | Admin |
|---|---|---|---|
| `GET /posts`, `GET /posts/:slug` | published only | published only | + drafts (unchanged) |
| `GET /posts/submissions/mine` | 401 | own | own |
| `POST /posts/submissions` | 401 | ✓ | ✓ |
| `GET/PATCH/DELETE /posts/submissions/mine/:id` | 401 | own only, status-gated | own only |
| `POST /posts/submissions/mine/:id/submit` | 401 | own only | own only |
| `GET /posts/submissions` (queue) | 401 | **403** | ✓ |
| `GET /posts/submissions/:id` | 401 | **403** | ✓ |
| `POST …/:id/approve`, `/request-changes`, `/reject` | 401 | **403** | ✓ |
| `DELETE /posts/submissions/:id` | 401 | **403** | ✓ |

**Ownership failures are 404, not 403.** A contributor asking for someone
else's submission id must get `No such submission.`, identical to a missing
one. Saying "that exists but isn't yours" confirms the id.

Admin routes use the existing `requireAdmin` unchanged. A contributor's Google
token on an admin route reaches `verifyGoogle`'s allowlist check and gets the
existing `403 <email> is not on the admin list.` — correct and already tested.

**Self-approval.** An admin who is also an author **must not** approve their own
submission. Compare `reviewer(req)` to `authorEmail`; if equal, `403`
`You cannot review your own post.` Another admin can. (The machine token has no
email, so it is exempt — it is a script.)

### 3.5 Admins writing posts

An admin writes a post **on the website's public "write for us" page**, signed
in with Google, exactly as anybody else does: `POST /posts/submissions`, then
`/mine/*` to revise, then submit. No new route, no flag, no separate
collection, and no editor in the dashboard. They are a valid `requireUser`
caller because `requireUser` checks that the token is a verified Google
account, and does not care whether the address is on `ADMIN_EMAILS`.

There is exactly one place to write a blog post, and everyone uses it. That is
the point: one editor to build, one to maintain, one set of validation rules,
and no second path that quietly skips the parts the first one does.

Two things follow, and both matter.

**Their byline is their own name.** `authorName` comes from the verified token,
so an admin's post publishes under their name rather than the `'GDGOC LASU'`
default that `POST /posts` falls back to.

**They cannot approve it themselves.** The self-approval ban in §3.4 is what
makes "admins go through the queue" mean anything — without it an admin would
simply approve their own submission a second after creating it, and the review
step would be theatre. A second admin approves.

#### The cost, stated plainly

If only one admin is active, nothing that admin writes can be approved through
this queue. There is no "approve anyway" flag, by design: adding one would make
the ban advisory and it would be used every time. The committee needs two
people willing to click approve, or it does not get the second pair of eyes it
asked for.

#### `POST /posts` is not removed, and is not blocked

The existing admin route still creates and publishes a post directly, with no
submission and no review:

```
POST /posts        requireAdmin    create a post, live immediately
PATCH /posts/:slug requireAdmin    edit a published post
DELETE /posts/:slug requireAdmin
```

Keep it. The seed scripts need it, migrations need it, and a committee notice
that has to go out this afternoon needs it. But be honest about what it means:

> **An admin who wants to skip review can.** The queue is the committee's
> working agreement, enforced by habit and by the dashboard only offering the
> submission flow. It is not enforced by the API.

That is a reasonable place to land for a student committee — the people who
could bypass it are the same people who would approve it. If it ever stops
being reasonable, the fix is to restrict `POST /posts` to the machine token
(`req.admin.kind === 'machine'`), which leaves scripts working and takes the
shortcut away from people. Do not do this until someone actually abuses it;
until then it only makes seeding harder to debug.

#### The dashboard does not write

The admin dashboard has no post editor, no "new post" button, and no draft
list. It reviews: read a submission, approve it, request changes, reject it.
An admin who wants to *write* goes to the website and signs in there.

This is worth holding to, because the obvious convenience — "just put a quick
editor in the dashboard too" — is what breaks it. A second editor is a second
set of validation rules to keep in step, and it would sit one click away from
the approve button, which is the exact pair this design is trying to keep
apart.

The practical cost is small and should be stated: an admin uses two surfaces
with the same Google account — the website to write and to read feedback, the
dashboard to review other people's work. `CORS_ORIGINS` must therefore list
both origins (§9), and the website's origin must be on the OAuth client's
authorised origins, not just the dashboard's.

---

## 4. Schema

### 4.1 `post_submissions` (new)

Add to `db/schema.mjs`, and `postSubmissions: 'post_submissions'` to
`COLLECTIONS` in `src/db.ts`. Same conventions as the others:
`additionalProperties: false`, ISO-day strings for calendar days, `Date` for
instants.

```js
{
  name: 'post_submissions',
  validator: { $jsonSchema: {
    bsonType: 'object',
    additionalProperties: false,
    required: ['title', 'excerpt', 'category', 'tags', 'markdown',
               'authorEmail', 'authorName', 'status', 'reviewNote',
               'createdAt', 'updatedAt'],
    properties: {
      _id: { bsonType: 'objectId' },

      // — the author's content —
      title:    { bsonType: 'string', minLength: 1, maxLength: 250 },
      excerpt:  { bsonType: 'string', maxLength: 600 },
      category: { bsonType: 'string', minLength: 1, maxLength: 80 },
      tags:     { bsonType: 'array', maxItems: 25, items: { bsonType: 'string' } },
      markdown: { bsonType: 'string', minLength: 1, maxLength: 200000 },

      // — identity, from the verified token, never the request body —
      authorEmail: { bsonType: 'string', minLength: 3, maxLength: 200 }, // lowercased
      authorName:  { bsonType: 'string', minLength: 1, maxLength: 160 }, // shown as byline

      // — workflow —
      status: { enum: ['draft', 'pending', 'changes_requested', 'approved', 'rejected'] },
      reviewNote:  { bsonType: 'string', maxLength: 1000 },
      submittedAt: { bsonType: ['date', 'null'] },
      reviewedAt:  { bsonType: ['date', 'null'] },
      reviewedBy:  { bsonType: ['string', 'null'], maxLength: 200 },
      // set on approval: the posts._id (slug) this became
      postSlug:    { bsonType: ['string', 'null'], maxLength: 120 },
      // set only when rejected, to drive the TTL index
      rejectedAt:  { bsonType: 'date' },

      createdAt: { bsonType: 'date' },
      updatedAt: { bsonType: 'date' },
    },
  } },
  indexes: [
    // the admin queue: status, newest submission first
    { key: { status: 1, submittedAt: -1 }, name: 'post_submissions_queue' },
    // "my posts": one author's list
    { key: { authorEmail: 1, updatedAt: -1 }, name: 'post_submissions_by_author' },
    // retention — see §8
    { key: { rejectedAt: 1 }, name: 'post_submissions_rejected_ttl',
      expireAfterSeconds: 30 * 24 * 60 * 60 },
  ],
}
```

Deliberately **absent**, as with team submissions: `slug`, `date`, `draft`.
The slug is a URL the leads own; the publication date is set at approval;
"draft" on a submission is `status`, not a boolean.

There is no "one pending per author" unique index — an author may have several
posts in flight. Cap it in code instead (§7).

### 4.2 `posts` (small change)

`posts` has `additionalProperties: false`, so a new field must be added to the
validator or the approval insert will be refused:

```js
// in the posts validator's properties:
submissionId: { bsonType: ['objectId', 'null'] },   // provenance; not required
```

Do **not** store the author's email on the post. `author` already holds the
byline (`authorName`) and is public. `submissionId` is enough to find the
email through an admin-only route if it is ever needed.

Re-run `npm run db:indexes` — it updates validators and creates indexes
idempotently.

---

## 5. Routes

Mount **before** the posts router, exactly as `/team/submissions` precedes
`/team`. `/posts/:slug` accepts a slug, so it would otherwise swallow
`/posts/submissions` and look for a post with that slug.

```ts
// src/app.ts
app.use('/posts/submissions', postSubmissionsRouter);   // must stay above…
app.use('/posts', postsRouter);                          // …this
```

Add a comment saying so, as `app.ts` already does for team. **Also reserve the
slug**: add `'submissions'` to a `RESERVED_SLUGS` list checked in
`postFields.slug` (zod `.refine`). Otherwise an admin could create a post at
`/posts/submissions` that nothing could ever read.

Within the submissions router, register in this order. `/mine` is a literal
segment and must precede `/:id`.

```
/                         POST   requireUser   create
/mine                     GET    requireUser   own list
/mine/:id                 GET    requireUser   own, full
/mine/:id                 PATCH  requireUser   edit own
/mine/:id                 DELETE requireUser   withdraw own
/mine/:id/submit          POST   requireUser   send for review
/                         GET    requireAdmin  queue
/:id                      GET    requireAdmin  one, with rendered html
/:id/approve              POST   requireAdmin
/:id/request-changes      POST   requireAdmin
/:id/reject               POST   requireAdmin
/:id                      DELETE requireAdmin  spam removal
```

`POST /` (contributor create) and `GET /` (admin queue) share a path but not
a method, so they coexist.

### 5.1 State machine

```
              ┌──────────────── PATCH (author) ────────────────┐
              ▼                                                  │
 create ──▶ draft ──submit──▶ pending ──request-changes──▶ changes_requested
              ▲                  │                                │
              │                  ├──approve──▶ approved (terminal) │
              │                  └──reject───▶ rejected (terminal) │
              └──────────── submit (after edits) ◀───────────────┘
```

| From | Action | To | Who |
|---|---|---|---|
| — | create | `draft` (or `pending` if `submit: true`) | contributor |
| `draft`, `changes_requested` | PATCH | same | author |
| `draft`, `changes_requested` | submit | `pending` | author |
| `pending` | request changes | `changes_requested` | admin |
| `pending` | approve | `approved` | admin |
| `pending` | reject | `rejected` | admin |
| `draft`, `pending`, `changes_requested` | DELETE (mine) | gone | author |
| any | DELETE | gone | admin |

Everything else is a `409 ConflictError` with a message that names the current
state ("That post is awaiting review and can't be edited. Withdraw it to edit
it."). **Authors cannot edit while `pending`** — otherwise the reviewer reads
one thing and approves another. Withdrawing (DELETE) is the escape hatch.

Guard transitions in the **query**, not in a read-then-write: use
`findOneAndUpdate({ _id, status: 'pending' }, …)` and treat a null result as
"someone else got there first". Two admins approving at once must not both
succeed.

### 5.2 Contributor routes

#### `POST /posts/submissions` — `requireUser`

JSON body (not multipart: there are no images, §10).

```ts
export const submissionInput = z.object({
  title:    z.string().trim().min(1).max(250),
  excerpt:  z.string().trim().max(600).optional(),
  category: z.string().trim().min(1).max(80).optional(),
  tags:     z.array(z.string().trim().min(1).max(60)).max(25).optional(),
  markdown: z.string().min(1).max(200_000),
  /** false (default) saves a draft; true saves and sends for review in one call. */
  submit:   z.boolean().optional(),
}).strict();

export const submissionPatch = submissionInput.omit({ submit: true })
  .partial()
  .refine((b) => Object.keys(b).length > 0, 'Provide at least one field to update');
```

As everywhere else in this API: **`.optional()`, never `.default()`**, or
`.partial()` will turn an empty PATCH into "reset these fields".

Behaviour:

- `authorEmail`, `authorName` come from `req.user`. They are not in the schema;
  `.strict()` rejects them if sent.
- `status` is `submit ? 'pending' : 'draft'`; set `submittedAt` when pending.
- Enforce the caps in §7 before inserting.
- `201 { "submission": <OwnSubmission> }` — here, unlike the team form, echoing
  the record back is fine: it is the caller's own, and they need the id.

#### `GET /posts/submissions/mine` — `requireUser`

All the caller's submissions, `updatedAt` desc, **without `markdown`** (list
view). `200 { "submissions": OwnSubmission[] }`.

#### `GET /posts/submissions/mine/:id` — `requireUser`

Full record **including `markdown`**, so the editor can load it. Filter by
`{ _id, authorEmail: req.user.email }` in the query itself — never fetch by id
and compare afterwards. No match → `404`.

#### `PATCH /posts/submissions/mine/:id` — `requireUser`

`submissionPatch`. Allowed only from `draft` / `changes_requested`; else `409`.
Query filter must include `authorEmail` **and** the allowed statuses.

#### `POST /posts/submissions/mine/:id/submit` — `requireUser`

`draft | changes_requested → pending`. Re-validates the stored content is
complete (title and non-empty markdown), stamps `submittedAt`, clears
`reviewNote` (the previous round's feedback is now answered). `200 { submission }`.

#### `DELETE /posts/submissions/mine/:id` — `requireUser`

Withdraw. Allowed from `draft`, `pending`, `changes_requested`; `approved` and
`rejected` → `409` (the first is published, the second is retained for the TTL
and then goes by itself). `200 { deleted: true }`.

### 5.3 Admin routes

#### `GET /posts/submissions?status=` — `requireAdmin`

`status` ∈ `pending` (default) · `changes_requested` · `approved` · `rejected` ·
`draft` · `all`. Newest `submittedAt` first (drafts have none: fall back to
`updatedAt`). **Drafts are visible to admins** but the dashboard hides them by
default; do not treat an author's unsent draft as review work.

`200 { "submissions": AdminSubmission[] }` — no `markdown` in the list.

#### `GET /posts/submissions/:id` — `requireAdmin`

One record **with `markdown` and a server-rendered `html`**:

```ts
html: renderMarkdown(doc.markdown)   // the existing sanitised pipeline
```

The dashboard displays `html`, **not** the markdown, for reading. It is the
same sanitised render the public gets, so what the reviewer sees is what a
visitor will see, and no unsanitised text from a stranger is ever rendered by
the dashboard's own code.

#### `POST /posts/submissions/:id/approve` — `requireAdmin`

```ts
export const approvalInput = z.object({
  slug:     slugField.optional(),       // else derived from the title
  category: z.string().trim().min(1).max(80).optional(),
  tags:     z.array(z.string().trim().min(1).max(60)).max(25).optional(),
  excerpt:  z.string().trim().max(600).optional(),
  /** ISO day; else today. */
  date:     isoDay.nullable().optional(),
  /** true (default): goes live. false: created as a draft post to finish later. */
  publish:  z.boolean().optional(),
}).strict();
```

In **one transaction** (`withTransaction`, as `approveSubmission` does for
team): insert the `posts` document and mark the submission approved. Those two
writes must agree, or a second approval creates a duplicate post.

- Slug: `overrides.slug ?? availablePostSlug(slugify(title))`, trying
  `base`, `base-2` … up to 50, checking `posts` **inside the session**. Copy
  `availableSlug` from `team/submissions.repo.ts`. The unique `_id` is the real
  backstop; a lost race is a 409 (`isDuplicateKey` → `ConflictError`).
- `author` ← `authorName`. `markdown` ← submission markdown (reviewer edits to
  the text are out of scope for v1; use request-changes).
- `draft` ← `publish === false`. `publishedOn` ← `overrides.date ?? today`.
- Set `posts.submissionId`; set submission `postSlug`, `status: 'approved'`,
  `reviewedAt`, `reviewedBy = reviewer(req)`.
- Guard: filter on `status: 'pending'`; anything else → `409`.
- After commit: `revalidateSite(['/blog', `/blog/${slug}`])`.
- `200 { post: PostMeta }`.

#### `POST /posts/submissions/:id/request-changes` — `requireAdmin`

`{ reviewNote }` — **required**, 1–1000 chars. A request for changes with no
changes listed is useless. `pending → changes_requested`; stamp `reviewedAt`,
`reviewedBy`. `200 { submission }`.

#### `POST /posts/submissions/:id/reject` — `requireAdmin`

`{ reviewNote? }`. `pending → rejected`; set `rejectedAt` (starts the TTL).
`200 { rejected: true }`.

#### `DELETE /posts/submissions/:id` — `requireAdmin`

Hard delete, for spam. `200 { deleted: true }`.

---

## 6. Response shapes

Two shapes, because they have different audiences. Mirror the dashboard's
`app/lib/api/types.ts` (§11).

```ts
/** What an author sees of their own work. */
interface OwnSubmission {
  id: string;
  title: string; excerpt: string; category: string; tags: string[];
  markdown?: string;               // only on GET /mine/:id and create/patch responses
  status: 'draft' | 'pending' | 'changes_requested' | 'approved' | 'rejected';
  /** The reviewer's feedback. Shown to the author. */
  reviewNote: string;
  /** Present once approved, so the author can link to the live post. */
  postSlug: string | null;
  submittedAt: string | null;
  createdAt: string; updatedAt: string;
}

/** What an admin sees. Superset of the above. */
interface AdminSubmission extends OwnSubmission {
  authorName: string;
  authorEmail: string;            // admin-only. Never in an Own response or a public one.
  reviewedAt: string | null;
  reviewedBy: string | null;
  readingTime: number;            // same estimate as posts
  html?: string;                  // only on GET /:id
}
```

`reviewedBy` (an admin's email) is **not** in `OwnSubmission`: an author is told
what was decided and why, not which committee member's address decided it.

---

## 7. Abuse and limits

This is the first place an untrusted person can store a lot of text on our
database, so be deliberate.

- **Global limit** already applies (240/min/IP).
- **Writes per user**: extend `rateLimit` with an optional `key: (req) => string`
  and key the contributor write limiter on `req.user.email`, not IP — a campus
  network shares one IP across hundreds of students, and an IP key would block
  an entire hall. Suggested: `POST /posts/submissions` 10/hour; `PATCH` 60/hour.
  Order matters: `requireUser` must run **before** the limiter so `req.user`
  exists.
- **Open work cap**: reject create with `409` if the author already has **5**
  submissions in `draft | pending | changes_requested`.
  `countDocuments({ authorEmail, status: { $in: [...] } })`.
- **Size**: the global JSON limit is 1 MB and `markdown` is capped at 200 000
  chars; both already hold. Don't raise either for this route.
- No honeypot: a signed-in Google account is the friction.

The in-process limiter caveat in `rateLimit.ts` applies unchanged (per-instance
on serverless). It stops a loose script, not a flood.

---

## 8. Content safety and retention

**Sanitisation is already central, and must stay that way.** `renderMarkdown`
runs `rehype-sanitize` on every read, so a contributor storing `<script>` gets
it stripped for every visitor and the reviewer. Do not add a code path that
renders unsanitised HTML. Do not store rendered HTML.

Hardening worth adding because the author is a stranger:

1. **Mark outbound links** from submitted posts `rel="nofollow ugc noopener"`
   (a small rehype step after sanitize) — otherwise the blog is free SEO real
   estate for spammers. Doing it for all posts is simpler than special-casing.
2. **Tell reviewers when raw HTML was present.** Optional: set
   `hadRawHtml: true` on the submission if the markdown contains a tag the
   sanitiser would strip, and surface it in `AdminSubmission`. Not required for
   v1.

**Retention.** A submission holds an email address.
- `rejected` → deleted 30 days after rejection by the TTL index above. Clear
  `rejectedAt` on any path that leaves the rejected state (there is none today,
  but approval code that copies the team version's `$unset` is correct).
- `approved` keeps `authorEmail` as the audit trail. If you would rather not,
  null it on approval — but then "who wrote this" is lost to the committee.
  Decide with the leads; default is **keep**.
- `draft` never expires, and that is a decision: an inactive draft is the
  author's. Add a cleanup for drafts untouched for a year only if storage
  becomes a concern.
- **Never log** request bodies or emails on these routes (the team route makes
  the same promise).

---

## 9. Configuration

| Variable | Change |
|---|---|
| `GOOGLE_CLIENT_ID` | **Must now also be the client id the website signs contributors in with**, because `audience` is checked. Simplest: add the website's origin to the *same* OAuth client's "Authorised JavaScript origins". If you want separate clients, make `googleClientId()` return a list and pass `audience: [...]` to `verifyIdToken` — it accepts an array. |
| `CORS_ORIGINS` | Add the website's origin(s). Contributors call the API **from their browser** with a bearer token; today only the admin dashboard does. |
| `ADMIN_EMAILS` | unchanged |

CORS currently allows `GET, POST, PATCH, DELETE, OPTIONS` and the
`Content-Type, Authorization` headers — enough. No change.

Document the new behaviour in `.env.example` next to `GOOGLE_CLIENT_ID`.

---

## 10. Out of scope for v1 (decide before building around them)

- **Images in post bodies.** `/uploads` is admin-only, and the dashboard's
  editor has no image button. Contributors write text. A real image story needs
  a contributor upload route with its own prefix (`blog-submissions/`),
  stricter size caps, and moving images on approval as team photos are.
- **Email notifications** ("your post was approved / needs changes"). The
  author sees the verdict by signing in and reading `/mine`. If you add mail,
  send it after the transaction commits and never let a mail failure fail the
  approval.
- **Reviewer edits.** Reviewers request changes; they do not rewrite.
- **Co-authors**, **scheduled publishing**, **tag/category moderation**.
- **Editing a published post** goes through the existing admin
  `PATCH /posts/:slug`. The submission is not reopened.

---

## 11. The admin dashboard's side (already built, UI only)

The dashboard repo has the screens; they call endpoints that do not exist yet,
so they currently show the API's 404. They are the executable form of this
spec — if the two disagree, fix whichever is wrong and update both.

| Screen | Calls |
|---|---|
| `/blog/submissions` — the review queue, filtered by status | `GET /posts/submissions?status=` |
| `/blog/submissions/:id` — read the post, decide | `GET /posts/submissions/:id`, `POST …/approve`, `…/request-changes`, `…/reject`, `DELETE …/:id` |

**Nothing else.** There is no authoring screen here and there should not be one
(§3.5). If the dashboard currently has a post editor or a "new post" button,
remove it — authoring moved to the website.

A submission the signed-in admin wrote themselves must show **"awaiting another
admin"** in place of the approve button. The API refuses self-approval with a
`403` regardless, but a button that always fails is a bug report waiting to be
filed.

### 11.1 The website's side (not built)

The contributor-facing half lives in the website repo, and now serves admins
too:

| Screen | Calls |
|---|---|
| `/blog/write` — the editor, for anyone signed in with Google | `POST /posts/submissions`, `PATCH …/mine/:id`, `POST …/mine/:id/submit` |
| `/blog/mine` — my posts, their status, and the reviewer's feedback | `GET /posts/submissions/mine`, `GET …/mine/:id` |

`GET /auth/user` (§3.3) tells the website who is signed in, and whether to show
a link across to the dashboard's review queue.

Client contract: `app/lib/api/types.ts` (`PostSubmission`, `PostApprovalInput`),
`app/lib/api/resources.ts` (`fetchPostSubmissions` …), `hooks.ts`
(`usePostSubmissions` …). The contributor-facing form is a **website** feature
and is not part of the dashboard.

---

## 12. Test checklist

Extend `scripts/auth-matrix.mjs` and `scripts/smoke.mjs` — they are the house
test harness (`npm run smoke:auth`, `npm run smoke`). Assert at least:

**Auth**
- [ ] No credential → 401 on every `/posts/submissions*` route.
- [ ] `ADMIN_API_TOKEN` on a contributor route → 401 (token is not a user).
- [ ] Valid Google token, wrong audience → 401.
- [ ] Valid Google token, `email_verified: false` → 403.
- [ ] Contributor token on `GET /posts/submissions` (queue) → 403 with the
      existing "not on the admin list" message.
- [ ] Admin token on `/mine` routes works and is scoped to the admin's own email.

**Ownership**
- [ ] User A cannot GET/PATCH/DELETE/submit user B's submission: all **404**.
- [ ] Sending `authorEmail` or `status` in a create/patch body → 400 (`.strict()`).

**Workflow**
- [ ] create → draft; create with `submit: true` → pending.
- [ ] PATCH while `pending` → 409; after request-changes → 200.
- [ ] submit from `changes_requested` clears `reviewNote`.
- [ ] request-changes without `reviewNote` → 400.
- [ ] approve twice → second is 409, and exactly one post exists.
- [ ] two concurrent approvals → one 200, one 409.
- [ ] approve with a slug that exists → derived `-2`; with an explicit taken
      slug → 409.
- [ ] approve creates `posts` doc with `author = authorName`, `draft` per
      `publish`, `submissionId` set, and **no email on it**.
- [ ] admin who authored a post cannot approve it (403); another admin can.
- [ ] an admin can create, edit and submit through `/mine` like any contributor,
      and the resulting post's `author` is their Google name, not `GDGOC LASU`.
- [ ] the machine token is exempt from the self-approval ban (it has no email),
      so seeding still works.
- [ ] `submissions` as a post slug is rejected by `postInput`.

**Safety**
- [ ] Markdown containing `<script>`, `onerror=`, `javascript:` links →
      stripped in `GET /posts/submissions/:id` `html` and in the published post.
- [ ] 6th open submission → 409; 11th create in an hour → 429.
- [ ] Rejected submission has `rejectedAt`; approved does not.
