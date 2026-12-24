# Universe Accounting Engine — architecture and rollout notes

Status: Phase 1 audit complete; migration 001 tested on isolated Neon branches. Production has not been changed.

## 1. Repository and runtime

- Repository: `samnetipanoff-debug/nifinance-website`
- Default branch: `main`
- Stack: React 18 + Vite 6; serverless API routes on Vercel; PostgreSQL through `@neondatabase/serverless`.
- Existing finance APIs: `api/core-reports.js`, `api/core-summary.js`, `api/data-center.js`.
- Existing SQL report builder: `api/_lib/core-report-sql.js`.
- Existing Core UI: `src/UniverseCore.jsx`, `src/FinancialReports.jsx`.
- Current Core header explicitly describes the product as management accounting with no double-entry bookkeeping.
- Current report generation reads bank-statement transactions and calculates a provisional cash-basis P&L / direct cash flow in PostgreSQL. It is not accrual accounting and not a statutory IFRS / US GAAP ledger.
- Existing API authentication validates workspace ID and token. The current public tables do not have RLS enabled; no policies were found. Keep all accounting access server-side until a deliberate RLS/authentication design is approved.

## 2. Neon production baseline (read-only audit)

- Project: `misty-salad-81652034`
- Production branch: `br-calm-glade-b5ogrff1`
- Database: `neondb`
- PostgreSQL: 18
- Existing public tables/views: 32.
- Workspaces: 27.
- Normalized bank transactions: 13,122.
- Imports: 2.
- Categories: 18.
- Counterparties: 954.
- Classification rules: 0.
- Approved account mappings: 0.
- Saved report runs: 19.
- Management workbooks: 1.
- Source registry records: 2.
- Largest table: `public.dc_transactions`, about 82 MB including indexes.
- Existing normalized transaction data spans two active workspaces: 11,886 and 1,236 records.
- Existing data has multiple organization names within a workspace. In the larger workspace the names include ООО «АЛЕКСАНДРА», ИП Москалёва А. А., and 36 records without organization.
- Transaction dates are stored as text and currently include localized values such as DD.MM.YYYY. Do not cast the entire column blindly; normalization must validate and preserve source values.
- Existing transaction currency values include RUB, RSD, placeholder em dash and NULL. Never infer currency solely from workspace or location.
- Neon production branch reports approximately 4.16 GB network transfer consumed in the observed billing period. Avoid full-ledger reads and large repeated queries.

## 3. Existing objects that must remain compatible

Data Center:
- `public.dc_workspaces`
- `public.dc_transactions`
- `public.dc_imports`
- `public.dc_categories`
- `public.dc_counterparties`
- `public.dc_classification_rules`
- `public.dc_transaction_matches`
- `public.dc_audit_log`

Core:
- `public.core_account_mappings`
- `public.core_dashboard_aggregates`
- `public.core_management_workbooks`
- `public.core_report_runs`
- `public.core_source_registry`

The first accounting migration is additive. It does not update, delete, rename, backfill or reinterpret any existing operational or report data. Existing Core reports remain the current production path until a separately tested cutover.

## 4. Target model

One workspace can contain multiple legal entities. Each legal entity has:
- one functional currency;
- one or more accounting books;
- one or more books based on IFRS, US GAAP, local GAAP or management policies.

Each book owns its own fiscal periods, chart of accounts and journal. Source transactions remain in Data Center and are linked to journal entries; they are not duplicated into the accounting ledger.

Target flow:

`Data Center source -> source link -> journal entry / journal lines -> trial balance -> financial statements`

The first release creates the foundation only. It does not yet:
- create legal entities from organization names;
- generate chart-of-account rows;
- create posting rules;
- post transactions;
- calculate Trial Balance or statements;
- enable IFRS / US GAAP reporting;
- consolidate entities;
- switch Core Reports.

## 5. Migration 001

File: `db/migrations/001_accounting_foundation.sql`

Creates:
- `accounting.accounting_standards`
- `accounting.standard_versions`
- `accounting.currencies`
- `accounting.entities`
- `accounting.books`
- `accounting.periods`
- `accounting.accounts`
- `accounting.exchange_rates`
- `accounting.journal_entries`
- `accounting.journal_lines`
- `accounting.entry_sources`
- `accounting.audit_events`
- `accounting.schema_migrations`

Also creates the `reporting` schema for later reporting objects.

It seeds framework identifiers only (IFRS, US_GAAP, LOCAL_GAAP, MANAGEMENT) and commonly used currencies (EUR, USD, RSD, RUB, GBP, CHF). These are identifiers, not a claim that the standards or a complete chart of accounts have been implemented.

Two additive unique constraints are added to existing Data Center tables:
- `public.dc_transactions(workspace_id,id)`
- `public.dc_counterparties(workspace_id,id)`

They enable composite foreign keys so accounting source/counterparty links cannot cross workspace boundaries.

## 6. Posting invariants to implement next

A posted journal entry must satisfy all of the following inside one database transaction:
1. Workspace, entity, book and period match.
2. Entry date is inside the selected period.
3. Period is open.
4. Every account belongs to the same book and is active/postable.
5. Every required counterparty, currency and dimension is present and belongs to the workspace.
6. At least two lines exist.
7. Every line has exactly one positive side (debit or credit).
8. Sum of debit equals sum of credit in the entity's functional currency, at ledger precision.
9. Idempotency key has not already been used in the book.
10. A source transaction is not posted twice for the same posting event.
11. Posted entries are immutable; correction is by reversal and replacement.
12. The posting event and audit record commit atomically.

Do not allow the browser to write directly to posted journal tables. Posting must be an authenticated server-side operation calling a database function.

## 7. Next implementation phases

### Phase 2 — ledger integrity
- Implement posting validation and `accounting.post_journal_entry`.
- Add immutable-posted-entry guards and controlled reversal.
- Add period overlap protection and period close/reopen audit.
- Add dimension tables and book-specific policy versions.
- Add source-event idempotency and transaction-to-journal traceability.

### Phase 3 — entity and book setup
- Build a reviewed entity registry from organization values; do not auto-create legal entities from unreviewed text.
- Confirm functional currencies per entity from source evidence.
- Create a book for each selected standard.
- Import book-specific chart-of-account templates with versioned mappings.

### Phase 4 — Data Center integration
- Convert approved bank transaction classifications into draft journals only.
- Require review for ambiguous transactions.
- Keep existing classification and Core management reports operational.
- Never treat a bank movement as revenue automatically: customer receipts can settle receivables; loan principal and internal transfers are not P&L.

### Phase 5 — reporting and controlled cutover
- Build Trial Balance and General Ledger first.
- Reconcile totals to journal lines and source bank records.
- Build P&L, Balance Sheet, Cash Flow and changes in equity from the ledger.
- Add statement mappings and versioned reporting templates.
- Run old and new reports in parallel before switching any Core screen.

## 8. Rollout safety

- Work in feature branch `feature/accounting-core-foundation-v1`.
- Apply migrations to a Neon child branch first.
- Keep production schema and existing report endpoints unchanged during foundation work.
- Do not create large materialized ledgers or fetch all transactions into the browser.
- Measure query plans and network transfer before adding recurring aggregation jobs.
- Production rollout requires a separate reviewed migration and explicit cutover step.
