-- Universe Accounting Engine — migration 004
-- Trial Balance, General Ledger and standard-specific statement mapping framework.
-- No templates or mappings are seeded until a reviewed chart of accounts is approved.

BEGIN;

CREATE TABLE reporting.statement_templates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  standard_id uuid NOT NULL REFERENCES accounting.accounting_standards(id) ON DELETE RESTRICT,
  statement_code text NOT NULL CHECK (statement_code IN ('income_statement','balance_sheet','cash_flow','changes_in_equity')),
  template_code text NOT NULL,
  template_name text NOT NULL,
  version_label text NOT NULL,
  effective_from date,
  effective_to date,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','active','retired')),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (effective_to IS NULL OR effective_from IS NULL OR effective_to >= effective_from),
  UNIQUE (standard_id, statement_code, template_code, version_label),
  UNIQUE (standard_id, id)
);

CREATE TABLE reporting.statement_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  template_id uuid NOT NULL REFERENCES reporting.statement_templates(id) ON DELETE CASCADE,
  line_code text NOT NULL,
  line_label text NOT NULL,
  parent_line_id uuid,
  sort_order integer NOT NULL DEFAULT 0,
  line_kind text NOT NULL DEFAULT 'account' CHECK (line_kind IN ('heading','account','subtotal','formula')),
  sign_multiplier smallint NOT NULL DEFAULT 1 CHECK (sign_multiplier IN (-1,1)),
  formula_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  is_visible boolean NOT NULL DEFAULT true,
  UNIQUE (template_id, line_code),
  UNIQUE (template_id, id),
  FOREIGN KEY (template_id, parent_line_id)
    REFERENCES reporting.statement_lines(template_id, id) ON DELETE RESTRICT
);

CREATE TABLE reporting.account_mappings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  book_id uuid NOT NULL,
  account_id uuid NOT NULL,
  statement_line_id uuid NOT NULL REFERENCES reporting.statement_lines(id) ON DELETE RESTRICT,
  effective_from date,
  effective_to date,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','approved','rejected')),
  mapping_source text NOT NULL DEFAULT 'manual' CHECK (mapping_source IN ('manual','imported','rule','ai_suggested')),
  sign_multiplier smallint NOT NULL DEFAULT 1 CHECK (sign_multiplier IN (-1,1)),
  notes text,
  approved_at timestamptz,
  approved_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (effective_to IS NULL OR effective_from IS NULL OR effective_to >= effective_from),
  FOREIGN KEY (workspace_id, book_id, account_id)
    REFERENCES accounting.accounts(workspace_id, book_id, id) ON DELETE CASCADE,
  UNIQUE (workspace_id, book_id, account_id, statement_line_id, effective_from)
);

CREATE INDEX statement_templates_standard_idx
  ON reporting.statement_templates(standard_id, statement_code, status);
CREATE INDEX statement_lines_template_sort_idx
  ON reporting.statement_lines(template_id, sort_order);
CREATE INDEX account_mappings_book_status_idx
  ON reporting.account_mappings(workspace_id, book_id, status);

