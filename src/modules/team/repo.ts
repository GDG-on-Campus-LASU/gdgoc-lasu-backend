/**
 * Team content layer.
 *
 * Pages and route handlers import from here and nothing else — they never see
 * SQL or know whether a row came from Postgres or the bundled seed. Same
 * contract app/lib/posts.ts has always had.
 *
 * Rows store an accent *name*; `color` and `glowColor` on the returned object
 * are derived in `fromRow`, so components keep the shape they already use.
 */
import { z } from 'zod';
import { getSql, isUniqueViolation } from '../../db.js';
import { ConflictError } from '../../lib/errors.js';
import { accentColor, accentGlow, ACCENTS } from '../../lib/accents.js';

export const TEAM_CATEGORIES = ['leads', 'technical', 'design', 'programs', 'outreach'] as const;
export type TeamCategory = (typeof TEAM_CATEGORIES)[number];

export interface TeamSocials {
  linkedin?: string;
  twitter?: string;
  github?: string;
}

/** The shape app/data/team.ts supplies, and what a write accepts. */
export interface TeamMemberSeed {
  slug: string;
  name: string;
  role: string;
  category: TeamCategory;
  accent: (typeof ACCENTS)[number];
  imageUrl: string | null;
  socials: TeamSocials;
}

/** What components render. `color`/`glowColor` are derived, not stored. */
export interface TeamMember {
  id: string;
  slug: string;
  name: string;
  role: string;
  category: string;
  color: string;
  glowColor: string;
  image?: string;
  socials: TeamSocials;
  sortOrder: number;
}

// ── validation ──────────────────────────────────────────────────────────────

// http(s) only: these land in href attributes, so javascript: and data: URLs
// must never survive validation.
const socialUrl = z
  .string()
  .trim()
  .url()
  .refine((u) => /^https?:$/.test(new URL(u).protocol), 'Must be an http(s) URL')
  .max(500);

const socialsSchema = z
  .object({
    linkedin: socialUrl.optional(),
    twitter: socialUrl.optional(),
    github: socialUrl.optional(),
  })
  .strict();

/**
 * Every optional field is `.optional()`, never `.default()`.
 *
 * `.partial()` does not strip a `.default()`, so a schema with defaults would
 * turn `PATCH {}` into "set socials to {}" — silently deleting every social
 * link on an empty body. Defaults are applied once, at insert.
 */
const teamMemberFields = z
  .object({
    slug: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Must be lowercase words joined by single hyphens'),
    name: z.string().trim().min(1).max(160),
    role: z.string().trim().min(1).max(160),
    category: z.enum(TEAM_CATEGORIES),
    accent: z.enum(ACCENTS),
    // Either an uploaded blob URL or a /public path from the original import.
    imageUrl: z.string().trim().max(1000).nullable().optional(),
    socials: socialsSchema.optional(),
    sortOrder: z.number().int().min(0).max(100_000).optional(),
    published: z.boolean().optional(),
  })
  .strict();

/** POST: the full record. */
export const teamMemberInput = teamMemberFields;

/**
 * PATCH: same rules, every field optional, but an empty body is a 400 rather
 * than a no-op write.
 *
 * `socials` replaces wholesale rather than merging — it is one jsonb column,
 * so send the complete object you want stored.
 */
export const teamMemberPatch = teamMemberFields
  .partial()
  .refine((body) => Object.keys(body).length > 0, 'Provide at least one field to update');

export type TeamMemberInput = z.infer<typeof teamMemberFields>;

// ── mapping ─────────────────────────────────────────────────────────────────

interface TeamRow {
  id: string;
  slug: string;
  name: string;
  role: string;
  category: string;
  accent: string;
  image_url: string | null;
  socials: TeamSocials;
  sort_order: number;
}

function fromRow(row: TeamRow): TeamMember {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    role: row.role,
    category: row.category,
    color: accentColor(row.accent),
    glowColor: accentGlow(row.accent),
    image: row.image_url ?? undefined,
    socials: row.socials ?? {},
    sortOrder: row.sort_order,
  };
}

// ── reads ───────────────────────────────────────────────────────────────────

