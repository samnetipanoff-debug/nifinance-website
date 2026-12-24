-- Universe Accounting Engine — migration 002
-- Ledger integrity, dimensions, policies, posting, reversal and period controls.
-- Apply only after 001_accounting_foundation.sql; test on an isolated Neon branch first.

BEGIN;

ALTER TABLE accounting.journal_lines
  ADD CONSTRAINT journal_lines_workspace_book_id_key UNIQUE (workspace_id, book_id, id);

CREATE TABLE accounting.policy_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  book_id uuid NOT NULL,
  policy_code text NOT NULL,
  version_label text NOT NULL,
  effective_from date,
  effective_to date,
  policy_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','approved','retired')),
  approved_at timestamptz,
  approved_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (effective_to IS NULL OR effective_from IS NULL OR effective_to >= effective_from),
  UNIQUE (workspace_id, book_id, policy_code, version_label),
  UNIQUE (workspace_id, book_id, id),
  FOREIGN KEY (workspace_id, book_id) REFERENCES accounting.books(workspace_id, id) ON DELETE CASCADE
);

CREATE TABLE accounting.dimensions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  book_id uuid NOT NULL,
  dimension_type text NOT NULL CHECK (dimension_type IN ('cost_center','department','project','product','location','intercompany_partner','custom')),
  dimension_code text NOT NULL,
  dimension_name text NOT NULL,
  parent_dimension_id uuid,
  is_active boolean NOT NULL DEFAULT true,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, book_id, dimension_type, dimension_code),
  UNIQUE (workspace_id, book_id, id),
  FOREIGN KEY (workspace_id, book_id) REFERENCES accounting.books(workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, book_id, parent_dimension_id) REFERENCES accounting.dimensions(workspace_id, book_id, id) ON DELETE RESTRICT
);

CREATE TABLE accounting.journal_line_dimensions (
  workspace_id uuid NOT NULL,
  book_id uuid NOT NULL,
  journal_line_id uuid NOT NULL,
  dimension_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (journal_line_id, dimension_id),
  FOREIGN KEY (workspace_id, book_id, journal_line_id)
    REFERENCES accounting.journal_lines(workspace_id, book_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, book_id, dimension_id)
    REFERENCES accounting.dimensions(workspace_id, book_id, id) ON DELETE RESTRICT
);

CREATE INDEX policy_versions_effective_idx
  ON accounting.policy_versions(workspace_id, book_id, policy_code, effective_from, effective_to);
CREATE INDEX dimensions_lookup_idx
  ON accounting.dimensions(workspace_id, book_id, dimension_type, is_active);
CREATE INDEX journal_line_dimensions_dimension_idx
  ON accounting.journal_line_dimensions(workspace_id, book_id, dimension_id);

CREATE UNIQUE INDEX entry_sources_source_event_uidx
  ON accounting.entry_sources(workspace_id, book_id, source_type, source_key);
CREATE UNIQUE INDEX entry_sources_source_transaction_uidx
  ON accounting.entry_sources(workspace_id, book_id, source_transaction_id)
  WHERE source_transaction_id IS NOT NULL;
CREATE UNIQUE INDEX journal_entries_single_reversal_uidx
  ON accounting.journal_entries(workspace_id, book_id, reversal_of_entry_id)
  WHERE reversal_of_entry_id IS NOT NULL;

CREATE OR REPLACE FUNCTION accounting.guard_period_overlap()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.workspace_id::text || ':' || NEW.book_id::text, 0));
  IF EXISTS (
    SELECT 1 FROM accounting.periods p
    WHERE p.workspace_id = NEW.workspace_id
      AND p.book_id = NEW.book_id
      AND p.id <> COALESCE(NEW.id, '00000000-0000-0000-0000-000000000000'::uuid)
      AND daterange(p.date_from, p.date_to, '[]') && daterange(NEW.date_from, NEW.date_to, '[]')
  ) THEN
    RAISE EXCEPTION 'Accounting periods cannot overlap within one book'
      USING ERRCODE = 'exclusion_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER accounting_period_overlap_guard
