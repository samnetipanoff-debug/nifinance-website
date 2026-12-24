-- Universe Accounting Engine — migration 003
-- Correct reversal period selection and add explicit Russian accounting standard identifier.

BEGIN;

INSERT INTO accounting.accounting_standards (standard_code, standard_name, issuer)
VALUES ('RASBU', 'Russian Accounting Standards (РСБУ)', 'Ministry of Finance of the Russian Federation')
ON CONFLICT (standard_code) DO NOTHING;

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

  IF v_original.status = 'reversed' THEN
    SELECT id INTO v_reversal_id
    FROM accounting.journal_entries
    WHERE workspace_id = v_original.workspace_id
      AND book_id = v_original.book_id
      AND reversal_of_entry_id = v_original.id
      AND status = 'posted';
    IF FOUND THEN RETURN v_reversal_id; END IF;
    RAISE EXCEPTION 'Original entry is marked reversed but no posted reversal exists';
  END IF;

  IF v_original.status <> 'posted' THEN
    RAISE EXCEPTION 'Only posted journal entries can be reversed';
  END IF;

  SELECT count(*) INTO v_period_count
  FROM accounting.periods
  WHERE workspace_id = v_original.workspace_id
    AND book_id = v_original.book_id
    AND p_reversal_date BETWEEN date_from AND date_to
    AND status = 'open';

  IF v_period_count <> 1 THEN
    RAISE EXCEPTION 'Reversal date must belong to exactly one open accounting period';
  END IF;

  SELECT id INTO v_period_id
  FROM accounting.periods
  WHERE workspace_id = v_original.workspace_id
    AND book_id = v_original.book_id
    AND p_reversal_date BETWEEN date_from AND date_to
    AND status = 'open'
  LIMIT 1;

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
VALUES ('003','Explicit RASBU standard and corrected reversal period lookup');

COMMIT;
