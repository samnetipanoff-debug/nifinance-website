-- Universe Accounting Engine — migration 001
-- Additive only. Does not modify or backfill existing operational/reporting data.
-- Apply first to a Neon branch; production rollout requires a reviewed release.

BEGIN;

CREATE SCHEMA IF NOT EXISTS accounting;

CREATE SCHEMA IF NOT EXISTS reporting;

CREATE TABLE IF NOT EXISTS accounting.schema_migrations (version text PRIMARY KEY, description text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now());

ALTER TABLE public.dc_transactions ADD CONSTRAINT dc_transactions_workspace_id_id_key UNIQUE (workspace_id,id);

ALTER TABLE public.dc_counterparties ADD CONSTRAINT dc_counterparties_workspace_id_id_key UNIQUE (workspace_id,id);

CREATE TABLE accounting.accounting_standards (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), standard_code text NOT NULL UNIQUE, standard_name text NOT NULL, issuer text NOT NULL, status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','deprecated')));

INSERT INTO accounting.accounting_standards (standard_code,standard_name,issuer) VALUES ('IFRS','International Financial Reporting Standards','IASB'),('US_GAAP','United States Generally Accepted Accounting Principles','FASB'),('LOCAL_GAAP','Local Generally Accepted Accounting Principles','Local standard setter'),('MANAGEMENT','Management accounting basis','Entity-defined') ON CONFLICT (standard_code) DO NOTHING;

CREATE TABLE accounting.standard_versions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), standard_id uuid NOT NULL REFERENCES accounting.accounting_standards(id) ON DELETE RESTRICT, version_label text NOT NULL, effective_from date, effective_to date, source_url text, notes text, created_at timestamptz NOT NULL DEFAULT now(), CHECK (effective_to IS NULL OR effective_from IS NULL OR effective_to >= effective_from), UNIQUE (standard_id, version_label), UNIQUE (standard_id,id));

CREATE TABLE accounting.currencies (currency_code char(3) PRIMARY KEY, currency_name text NOT NULL, minor_units smallint NOT NULL DEFAULT 2 CHECK (minor_units BETWEEN 0 AND 4), is_active boolean NOT NULL DEFAULT true);

INSERT INTO accounting.currencies (currency_code,currency_name,minor_units) VALUES ('EUR','Euro',2),('USD','US Dollar',2),('RSD','Serbian Dinar',2),('RUB','Russian Ruble',2),('GBP','Pound Sterling',2),('CHF','Swiss Franc',2) ON CONFLICT (currency_code) DO NOTHING;

CREATE TABLE accounting.entities (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), workspace_id uuid NOT NULL REFERENCES public.dc_workspaces(workspace_id) ON DELETE CASCADE, entity_key text NOT NULL, legal_name text NOT NULL, display_name text, country_code char(2), functional_currency char(3) NOT NULL REFERENCES accounting.currencies(currency_code), status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive','archived')), source_metadata jsonb NOT NULL DEFAULT '{}'::jsonb, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), UNIQUE (workspace_id, entity_key), UNIQUE (workspace_id, id));

CREATE TABLE accounting.books (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), workspace_id uuid NOT NULL, entity_id uuid NOT NULL, standard_id uuid NOT NULL REFERENCES accounting.accounting_standards(id) ON DELETE RESTRICT, standard_version_id uuid, book_code text NOT NULL, book_name text NOT NULL, book_type text NOT NULL DEFAULT 'statutory' CHECK (book_type IN ('statutory','reporting','management')), presentation_currency char(3) REFERENCES accounting.currencies(currency_code), status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive','archived')), created_at timestamptz NOT NULL DEFAULT now(), UNIQUE (workspace_id, entity_id, book_code), UNIQUE (workspace_id, entity_id, id), UNIQUE (workspace_id, id), FOREIGN KEY (workspace_id, entity_id) REFERENCES accounting.entities(workspace_id, id) ON DELETE CASCADE, FOREIGN KEY (standard_id,standard_version_id) REFERENCES accounting.standard_versions(standard_id,id) ON DELETE RESTRICT);

