-- Projects get a slug: a short, readable name for the app's addresses
-- (/p/SLUG/...), docs/brand-and-design.md "Addresses". It is made from the
-- name when a project is made (lowercase a-z, 0-9 and "-", at most 48
-- characters, "project" when nothing is left; "-2", "-3"... when taken) and
-- kept when the project is renamed. The trigger below makes it for every
-- insert that leaves it out (the API, the CLI, tests), and this migration
-- gives existing projects one, oldest first.
ALTER TABLE "projects" ADD COLUMN "slug" text;--> statement-breakpoint
CREATE FUNCTION "project_slug_from_name"(name text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT coalesce(
    nullif(trim(both '-' from left(trim(both '-' from regexp_replace(lower(name), '[^a-z0-9]+', '-', 'g')), 48)), ''),
    'project'
  )
$$;--> statement-breakpoint
CREATE FUNCTION "project_slug_fill"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  base text;
  candidate text;
  n integer := 1;
BEGIN
  IF NEW.slug IS NOT NULL THEN
    RETURN NEW;
  END IF;
  -- One project at a time, so two made at once never pick the same slug.
  -- Each query below sees what the other made once it has committed.
  PERFORM pg_advisory_xact_lock(hashtextextended('trace:project-slug', 0));
  base := project_slug_from_name(NEW.name);
  candidate := base;
  WHILE EXISTS (SELECT 1 FROM projects WHERE slug = candidate) LOOP
    n := n + 1;
    candidate := base || '-' || n;
  END LOOP;
  NEW.slug := candidate;
  RETURN NEW;
END
$$;--> statement-breakpoint
DO $$
DECLARE
  p record;
  base text;
  candidate text;
  n integer;
BEGIN
  FOR p IN SELECT id, name FROM projects ORDER BY created_at, id LOOP
    base := project_slug_from_name(p.name);
    candidate := base;
    n := 1;
    WHILE EXISTS (SELECT 1 FROM projects WHERE slug = candidate) LOOP
      n := n + 1;
      candidate := base || '-' || n;
    END LOOP;
    UPDATE projects SET slug = candidate WHERE id = p.id;
  END LOOP;
END
$$;--> statement-breakpoint
ALTER TABLE "projects" ALTER COLUMN "slug" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_slug_unique" UNIQUE("slug");--> statement-breakpoint
CREATE TRIGGER "projects_slug" BEFORE INSERT ON "projects"
FOR EACH ROW EXECUTE FUNCTION "project_slug_fill"();
