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
- Therefore the 94н chart is identified as the source to verify, but no RASBU chart rows are seeded into the database yet. Before import, obtain and verify the official text and applicable amendments, including scope exceptions (for example, credit and budget organizations).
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

Migrations 001–007 create the ledger foundation, posting controls, economic-event layer and SQL report functions. They do not yet include:
- verified and populated charts of accounts for IFRS, US GAAP or RASBU;
- approved statement templates or account mappings;
- complete recognition/measurement rules under any standard;
- opening balances, accruals, depreciation, provisions, inventory valuation or deferred tax;
- consolidation and intercompany eliminations;
- notes/disclosures or XBRL.

Until those are implemented and reconciled, reports must be labelled as draft / incomplete and must not claim compliance with IFRS, US GAAP or РСБУ.