CREATE TABLE accounting.periods (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), workspace_id uuid NOT NULL, book_id uuid NOT NULL, period_code text NOT NULL, period_type text NOT NULL DEFAULT 'month' CHECK (period_type IN ('month','quarter','year','custom')), date_from date NOT NULL, date_to date NOT NULL, status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','soft_closed','closed')), closed_at timestamptz, closed_by text, created_at timestamptz NOT NULL DEFAULT now(), CHECK (date_to >= date_from), UNIQUE (workspace_id, book_id, period_code), UNIQUE (workspace_id, book_id, id), FOREIGN KEY (workspace_id, book_id) REFERENCES accounting.books(workspace_id, id) ON DELETE CASCADE);

CREATE TABLE accounting.accounts (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), workspace_id uuid NOT NULL, book_id uuid NOT NULL, parent_account_id uuid, account_code text NOT NULL, account_name text NOT NULL, account_type text NOT NULL CHECK (account_type IN ('asset','liability','equity','revenue','expense','contra_asset','contra_liability','contra_equity','other_income','other_expense')), normal_balance text NOT NULL CHECK (normal_balance IN ('debit','credit')), is_postable boolean NOT NULL DEFAULT true, is_active boolean NOT NULL DEFAULT true, requires_counterparty boolean NOT NULL DEFAULT false, requires_currency boolean NOT NULL DEFAULT false, cash_flow_class text CHECK (cash_flow_class IN ('operating','investing','financing','non_cash','unclassified')), reporting_tags jsonb NOT NULL DEFAULT '{}'::jsonb, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), UNIQUE (workspace_id, book_id, account_code), UNIQUE (workspace_id, book_id, id), FOREIGN KEY (workspace_id, book_id) REFERENCES accounting.books(workspace_id, id) ON DELETE CASCADE, FOREIGN KEY (workspace_id, book_id, parent_account_id) REFERENCES accounting.accounts(workspace_id, book_id, id) ON DELETE RESTRICT);

CREATE TABLE accounting.exchange_rates (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), workspace_id uuid NOT NULL REFERENCES public.dc_workspaces(workspace_id) ON DELETE CASCADE, currency_from char(3) NOT NULL REFERENCES accounting.currencies(currency_code), currency_to char(3) NOT NULL REFERENCES accounting.currencies(currency_code), rate_date date NOT NULL, rate_type text NOT NULL CHECK (rate_type IN ('spot','closing','average','historical','custom')), rate numeric(24,12) NOT NULL CHECK (rate > 0), source text, created_at timestamptz NOT NULL DEFAULT now(), CHECK (currency_from <> currency_to), UNIQUE (workspace_id,currency_from,currency_to,rate_date,rate_type));

CREATE TABLE accounting.journal_entries (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), workspace_id uuid NOT NULL, entity_id uuid NOT NULL, book_id uuid NOT NULL, period_id uuid NOT NULL, entry_number text NOT NULL, entry_date date NOT NULL, document_date date, description text NOT NULL, entry_type text NOT NULL DEFAULT 'standard' CHECK (entry_type IN ('standard','adjustment','accrual','revaluation','closing','opening','reversal','consolidation')), status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','validated','posted','reversed')), idempotency_key text NOT NULL, source_system text, created_by text, posted_by text, created_at timestamptz NOT NULL DEFAULT now(), posted_at timestamptz, reversal_of_entry_id uuid, metadata jsonb NOT NULL DEFAULT '{}'::jsonb, UNIQUE (workspace_id, book_id, entry_number), UNIQUE (workspace_id, book_id, idempotency_key), UNIQUE (workspace_id, book_id, id), FOREIGN KEY (workspace_id, entity_id, book_id) REFERENCES accounting.books(workspace_id, entity_id, id) ON DELETE RESTRICT, FOREIGN KEY (workspace_id, book_id, period_id) REFERENCES accounting.periods(workspace_id, book_id, id) ON DELETE RESTRICT, FOREIGN KEY (workspace_id, book_id, reversal_of_entry_id) REFERENCES accounting.journal_entries(workspace_id, book_id, id) ON DELETE RESTRICT);

