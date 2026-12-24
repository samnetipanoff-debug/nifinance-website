# Accounting standards and statement design

Status: design note for Universe Accounting Engine. This document distinguishes authoritative standard sources from internal implementation choices. It is not a claim that Universe is already compliant with any standard.

## 1. IFRS

### Primary source and presentation
- The IFRS Foundation's issued standards are the authoritative source for IFRS requirements: https://www.ifrs.org/issued-standards/
- IAS 1 describes a complete set of financial statements, including statement of financial position, profit or loss and other comprehensive income, changes in equity, cash flows and notes: https://www.ifrs.org/issued-standards/list-of-standards/ias-1-presentation-of-financial-statements/
- IFRS 18 Presentation and Disclosure in Financial Statements replaces IAS 1 and is effective for annual reporting periods beginning on or after 1 January 2027, with earlier application permitted: https://www.ifrs.org/issued-standards/list-of-standards/ifrs-18-presentation-and-disclosure-in-financial-statements/
- IAS 8 governs selection and changes of accounting policies, accounting estimates and correction of errors: https://www.ifrs.org/issued-standards/list-of-standards/ias-8-basis-of-preparation-of-financial-statements/

### Universe implementation
- Version statement templates by effective period. For periods beginning before 1 January 2027, use the applicable IAS 1 requirements unless IFRS 18 is early-adopted. For periods beginning on/after 1 January 2027, use IFRS 18.
- IFRS does not prescribe a universal chart of accounts. Universe must maintain an entity/book-specific chart and map accounts to the presentation lines and disclosures required by the applicable standards.
- IFRS 18 introduces defined profit-or-loss subtotals and management-defined performance measure disclosures. Do not hard-code an IAS 1-only P&L layout for 2027 onward.
- The statement mapping layer is a presentation layer only; recognition and measurement rules must be implemented in book-specific accounting policies and posting rules.

## 2. US GAAP

### Primary source
- The FASB Accounting Standards Codification is the source of authoritative US GAAP for nongovernmental entities, subject to SEC-issued requirements for SEC registrants: https://fasb.org/Page/PageContent?PageId=%2Fstaticpages%2Fstandards.html
- FASB Accounting Standards Updates communicate amendments to the Codification; the ASU document itself is not the authoritative source of GAAP: https://www.fasb.org/standards/accounting-standard-updates

### Universe implementation
- Use a separate US_GAAP book with its own policy versions, chart of accounts, posting rules and reporting mappings.
- Do not treat the IFRS chart or RASBU chart as the US GAAP chart. Build an internal chart suitable for the reporting entity and map it to the applicable Codification topics and presentation/disclosure requirements.
- If the entity is an SEC registrant, add the applicable SEC reporting rules and XBRL taxonomy as a separate reporting layer.

## 3. Russian accounting standards (РСБУ)

### Source hierarchy and verification
- The Russian statutory chart of accounts for ordinary commercial organizations is associated with Ministry of Finance Order No. 94н dated 31 October 2000 and its Instructions for use.
- A current authoritative copy of the Order and all amendments was not available from the official Ministry of Finance / official publication source in this research pass. Secondary legal databases surfaced the text, but they are not used here as the authority for loading the chart.
- A 49-account starter subset has now been seeded from the 94н account structure, including selected 90/91 subaccounts. It is explicitly tagged as a starter subset, not a complete statutory working chart. The current official text and all amendments still require confirmation from an official MinFin / official publication source before statutory use; the accessible copies found in this pass were secondary legal databases. Scope exceptions (for example, credit and budget organizations) must be checked.
- RASBU reporting and recognition cannot be implemented from the chart of accounts alone. Applicable federal accounting standards (ФСБУ), accounting regulations (ПБУ where still applicable), Ministry reporting formats and effective dates must be versioned separately.

### Universe implementation
- Keep a distinct RASBU book and working chart. Import the verified statutory chart as a template, then let each entity extend it with subaccounts and analytics as permitted.
- Version accounting policies and account mappings by effective date. Never silently rewrite historical posted entries when a standard changes.
- Keep tax accounting separate from RASBU financial accounting.

## 4. Shared Universe architecture

The intended flow is:

`Data Center source records -> economic events -> book-specific draft journals -> approved posting -> Trial Balance / General Ledger -> mapped financial statements`

- A bank transaction is evidence of cash movement, not automatically revenue or expense.
- One economic event may have several source documents and may be posted independently to IFRS, US GAAP and RASBU books.
- A single bank movement may be allocated across several economic events; allocations must be explicit and reconciled to the source amount.
- Differences between standards are represented by book-specific posting rules and adjustment journals, not by overwriting source transactions.
- Management accounting is a separate book and can be used as a reconciliation/reference dataset. It is not a substitute for any statutory book.
- Consolidation, intercompany eliminations, foreign currency translation, deferred tax, leases, impairment, revenue recognition and other standards-specific topics require dedicated rules and disclosures; a balanced ledger alone does not establish compliance.

