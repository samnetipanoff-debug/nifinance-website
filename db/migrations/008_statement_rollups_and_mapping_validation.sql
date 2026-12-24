-- Universe Accounting Engine — migration 008
-- Validate account-to-statement mappings and calculate statement subtotal rollups.

BEGIN;

CREATE OR REPLACE FUNCTION reporting.validate_account_mapping()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = accounting, reporting, public, pg_temp
AS $$
DECLARE
  v_template_id uuid;
  v_line_kind text;
  v_template_standard uuid;
  v_book_standard uuid;
BEGIN
  SELECT sl.template_id,sl.line_kind,t.standard_id
    INTO v_template_id,v_line_kind,v_template_standard
  FROM reporting.statement_lines sl
  JOIN reporting.statement_templates t ON t.id=sl.template_id
  WHERE sl.id=NEW.statement_line_id;

  IF NOT FOUND THEN RAISE EXCEPTION 'Statement line not found'; END IF;
  IF v_line_kind <> 'account' THEN
    RAISE EXCEPTION 'Accounts may only map to account-type statement lines';
  END IF;

  SELECT b.standard_id INTO v_book_standard
  FROM accounting.books b
  WHERE b.workspace_id=NEW.workspace_id AND b.id=NEW.book_id;

  IF NOT FOUND THEN RAISE EXCEPTION 'Accounting book not found'; END IF;
  IF v_template_standard <> v_book_standard THEN
    RAISE EXCEPTION 'Statement template standard must match the accounting book standard';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM reporting.account_mappings m
    JOIN reporting.statement_lines old_line ON old_line.id=m.statement_line_id
    WHERE m.workspace_id=NEW.workspace_id
      AND m.book_id=NEW.book_id
      AND m.account_id=NEW.account_id
      AND old_line.template_id=v_template_id
      AND m.id<>COALESCE(NEW.id,'00000000-0000-0000-0000-000000000000'::uuid)
      AND daterange(COALESCE(m.effective_from,'-infinity'::date),COALESCE(m.effective_to,'infinity'::date),'[]')
          && daterange(COALESCE(NEW.effective_from,'-infinity'::date),COALESCE(NEW.effective_to,'infinity'::date),'[]')
  ) THEN
    RAISE EXCEPTION 'Overlapping account mappings in the same statement template are not allowed';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER account_mapping_validate
BEFORE INSERT OR UPDATE ON reporting.account_mappings
FOR EACH ROW EXECUTE FUNCTION reporting.validate_account_mapping();

CREATE OR REPLACE FUNCTION reporting.financial_statement(
  p_workspace_id uuid,
  p_book_id uuid,
  p_template_id uuid,
  p_date_from date,
  p_date_to date
)
RETURNS TABLE(
  line_id uuid,
  line_code text,
  line_label text,
  parent_line_id uuid,
  sort_order integer,
  line_kind text,
  amount numeric
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = accounting, reporting, public, pg_temp
AS $$
DECLARE
  v_statement_code text;
  v_template_standard uuid;
  v_book_standard uuid;
BEGIN
  SELECT t.statement_code,t.standard_id
    INTO v_statement_code,v_template_standard
  FROM reporting.statement_templates t
  WHERE t.id=p_template_id AND t.status='active';

  IF NOT FOUND THEN RAISE EXCEPTION 'Active statement template not found'; END IF;

  SELECT b.standard_id INTO v_book_standard
  FROM accounting.books b
  WHERE b.workspace_id=p_workspace_id AND b.id=p_book_id AND b.status='active';

  IF NOT FOUND THEN RAISE EXCEPTION 'Active accounting book not found'; END IF;
  IF v_template_standard <> v_book_standard THEN
    RAISE EXCEPTION 'Statement template standard does not match accounting book standard';
  END IF;

  RETURN QUERY
  WITH RECURSIVE direct_amounts AS (
    SELECT m.statement_line_id,
      sum((l.debit_amount-l.credit_amount)
        * CASE WHEN a.normal_balance='debit' THEN 1 ELSE -1 END
        * m.sign_multiplier
        * sl.sign_multiplier) AS amount
    FROM reporting.account_mappings m
    JOIN reporting.statement_lines sl ON sl.id=m.statement_line_id
    JOIN accounting.accounts a
      ON a.workspace_id=m.workspace_id AND a.book_id=m.book_id AND a.id=m.account_id
    JOIN accounting.journal_lines l
      ON l.workspace_id=a.workspace_id AND l.book_id=a.book_id AND l.account_id=a.id
    JOIN accounting.journal_entries e
      ON e.workspace_id=l.workspace_id AND e.book_id=l.book_id AND e.id=l.journal_entry_id
    WHERE m.workspace_id=p_workspace_id AND m.book_id=p_book_id
      AND m.status='approved'
      AND sl.template_id=p_template_id
      AND (m.effective_from IS NULL OR m.effective_from<=p_date_to)
      AND (m.effective_to IS NULL OR m.effective_to>=p_date_from)
      AND e.status IN ('posted','reversed')
      AND (
        (v_statement_code='balance_sheet' AND e.entry_date<=p_date_to)
        OR
        (v_statement_code<>'balance_sheet' AND e.entry_date BETWEEN p_date_from AND p_date_to)
      )
    GROUP BY m.statement_line_id
  ), base_lines AS (
    SELECT sl.id,sl.parent_line_id,COALESCE(da.amount,0)::numeric AS amount
    FROM reporting.statement_lines sl
    LEFT JOIN direct_amounts da ON da.statement_line_id=sl.id
    WHERE sl.template_id=p_template_id
  ), propagated AS (
    SELECT id,parent_line_id,amount FROM base_lines
    UNION ALL
    SELECT parent.id,parent.parent_line_id,child.amount
    FROM propagated child
    JOIN reporting.statement_lines parent ON parent.id=child.parent_line_id
  ), rolled AS (
    SELECT id,sum(amount)::numeric AS amount
    FROM propagated GROUP BY id
  )
  SELECT sl.id,sl.line_code,sl.line_label,sl.parent_line_id,sl.sort_order,sl.line_kind,
    CASE WHEN sl.line_kind='heading' THEN 0::numeric ELSE COALESCE(r.amount,0)::numeric END
  FROM reporting.statement_lines sl
  LEFT JOIN rolled r ON r.id=sl.id
  WHERE sl.template_id=p_template_id AND sl.is_visible=true
  ORDER BY sl.sort_order,sl.line_code;
END;
$$;

INSERT INTO accounting.schema_migrations(version, description)
VALUES ('008','Validated statement mappings and subtotal rollups');

COMMIT;