CREATE TABLE accounting.journal_lines (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), workspace_id uuid NOT NULL, book_id uuid NOT NULL, journal_entry_id uuid NOT NULL, line_number integer NOT NULL CHECK (line_number > 0), account_id uuid NOT NULL, debit_amount numeric(24,6) NOT NULL DEFAULT 0 CHECK (debit_amount >= 0), credit_amount numeric(24,6) NOT NULL DEFAULT 0 CHECK (credit_amount >= 0), transaction_currency char(3) REFERENCES accounting.currencies(currency_code), transaction_amount numeric(24,6), exchange_rate numeric(24,12), counterparty_id uuid, description text, metadata jsonb NOT NULL DEFAULT '{}'::jsonb, CHECK ((debit_amount > 0 AND credit_amount = 0) OR (credit_amount > 0 AND debit_amount = 0)), CHECK (transaction_amount IS NULL OR transaction_amount >= 0), CHECK (exchange_rate IS NULL OR exchange_rate > 0), CHECK ((transaction_amount IS NULL AND transaction_currency IS NULL) OR (transaction_amount IS NOT NULL AND transaction_currency IS NOT NULL)), UNIQUE (journal_entry_id,line_number), FOREIGN KEY (workspace_id,book_id,journal_entry_id) REFERENCES accounting.journal_entries(workspace_id,book_id,id) ON DELETE RESTRICT, FOREIGN KEY (workspace_id,book_id,account_id) REFERENCES accounting.accounts(workspace_id,book_id,id) ON DELETE RESTRICT, FOREIGN KEY (workspace_id,counterparty_id) REFERENCES public.dc_counterparties(workspace_id,id) ON DELETE RESTRICT);

CREATE TABLE accounting.entry_sources (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), workspace_id uuid NOT NULL, book_id uuid NOT NULL, journal_entry_id uuid NOT NULL, source_type text NOT NULL, source_key text NOT NULL, source_transaction_id uuid, source_hash text, metadata jsonb NOT NULL DEFAULT '{}'::jsonb, created_at timestamptz NOT NULL DEFAULT now(), FOREIGN KEY (workspace_id,book_id,journal_entry_id) REFERENCES accounting.journal_entries(workspace_id,book_id,id) ON DELETE RESTRICT, FOREIGN KEY (workspace_id,source_transaction_id) REFERENCES public.dc_transactions(workspace_id,id) ON DELETE RESTRICT, UNIQUE (workspace_id,book_id,journal_entry_id,source_type,source_key));

CREATE TABLE accounting.audit_events (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), workspace_id uuid NOT NULL REFERENCES public.dc_workspaces(workspace_id) ON DELETE CASCADE, entity_type text NOT NULL, entity_id uuid, action text NOT NULL, actor_id text, before_data jsonb, after_data jsonb, created_at timestamptz NOT NULL DEFAULT now());

CREATE INDEX entities_workspace_status_idx ON accounting.entities(workspace_id,status);

CREATE INDEX books_entity_standard_idx ON accounting.books(workspace_id,entity_id,standard_id);

CREATE INDEX periods_book_dates_idx ON accounting.periods(workspace_id,book_id,date_from,date_to);

CREATE INDEX accounts_book_type_idx ON accounting.accounts(workspace_id,book_id,account_type);

CREATE INDEX journal_entries_book_period_date_idx ON accounting.journal_entries(workspace_id,book_id,period_id,entry_date);

CREATE INDEX journal_entries_status_idx ON accounting.journal_entries(workspace_id,book_id,status);

CREATE INDEX journal_lines_account_entry_idx ON accounting.journal_lines(workspace_id,book_id,account_id,journal_entry_id);

CREATE INDEX entry_sources_source_idx ON accounting.entry_sources(workspace_id,source_type,source_key);

CREATE INDEX exchange_rates_lookup_idx ON accounting.exchange_rates(workspace_id,currency_from,currency_to,rate_date DESC);

INSERT INTO accounting.schema_migrations(version,description) VALUES ('001','Accounting foundation: standards, entities, books, periods, accounts, journal, sources and audit');

COMMIT;
