import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPeriodReports, normalizeReportDate } from '../src/financial-reports.js';

test('normalizes common bank statement date formats', () => {
  assert.equal(normalizeReportDate('2026-02-03'), '2026-02-03');
  assert.equal(normalizeReportDate('03.02.2026'), '2026-02-03');
  assert.equal(normalizeReportDate('3/2/26'), '2026-02-03');
});

test('builds period cash flow and cash-basis management P&L without mixing financing or transfers', () => {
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
  assert.deepEqual(report.cashFlowTotals.find(x => x.currency === 'RUB'), { currency: 'RUB', inflows: 1300, outflows: 700, net: 600, count: 4 });
  assert.equal(report.pnlTotals.find(x => x.currency === 'RUB').result, 800);
  assert.equal(report.pnlIncludedCount, 3);
  assert.equal(report.excludedNonOperatingCount, 2);
  assert.equal(report.cashFlowTotals.some(x => x.currency === 'EUR'), true);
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