/** Published members in display order. */
export async function getTeamMembers(): Promise<TeamMember[]> {

  const sql = getSql();
  const rows = await sql<TeamRow[]>`
    SELECT id, slug, name, role, category, accent, image_url, socials, sort_order
    FROM team_members
    WHERE published = true
    ORDER BY sort_order ASC, name ASC
  `;
  return rows.map(fromRow);
}

export async function getTeamMembersByCategory(category: TeamCategory): Promise<TeamMember[]> {
  return (await getTeamMembers()).filter((m) => m.category === category);
}

export async function getTeamMemberBySlug(slug: string): Promise<TeamMember | null> {

  const sql = getSql();
  const [row] = await sql<TeamRow[]>`
    SELECT id, slug, name, role, category, accent, image_url, socials, sort_order
    FROM team_members
    WHERE slug = ${slug}
    LIMIT 1
  `;
  return row ? fromRow(row) : null;
}

// ── writes ──────────────────────────────────────────────────────────────────

export async function createTeamMember(input: TeamMemberInput): Promise<TeamMember> {
  const sql = getSql();
  try {
    const [row] = await sql<TeamRow[]>`
      INSERT INTO team_members
        (slug, name, role, category, accent, image_url, socials, sort_order, published)
      VALUES (
        ${input.slug}, ${input.name}, ${input.role}, ${input.category}, ${input.accent},
        ${input.imageUrl ?? null}, ${sql.json(input.socials ?? {})},
        ${input.sortOrder ?? 0}, ${input.published ?? true}
      )
      RETURNING id, slug, name, role, category, accent, image_url, socials, sort_order
    `;
    // INSERT ... RETURNING always yields exactly one row; this keeps that
    // guarantee visible to the type checker rather than asserted away.
    if (!row) throw new Error('INSERT returned no row');
    return fromRow(row);
  } catch (error) {
    if (isUniqueViolation(error)) throw new ConflictError(`A record with the slug "${input.slug}" already exists.`);
    throw error;
  }
}

/**
 * Partial update by id. Returns null if no such row.
 *
 * Builds the SET list from the keys actually present, so omitting a field
 * leaves it alone and sending `imageUrl: null` genuinely clears the photo.
 */
export async function updateTeamMember(
  id: string,
  patch: Partial<TeamMemberInput>,
): Promise<TeamMember | null> {
  const sql = getSql();

  const columns: Record<string, unknown> = {};
  if (patch.slug !== undefined) columns.slug = patch.slug;
  if (patch.name !== undefined) columns.name = patch.name;
  if (patch.role !== undefined) columns.role = patch.role;
  if (patch.category !== undefined) columns.category = patch.category;
  if (patch.accent !== undefined) columns.accent = patch.accent;
  if (patch.imageUrl !== undefined) columns.image_url = patch.imageUrl;
  if (patch.socials !== undefined) columns.socials = sql.json(patch.socials);
  if (patch.sortOrder !== undefined) columns.sort_order = patch.sortOrder;
  if (patch.published !== undefined) columns.published = patch.published;

  if (Object.keys(columns).length === 0) return getTeamMemberById(id);

  try {
    const [row] = await sql<TeamRow[]>`
      UPDATE team_members SET ${sql(columns)}
      WHERE id = ${id}
      RETURNING id, slug, name, role, category, accent, image_url, socials, sort_order
    `;
    return row ? fromRow(row) : null;
  } catch (error) {
    if (isUniqueViolation(error) && patch.slug) throw new ConflictError(`A record with the slug "${patch.slug}" already exists.`);
    throw error;
  }
}

export async function getTeamMemberById(id: string): Promise<TeamMember | null> {
  const sql = getSql();
  const [row] = await sql<TeamRow[]>`
    SELECT id, slug, name, role, category, accent, image_url, socials, sort_order
    FROM team_members WHERE id = ${id} LIMIT 1
  `;
  return row ? fromRow(row) : null;
}

/** Returns the deleted row's image_url so the caller can bin the blob too. */
export async function deleteTeamMember(id: string): Promise<{ imageUrl: string | null } | null> {
  const sql = getSql();
  const [row] = await sql<{ image_url: string | null }[]>`
    DELETE FROM team_members WHERE id = ${id} RETURNING image_url
  `;
  return row ? { imageUrl: row.image_url } : null;
}
