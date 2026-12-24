-- Universe Accounting Engine — migration 015
-- Qualify cash flow amount aggregate to avoid PL/pgSQL output-column ambiguity.
BEGIN;
CREATE OR REPLACE FUNCTION reporting.cash_flow_statement(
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
  sort_order integer,
  amount numeric
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = accounting, reporting, public, pg_temp
AS $$
DECLARE
  v_template_standard uuid;
  v_book_standard uuid;
  v_statement_code text;
  v_opening numeric;
  v_closing numeric;
  v_operating numeric;
  v_investing numeric;
  v_financing numeric;
  v_unclassified numeric;
  v_net numeric;
BEGIN
  IF p_date_to<p_date_from THEN RAISE EXCEPTION 'Invalid cash flow period'; END IF;

  SELECT standard_id,statement_code INTO v_template_standard,v_statement_code
  FROM reporting.statement_templates WHERE id=p_template_id AND status='active';
  IF NOT FOUND OR v_statement_code<>'cash_flow' THEN
    RAISE EXCEPTION 'Active cash flow statement template not found';
  END IF;

  SELECT standard_id INTO v_book_standard FROM accounting.books
  WHERE workspace_id=p_workspace_id AND id=p_book_id AND status='active';
  IF NOT FOUND THEN RAISE EXCEPTION 'Active accounting book not found'; END IF;
  IF v_template_standard<>v_book_standard THEN
    RAISE EXCEPTION 'Cash flow template standard does not match accounting book standard';
  END IF;

  SELECT COALESCE(sum(l.debit_amount-l.credit_amount),0)
  INTO v_opening
  FROM accounting.journal_lines l
  JOIN accounting.accounts a ON a.workspace_id=l.workspace_id AND a.book_id=l.book_id AND a.id=l.account_id
  JOIN accounting.journal_entries e ON e.workspace_id=l.workspace_id AND e.book_id=l.book_id AND e.id=l.journal_entry_id
  WHERE l.workspace_id=p_workspace_id AND l.book_id=p_book_id
    AND a.reporting_tags->>'cash_flow_line_code'='CF_CASH'
    AND e.status IN ('posted','reversed') AND e.entry_date<p_date_from;

  SELECT COALESCE(sum(l.debit_amount-l.credit_amount),0)
  INTO v_closing
  FROM accounting.journal_lines l
  JOIN accounting.accounts a ON a.workspace_id=l.workspace_id AND a.book_id=l.book_id AND a.id=l.account_id
  JOIN accounting.journal_entries e ON e.workspace_id=l.workspace_id AND e.book_id=l.book_id AND e.id=l.journal_entry_id
  WHERE l.workspace_id=p_workspace_id AND l.book_id=p_book_id
    AND a.reporting_tags->>'cash_flow_line_code'='CF_CASH'
    AND e.status IN ('posted','reversed') AND e.entry_date<=p_date_to;

  WITH cash_by_entry AS (
    SELECT e.id AS entry_id,sum(l.debit_amount-l.credit_amount) AS cash_delta
    FROM accounting.journal_lines l
    JOIN accounting.accounts a ON a.workspace_id=l.workspace_id AND a.book_id=l.book_id AND a.id=l.account_id
    JOIN accounting.journal_entries e ON e.workspace_id=l.workspace_id AND e.book_id=l.book_id AND e.id=l.journal_entry_id
    WHERE l.workspace_id=p_workspace_id AND l.book_id=p_book_id
      AND a.reporting_tags->>'cash_flow_line_code'='CF_CASH'
      AND e.status IN ('posted','reversed') AND e.entry_date BETWEEN p_date_from AND p_date_to
    GROUP BY e.id
  ), counterpart_by_account AS (
    SELECT e.id AS entry_id,a.cash_flow_class,
      sum(abs(l.debit_amount-l.credit_amount)) AS absolute_amount
    FROM accounting.journal_lines l
    JOIN accounting.accounts a ON a.workspace_id=l.workspace_id AND a.book_id=l.book_id AND a.id=l.account_id
    JOIN accounting.journal_entries e ON e.workspace_id=l.workspace_id AND e.book_id=l.book_id AND e.id=l.journal_entry_id
    WHERE l.workspace_id=p_workspace_id AND l.book_id=p_book_id
      AND COALESCE(a.reporting_tags->>'cash_flow_line_code','')<>'CF_CASH'
      AND e.status IN ('posted','reversed') AND e.entry_date BETWEEN p_date_from AND p_date_to
    GROUP BY e.id,a.cash_flow_class
  ), allocated AS (
    SELECT c.entry_id,COALESCE(NULLIF(ca.cash_flow_class,''),'unclassified') AS cash_flow_class,
      c.cash_delta*ca.absolute_amount/NULLIF(sum(ca.absolute_amount) OVER(PARTITION BY c.entry_id),0) AS amount
    FROM cash_by_entry c JOIN counterpart_by_account ca ON ca.entry_id=c.entry_id
    WHERE c.cash_delta<>0
  )
  SELECT
    COALESCE(sum(allocated.amount) FILTER(WHERE cash_flow_class='operating'),0),
    COALESCE(sum(allocated.amount) FILTER(WHERE cash_flow_class='investing'),0),
    COALESCE(sum(allocated.amount) FILTER(WHERE cash_flow_class='financing'),0)
  INTO v_operating,v_investing,v_financing
  FROM allocated;

  v_net:=v_closing-v_opening;
  v_unclassified:=v_net-v_operating-v_investing-v_financing;

  RETURN QUERY
  SELECT sl.id,sl.line_code,sl.line_label,sl.sort_order,
    CASE sl.line_code
      WHEN 'CF_OPERATING' THEN v_operating
      WHEN 'CF_INVESTING' THEN v_investing
      WHEN 'CF_FINANCING' THEN v_financing
      WHEN 'CF_UNCLASSIFIED' THEN v_unclassified
      WHEN 'CF_NET_CHANGE' THEN v_net
      WHEN 'CF_OPENING_CASH' THEN v_opening
      WHEN 'CF_CLOSING_CASH' THEN v_closing
      WHEN 'CF_RECONCILIATION' THEN v_opening+v_operating+v_investing+v_financing+v_unclassified-v_closing
      ELSE 0::numeric
    END::numeric
  FROM reporting.statement_lines sl
  WHERE sl.template_id=p_template_id AND sl.is_visible=true
  ORDER BY sl.sort_order,sl.line_code;
END;
$$;
INSERT INTO accounting.schema_migrations(version,description)
VALUES ('015','Fix cash flow aggregate variable qualification')
ON CONFLICT (version) DO NOTHING;
COMMIT;
