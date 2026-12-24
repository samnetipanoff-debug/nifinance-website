-- Universe Accounting Engine — migration 017
-- Version the IFRS statement of financial position and equity template for IFRS 18 effective periods.

BEGIN;

UPDATE reporting.statement_templates st
SET effective_to=DATE '2026-12-31'
FROM accounting.accounting_standards s
WHERE s.id=st.standard_id AND s.standard_code='IFRS'
  AND st.template_code IN ('BS_BASE_IAS1','CF_BASE_IAS1','EQ_BASE_IAS1');

INSERT INTO reporting.statement_templates(standard_id,statement_code,template_code,template_name,version_label,effective_from,status,metadata)
SELECT id,'balance_sheet','IFRS_BS_2027','Statement of financial position — IFRS 18 reporting period','IFRS18',DATE '2027-01-01','active',
  '{"template_kind":"starter_presentation","ifrs18":true,"requires_policy_and_disclosure_review":true}'::jsonb
FROM accounting.accounting_standards WHERE standard_code='IFRS'
ON CONFLICT DO NOTHING;

INSERT INTO reporting.statement_templates(standard_id,statement_code,template_code,template_name,version_label,effective_from,status,metadata)
SELECT id,'changes_in_equity','IFRS_EQ_2027','Statement of changes in equity — IFRS 18 reporting period','IFRS18',DATE '2027-01-01','draft',
  '{"template_kind":"starter_presentation","ifrs18":true,"requires_rollforward_engine":true}'::jsonb
FROM accounting.accounting_standards WHERE standard_code='IFRS'
ON CONFLICT DO NOTHING;

-- Copy statement line definitions without reusing identifiers; preserve hierarchy in a second pass.
DO $copy$
DECLARE
  v_source uuid;
  v_target uuid;
BEGIN
  SELECT id INTO v_source FROM reporting.statement_templates WHERE template_code='BS_BASE_IAS1';
  SELECT id INTO v_target FROM reporting.statement_templates WHERE template_code='IFRS_BS_2027';
  IF v_source IS NOT NULL AND v_target IS NOT NULL
     AND NOT EXISTS(SELECT 1 FROM reporting.statement_lines WHERE template_id=v_target) THEN
    INSERT INTO reporting.statement_lines(template_id,line_code,line_label,sort_order,line_kind,sign_multiplier,formula_json,is_visible)
    SELECT v_target,line_code,line_label,sort_order,line_kind,sign_multiplier,formula_json,is_visible
    FROM reporting.statement_lines WHERE template_id=v_source;
    UPDATE reporting.statement_lines target
    SET parent_line_id=parent_target.id
    FROM reporting.statement_lines source
    JOIN reporting.statement_lines parent_source ON parent_source.id=source.parent_line_id
    JOIN reporting.statement_lines parent_target ON parent_target.template_id=v_target AND parent_target.line_code=parent_source.line_code
    WHERE source.template_id=v_source AND target.template_id=v_target
      AND target.line_code=source.line_code;
  END IF;

  SELECT id INTO v_source FROM reporting.statement_templates WHERE template_code='EQ_BASE_IAS1';
  SELECT id INTO v_target FROM reporting.statement_templates WHERE template_code='IFRS_EQ_2027';
  IF v_source IS NOT NULL AND v_target IS NOT NULL
     AND NOT EXISTS(SELECT 1 FROM reporting.statement_lines WHERE template_id=v_target) THEN
    INSERT INTO reporting.statement_lines(template_id,line_code,line_label,sort_order,line_kind,sign_multiplier,formula_json,is_visible)
    SELECT v_target,line_code,line_label,sort_order,line_kind,sign_multiplier,formula_json,is_visible
    FROM reporting.statement_lines WHERE template_id=v_source;
    UPDATE reporting.statement_lines target
    SET parent_line_id=parent_target.id
    FROM reporting.statement_lines source
    JOIN reporting.statement_lines parent_source ON parent_source.id=source.parent_line_id
    JOIN reporting.statement_lines parent_target ON parent_target.template_id=v_target AND parent_target.line_code=parent_source.line_code
    WHERE source.template_id=v_source AND target.template_id=v_target
      AND target.line_code=source.line_code;
  END IF;
END;
$copy$;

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
      IF v_statement_code='balance_sheet' THEN
        v_template_code:=CASE WHEN p_effective_date>=DATE '2027-01-01' THEN 'IFRS_BS_2027' ELSE 'BS_BASE_IAS1' END;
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
VALUES ('017','Version IFRS 18 balance sheet and equity templates')
ON CONFLICT (version) DO NOTHING;

COMMIT;
