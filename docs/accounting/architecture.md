# Universe Accounting Engine — architecture and rollout notes

Status: Accounting engine migrations 001–020, chart-template application, statement formula engine and cash-flow prototype tested on an isolated Neon child branch. Production has not been changed.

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

The current release adds versioned starter charts and standard-specific statement templates. It can create entities/books/periods, apply a starter chart, generate approved presentation mappings, and calculate Trial Balance, General Ledger, P&L, Balance Sheet and a cash-flow allocation prototype from posted journal entries. It still does not automatically recognize source transactions, create accounting policies or assert compliance with any standard. Consolidation and Core Reports cutover remain out of scope.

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


## 9. Implementation status — 24 December 2026

The accounting foundation is implemented in migrations 001–007 on the feature branch and validated on the isolated Neon child branch `accounting-validation-20261224` (branch ID `br-withered-voice-b5lcqzaq`). Production branch `br-calm-glade-b5ogrff1` has not been migrated or modified.

Implemented database layers:
- 001: standards, currencies, legal entities, books, periods, accounts, exchange rates, journal entries/lines, source links and audit.
- 002: double-entry posting validation, immutable posted entries, controlled reversal, non-overlapping periods, dimensions and versioned accounting policies.
- 003: explicit `RASBU` standard identifier and corrected reversal period selection.
- 004: SQL Trial Balance, General Ledger, standard-specific statement templates/lines, approved account mappings and mapping-gap view.
- 005: economic events, source-document links, book-specific posting rules and an unlinked Data Center source view.
- 006: one bank movement may be allocated across multiple economic events; an event may have multiple journal entries in one book.
- 007: safe parsing of source dates without changing source text.
- 008–009: statement mapping validation and recursive subtotal rollups.
- 010–011: explicit legal-entity source aliases and overlap guards; source records cannot be assigned to two entities by ambiguous aliases.

The authenticated server endpoint `api/accounting.js` now exposes legal-entity/book/period/account setup, source alias review, paginated unlinked-source review, event creation/approval, draft journal creation, posting, reversal, Trial Balance, General Ledger, statement output and mapping-gap actions. It remains isolated on the feature branch pending CI and review.

### Source-data findings from the validation clone

For workspace `bc0a5f3b-617b-4e7e-a0d9-ff921c89b9cf`:
- 11,886 Data Center transactions remain untouched and unlinked to economic events.
- Safe date parsing recognizes all 11,886 dates, spanning 2022-01-13 through 2026-10-20. The source values are preserved as received; the view exposes a parsed date separately.
- 36 transactions have no currency and no organization value. These must remain unresolved until source evidence is available; do not infer either value. The remaining 11,850 rows have RUB as source currency and two explicit organization values: ООО «АЛЕКСАНДРА» (11,592 rows) and ИП Москалёва А. А. (258 rows). The aliases were exercised with temporary test entities and removed after the test; no actual entity was auto-created.
- No economic events or journal entries from operational transactions have been generated from source data. No production entity aliases, statement templates or approved statement mappings have been created.
- The only journal entries on the validation clone are synthetic smoke-test records used to test posting and reversal. They are not production records and must not be migrated.

### Smoke tests completed

- Balanced two-line entry posts successfully.
- Repeated posting is idempotent.
- Posted journal lines reject modification.
- Reversal creates equal and opposite lines and marks the original entry reversed.
- Repeated reversal returns the existing reversal.
- Overlapping periods are rejected.
- Trial Balance shows equal debit and credit movements and zero closing balance after reversal.
- General Ledger returns chronological entries and running balance.
- Statement subtotal rollup test returns the expected amount from a mapped revenue account.
- Temporary entity aliases map all 11,850 named-organization rows to the two correct test entities; the 36 rows without organization remain unmatched. Test entities, aliases and temporary event links were removed after the test.
- All migration versions 001–011 are present on the validation clone.

### Remaining work before usable IFRS / US GAAP / РСБУ statements

1. Complete CI for the API endpoint and migration set.
2. Build reviewed legal-entity registry from source organization values; the 36 records without organization remain in Review.
3. Define book-specific chart-of-account templates and effective-dated mappings for IFRS, US GAAP and РСБУ. Do not claim compliance merely because a standard code exists.
4. Import source transactions into economic events using a review-first classification pipeline. Bank movements are evidence of settlement, not automatic revenue/expense recognition.
5. Import management workbook facts as a separate management/reference dataset and build reconciliation bridges; do not merge its totals into statutory journals.
6. Approve event posting rules and generate draft journals per book.
7. Reconcile Trial Balance, General Ledger, P&L, Balance Sheet, Cash Flow and equity; add standards-specific adjustments and consolidation.
8. Run old and new reports in parallel before any production cutover.

The production Core Reports, Data Center import flow and existing reporting endpoints remain unchanged until a separate, reviewed release.


## 7. Starter charts and statement templates (migrations 012–017)

