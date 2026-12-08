# Team submissions — API implementation spec

Lets a committee member fill in their own profile instead of someone editing
`src/seed/team.ts` by hand. A submission is **not** a team member: it lands in a
pending queue, and a lead publishes it.

The form that calls this already exists in the website repo at
`app/team/submit/page.tsx`. Everything below describes what it expects.

Nothing in this document is implemented yet.

---

## 1. Why a separate queue

The obvious shortcut is to let the form write straight into `team_members` with
`published = false`. Don't:

- A slug is unique. The first spammer to submit "ada-lovelace" blocks the real
  Ada from ever claiming it, and you cannot tell which row is which.
- `team_members` rows are trusted — they are what the site renders. Mixing
  unreviewed public input into that table means every future query has to
  remember `WHERE published = true`, and one forgotten clause publishes spam.
- A submission carries things a member record should not keep: the submitter's
  email, a free-text note to the leads, a review decision.

So: a `team_submissions` table, and approval copies data across.

---

## 2. Schema

New migration, `db/migrations/002_team_submissions.sql`. Append-only — never
edit `001_init.sql`.

```sql
CREATE TABLE IF NOT EXISTS team_submissions (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),

  -- Set when the submission updates an existing member rather than adding
  -- one. The form does not populate this yet; a lead sets it when they spot
  -- that a submission matches somebody already on the page.
  member_id       uuid REFERENCES team_members(id) ON DELETE SET NULL,

  name            text NOT NULL,
  role            text NOT NULL,
  category        text NOT NULL
                    CHECK (category IN ('leads','technical','design','programs','outreach')),

  -- Contact detail, never published. See §7.
  email           text NOT NULL,

  socials         jsonb NOT NULL DEFAULT '{}'::jsonb,
  image_url       text,
  note            text NOT NULL DEFAULT '',

  status          text NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending','approved','rejected')),
  review_note     text NOT NULL DEFAULT '',
  reviewed_at     timestamptz,

  -- Kept for rate limiting and abuse triage only. See §7 on retention.
  submitter_ip    inet,

  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TRIGGER team_submissions_set_updated_at
  BEFORE UPDATE ON team_submissions
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- The review queue is the only listing that matters, and it is always
-- filtered by status.
CREATE INDEX IF NOT EXISTS team_submissions_status_idx
  ON team_submissions (status, created_at DESC);
```

`set_updated_at()` and `gen_random_uuid()` already exist from `001_init.sql`.

Note what is **absent**: no `slug` and no `accent`. Neither is the submitter's
business — a slug is a URL the leads own, and an accent is a design decision.
Both are assigned at approval (§5).

---

## 3. `POST /team/submissions` — public

The only public write in the service. `multipart/form-data`, because the photo
arrives in the same request.

### Fields, exactly as the form sends them

| Field | Required | Rule |
|---|---|---|
| `name` | ✓ | 1–160 chars after trim |
| `role` | ✓ | 1–160 chars after trim |
| `category` | ✓ | one of `leads` `technical` `design` `programs` `outreach` |
| `email` | ✓ | plausible email, ≤ 200 chars |
| `note` | – | ≤ 1000 chars |
| `photo` | – | image file; same rules as `/uploads` |
| `social_linkedin` | – | `http(s)` URL, ≤ 500 chars |
| `social_github` | – | as above |
| `social_twitter` | – | as above |
| `social_instagram` | – | as above |
| `social_website` | – | as above |
| `hp_website` | – | honeypot; see below |

The `social_*` fields collapse into the `socials` jsonb under their bare names
(`social_github` → `socials.github`), so the shape matches `team_members`
exactly and approval is a copy rather than a translation. Drop empty ones
rather than storing `""`.

**Reuse the existing validators.** `socialUrl` in `src/modules/team/repo.ts`
already rejects `javascript:` — Zod's `.url()` alone does not. Do not write a
second URL check.

### Honeypot

`hp_website` is hidden in the form, so a human never fills it. If it arrives
non-empty, respond **`201` as though it worked** and write nothing. A `400`
teaches the bot which field gave it away; a silent success does not.

### Photo

The browser downscales to 1200px before upload, so expect well under 500 KB.
Validate anyway, with the same `storeImage()` used by `/uploads`: magic-byte
sniffing, 6 MB cap, extension from the sniffed type.

Store under the `submissions/` prefix, not `team/` — an unreviewed image is not
a team photo yet. Add `'submissions'` to `ALLOWED_PREFIXES`.

> **Platform limit.** A Vercel serverless function rejects a request body over
> 4.5 MB before your code runs, so the effective ceiling here is below the
> 6 MB rule. The form's client-side resize is what keeps submissions clear of
> it; if you ever drop that resize, switch to Vercel Blob client uploads so the
> bytes never pass through the function.

### Rate limiting

The global limiter (240/min) is far too loose for a public write. Add a second,
stricter one on this route: **5 per hour per IP**, keyed on `req.ip`.

Remember what §"Security notes" in the README says — those counters live in
process memory, so on serverless this is a speed bump per instance, not a
global cap. It is enough to stop a loose script, not a determined flood.

