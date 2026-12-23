import test from 'node:test';
import assert from 'node:assert/strict';
import { buildWorkbookStatements } from '../src/management-workbook-parser.js';

test('parses full-year P&L facts and monthly cash flow from KLEVO workbook layout', () => {
  const pnlCells = Array(54).fill(null);\n  pnlCells[0] = 'ОБЩАЯ ВЫРУЧКА'; pnlCells[3] = 31660864.42; pnlCells[7] = 19309416.6; pnlCells[51] = 437788358.4;\n  const pnl = [{ rowNumber: 10, cells: pnlCells }];
  const cashFlow = [
    { rowNumber: 2, cells: [null, '2024-12-31T23:00:00.000Z', null, null, null, '2025-01-31T23:00:00.000Z'] },
    { rowNumber: 3, cells: ['Наименование', 'Факт', 'Банк', 'Касса', 'В пути', 'Факт'] },
    { rowNumber: 4, cells: ['Остаток ДС', 1598987.73, 130608.58, 448589.25, 1019789.9, 3433045.704] }
  ];
  const balance = [
    { rowNumber: 2, cells: ['Наименование', '2024-12-30T23:00:00.000Z', '2025-01-30T23:00:00.000Z', '2025-12-30T23:00:00.000Z'] },
    { rowNumber: 4, cells: ['Денежные средства', 1598987.73, 3433045.704, 0] },
    { rowNumber: 5, cells: ['Остаток денежных средств', 579197.83, 2642170.81, null] }
  ];
  const result = buildWorkbookStatements({ pnl, cashFlow, balance });
  assert.equal(result.pnl.find(row => row.key === 'revenue').annualFact, 437788358.4);
  assert.equal(result.pnl.find(row => row.key === 'revenue').monthly[0].fact, 31660864.42);
  assert.equal(result.cashFlow[0].monthly[0].fact, 1598987.73);
  assert.equal(result.balanceAsOf, '2025-12-31');
  assert.equal(result.balance.find(row => row.label === 'Денежные средства').value, 0);
  assert.equal(result.balanceExactDateMatch, true);
});

test('does not fabricate a balance when no balance date is available in the requested period', () => {
  const result = buildWorkbookStatements({
    pnl: [], cashFlow: [],
    balance: [{ rowNumber: 2, cells: ['Наименование', '2024-12-30T23:00:00.000Z'] }]
  }, '2025-01-01', '2025-12-31');
  assert.equal(result.balanceAsOf, null);
  assert.deepEqual(result.balance, []);
});