- IFRS starter chart: 34 accounts. Internal chart only; IFRS does not prescribe a universal chart of accounts.
- US GAAP starter chart: 33 accounts. Internal chart only; not an FASB-prescribed chart.
- RASBU starter chart: 49 accounts including selected 90/91 subaccounts. This is a starter subset based on the 94н account structure, not a complete approved working chart. The official text and current amendments must be verified before statutory deployment.
- Applying a chart is non-destructive: the function refuses to overwrite a book that already contains accounts. It creates approved account-to-statement mappings only for mapped lines.
- IFRS templates are date-versioned: IAS 1 presentation through 2026 and IFRS 18 presentation from 2027. IFRS 18 is effective for annual periods beginning on/after 1 January 2027; earlier application is permitted.
- P&L and Balance Sheet templates are active for all three standards. Cash-flow templates use a separate function and are active as a prototype. Changes-in-equity templates remain draft.
- Formula lines are evaluated recursively from statement line references; circular formulas are rejected.
- reporting.cash_flow_statement identifies cash accounts through the chart template tag, calculates opening/closing cash and period change, and allocates net cash movements to operating/investing/financing counterpart-account classes. Any residual is shown as unclassified. This is an initial allocation engine, not a complete IAS 7 / ASC 230 / РСБУ cash-flow statement implementation.

## 8. Application surface

The new Accounting tab is separate from the existing management reports. It uses api/accounting.js to:
- create legal entities and standard-specific books;
- assign the standard version based on the book effective date;
- create accounting periods;
- apply a versioned starter chart;
- list statement templates;
- generate SQL Trial Balance, P&L, Balance Sheet and cash-flow prototype reports.

Opening the Accounting tab does not load the full Data Center transaction ledger. Existing Overview, Review, Reports, Counterparties, Categories, Treasury, Rules and Data Controls paths are preserved.

## 9. Validation

All migrations through 020 are applied on isolated Neon branch accounting-validation-20261224 only.
- Applied IFRS, US GAAP and RASBU starter charts to temporary test books.
- Confirmed chart sizes: IFRS 34, US GAAP 33, RASBU 49 accounts.
- Confirmed approved mappings were generated and standard/template mismatch protection remains active.
- Posted balanced synthetic entries in all three books: debit/credit totals balance.
- P&L assertions passed in all three books: revenue 100, cost of sales 30, operating expense 20, gross profit 70, net profit 50.
- Balance Sheet total assets formula returned 50 in all three test books.
- Cash-flow prototype returned operating cash flow 50 and reconciliation difference 0 in all three test books.
- These test entries and temporary entities are synthetic and must not be copied into production.
- Production Neon branch and current Core reports have not been modified.


## 10. Management workbook / bank reconciliation (migrations 018–019)

The management workbook is already persisted in `public.core_management_workbooks` as `klevo-management-2025`, file `PL pday KLEVO Sochi (4).xlsx`. The workbook has P&L, cash-flow and balance sheets. The reconciliation layer does not convert management figures into statutory journal entries.

A workbook must be explicitly linked to a legal entity and an approved Data Center source-organization alias. The exact alias ID is stored on the link; ambiguous organization assignment is not allowed. Views:
- `accounting.v_management_bank_reconciliation`: monthly P&L revenue, cash-flow revenue, workbook bank + in-transit receipts, bank sales receipts, variances and data-coverage status.
- `accounting.v_management_balance_reconciliation`: latest balance date, total assets, liabilities/equity and balance difference.

For the current KLEVO 2025 workbook and the test-only ООО «АЛЕКСАНДРА» alias, observed diagnostics:
- P&L monthly revenue sum: RUB 437,788,358.44; workbook annual total: RUB 437,788,358.40; difference RUB 0.04.
- Cash-flow sheet contains revenue data for January–July only: RUB 259,534,788.06. August–December have P&L revenue but no cash-flow revenue values.
- Bank sales receipts identified by operation type (card settlements and customer payments; cash collection excluded): RUB 361,138,573.71 for 2025. January–July bank receipts total RUB 216,090,856.31 versus workbook bank + in-transit RUB 214,843,629.56 (difference RUB 1,247,226.75, about 0.58%).
- Two of seven comparable months are within 0.5%; five exceed that threshold and require transaction-level review.
- Balance sheet at 2025-12-31: assets RUB 9,831,575.42; liabilities and equity RUB 11,593,696.61; difference RUB -1,762,121.19.

The source category field was not used to identify revenue because imported card receipts appear under inconsistent categories. The reconciliation uses the bank operation type. Cash collection is reported separately because it is an internal cash-to-bank movement and must not be double-counted as revenue.

These figures are diagnostic only. The test alias and workbook link are temporary records on the isolated Neon validation branch; no production entity, alias, journal entry or source transaction was changed.


## 11. US GAAP 2025 historical period marker (migration 020)

The US GAAP starter chart and version marker are available for 2025 as well as 2026. The 2025 marker is an internal effective-date record only; it is not a snapshot of the FASB Codification. This permits historical 2025 books to be created without assigning a 2026 version to a 2025 reporting period.
