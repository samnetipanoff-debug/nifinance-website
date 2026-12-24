-- Universe Accounting Engine — migration 013
-- Evaluate statement formulas, correct totals, and resolve versioned chart/template mapping.

BEGIN;

-- Add the commonly used 90/91 subaccounts to the RASBU starter chart.
UPDATE reporting.chart_template_accounts ta
SET is_postable=false,income_statement_line_code=NULL
FROM reporting.chart_templates ct
JOIN accounting.accounting_standards s ON s.id=ct.standard_id
WHERE ta.chart_template_id=ct.id AND s.standard_code='RASBU'
  AND ta.account_code IN ('90','91','99');

INSERT INTO reporting.chart_template_accounts(
 chart_template_id,account_code,account_name,account_type,normal_balance,is_postable,cash_flow_class,
 income_statement_line_code,metadata
)
SELECT ct.id,v.account_code,v.account_name,v.account_type,v.normal_balance,true,v.cash_flow_class,v.pl_line,
 jsonb_build_object('source_note','RASBU starter subaccount based on account 90/91 grouping; validate entity working chart')
FROM reporting.chart_templates ct
JOIN accounting.accounting_standards s ON s.id=ct.standard_id AND s.standard_code='RASBU'
CROSS JOIN (VALUES
 ('90.01','Выручка от продаж','revenue','credit','operating','PL_REVENUE'),
 ('90.02','Себестоимость продаж','expense','debit','operating','PL_COGS'),
 ('90.03','Налог на добавленную стоимость','liability','credit','operating',NULL),
 ('90.07','Расходы на продажу','expense','debit','operating','PL_MARKETING'),
 ('90.09','Прибыль / убыток от продаж','other_expense','debit','operating',NULL),
 ('91.01','Прочие доходы','other_income','credit','operating','PL_OTHER_OPERATING'),
 ('91.02','Прочие расходы','other_expense','debit','operating','PL_IMPAIRMENT'),
 ('91.09','Сальдо прочих доходов и расходов','other_expense','debit','operating',NULL)
) v(account_code,account_name,account_type,normal_balance,cash_flow_class,pl_line)
WHERE ct.template_code='RASBU_94N'
ON CONFLICT (chart_template_id,account_code) DO NOTHING;

-- Fix total formulas in all seeded balance-sheet templates.
UPDATE reporting.statement_lines sl
SET line_kind='formula',
    formula_json=jsonb_build_object('op','sum','terms',jsonb_build_array(
      jsonb_build_object('line','BS_CURRENT_ASSETS','sign',1),
      jsonb_build_object('line','BS_NONCURRENT_ASSETS','sign',1)))
FROM reporting.statement_templates st
WHERE st.id=sl.template_id AND st.statement_code='balance_sheet'
  AND sl.line_code='BS_TOTAL_ASSETS';

UPDATE reporting.statement_lines sl
SET line_kind='formula',
    formula_json=jsonb_build_object('op','sum','terms',jsonb_build_array(
      jsonb_build_object('line','BS_CURRENT_LIABILITIES','sign',1),
      jsonb_build_object('line','BS_NONCURRENT_LIABILITIES','sign',1),
      jsonb_build_object('line','BS_EQUITY','sign',1)))
FROM reporting.statement_templates st
WHERE st.id=sl.template_id AND st.statement_code='balance_sheet'
  AND sl.line_code='BS_TOTAL_LIABILITIES_EQUITY';

CREATE OR REPLACE FUNCTION reporting.statement_line_amount(
  p_workspace_id uuid,
  p_book_id uuid,
  p_template_id uuid,
  p_line_id uuid,
  p_date_from date,
  p_date_to date,
  p_path uuid[] DEFAULT ARRAY[]::uuid[]
)
RETURNS numeric
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = accounting, reporting, public, pg_temp
AS $$
DECLARE
  v_line reporting.statement_lines%ROWTYPE;
  v_amount numeric;
