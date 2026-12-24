-- Universe Accounting Engine — migration 009
-- Qualify recursive statement rollup columns to avoid PL/pgSQL output-variable ambiguity.

BEGIN;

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
    SELECT sl.id AS node_id,sl.parent_line_id AS parent_id,
           COALESCE(da.amount,0)::numeric AS node_amount
    FROM reporting.statement_lines sl
    LEFT JOIN direct_amounts da ON da.statement_line_id=sl.id
    WHERE sl.template_id=p_template_id
  ), propagated(node_id,parent_id,node_amount) AS (
    SELECT bl.node_id,bl.parent_id,bl.node_amount FROM base_lines bl
    UNION ALL
    SELECT parent.id,parent.parent_line_id,child.node_amount
    FROM propagated child
    JOIN reporting.statement_lines parent ON parent.id=child.parent_id
  ), rolled AS (
    SELECT p.node_id,sum(p.node_amount)::numeric AS rolled_amount
    FROM propagated p GROUP BY p.node_id
  )
  SELECT sl.id,sl.line_code,sl.line_label,sl.parent_line_id,sl.sort_order,sl.line_kind,
    CASE WHEN sl.line_kind='heading' THEN 0::numeric ELSE COALESCE(r.rolled_amount,0)::numeric END
  FROM reporting.statement_lines sl
  LEFT JOIN rolled r ON r.node_id=sl.id
  WHERE sl.template_id=p_template_id AND sl.is_visible=true
  ORDER BY sl.sort_order,sl.line_code;
END;
$$;

INSERT INTO accounting.schema_migrations(version, description)
VALUES ('009','Fix qualified statement subtotal rollup query');

COMMIT;
