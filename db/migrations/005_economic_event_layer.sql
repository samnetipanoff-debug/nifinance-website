-- Universe Accounting Engine — migration 005
-- Economic-event layer separates bank movements and supporting documents from accounting recognition.

BEGIN;

CREATE TABLE accounting.economic_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  entity_id uuid NOT NULL,
  event_key text NOT NULL,
  event_type text NOT NULL CHECK (event_type IN (
    'sale','customer_receipt','customer_refund','purchase','supplier_payment',
    'payroll','payroll_tax','tax_accrual','tax_payment','loan_issuance',
    'loan_repayment','interest_accrual','interest_payment','asset_acquisition',
    'depreciation','disposal','inventory_movement','owner_contribution',
    'owner_distribution','internal_transfer','fx_exchange','lease',
    'provision','impairment','accrual','prepayment','other'
  )),
  event_date date,
  recognition_date date,
  description text NOT NULL,
  counterparty_id uuid,
  gross_amount numeric(24,6),
  currency char(3) REFERENCES accounting.currencies(currency_code),
  status text NOT NULL DEFAULT 'review' CHECK (status IN ('draft','review','approved','partially_posted','posted','void')),
  origin_type text NOT NULL DEFAULT 'manual' CHECK (origin_type IN (
    'bank_statement','invoice','contract','payroll','inventory','tax_document',
    'management_workbook','manual','other'
  )),
  source_metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_by text,
  approved_by text,
  approved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (gross_amount IS NULL OR gross_amount >= 0),
  UNIQUE (workspace_id, event_key),
  UNIQUE (workspace_id, entity_id, id),
  FOREIGN KEY (workspace_id, entity_id)
    REFERENCES accounting.entities(workspace_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, counterparty_id)
    REFERENCES public.dc_counterparties(workspace_id, id) ON DELETE RESTRICT
);

CREATE TABLE accounting.event_sources (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  entity_id uuid NOT NULL,
  event_id uuid NOT NULL,
  source_type text NOT NULL CHECK (source_type IN (
    'bank_transaction','management_workbook','invoice','contract','payroll',
    'inventory_document','tax_document','manual','other'
  )),
  source_key text NOT NULL,
  source_transaction_id uuid,
  source_document_ref text,
  source_role text NOT NULL DEFAULT 'supporting' CHECK (source_role IN (
    'cash_movement','primary_document','supporting','settlement','adjustment'
  )),
  allocated_amount numeric(24,6),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (allocated_amount IS NULL OR allocated_amount >= 0),
  FOREIGN KEY (workspace_id, entity_id, event_id)
    REFERENCES accounting.economic_events(workspace_id, entity_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, source_transaction_id)
    REFERENCES public.dc_transactions(workspace_id, id) ON DELETE RESTRICT,
  UNIQUE (workspace_id, event_id, source_type, source_key)
);

CREATE TABLE accounting.event_posting_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  book_id uuid NOT NULL,
  rule_code text NOT NULL,
  rule_name text NOT NULL,
  event_type text NOT NULL,
  priority integer NOT NULL DEFAULT 100,
  condition_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  posting_template_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  effective_from date,
  effective_to date,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','approved','retired')),
  version_label text NOT NULL DEFAULT '1',
  created_at timestamptz NOT NULL DEFAULT now(),
  approved_at timestamptz,
  approved_by text,
  CHECK (effective_to IS NULL OR effective_from IS NULL OR effective_to >= effective_from),
  UNIQUE (workspace_id, book_id, rule_code, version_label),
  FOREIGN KEY (workspace_id, book_id)
    REFERENCES accounting.books(workspace_id, id) ON DELETE CASCADE
);

CREATE TABLE accounting.event_journal_links (
  workspace_id uuid NOT NULL,
  entity_id uuid NOT NULL,
  event_id uuid NOT NULL,
  book_id uuid NOT NULL,
  journal_entry_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, event_id, book_id),
  FOREIGN KEY (workspace_id, entity_id, event_id)
    REFERENCES accounting.economic_events(workspace_id, entity_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, entity_id, book_id)
    REFERENCES accounting.books(workspace_id, entity_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, book_id, journal_entry_id)
    REFERENCES accounting.journal_entries(workspace_id, book_id, id) ON DELETE RESTRICT
);

CREATE INDEX economic_events_review_idx
  ON accounting.economic_events(workspace_id, entity_id, status, event_date);
CREATE INDEX event_sources_source_tx_idx
  ON accounting.event_sources(workspace_id, source_transaction_id)
  WHERE source_transaction_id IS NOT NULL;
CREATE INDEX event_posting_rules_lookup_idx
  ON accounting.event_posting_rules(workspace_id, book_id, event_type, status, priority);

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
  t.source_data AS original_source_metadata
FROM public.dc_transactions t
WHERE NOT EXISTS (
  SELECT 1 FROM accounting.event_sources s
  WHERE s.workspace_id=t.workspace_id
    AND s.source_transaction_id=t.id
    AND s.source_type='bank_transaction'
);

INSERT INTO accounting.schema_migrations(version, description)
VALUES ('005','Economic events, source traceability and book-specific posting rules');

COMMIT;
