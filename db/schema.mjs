/**
 * The database schema: one entry per collection, with its JSON Schema
 * validator and its indexes.
 *
 * Applied by `npm run db:indexes`, which creates what is missing and updates
 * the validator on what already exists. It is safe to re-run.
 *
 * Mongo does not require a schema, but these documents have a fixed shape and
 * a typo'd field would otherwise be stored happily and read back as
 * `undefined` — so the validators carry over what the old Postgres columns and
 * CHECK constraints enforced. `additionalProperties: false` is the equivalent
 * of a fixed column list: adding a field means adding it here too, exactly as
 * it would have meant a migration before.
 *
 * One constraint did not survive the move: events had a CHECK that end_date >=
 * start_date. JSON Schema cannot compare two fields, so that rule now lives in
 * updateEvent() in src/modules/events/repo.ts.
 */

import { TENURE_PATTERN } from '../src/lib/tenure.ts';

const ACCENTS = ['blue', 'green', 'red', 'yellow'];
// Keep in step with src/modules/team/repo.ts. The validator is the floor: it
// refuses a bad category even when a write bypasses the API's zod schema.
const TEAM_CATEGORIES = [
  'leads',
  'programs',
  'technical',
  'community',
  'content',
  'mentorship',
  'design',
];

/** Lowercase words joined by single hyphens — the same rule the API validates. */
const SLUG_PATTERN = '^[a-z0-9]+(?:-[a-z0-9]+)*$';
const ISO_DAY_PATTERN = '^\\d{4}-\\d{2}-\\d{2}$';

/** An ISO day string, or null for "no date". */
const nullableIsoDay = { bsonType: ['string', 'null'], pattern: ISO_DAY_PATTERN };
const nullableString = { bsonType: ['string', 'null'] };