BEGIN
  IF p_line_id=ANY(p_path) THEN
    RAISE EXCEPTION 'Circular statement formula detected at line %',p_line_id;
  END IF;

  SELECT * INTO v_line
  FROM reporting.statement_lines
  WHERE id=p_line_id AND template_id=p_template_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Statement line not found in template'; END IF;

  IF v_line.line_kind='heading' THEN RETURN 0; END IF;

  IF v_line.line_kind='formula' THEN
    IF jsonb_typeof(v_line.formula_json->'terms')<>'array' THEN RETURN 0; END IF;
    SELECT COALESCE(sum(
      reporting.statement_line_amount(
        p_workspace_id,p_book_id,p_template_id,target.id,p_date_from,p_date_to,p_path||p_line_id
      ) * COALESCE((term->>'sign')::numeric,1)
    ),0)
    INTO v_amount
    FROM jsonb_array_elements(v_line.formula_json->'terms') term
    JOIN reporting.statement_lines target
      ON target.template_id=p_template_id AND target.line_code=term->>'line';
    RETURN COALESCE(v_amount,0);
  END IF;

  IF v_line.line_kind='subtotal' THEN
    WITH RECURSIVE descendants(id) AS (
      SELECT p_line_id
      UNION ALL
      SELECT child.id
      FROM reporting.statement_lines child
      JOIN descendants parent ON child.parent_line_id=parent.id
      WHERE child.template_id=p_template_id
    )
    SELECT COALESCE(sum(
      (l.debit_amount-l.credit_amount)
      * CASE WHEN a.normal_balance='debit' THEN 1 ELSE -1 END
      * m.sign_multiplier * sl.sign_multiplier
    ),0)
    INTO v_amount
    FROM descendants d
    JOIN reporting.statement_lines sl ON sl.id=d.id
    JOIN reporting.account_mappings m
      ON m.statement_line_id=sl.id AND m.workspace_id=p_workspace_id AND m.book_id=p_book_id
      AND m.status='approved'
      AND (m.effective_from IS NULL OR m.effective_from<=p_date_to)
      AND (m.effective_to IS NULL OR m.effective_to>=p_date_from)
    JOIN accounting.accounts a
      ON a.workspace_id=m.workspace_id AND a.book_id=m.book_id AND a.id=m.account_id
    JOIN accounting.journal_lines l
      ON l.workspace_id=a.workspace_id AND l.book_id=a.book_id AND l.account_id=a.id
    JOIN accounting.journal_entries e
      ON e.workspace_id=l.workspace_id AND e.book_id=l.book_id AND e.id=l.journal_entry_id
    WHERE e.status IN ('posted','reversed')
      AND (
        (SELECT statement_code FROM reporting.statement_templates WHERE id=p_template_id)='balance_sheet'
        AND e.entry_date<=p_date_to
        OR
        (SELECT statement_code FROM reporting.statement_templates WHERE id=p_template_id)<>'balance_sheet'
        AND e.entry_date BETWEEN p_date_from AND p_date_to
      );
    RETURN COALESCE(v_amount,0);
  END IF;

  SELECT COALESCE(sum(
    (l.debit_amount-l.credit_amount)
    * CASE WHEN a.normal_balance='debit' THEN 1 ELSE -1 END
    * m.sign_multiplier * v_line.sign_multiplier
  ),0)
  INTO v_amount
  FROM reporting.account_mappings m
  JOIN accounting.accounts a
    ON a.workspace_id=m.workspace_id AND a.book_id=m.book_id AND a.id=m.account_id
  JOIN accounting.journal_lines l
    ON l.workspace_id=a.workspace_id AND l.book_id=a.book_id AND l.account_id=a.id
  JOIN accounting.journal_entries e
    ON e.workspace_id=l.workspace_id AND e.book_id=l.book_id AND e.id=l.journal_entry_id
  WHERE m.workspace_id=p_workspace_id AND m.book_id=p_book_id
    AND m.statement_line_id=p_line_id AND m.status='approved'
    AND (m.effective_from IS NULL OR m.effective_from<=p_date_to)
    AND (m.effective_to IS NULL OR m.effective_to>=p_date_from)
    AND e.status IN ('posted','reversed')
    AND (
      ((SELECT statement_code FROM reporting.statement_templates WHERE id=p_template_id)='balance_sheet' AND e.entry_date<=p_date_to)
      OR
      ((SELECT statement_code FROM reporting.statement_templates WHERE id=p_template_id)<>'balance_sheet' AND e.entry_date BETWEEN p_date_from AND p_date_to)
    );
  RETURN COALESCE(v_amount,0);
END;
$$;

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
  IF v_template_standard<>v_book_standard THEN
    RAISE EXCEPTION 'Statement template standard does not match accounting book standard';
  END IF;
  IF p_date_to<p_date_from THEN RAISE EXCEPTION 'Invalid statement period'; END IF;

  RETURN QUERY
  SELECT sl.id,sl.line_code,sl.line_label,sl.parent_line_id,sl.sort_order,sl.line_kind,
    reporting.statement_line_amount(p_workspace_id,p_book_id,p_template_id,sl.id,p_date_from,p_date_to,ARRAY[]::uuid[])
  FROM reporting.statement_lines sl
  WHERE sl.template_id=p_template_id AND sl.is_visible=true
  ORDER BY sl.sort_order,sl.line_code;
END;
$$;

-- Correct chart-template to statement-template resolution (including IFRS IAS 1 / IFRS 18).
CREATE OR REPLACE FUNCTION reporting.apply_chart_template(
  p_workspace_id uuid,
  p_book_id uuid,
  p_chart_template_id uuid,
  p_effective_date date,
  p_actor text DEFAULT 'SYSTEM_TEMPLATE'
)
RETURNS integer
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = accounting, reporting, public, pg_temp
AS $$
DECLARE
  v_template reporting.chart_templates%ROWTYPE;
  v_book accounting.books%ROWTYPE;
  v_count integer;
  v_template_id uuid;
  v_template_code text;
  v_statement_code text;
  v_statement record;