## 5. Current implementation boundary

Migrations 001–017 provide the ledger foundation, starter charts, standard-specific statement templates, approved template mappings, recursive formula evaluation, Trial Balance, General Ledger, P&L, Balance Sheet and a prototype cash-flow allocation function. They still do not include:
- a complete or entity-approved chart of accounts for any standard;
- complete recognition and measurement policies under IFRS, US GAAP or РСБУ;
- verified statutory RASBU chart and reporting forms from official sources;
- opening balance migration and reconciliation to source records;
- accruals, depreciation, provisions, inventory valuation, leases, impairment, deferred tax and other policy-driven adjustments;
- complete cash-flow statement classification and disclosure requirements;
- equity roll-forward, consolidation and intercompany eliminations;
- notes/disclosures or XBRL.

Until those are implemented and reconciled, reports must be labelled as draft / incomplete and must not claim compliance with IFRS, US GAAP or РСБУ.


## 6. Current seeded implementation (migration 012–017)

| Standard | Starter chart | P&L | Balance sheet | Cash flow | Changes in equity |
|---|---:|---|---|---|---|
| IFRS | 34 accounts | Active: IAS 1 through 2026; IFRS 18 from 2027 | Active, separately versioned for 2027 | Active prototype | Draft |
| US GAAP | 33 accounts | Active starter layout | Active starter layout | Active prototype | Draft |
| РСБУ | 49-account subset | Active starter layout | Active starter layout | Active prototype | Draft |

The IFRS and US GAAP charts are internal working charts, not prescribed charts. The RASBU chart is a starter subset, not a complete copy of Order 94н. Template mappings are system-generated from the chart template and are marked approved as internal presentation mappings; this does not approve the entity's accounting policy or prove standard compliance.

The P&L formula engine supports nested subtotal/formula lines and rejects circular references. The Balance Sheet supports current/non-current group rollups and a balance check. The cash-flow prototype derives cash changes from journal entries and allocates them to cash-flow classes on counterpart accounts. This is not yet a full standard-compliant cash-flow presentation: complex compound entries, non-cash transactions, FX effects, restricted cash, and standard-specific classification require further logic and review.

For IFRS, templates are date-versioned around IFRS 18's effective date. IFRS 18 applies to annual periods beginning on or after 1 January 2027, with earlier application permitted. See the IFRS Foundation's official standard page: https://www.ifrs.org/issued-standards/list-of-standards/ifrs-18-presentation-and-disclosure-in-financial-statements/.

For US GAAP, the FASB Codification remains the authoritative source for nongovernmental entities (subject to SEC requirements for registrants). The starter chart and layouts do not encode the Codification's recognition, measurement or disclosure topics. See https://fasb.org/standards.

For РСБУ, the seeded account subset references Order 94н, but the currently accessible text was from secondary databases rather than the official publication source. Do not use the template as a statutory chart until the authoritative current text and applicable amendments are verified. See the accessible secondary copy only for research: https://www.consultant.ru/document/cons_doc_LAW_29165/.


## 7. Management workbook reconciliation findings

The workbook `PL pday KLEVO Sochi (4).xlsx` is stored in the existing Core workbook table and remains a separate management-accounting source. The new reconciliation views link it to a Data Center organization only after an explicit entity alias is approved.

Observed on the isolated validation branch:
- P&L monthly revenue totals RUB 437,788,358.44 and reconcile to the workbook's annual revenue RUB 437,788,358.40 within RUB 0.04.
- Cash-flow revenue data is present only for January–July (RUB 259,534,788.06). August–December cash-flow values are missing even though the P&L sheet contains revenue for those months.
- January–July workbook bank plus in-transit receipts total RUB 214,843,629.56. Bank statement card settlements and customer payments total RUB 216,090,856.31 for the same period; difference RUB 1,247,226.75 (about 0.58%).
- Bank receipt matching uses operation type, not the imported category label. Cash collection is excluded from sales receipts and shown separately to avoid double-counting internal movement of cash.
- Balance sheet at 31 December 2025 is out of balance by RUB 1,762,121.19.

These diagnostics are not statutory accounting results and no source transactions were posted. The exact source organization alias and workbook link are test-only on the isolated Neon branch.


The US GAAP standard-version registry includes an internal 2025 period marker (`US-GAAP-2025`) and a 2026 marker (`US-GAAP-2026`). These markers select effective-date configurations only; neither is a substitute for the FASB Codification or a complete snapshot of its requirements.
