
import { TENURE_PATTERN } from '../src/lib/tenure.ts';

const ACCENTS = ['blue', 'green', 'red', 'yellow'];
const TEAM_CATEGORIES = [
  'leads',
  'programs',
  'technical',
  'community',
  'content',
  'mentorship',
  'design',
];

const SLUG_PATTERN = '^[a-z0-9]+(?:-[a-z0-9]+)*$';
const ISO_DAY_PATTERN = '^\\d{4}-\\d{2}-\\d{2}$';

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
          tenure: { bsonType: 'string', pattern: TENURE_PATTERN },
          name: { bsonType: 'string', minLength: 1, maxLength: 160 },
          role: { bsonType: 'string', minLength: 1, maxLength: 160 },
          category: { enum: TEAM_CATEGORIES },
          accent: { enum: ACCENTS },
          imageUrl: { bsonType: ['string', 'null'], maxLength: 1000 },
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
          sortOrder: { bsonType: 'int', minimum: 0 },
          published: { bsonType: 'bool' },
          createdAt: { bsonType: 'date' },
          updatedAt: { bsonType: 'date' },
        },
      },
    },
    dropIndexes: ['team_slug_unique', 'team_listing'],
    indexes: [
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
          _id: { bsonType: 'string', pattern: SLUG_PATTERN, maxLength: 100 },
          title: { bsonType: 'string', minLength: 1, maxLength: 200 },
          label: { bsonType: 'string', minLength: 1, maxLength: 100 },
          summary: { bsonType: 'string', minLength: 1, maxLength: 2000 },
          dateText: { bsonType: 'string', minLength: 1, maxLength: 200 },
          dateNote: { bsonType: 'string', maxLength: 300 },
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
    name: 'team_submissions',
    validator: {
      $jsonSchema: {
        bsonType: 'object',
        additionalProperties: false,
        required: ['name', 'role', 'category', 'email', 'tenure', 'socials', 'note',
                   'status', 'reviewNote', 'createdAt', 'updatedAt'],
        properties: {
          _id: { bsonType: 'objectId' },
          memberId: { bsonType: ['objectId', 'null'] },
          name: { bsonType: 'string', minLength: 1, maxLength: 160 },
          role: { bsonType: 'string', minLength: 1, maxLength: 160 },
          category: { enum: TEAM_CATEGORIES },
          email: { bsonType: 'string', minLength: 3, maxLength: 200 },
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
          reviewedBy: { bsonType: ['string', 'null'], maxLength: 200 },
          rejectedAt: { bsonType: 'date' },
          submitterIp: { bsonType: ['string', 'null'], maxLength: 64 },
          createdAt: { bsonType: 'date' },
          updatedAt: { bsonType: 'date' },
        },
      },
    },
    dropIndexes: ['submissions_queue'],
    indexes: [
      { key: { status: 1, tenure: 1, createdAt: -1 }, name: 'submissions_queue_by_tenure' },

      {
        key: { email: 1 },
        name: 'submissions_one_pending_per_email',
        unique: true,
        partialFilterExpression: { status: 'pending' },
      },

      {
        key: { rejectedAt: 1 },
        name: 'submissions_rejected_ttl',
        expireAfterSeconds: 30 * 24 * 60 * 60,
      },
    ],
  },

  {
    name: 'settings',
    validator: {
      $jsonSchema: {
        bsonType: 'object',
        additionalProperties: false,
        required: ['_id', 'current', 'openForSubmissions', 'updatedAt'],
        properties: {
          _id: { enum: ['tenure'] },
          current: { bsonType: 'string', pattern: TENURE_PATTERN },
          openForSubmissions: { bsonType: 'string', pattern: TENURE_PATTERN },
          updatedAt: { bsonType: 'date' },
        },
      },
    },
    indexes: [],
  },
];
