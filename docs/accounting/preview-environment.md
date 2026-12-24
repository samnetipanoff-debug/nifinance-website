# Accounting Preview Environment

The Accounting workspace must be tested against an isolated Neon branch. Do not point the Vercel Preview deployment at the Production Neon branch.

## Preview target

- Vercel project: `kolamba/nifinance-website`
- Neon project: `univers2` (`misty-salad-81652034`)
- Neon branch: `accounting-preview-20261224` (`br-falling-band-b5c6l5bz`)
- Database: `neondb`
- Schema migrations: `001–020` applied and verified.
- Source data: inherited read-only baseline from Production, including the existing Data Center transactions and KLEVO management workbook.
- No test journal entries, temporary entities or source aliases were added to this Preview branch.

## Required Vercel environment configuration

Set `DATABASE_URL` for the **Preview** environment only, using the Neon connection string for branch `br-falling-band-b5c6l5bz` and database `neondb`.

Do not change the Production or Development `DATABASE_URL` values. Do not add the preview connection string to source control, PR comments or documentation.

After setting the Preview variable, redeploy the PR preview and test the Accounting tab. Production migrations remain a separate, explicit rollout step after review.

## Rollout separation

1. PR Preview uses the isolated `accounting-preview-20261224` branch.
2. Review and test entity creation, chart application, Trial Balance, P&L, Balance Sheet, cash-flow prototype and workbook reconciliation.
3. Only after approval, merge the PR and schedule migrations 001–019 against Production.
4. Never reuse synthetic validation journals or test entities from `accounting-validation-20261224`.


## Preview seed

The isolated Preview branch contains a reviewable, non-production setup:
- Legal entity `KLEVO_ALEXANDRA`, using the exact Data Center organization name.
- Three empty statutory books for 2025: IFRS, US GAAP and РСБУ.
- Starter charts applied: 34 / 33 / 49 accounts.
- 2025 reporting period created in each book.
- Source organization alias and management-workbook link are both **draft** and await explicit approval in the Accounting tab.
- No real source transaction has been converted into an economic event or journal entry.
