import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPeriodReports, normalizeReportDate } from '../src/financial-reports.js';
import { mapManagementAccount } from '../src/management-chart-of-accounts.js';

test('normalizes common bank statement date formats', () => {
  assert.equal(normalizeReportDate('2026-02-03'), '2026-02-03');
  assert.equal(normalizeReportDate('03.02.2026'), '2026-02-03');
  assert.equal(normalizeReportDate('3/2/26'), '2026-02-03');
});

test('builds management P&L and direct cash flow without mixing currencies or counting transfers as consolidated cash flow', () => {
  const rows = [
    { date: '2026-01-03', amount: 1000, currency: 'RUB', sourceType: 'bank_statement', category: 'Sales income' },
    { date: '2026-01-04', amount: -200, currency: 'RUB', sourceType: 'bank_statement', category: 'Rent & utilities' },
    { date: '2026-01-05', amount: -500, currency: 'RUB', sourceType: 'bank_statement', category: 'Internal transfer' },
    { date: '2026-01-06', amount: 300, currency: 'RUB', sourceType: 'bank_statement', category: 'Loan proceeds' },
    { date: '2026-02-02', amount: 900, currency: 'RUB', sourceType: 'bank_statement', category: 'Sales income' },
    { date: '2026-01-03', amount: 50, currency: 'EUR', sourceType: 'bank_statement', category: 'Sales income' }
  ];
  const report = buildPeriodReports(rows, { from: '2026-01-01', to: '2026-01-31' });
  assert.equal(report.periodCount, 5);
  const rubCf = report.cashFlowTotals.find(x => x.currency === 'RUB');
  assert.equal(rubCf.inflows, 1300);
  assert.equal(rubCf.outflows, 700);
  assert.equal(rubCf.net, 1100);
  assert.equal(rubCf.grossNet, 600);
  assert.equal(rubCf.count, 4);
  assert.equal(report.pnlTotals.find(x => x.currency === 'RUB').result, 800);
  assert.equal(report.pnlIncludedCount, 3);
  assert.equal(report.excludedNonOperatingCount, 2);
  assert.equal(report.cashFlowTotals.some(x => x.currency === 'EUR'), true);
});

test('ambiguous bank transactions remain in P&L and cash flow under provisional account 9900', () => {
  const report = buildPeriodReports([
    { date: '2026-03-01', amount: 750, currency: 'RUB', sourceType: 'bank_statement', category: 'Unclassified income (provisional)' },
    { date: '2026-03-02', amount: -125, currency: 'RUB', sourceType: 'bank_statement', category: 'Unclassified expense (provisional)' }
  ]);
  assert.equal(report.fallbackCount, 2);
  assert.equal(report.pnlIncludedCount, 2);
  assert.equal(report.pnlRows.some(row => row.code === '9900'), true);
  assert.equal(report.cashFlowTotals[0].operating, 625);
});

test('reports actual source balances only and never fabricates a balance from net movement', () => {
  const noBalances = buildPeriodReports([
    { date: '2026-01-01', amount: 500, currency: 'RUB', sourceType: 'bank_statement', category: 'Sales income' },
    { date: '2026-01-02', amount: -100, currency: 'RUB', sourceType: 'bank_statement', category: 'Rent' }
  ], { to: '2026-01-31' });
  assert.equal(noBalances.balanceAvailable, false);
  assert.deepEqual(noBalances.balanceByCurrency, []);
  const withBalance = buildPeriodReports([
    { date: '2026-01-01', amount: 500, currency: 'RUB', sourceType: 'bank_statement', bankAccount: '40702810', accountBalance: 1500 },
    { date: '2026-01-02', amount: -100, currency: 'RUB', sourceType: 'bank_statement', bankAccount: '40702810', accountBalance: 1400 }
  ], { to: '2026-01-31' });
  assert.equal(withBalance.balanceAvailable, true);
  assert.equal(withBalance.balanceByCurrency[0].amount, 1400);
});

test('preserves undated and zero-amount rows as explicit data-quality exceptions', () => {
  const report = buildPeriodReports([
    { date: '', amount: 250, currency: 'RUB', sourceType: 'bank_statement', category: 'Unclassified income (provisional)' },
    { date: '2026-04-02', amount: 0, currency: 'RUB', sourceType: 'bank_statement', category: 'Unclassified expense (provisional)' }
  ]);
  assert.equal(report.noDateCount, 1);
  assert.equal(report.undatedTotals[0].net, 250);
  assert.equal(report.zeroAmountCount, 1);
  assert.equal(report.periodCount, 1);
});

test('management account mapping does not infer financing from counterparty names', () => {
  assert.equal(mapManagementAccount({ amount: -100, counterparty: 'Loan Services Ltd', category: 'Contractors & external services' }).type, 'expense');
  assert.equal(mapManagementAccount({ amount: -100, category: 'Loan repayments' }).type, 'financing');
  assert.equal(mapManagementAccount({ amount: -100, category: 'Customer refunds' }).type, 'income_adjustment');
});
