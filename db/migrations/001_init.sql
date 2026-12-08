-- 001_init.sql — team, events and blog posts.
--
-- Applied by `npm run db:migrate`, which records each file in `_migrations`
-- and skips anything already applied. Migrations are append-only: to change
-- the schema, add 002_*.sql rather than editing this file.

CREATE TABLE IF NOT EXISTS _migrations (
  name        text PRIMARY KEY,
  applied_at  timestamptz NOT NULL DEFAULT now()
);

-- gen_random_uuid() has been core since PG 13, where it needs no extension.
-- Only reach for pgcrypto if the function is genuinely missing: CREATE
-- EXTENSION needs elevated privileges that some managed hosts withhold, so
-- asking for it unconditionally would fail on servers that never needed it.
DO $$
BEGIN
  IF to_regprocedure('gen_random_uuid()') IS NULL THEN
    CREATE EXTENSION IF NOT EXISTS pgcrypto;
  END IF;
END $$;

-- Keeps updated_at honest without every caller having to remember it.
CREATE OR REPLACE FUNCTION set_updated_at() RETURNS trigger AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;


-- ── TEAM ────────────────────────────────────────────────────────────────────
-- `accent` stores the brand colour by name, not as a CSS string: the data
-- layer maps blue/green/red/yellow onto the --google-* custom properties.
-- That keeps presentation out of the database, and keeps an admin form to a
-- four-option select rather than a free-text field that can emit arbitrary
-- CSS into a style attribute.
CREATE TABLE IF NOT EXISTS team_members (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug        text NOT NULL UNIQUE,
  name        text NOT NULL,
  role        text NOT NULL,
  category    text NOT NULL CHECK (category IN ('leads', 'technical', 'design', 'programs', 'outreach')),
  accent      text NOT NULL CHECK (accent IN ('blue', 'green', 'red', 'yellow')),
  image_url   text,
  socials     jsonb NOT NULL DEFAULT '{}'::jsonb,
  sort_order  integer NOT NULL DEFAULT 0,
  published   boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS team_members_listing_idx
  ON team_members (published, sort_order, name);

DROP TRIGGER IF EXISTS team_members_updated_at ON team_members;
CREATE TRIGGER team_members_updated_at BEFORE UPDATE ON team_members
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();


-- ── EVENTS ──────────────────────────────────────────────────────────────────
-- The id is a human-readable slug ('bootcamp-2026') because /events links to
-- #id anchors and the calendar keys off it. start_date/end_date are real dates
-- so the calendar can query them; date_text/date_note are the display strings
-- ("Applications open now"), which deliberately do not always map to a date.
CREATE TABLE IF NOT EXISTS events (
  id          text PRIMARY KEY,
  title       text NOT NULL,
  label       text NOT NULL,
  summary     text NOT NULL,
  date_text   text NOT NULL,
  date_note   text NOT NULL DEFAULT '',
  start_date  date,
  end_date    date,
  time_text   text,
  duration    text NOT NULL DEFAULT '',
  format      text NOT NULL DEFAULT '',
  venue       text NOT NULL DEFAULT '',
  seats       text NOT NULL DEFAULT '',
  accent      text NOT NULL CHECK (accent IN ('blue', 'green', 'red', 'yellow')),
  highlights  text[] NOT NULL DEFAULT '{}',
  cta_label   text NOT NULL,
  cta_href    text NOT NULL,
  sort_order  integer NOT NULL DEFAULT 0,
  published   boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT events_dates_ordered CHECK (end_date IS NULL OR start_date IS NULL OR end_date >= start_date)
);

CREATE INDEX IF NOT EXISTS events_listing_idx ON events (published, sort_order);
CREATE INDEX IF NOT EXISTS events_start_date_idx ON events (start_date) WHERE start_date IS NOT NULL;

DROP TRIGGER IF EXISTS events_updated_at ON events;
CREATE TRIGGER events_updated_at BEFORE UPDATE ON events
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();


-- ── BLOG ────────────────────────────────────────────────────────────────────
-- `markdown` is the source of truth. HTML is rendered on read and sanitised
-- there (see app/lib/posts.ts) — storing rendered HTML would mean a sanitiser
-- fix could never be applied retroactively to posts already in the table.
CREATE TABLE IF NOT EXISTS posts (
  slug        text PRIMARY KEY,
  title       text NOT NULL,
  excerpt     text NOT NULL DEFAULT '',
  published_on date,
  author      text NOT NULL DEFAULT 'GDGOC LASU',
  category    text NOT NULL DEFAULT 'Updates',
  tags        text[] NOT NULL DEFAULT '{}',
  markdown    text NOT NULL,
  draft       boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS posts_listing_idx ON posts (draft, published_on DESC);

DROP TRIGGER IF EXISTS posts_updated_at ON posts;
CREATE TRIGGER posts_updated_at BEFORE UPDATE ON posts
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
