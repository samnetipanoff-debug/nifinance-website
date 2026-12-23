import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSqlPeriodReports } from '../api/_lib/core-report-sql.js';

test('report builder delegates ledger aggregation to PostgreSQL and returns compact report data', async () => {
  let queryText = '';
  let queryValues = [];
  const sql = async (strings, ...values) => {
    queryText = strings.join('$PARAM');
    queryValues = values;
    return [{
      meta: { from: '2025-01-01', to: '2025-12-31', periodCount: 2, currencies: ['RUB'], fallbackCount: 1, unclassifiedCount: 1, pnlIncludedCount: 1, excludedNonOperatingCount: 1, zeroAmountCount: 0 },
      pnl_rows: [{ currency: 'RUB', code: '4000', name: 'Sales revenue', income: 100, expenses: 0, count: 1, provisional: false }],
      pnl_totals: [{ currency: 'RUB', income: 100, costOfSales: null, grossProfit: 100, operatingExpenses: 0, ebitda: 100, da: null, ebit: 100, financeCosts: null, tax: null, netIncome: 100, result: 100 }],
      cf_details: [], cf_summary: [], cf_totals: [], cash_rows: [], undated_totals: [],
      no_date_count: 0, review_queue: [], eliminations: {}
    }];
  };
  const { report, reviewQueue } = await buildSqlPeriodReports(sql, '00000000-0000-0000-0000-000000000001', {
    from: '2025-01-01', to: '2025-12-31', organization: 'Test LLC'
  });
  assert.match(queryText, /GROUP BY currency,account_code,account_name,account_type/);
  assert.match(queryText, /core_account_mappings/);
  assert.match(queryText, /jsonb_agg/);
  assert.ok(queryValues.includes('Test LLC'));
  assert.equal(report.periodCount, 2);
  assert.equal(report.pnlTotals[0].netIncome, 100);
  assert.deepEqual(reviewQueue, []);
  assert.equal(report.balanceKnown, false);
});
