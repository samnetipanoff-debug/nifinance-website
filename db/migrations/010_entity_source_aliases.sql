-- Universe Accounting Engine — migration 010
-- Explicit legal-entity source aliases prevent cross-entity misclassification.

BEGIN;

CREATE TABLE accounting.entity_source_aliases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  entity_id uuid NOT NULL,
  source_system text NOT NULL CHECK (source_system IN ('data_center','bank_statement','management_workbook','invoice','other')),
  source_value text NOT NULL,
  normalized_value text NOT NULL,
  effective_from date,
  effective_to date,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','approved','rejected','retired')),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_by text,
  approved_by text,
  approved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (effective_to IS NULL OR effective_from IS NULL OR effective_to >= effective_from),
  FOREIGN KEY (workspace_id,entity_id)
    REFERENCES accounting.entities(workspace_id,id) ON DELETE CASCADE,
  UNIQUE (workspace_id,source_system,normalized_value,effective_from)
);

CREATE INDEX entity_source_alias_lookup_idx
  ON accounting.entity_source_aliases(workspace_id,source_system,normalized_value,status);

CREATE OR REPLACE FUNCTION accounting.guard_entity_source_alias()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = accounting, public, pg_temp
AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM accounting.entity_source_aliases a
    WHERE a.workspace_id=NEW.workspace_id
      AND a.source_system=NEW.source_system
      AND a.normalized_value=NEW.normalized_value
      AND a.entity_id<>NEW.entity_id
      AND a.id<>COALESCE(NEW.id,'00000000-0000-0000-0000-000000000000'::uuid)
      AND a.status IN ('draft','approved')
      AND daterange(COALESCE(a.effective_from,'-infinity'::date),COALESCE(a.effective_to,'infinity'::date),'[]')
          && daterange(COALESCE(NEW.effective_from,'-infinity'::date),COALESCE(NEW.effective_to,'infinity'::date),'[]')
  ) THEN
    RAISE EXCEPTION 'A source organization alias cannot point to two entities for overlapping dates';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER entity_source_alias_guard
BEFORE INSERT OR UPDATE ON accounting.entity_source_aliases
FOR EACH ROW EXECUTE FUNCTION accounting.guard_entity_source_alias();

CREATE OR REPLACE VIEW accounting.v_unlinked_source_transactions AS
SELECT
  t.workspace_id,
  t.id AS source_transaction_id,
  t.transaction_key,
  t.transaction_date AS source_date_raw,
  t.amount,
  NULLIF(upper(btrim(t.currency)),'') AS currency_raw,
  t.direction,
  t.counterparty_id,
  t.counterparty_name,
  t.description,
  t.reference,
  t.category_name AS data_center_category,
  t.status AS data_center_status,
  t.confidence,
  t.source,
  t.source_data->>'organization' AS source_organization,
  t.source_data->>'operationType' AS source_operation_type,
  t.source_data->>'role' AS source_role,
  COALESCE(t.source_data->>'accountingBasis',t.source_data->>'basis',t.source_data->>'sourceBasis') AS source_accounting_basis,
  t.source_data AS original_source_metadata,
  accounting.try_parse_source_date(t.transaction_date) AS source_date_parsed,
  CASE
    WHEN t.transaction_date IS NULL OR btrim(t.transaction_date)='' THEN 'missing'
    WHEN accounting.try_parse_source_date(t.transaction_date) IS NULL THEN 'unparseable'
    ELSE 'parsed'
  END AS date_parse_status,
  alias.entity_id AS matched_entity_id,
  CASE
    WHEN NULLIF(btrim(t.source_data->>'organization'),'') IS NULL THEN 'missing_organization'
    WHEN alias.entity_id IS NULL THEN 'unmapped_organization'
    ELSE 'matched'
  END AS entity_match_status
FROM public.dc_transactions t
LEFT JOIN accounting.entity_source_aliases alias
  ON alias.workspace_id=t.workspace_id
 AND alias.source_system='data_center'
 AND alias.normalized_value=lower(btrim(t.source_data->>'organization'))
 AND alias.status='approved'
 AND (alias.effective_from IS NULL OR alias.effective_from<=accounting.try_parse_source_date(t.transaction_date))
 AND (alias.effective_to IS NULL OR alias.effective_to>=accounting.try_parse_source_date(t.transaction_date))
WHERE NOT EXISTS (
  SELECT 1 FROM accounting.event_sources s
  WHERE s.workspace_id=t.workspace_id
    AND s.source_transaction_id=t.id
    AND s.source_type='bank_transaction'
);

INSERT INTO accounting.schema_migrations(version, description)
VALUES ('010','Legal-entity source aliases and entity matching controls');

COMMIT;
