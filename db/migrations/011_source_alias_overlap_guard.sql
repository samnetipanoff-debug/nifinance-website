-- Universe Accounting Engine — migration 011
-- Prevent overlapping aliases even when they point to the same entity.

BEGIN;

CREATE OR REPLACE FUNCTION accounting.guard_entity_source_alias()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = accounting, public, pg_temp
AS $$
BEGIN
  IF NEW.status IN ('draft','approved') AND EXISTS (
    SELECT 1 FROM accounting.entity_source_aliases a
    WHERE a.workspace_id=NEW.workspace_id
      AND a.source_system=NEW.source_system
      AND a.normalized_value=NEW.normalized_value
      AND a.id<>COALESCE(NEW.id,'00000000-0000-0000-0000-000000000000'::uuid)
      AND a.status IN ('draft','approved')
      AND daterange(COALESCE(a.effective_from,'-infinity'::date),COALESCE(a.effective_to,'infinity'::date),'[]')
          && daterange(COALESCE(NEW.effective_from,'-infinity'::date),COALESCE(NEW.effective_to,'infinity'::date),'[]')
  ) THEN
    RAISE EXCEPTION 'Overlapping source organization aliases are not allowed';
  END IF;
  RETURN NEW;
END;
$$;

INSERT INTO accounting.schema_migrations(version, description)
VALUES ('011','Prevent overlapping source aliases for the same source value');

COMMIT;