BEGIN
  SELECT * INTO v_template FROM reporting.chart_templates
  WHERE id=p_chart_template_id AND status='active';
  IF NOT FOUND THEN RAISE EXCEPTION 'Active chart template not found'; END IF;

  SELECT * INTO v_book FROM accounting.books
  WHERE workspace_id=p_workspace_id AND id=p_book_id AND status='active'
  FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Active accounting book not found'; END IF;
  IF v_book.standard_id<>v_template.standard_id THEN
    RAISE EXCEPTION 'Chart template standard does not match book standard';
  END IF;
  IF (v_template.effective_from IS NOT NULL AND p_effective_date<v_template.effective_from)
     OR (v_template.effective_to IS NOT NULL AND p_effective_date>v_template.effective_to) THEN
    RAISE EXCEPTION 'Chart template is not effective on requested date';
  END IF;
  IF EXISTS (SELECT 1 FROM accounting.accounts a WHERE a.workspace_id=p_workspace_id AND a.book_id=p_book_id) THEN
    RAISE EXCEPTION 'Book already has accounts; chart template application will not overwrite an existing chart';
  END IF;

  INSERT INTO accounting.accounts(
    workspace_id,book_id,account_code,account_name,account_type,normal_balance,
    is_postable,cash_flow_class,reporting_tags
  )
  SELECT p_workspace_id,p_book_id,ta.account_code,ta.account_name,ta.account_type,ta.normal_balance,
    ta.is_postable,ta.cash_flow_class,
    jsonb_build_object('chart_template_id',v_template.id,'chart_template_code',v_template.template_code,
      'balance_sheet_line_code',ta.balance_sheet_line_code,
      'income_statement_line_code',ta.income_statement_line_code,
      'cash_flow_line_code',ta.cash_flow_line_code)
  FROM reporting.chart_template_accounts ta
  WHERE ta.chart_template_id=v_template.id
  ORDER BY ta.account_code;

  UPDATE accounting.accounts child
  SET parent_account_id=parent.id
  FROM reporting.chart_template_accounts ta
  JOIN accounting.accounts parent
    ON parent.workspace_id=p_workspace_id AND parent.book_id=p_book_id
   AND parent.account_code=ta.parent_account_code
  WHERE child.workspace_id=p_workspace_id AND child.book_id=p_book_id
    AND child.account_code=ta.account_code AND ta.chart_template_id=v_template.id
    AND ta.parent_account_code IS NOT NULL;

  SELECT count(*) INTO v_count FROM accounting.accounts
  WHERE workspace_id=p_workspace_id AND book_id=p_book_id;

  FOR v_statement IN SELECT unnest(ARRAY['balance_sheet','income_statement']::text[]) AS statement_code LOOP
    v_statement_code:=v_statement.statement_code;
    IF v_template.template_code='IFRS_BASE' THEN
      IF v_statement_code='balance_sheet' THEN v_template_code:='BS_BASE_IAS1';
      ELSIF p_effective_date>=DATE '2027-01-01' THEN v_template_code:='IFRS_PL_2027';
      ELSE v_template_code:='PL_BASE_IAS1';
      END IF;
    ELSIF v_statement_code='balance_sheet' THEN v_template_code:='BS_BASE';
    ELSE v_template_code:='PL_BASE';
    END IF;

    SELECT st.id INTO v_template_id FROM reporting.statement_templates st
    WHERE st.standard_id=v_template.standard_id AND st.template_code=v_template_code
      AND st.status='active'
      AND (st.effective_from IS NULL OR st.effective_from<=p_effective_date)
      AND (st.effective_to IS NULL OR st.effective_to>=p_effective_date)
    ORDER BY st.effective_from DESC NULLS LAST LIMIT 1;

    IF v_template_id IS NOT NULL THEN
      INSERT INTO reporting.account_mappings(
        workspace_id,book_id,account_id,statement_line_id,status,mapping_source,
        sign_multiplier,notes,approved_at,approved_by
      )
      SELECT p_workspace_id,p_book_id,a.id,sl.id,'approved','imported',1,
        'Generated from approved chart template ' || v_template.template_code,
        now(),p_actor
      FROM accounting.accounts a
      JOIN reporting.chart_template_accounts ta
        ON ta.chart_template_id=v_template.id AND ta.account_code=a.account_code
      JOIN reporting.statement_lines sl
        ON sl.template_id=v_template_id
       AND sl.line_code=CASE WHEN v_statement_code='balance_sheet'
         THEN ta.balance_sheet_line_code ELSE ta.income_statement_line_code END
      WHERE a.workspace_id=p_workspace_id AND a.book_id=p_book_id
        AND CASE WHEN v_statement_code='balance_sheet'
          THEN ta.balance_sheet_line_code ELSE ta.income_statement_line_code END IS NOT NULL
      ON CONFLICT DO NOTHING;
    END IF;
  END LOOP;
  RETURN v_count;
END;
$$;

INSERT INTO accounting.schema_migrations(version,description)
VALUES ('013','Statement formula evaluation, totals and standard chart mapping resolution')
ON CONFLICT (version) DO NOTHING;

COMMIT;