BEFORE INSERT OR UPDATE OF workspace_id, book_id, date_from, date_to
ON accounting.periods
FOR EACH ROW EXECUTE FUNCTION accounting.guard_period_overlap();

CREATE OR REPLACE FUNCTION accounting.guard_posted_journal_entry()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status IN ('posted','reversed') THEN
      RAISE EXCEPTION 'Posted journal entries are immutable; use reversal'
        USING ERRCODE = '55000';
    END IF;
    RETURN OLD;
  END IF;

  IF OLD.status IN ('posted','reversed') THEN
    IF OLD.status = 'posted'
       AND NEW.status = 'reversed'
       AND (to_jsonb(NEW) - 'status') = (to_jsonb(OLD) - 'status')
       AND EXISTS (
         SELECT 1 FROM accounting.journal_entries r
         WHERE r.workspace_id = OLD.workspace_id
           AND r.book_id = OLD.book_id
           AND r.reversal_of_entry_id = OLD.id
           AND r.status = 'posted'
       ) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'Posted journal entries are immutable; use reversal'
      USING ERRCODE = '55000';
  END IF;

  IF OLD.status = 'draft' AND NEW.status = 'posted' THEN
    IF (to_jsonb(NEW) - ARRAY['status','posted_at','posted_by']) <>
       (to_jsonb(OLD) - ARRAY['status','posted_at','posted_by']) THEN
      RAISE EXCEPTION 'Only posting metadata may change when posting a draft entry'
        USING ERRCODE = '55000';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER journal_entry_immutability_guard
BEFORE UPDATE OR DELETE ON accounting.journal_entries
FOR EACH ROW EXECUTE FUNCTION accounting.guard_posted_journal_entry();

CREATE OR REPLACE FUNCTION accounting.guard_posted_journal_lines()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_status text;
BEGIN
  IF TG_OP IN ('UPDATE','DELETE') THEN
    SELECT status INTO v_status
    FROM accounting.journal_entries
    WHERE workspace_id = OLD.workspace_id AND book_id = OLD.book_id AND id = OLD.journal_entry_id
    FOR UPDATE;
    IF v_status IN ('posted','reversed') THEN
      RAISE EXCEPTION 'Lines of posted journal entries are immutable; use reversal'
        USING ERRCODE = '55000';
    END IF;
  END IF;

  IF TG_OP IN ('INSERT','UPDATE') THEN
    SELECT status INTO v_status
    FROM accounting.journal_entries
    WHERE workspace_id = NEW.workspace_id AND book_id = NEW.book_id AND id = NEW.journal_entry_id
    FOR UPDATE;
    IF v_status IS NULL THEN
      RAISE EXCEPTION 'Journal entry not found for line';
    END IF;
    IF v_status IN ('posted','reversed') THEN
      RAISE EXCEPTION 'Cannot add or change lines on a posted journal entry'
        USING ERRCODE = '55000';
    END IF;
    RETURN NEW;
  END IF;
  RETURN OLD;
END;
$$;

CREATE TRIGGER journal_line_immutability_guard
BEFORE INSERT OR UPDATE OR DELETE ON accounting.journal_lines
FOR EACH ROW EXECUTE FUNCTION accounting.guard_posted_journal_lines();