CREATE OR REPLACE FUNCTION reporting.trial_balance(
  p_workspace_id uuid,
  p_book_id uuid,
  p_date_from date,
  p_date_to date
)
RETURNS TABLE(
  account_id uuid,
  account_code text,
  account_name text,
  account_type text,
  normal_balance text,
  opening_debit numeric,
  opening_credit numeric,
  period_debit numeric,
  period_credit numeric,
  closing_debit numeric,
  closing_credit numeric
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = accounting, reporting, public, pg_temp
AS $$
  WITH movement AS (
    SELECT l.account_id,
      COALESCE(sum(l.debit_amount - l.credit_amount)
        FILTER (WHERE e.entry_date < p_date_from),0) AS opening_net,
      COALESCE(sum(l.debit_amount)
        FILTER (WHERE e.entry_date BETWEEN p_date_from AND p_date_to),0) AS period_debit,
      COALESCE(sum(l.credit_amount)
        FILTER (WHERE e.entry_date BETWEEN p_date_from AND p_date_to),0) AS period_credit
    FROM accounting.journal_lines l
    JOIN accounting.journal_entries e
      ON e.workspace_id=l.workspace_id AND e.book_id=l.book_id AND e.id=l.journal_entry_id
    WHERE l.workspace_id=p_workspace_id AND l.book_id=p_book_id
      AND e.status IN ('posted','reversed')
      AND e.entry_date <= p_date_to
    GROUP BY l.account_id
  )
  SELECT a.id, a.account_code, a.account_name, a.account_type, a.normal_balance,
    GREATEST(COALESCE(m.opening_net,0),0)::numeric,
    GREATEST(-COALESCE(m.opening_net,0),0)::numeric,
    COALESCE(m.period_debit,0)::numeric,
    COALESCE(m.period_credit,0)::numeric,
    GREATEST(COALESCE(m.opening_net,0)+COALESCE(m.period_debit,0)-COALESCE(m.period_credit,0),0)::numeric,
    GREATEST(-(COALESCE(m.opening_net,0)+COALESCE(m.period_debit,0)-COALESCE(m.period_credit,0)),0)::numeric
  FROM accounting.accounts a
  LEFT JOIN movement m ON m.account_id=a.id
  WHERE a.workspace_id=p_workspace_id AND a.book_id=p_book_id
  ORDER BY a.account_code;
$$;

CREATE OR REPLACE FUNCTION reporting.general_ledger(
  p_workspace_id uuid,
  p_book_id uuid,
  p_account_id uuid,
  p_date_from date,
  p_date_to date
)
RETURNS TABLE(
  entry_date date,
  entry_number text,
  entry_type text,
  entry_description text,
  line_number integer,
  debit_amount numeric,
  credit_amount numeric,
  counterparty_id uuid,
  line_description text,
  running_debit_balance numeric
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = accounting, reporting, public, pg_temp
AS $$
  WITH opening AS (
    SELECT COALESCE(sum(l.debit_amount-l.credit_amount),0) AS amount
    FROM accounting.journal_lines l
    JOIN accounting.journal_entries e
      ON e.workspace_id=l.workspace_id AND e.book_id=l.book_id AND e.id=l.journal_entry_id
    WHERE l.workspace_id=p_workspace_id AND l.book_id=p_book_id
      AND l.account_id=p_account_id AND e.status IN ('posted','reversed')
      AND e.entry_date < p_date_from
  ), activity AS (
    SELECT e.entry_date,e.entry_number,e.entry_type,e.description AS entry_description,
      l.line_number,l.debit_amount,l.credit_amount,l.counterparty_id,
      l.description AS line_description,e.created_at,l.id,
      sum(l.debit_amount-l.credit_amount) OVER (
        ORDER BY e.entry_date,e.created_at,e.entry_number,l.line_number,l.id
        ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
      ) AS movement_balance
    FROM accounting.journal_lines l
    JOIN accounting.journal_entries e
      ON e.workspace_id=l.workspace_id AND e.book_id=l.book_id AND e.id=l.journal_entry_id
    WHERE l.workspace_id=p_workspace_id AND l.book_id=p_book_id
      AND l.account_id=p_account_id AND e.status IN ('posted','reversed')
      AND e.entry_date BETWEEN p_date_from AND p_date_to
  )
  SELECT a.entry_date,a.entry_number,a.entry_type,a.entry_description,a.line_number,
    a.debit_amount,a.credit_amount,a.counterparty_id,a.line_description,
    (o.amount+a.movement_balance)::numeric
  FROM activity a CROSS JOIN opening o
  ORDER BY a.entry_date,a.created_at,a.entry_number,a.line_number,a.id;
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
  IF v_template_standard <> v_book_standard THEN
    RAISE EXCEPTION 'Statement template standard does not match accounting book standard';
  END IF;

  RETURN QUERY
  WITH account_amounts AS (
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
  )
  SELECT sl.id,sl.line_code,sl.line_label,sl.parent_line_id,sl.sort_order,sl.line_kind,
         COALESCE(aa.amount,0)::numeric
  FROM reporting.statement_lines sl
  LEFT JOIN account_amounts aa ON aa.statement_line_id=sl.id
  WHERE sl.template_id=p_template_id AND sl.is_visible=true
  ORDER BY sl.sort_order,sl.line_code;
END;
$$;

CREATE OR REPLACE VIEW reporting.v_account_mapping_gaps AS
SELECT a.workspace_id,a.book_id,a.id AS account_id,a.account_code,a.account_name,a.account_type
FROM accounting.accounts a
WHERE a.is_active=true
  AND NOT EXISTS (
    SELECT 1 FROM reporting.account_mappings m
    WHERE m.workspace_id=a.workspace_id AND m.book_id=a.book_id
      AND m.account_id=a.id AND m.status='approved'
  );

INSERT INTO accounting.schema_migrations(version, description)
VALUES ('004','Trial Balance, General Ledger and standard-specific statement mapping framework');

COMMIT;
