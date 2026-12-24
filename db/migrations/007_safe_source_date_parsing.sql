-- Universe Accounting Engine — migration 007
-- Safe parsing of heterogeneous source dates without mutating Data Center source values.

BEGIN;

CREATE OR REPLACE FUNCTION accounting.try_parse_source_date(p_value text)
RETURNS date
LANGUAGE plpgsql
IMMUTABLE
STRICT
AS $$
DECLARE
  v text := btrim(p_value);
  d date;
  part text;
BEGIN
  IF v = '' THEN RETURN NULL; END IF;

  IF v ~ '^\d{4}-\d{2}-\d{2}([ T].*)?$' THEN
    part := substring(v FROM 1 FOR 10);
    d := part::date;
    IF to_char(d,'YYYY-MM-DD') = part THEN RETURN d; END IF;
    RETURN NULL;
  END IF;

  IF v ~ '^\d{2}\.\d{2}\.\d{4}$' THEN
    d := to_date(v,'DD.MM.YYYY');
    IF to_char(d,'DD.MM.YYYY') = v THEN RETURN d; END IF;
    RETURN NULL;
  END IF;

  IF v ~ '^\d{2}/\d{2}/\d{4}$' THEN
    d := to_date(v,'DD/MM/YYYY');
    IF to_char(d,'DD/MM/YYYY') = v THEN RETURN d; END IF;
    RETURN NULL;
  END IF;

  IF v ~ '^\d{2}-\d{2}-\d{4}$' THEN
    d := to_date(v,'DD-MM-YYYY');
    IF to_char(d,'DD-MM-YYYY') = v THEN RETURN d; END IF;
    RETURN NULL;
  END IF;

  RETURN NULL;
EXCEPTION WHEN others THEN
  RETURN NULL;
END;
$$;

CREATE OR REPLACE VIEW accounting.v_unlinked_source_transactions AS
SELECT
  t.workspace_id,
  t.id AS source_transaction_id,
  t.transaction_key,
  t.transaction_date AS source_date_raw,
  accounting.try_parse_source_date(t.transaction_date) AS source_date_parsed,
  CASE
    WHEN t.transaction_date IS NULL OR btrim(t.transaction_date)='' THEN 'missing'
    WHEN accounting.try_parse_source_date(t.transaction_date) IS NULL THEN 'unparseable'
    ELSE 'parsed'
  END AS date_parse_status,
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
  t.source_data AS original_source_metadata
FROM public.dc_transactions t
WHERE NOT EXISTS (
  SELECT 1 FROM accounting.event_sources s
  WHERE s.workspace_id=t.workspace_id
    AND s.source_transaction_id=t.id
    AND s.source_type='bank_transaction'
);

INSERT INTO accounting.schema_migrations(version, description)
VALUES ('007','Safe source-date parsing for accounting event staging');

COMMIT;