CREATE OR REPLACE FUNCTION accounting.post_journal_entry(
  p_workspace_id uuid,
  p_entry_id uuid,
  p_actor text DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = accounting, public, pg_temp
AS $$
DECLARE
  v_entry accounting.journal_entries%ROWTYPE;
  v_period accounting.periods%ROWTYPE;
  v_line_count integer;
  v_debits numeric(24,6);
  v_credits numeric(24,6);
  v_invalid_accounts integer;
  v_missing_dimensions integer;
BEGIN
  SELECT * INTO v_entry
  FROM accounting.journal_entries
  WHERE workspace_id = p_workspace_id AND id = p_entry_id
  FOR UPDATE;

  IF NOT FOUND THEN RAISE EXCEPTION 'Journal entry not found'; END IF;
  IF v_entry.status = 'posted' THEN RETURN v_entry.id; END IF;
  IF v_entry.status <> 'draft' THEN RAISE EXCEPTION 'Only draft entries can be posted'; END IF;

  SELECT * INTO v_period
  FROM accounting.periods
  WHERE workspace_id = v_entry.workspace_id
    AND book_id = v_entry.book_id
    AND id = v_entry.period_id
  FOR UPDATE;

  IF NOT FOUND THEN RAISE EXCEPTION 'Accounting period not found'; END IF;
  IF v_period.status <> 'open' THEN RAISE EXCEPTION 'Accounting period is not open'; END IF;
  IF v_entry.entry_date < v_period.date_from OR v_entry.entry_date > v_period.date_to THEN
    RAISE EXCEPTION 'Entry date is outside the selected accounting period';
  END IF;

  SELECT count(*),
         COALESCE(sum(debit_amount),0),
         COALESCE(sum(credit_amount),0)
  INTO v_line_count, v_debits, v_credits
  FROM accounting.journal_lines
  WHERE workspace_id = v_entry.workspace_id
    AND book_id = v_entry.book_id
    AND journal_entry_id = v_entry.id;

  IF v_line_count < 2 THEN RAISE EXCEPTION 'A journal entry requires at least two lines'; END IF;
  IF v_debits <> v_credits THEN
    RAISE EXCEPTION 'Journal entry is not balanced: debit %, credit %', v_debits, v_credits;
  END IF;

  SELECT count(*) INTO v_invalid_accounts
  FROM accounting.journal_lines l
  JOIN accounting.accounts a
    ON a.workspace_id = l.workspace_id AND a.book_id = l.book_id AND a.id = l.account_id
  WHERE l.workspace_id = v_entry.workspace_id
    AND l.book_id = v_entry.book_id
    AND l.journal_entry_id = v_entry.id
    AND (NOT a.is_active OR NOT a.is_postable
      OR (a.requires_counterparty AND l.counterparty_id IS NULL)
      OR (a.requires_currency AND l.transaction_currency IS NULL));

  IF v_invalid_accounts > 0 THEN
    RAISE EXCEPTION 'One or more journal lines use an inactive/non-postable account or miss required data';
  END IF;

  SELECT count(*) INTO v_missing_dimensions
  FROM accounting.journal_lines l
  WHERE l.workspace_id = v_entry.workspace_id
    AND l.book_id = v_entry.book_id
    AND l.journal_entry_id = v_entry.id
    AND COALESCE((l.metadata->>'requires_dimension')::boolean, false)
    AND NOT EXISTS (
      SELECT 1 FROM accounting.journal_line_dimensions d
      WHERE d.workspace_id = l.workspace_id
        AND d.book_id = l.book_id
        AND d.journal_line_id = l.id
    );

  IF v_missing_dimensions > 0 THEN RAISE EXCEPTION 'One or more journal lines require a dimension'; END IF;

  UPDATE accounting.journal_entries
  SET status = 'posted', posted_at = now(), posted_by = COALESCE(p_actor, posted_by)
  WHERE workspace_id = p_workspace_id AND id = p_entry_id;

  INSERT INTO accounting.audit_events(workspace_id, entity_type, entity_id, action, actor_id, after_data)
  VALUES (p_workspace_id, 'journal_entry', p_entry_id, 'posted', p_actor,
          jsonb_build_object('book_id', v_entry.book_id, 'entry_number', v_entry.entry_number,
                             'debit_total', v_debits, 'credit_total', v_credits));

  RETURN p_entry_id;
END;
$$;

CREATE OR REPLACE FUNCTION accounting.reverse_journal_entry(
  p_workspace_id uuid,
  p_entry_id uuid,
  p_reversal_date date,
  p_actor text,
  p_idempotency_key text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = accounting, public, pg_temp
AS $$
DECLARE
  v_original accounting.journal_entries%ROWTYPE;
  v_period_id uuid;
  v_reversal_id uuid;
  v_period_count integer;
BEGIN
  SELECT * INTO v_original
  FROM accounting.journal_entries
  WHERE workspace_id = p_workspace_id AND id = p_entry_id
  FOR UPDATE;

  IF NOT FOUND THEN RAISE EXCEPTION 'Original journal entry not found'; END IF;
  IF v_original.status NOT IN ('posted','reversed') THEN
    RAISE EXCEPTION 'Only posted journal entries can be reversed';
  END IF;

  SELECT count(*), min(id) INTO v_period_count, v_period_id
  FROM accounting.periods
  WHERE workspace_id = v_original.workspace_id
    AND book_id = v_original.book_id
    AND p_reversal_date BETWEEN date_from AND date_to
    AND status = 'open';

  IF v_period_count <> 1 THEN
    RAISE EXCEPTION 'Reversal date must belong to exactly one open accounting period';
  END IF;

  INSERT INTO accounting.journal_entries(
    workspace_id, entity_id, book_id, period_id, entry_number, entry_date,
    document_date, description, entry_type, status, idempotency_key,
    source_system, created_by, reversal_of_entry_id, metadata
  )
  VALUES (
    v_original.workspace_id, v_original.entity_id, v_original.book_id, v_period_id,
    'REV-' || upper(substr(replace(gen_random_uuid()::text,'-',''),1,20)),
    p_reversal_date, p_reversal_date, 'Reversal: ' || v_original.description,
    'reversal', 'draft', p_idempotency_key, v_original.source_system, p_actor,
    v_original.id,
    jsonb_build_object('reversal_of_entry_id', v_original.id, 'original_entry_number', v_original.entry_number)
  )
  ON CONFLICT (workspace_id, book_id, idempotency_key)
  DO UPDATE SET idempotency_key = EXCLUDED.idempotency_key
  RETURNING id INTO v_reversal_id;

  IF NOT EXISTS (
    SELECT 1 FROM accounting.journal_entries
    WHERE workspace_id = v_original.workspace_id AND id = v_reversal_id
      AND reversal_of_entry_id = v_original.id
  ) THEN
    RAISE EXCEPTION 'Idempotency key already belongs to another journal entry';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM accounting.journal_lines WHERE journal_entry_id = v_reversal_id) THEN
    INSERT INTO accounting.journal_lines(
      workspace_id, book_id, journal_entry_id, line_number, account_id,
      debit_amount, credit_amount, transaction_currency, transaction_amount,
      exchange_rate, counterparty_id, description, metadata
    )
    SELECT workspace_id, book_id, v_reversal_id, line_number, account_id,
           credit_amount, debit_amount, transaction_currency, transaction_amount,
           exchange_rate, counterparty_id, 'Reversal: ' || COALESCE(description, ''),
           metadata || jsonb_build_object('reversal_of_line', id)
    FROM accounting.journal_lines
    WHERE workspace_id = v_original.workspace_id
      AND book_id = v_original.book_id
      AND journal_entry_id = v_original.id
    ORDER BY line_number;

    INSERT INTO accounting.journal_line_dimensions(workspace_id, book_id, journal_line_id, dimension_id)
    SELECT d.workspace_id, d.book_id, reversal_line.id, d.dimension_id
    FROM accounting.journal_line_dimensions d
    JOIN accounting.journal_lines original_line
      ON original_line.id = d.journal_line_id
    JOIN accounting.journal_lines reversal_line
      ON reversal_line.journal_entry_id = v_reversal_id
     AND reversal_line.line_number = original_line.line_number
    WHERE original_line.journal_entry_id = v_original.id;
  END IF;

  PERFORM accounting.post_journal_entry(p_workspace_id, v_reversal_id, p_actor);

  UPDATE accounting.journal_entries
  SET status = 'reversed'
  WHERE workspace_id = p_workspace_id AND id = v_original.id AND status = 'posted';

  INSERT INTO accounting.audit_events(workspace_id, entity_type, entity_id, action, actor_id, after_data)
  VALUES (p_workspace_id, 'journal_entry', v_original.id, 'reversed', p_actor,
          jsonb_build_object('reversal_entry_id', v_reversal_id, 'reversal_date', p_reversal_date));

  RETURN v_reversal_id;
END;
$$;

INSERT INTO accounting.schema_migrations(version, description)
VALUES ('002','Ledger integrity, dimensions, policies, posting, reversal and period controls');

COMMIT;