Also reject a second pending submission from the same email:

```sql
SELECT 1 FROM team_submissions WHERE email = $1 AND status = 'pending' LIMIT 1
```

→ `409 { "error": "You already have a submission awaiting review." }`

### Responses

| Status | When | Body |
|---|---|---|
| `201` | accepted, or honeypot tripped | `{ "submitted": true }` |
| `400` | validation or image rejected | `{ "error": "...", "details": [...] }` |
| `409` | pending submission already exists for that email | `{ "error": "..." }` |
| `429` | rate limited | `{ "error": "..." }` |
| `503` | Blob store missing or private | `{ "error": "..." }` |

**Return no record.** `{ "submitted": true }` and nothing else. Echoing the
stored row back would turn this endpoint into a way to read what other people
submitted by guessing ids.

### CORS

The browser posts this cross-origin, so the website's origins must be in
`CORS_ORIGINS` — for example
`http://localhost:3000,https://gdgoclasu.vercel.app`. Without it the request
fails in the browser before it reaches any of the logic above.

---

## 4. Review endpoints — admin only

All require `Authorization: Bearer $ADMIN_API_TOKEN` via the existing
`requireAdmin` middleware.

### `GET /team/submissions?status=pending`

`status` defaults to `pending`; accepts `approved`, `rejected`, `all`. Newest
first. Returns the full rows, email included — this response is behind the
token.

```json
{ "submissions": [ { "id": "...", "name": "...", "status": "pending", ... } ] }
```

### `GET /team/submissions/:id`

One submission, or `404`.

### `POST /team/submissions/:id/approve`

The interesting one. Body is optional and lets the lead override what the
submitter cannot set:

```json
{ "slug": "ada-lovelace", "accent": "green", "sortOrder": 12, "role": "Technical Lead" }
```

Behaviour:

1. Load the submission. Not found → `404`. Already `approved` → `409`
   (approving twice would create a duplicate member).
2. Determine the slug: the body's `slug` if given, else derive from `name`
   (lowercase, non-alphanumerics → `-`, trim stray `-`). On collision, append
   `-2`, `-3`, … Deriving silently is fine; failing because two people share a
   name is not.
3. Determine the accent: the body's `accent` if given, else pick from `ACCENTS`
   to keep the four colours balanced — `ACCENTS[memberCount % 4]` is enough.
4. Move the photo from `submissions/` to `team/`, using `copy()` then `del()`
   from `@vercel/blob`. Keeping an approved member's photo under
   `submissions/` works but leaves the store meaningless to read.
5. `member_id` set → `UPDATE` that member. Otherwise `INSERT` a new one with
   `published = true`.
6. Mark the submission `approved`, stamp `reviewed_at`.
7. `revalidateSite(['/team', '/'])`.

Steps 5 and 6 must share one transaction. A member created without the
submission being marked approved can be approved again, creating a duplicate.

Returns `{ "member": { ... } }` — the created or updated member.

### `POST /team/submissions/:id/reject`

Body: `{ "reviewNote": "optional, for your own records" }`.

Marks it `rejected`, stamps `reviewed_at`, and **deletes the uploaded photo**
via `removeImage()` — a rejected submission's image should not sit in the store
indefinitely. Returns `{ "rejected": true }`.

### `DELETE /team/submissions/:id`

Hard delete, for clearing out spam. Deletes the photo too. `{ "deleted": true }`.

---

## 5. Where the code goes

Follow the existing layout — SQL only in `repo.ts`, HTTP only in `routes.ts`:

```
db/migrations/002_team_submissions.sql
src/modules/team/submissions.repo.ts     schema + queries
src/modules/team/submissions.routes.ts   the endpoints
```

Mount in `src/app.ts` before the `/team` router, or as a child of it. Mind the
ordering if you mount it inside `teamRouter`: `/team/:id` would otherwise
swallow `/team/submissions` and treat "submissions" as a slug. Registering the
submissions routes first avoids it, and is worth a comment so nobody
rearranges them later.

---

## 6. The gap this does not close

The website currently renders the team page from the hard-coded
`app/data/team.ts`. Approving a submission writes to Postgres, which that file
knows nothing about — **so an approved member still will not appear on the
site.**

For "no more hard-coding" to actually hold, the website's team page has to read
from this API. That is a separate change in the website repo:
`app/team/page.tsx` fetches `GET /team` server-side and passes the result to
the existing directory component.

Until then this flow ends at the database.

---

## 7. Personal data

`email` and `submitter_ip` are personal data, deliberately kept out of every
public response:

- `GET /team` and `GET /team/:id` must never include them. Approval copies
  name, role, category, socials and photo across — not the email.
- The admin listing may include them; it is behind the token.
- Decide a retention rule and apply it. A reasonable default: delete rejected
  submissions after 30 days, and null `submitter_ip` on approval, since it was
  only ever there for rate limiting.

Do not log the email on a successful submission. Logs are the easiest place for
personal data to leak into somewhere nobody is thinking about it.