export const collections = [
  {
    name: 'team_members',
    validator: {
      $jsonSchema: {
        bsonType: 'object',
        additionalProperties: false,
        required: [
          'slug', 'name', 'role', 'category', 'accent', 'tenure',
          'socials', 'sortOrder', 'published', 'createdAt', 'updatedAt',
        ],
        properties: {
          _id: { bsonType: 'objectId' },
          slug: { bsonType: 'string', pattern: SLUG_PATTERN, maxLength: 100 },
          /**
           * The academic session this person served in, "2025/2026".
           *
           * A member belongs to a session, not to the organisation in general:
           * the committee turns over every year and last year's team is still
           * true. GET /team answers for one session at a time.
           */
          tenure: { bsonType: 'string', pattern: TENURE_PATTERN },
          name: { bsonType: 'string', minLength: 1, maxLength: 160 },
          role: { bsonType: 'string', minLength: 1, maxLength: 160 },
          category: { enum: TEAM_CATEGORIES },
          accent: { enum: ACCENTS },
          // Either an uploaded Cloudinary URL or a /public path from the
          // original static import.
          imageUrl: { bsonType: ['string', 'null'], maxLength: 1000 },
          socials: {
            bsonType: 'object',
            additionalProperties: false,
            properties: {
              linkedin: { bsonType: 'string' },
              twitter: { bsonType: 'string' },
              github: { bsonType: 'string' },
              // Collected by the public submission form, stored on approval,
              // not yet rendered by the website.
              instagram: { bsonType: 'string' },
              website: { bsonType: 'string' },
            },
          },
          sortOrder: { bsonType: 'int', minimum: 0 },
          published: { bsonType: 'bool' },
          createdAt: { bsonType: 'date' },
          updatedAt: { bsonType: 'date' },
        },
      },
    },
    /**
     * Replaced when tenures arrived: a slug is unique within a session, not
     * across all of them, and every listing is now filtered by session.
     */
    dropIndexes: ['team_slug_unique', 'team_listing'],
    indexes: [
      /**
       * The slug is how the website addresses a member, so it must be unique —
       * but only within a tenure. Somebody re-elected for a second year is two
       * documents with the same slug, and a globally unique index would force
       * the second one to be "ada-lovelace-2", which is nobody's URL.
       */
      { key: { tenure: 1, slug: 1 }, name: 'team_slug_unique_per_tenure', unique: true },
      {
        key: { tenure: 1, published: 1, sortOrder: 1, name: 1 },
        name: 'team_listing_by_tenure',
      },
    ],
  },

  {
    name: 'events',
    validator: {
      $jsonSchema: {
        bsonType: 'object',
        additionalProperties: false,
        required: [
          '_id', 'title', 'label', 'summary', 'dateText', 'dateNote',
          'duration', 'format', 'venue', 'seats', 'accent', 'highlights',
          'cta', 'sortOrder', 'published', 'createdAt', 'updatedAt',
        ],
        properties: {
          // Human-readable ('bootcamp-2026'): /events links to #id anchors and
          // the calendar keys off it.
          _id: { bsonType: 'string', pattern: SLUG_PATTERN, maxLength: 100 },
          title: { bsonType: 'string', minLength: 1, maxLength: 200 },
          label: { bsonType: 'string', minLength: 1, maxLength: 100 },
          summary: { bsonType: 'string', minLength: 1, maxLength: 2000 },
          // The display strings ("Applications open now"), which deliberately
          // do not always map to a date.
          dateText: { bsonType: 'string', minLength: 1, maxLength: 200 },
          dateNote: { bsonType: 'string', maxLength: 300 },
          // Real days, so the calendar can query them.
          startDate: nullableIsoDay,
          endDate: nullableIsoDay,
          timeText: nullableString,
          duration: { bsonType: 'string', maxLength: 100 },
          format: { bsonType: 'string', maxLength: 150 },
          venue: { bsonType: 'string', maxLength: 200 },
          seats: { bsonType: 'string', maxLength: 150 },
          accent: { enum: ACCENTS },
          highlights: { bsonType: 'array', items: { bsonType: 'string' } },
          cta: {
            bsonType: 'object',
            additionalProperties: false,
            required: ['label', 'href'],
            properties: {
              label: { bsonType: 'string', minLength: 1, maxLength: 120 },
              href: { bsonType: 'string', minLength: 1, maxLength: 1000 },
            },
          },
          sortOrder: { bsonType: 'int', minimum: 0 },
          published: { bsonType: 'bool' },
          createdAt: { bsonType: 'date' },
          updatedAt: { bsonType: 'date' },
        },
      },
    },
    indexes: [
      { key: { published: 1, sortOrder: 1 }, name: 'events_listing' },
      // Only dated events are ever looked up by date, so the undated ones stay
      // out of the index.
      {
        key: { startDate: 1 },
        name: 'events_start_date',
        partialFilterExpression: { startDate: { $type: 'string' } },
      },
    ],
  },

  {
    name: 'posts',
    validator: {
      $jsonSchema: {
        bsonType: 'object',
        additionalProperties: false,
        required: [
          '_id', 'title', 'excerpt', 'author', 'category', 'tags',
          'markdown', 'draft', 'createdAt', 'updatedAt',
        ],
        properties: {
          _id: { bsonType: 'string', pattern: SLUG_PATTERN, maxLength: 120 },
          title: { bsonType: 'string', minLength: 1, maxLength: 250 },
          excerpt: { bsonType: 'string', maxLength: 600 },
          publishedOn: nullableIsoDay,
          author: { bsonType: 'string', minLength: 1, maxLength: 160 },
          category: { bsonType: 'string', minLength: 1, maxLength: 80 },
          tags: { bsonType: 'array', items: { bsonType: 'string' } },
          // Markdown is the source of truth. HTML is rendered on read and
          // sanitised there — storing rendered HTML would mean a sanitiser fix
          // could never be applied retroactively to posts already stored.
          markdown: { bsonType: 'string', minLength: 1, maxLength: 200000 },
          draft: { bsonType: 'bool' },
          // Provenance only. The author's email is never copied onto a post.
          submissionId: { bsonType: ['objectId', 'null'] },
          createdAt: { bsonType: 'date' },
          updatedAt: { bsonType: 'date' },
        },
      },
    },
    indexes: [{ key: { draft: 1, publishedOn: -1 }, name: 'posts_listing' }],
  },

  {
    /**
     * The blog review queue. Separate from `posts` for the same reasons team
     * submissions are separate from members: a post's _id is its slug, and a
     * submission holds an email address and a review trail.
     */
    name: 'post_submissions',
    validator: {
      $jsonSchema: {
        bsonType: 'object',
        additionalProperties: false,
        required: ['title', 'excerpt', 'category', 'tags', 'markdown', 'authorEmail',
                   'authorName', 'status', 'reviewNote', 'createdAt', 'updatedAt'],
        properties: {
          _id: { bsonType: 'objectId' },
          title: { bsonType: 'string', minLength: 1, maxLength: 250 },
          excerpt: { bsonType: 'string', maxLength: 600 },
          category: { bsonType: 'string', minLength: 1, maxLength: 80 },
          tags: { bsonType: 'array', maxItems: 25, items: { bsonType: 'string' } },
          markdown: { bsonType: 'string', minLength: 1, maxLength: 200000 },
          authorEmail: { bsonType: 'string', minLength: 3, maxLength: 200 },
          authorName: { bsonType: 'string', minLength: 1, maxLength: 160 },
          status: { enum: ['draft', 'pending', 'changes_requested', 'approved', 'rejected'] },
          reviewNote: { bsonType: 'string', maxLength: 1000 },
          submittedAt: { bsonType: ['date', 'null'] },
          reviewedAt: { bsonType: ['date', 'null'] },
          reviewedBy: { bsonType: ['string', 'null'], maxLength: 200 },
          postSlug: { bsonType: ['string', 'null'], maxLength: 120 },
          rejectedAt: { bsonType: 'date' },
          createdAt: { bsonType: 'date' },
          updatedAt: { bsonType: 'date' },
        },
      },
    },
    indexes: [
      { key: { status: 1, submittedAt: -1 }, name: 'post_submissions_queue' },
      { key: { authorEmail: 1, updatedAt: -1 }, name: 'post_submissions_by_author' },
      {
        key: { rejectedAt: 1 },
        name: 'post_submissions_rejected_ttl',
        expireAfterSeconds: 30 * 24 * 60 * 60,
      },
    ],
  },

  {
    /**
     * The review queue for the public submission form.
     *
     * Deliberately NOT team_members with `published: false`. A member slug is
     * unique, so the first spammer to submit "ada-lovelace" would block the
     * real Ada from ever claiming it; team_members documents are trusted and
     * are what the site renders, so one forgotten `published` filter would
     * publish spam; and a submission carries things a member record should not
     * keep — the submitter's email, a note to the leads, a review decision.
     *
     * No `slug` and no `accent`: neither is the submitter's business. A slug is
     * a URL the leads own and an accent is a design decision, so both are
     * assigned at approval.
     */
    name: 'team_submissions',
    validator: {
      $jsonSchema: {
        bsonType: 'object',
        additionalProperties: false,
        required: ['name', 'role', 'category', 'email', 'tenure', 'socials', 'note',
                   'status', 'reviewNote', 'createdAt', 'updatedAt'],
        properties: {
          _id: { bsonType: 'objectId' },
          // Set when the submission updates an existing member rather than
          // adding one. Mongo has no foreign keys, so nothing cascades: if the
          // member is deleted, approval falls back to creating a new one,
          // which is what ON DELETE SET NULL achieved in the SQL schema.
          memberId: { bsonType: ['objectId', 'null'] },
          name: { bsonType: 'string', minLength: 1, maxLength: 160 },
          role: { bsonType: 'string', minLength: 1, maxLength: 160 },
          category: { enum: TEAM_CATEGORIES },
          // Contact detail, never published.
          email: { bsonType: 'string', minLength: 3, maxLength: 200 },
          /**
           * The session being collected, stamped by the API from the tenure
           * setting — never sent by the submitter, who has no business
           * declaring which year's team they are on.
           */
          tenure: { bsonType: 'string', pattern: TENURE_PATTERN },
          socials: {
            bsonType: 'object',
            additionalProperties: false,
            properties: {
              linkedin: { bsonType: 'string' },
              twitter: { bsonType: 'string' },
              github: { bsonType: 'string' },
              instagram: { bsonType: 'string' },
              website: { bsonType: 'string' },
            },
          },
          imageUrl: { bsonType: ['string', 'null'], maxLength: 1000 },
          note: { bsonType: 'string', maxLength: 1000 },
          status: { enum: ['pending', 'approved', 'rejected'] },
          reviewNote: { bsonType: 'string', maxLength: 1000 },
          reviewedAt: { bsonType: ['date', 'null'] },
          /**
           * Which admin approved or rejected this, taken from their verified
           * Google token — or the fixed label `api-token` when a script did it
           * with the shared credential. Null until reviewed.
           *
           * A lead's address, so it is no more publishable than the
           * submitter's: both live only on this collection, which only the
           * admin routes read.
           */
          reviewedBy: { bsonType: ['string', 'null'], maxLength: 200 },
          // Set only when rejected, and only so the TTL index below can expire
          // the document. See the retention note on that index.
          rejectedAt: { bsonType: 'date' },
          // Kept for rate limiting and abuse triage only, and cleared on
          // approval.
          submitterIp: { bsonType: ['string', 'null'], maxLength: 64 },
          createdAt: { bsonType: 'date' },
          updatedAt: { bsonType: 'date' },
        },
      },
    },
    // Superseded once the queue had to be filtered by session too.
    dropIndexes: ['submissions_queue'],
    indexes: [
      // The review queue is the only listing that matters, and it is always
      // filtered by status, and from the second year onwards by session.
      { key: { status: 1, tenure: 1, createdAt: -1 }, name: 'submissions_queue_by_tenure' },

      /**
       * One pending submission per email, enforced rather than checked.
       *
       * The route also queries for an existing pending submission so it can
       * answer with a friendly 409, but two simultaneous requests would both
       * pass that check. This index is what actually makes it true.
       */
      {
        key: { email: 1 },
        name: 'submissions_one_pending_per_email',
        unique: true,
        partialFilterExpression: { status: 'pending' },
      },

      /**
       * Retention: a rejected submission deletes itself 30 days later.
       *
       * `rejectedAt` is written only when rejecting, and a TTL index ignores
       * documents that do not have the field, so approved and pending ones are
       * untouched. This is the retention rule actually applied, rather than a
       * policy nobody remembers to run — the documents hold an email address,
       * so "we will clean it up later" is not good enough.
       *
       * Mongo's TTL monitor runs about once a minute, so deletion is prompt
       * but not instant.
       */
      {
        key: { rejectedAt: 1 },
        name: 'submissions_rejected_ttl',
        expireAfterSeconds: 30 * 24 * 60 * 60,
      },
    ],
  },

  {
    /**
     * One document, holding which session the site shows and which one is
     * being collected.
     *
     * These are two different things, and conflating them breaks exactly the
     * situation this was built for: while the 2026/2027 team is still being
     * collected, the site must keep showing the complete 2025/2026 team.
     * Deriving "current" as "the highest tenure on record" would flip the team
     * page to a half-empty new committee the moment the first person was
     * approved.
     *
     * It is content rather than configuration — the leads decide when the site
     * changes over — so it lives here and is changed with an API call, not a
     * redeploy.
     */
    name: 'settings',
    validator: {
      $jsonSchema: {
        bsonType: 'object',
        additionalProperties: false,
        required: ['_id', 'current', 'openForSubmissions', 'updatedAt'],
        properties: {
          // Exactly one document, so the key is a fixed word.
          _id: { enum: ['tenure'] },
          // What GET /team answers with when no tenure is asked for.
          current: { bsonType: 'string', pattern: TENURE_PATTERN },
          // What a new submission is stamped with.
          openForSubmissions: { bsonType: 'string', pattern: TENURE_PATTERN },
          updatedAt: { bsonType: 'date' },
        },
      },
    },
    // A single known document needs no index beyond _id.
    indexes: [],
  },
];
