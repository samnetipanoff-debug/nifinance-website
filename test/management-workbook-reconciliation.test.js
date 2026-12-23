import test from 'node:test';
import assert from 'node:assert/strict';
import { buildWorkbookStatements } from '../src/management-workbook-parser.js';

test('reports annual-versus-monthly P&L and cash-flow variances and balance imbalance', () => {
  const pnlCells = Array(54).fill(null);
  pnlCells[0] = 'Операционная прибыль';
  pnlCells[3] = 40;
  pnlCells[7] = 50;
  pnlCells[51] = 100;

  const profitAfterCapex = Array(54).fill(null);
  profitAfterCapex[0] = 'ПРИБЫЛЬ ПОСЛЕ КАП.ВЛОЖЕНИЙ';
  profitAfterCapex[3] = 25;
  profitAfterCapex[7] = 25;
  profitAfterCapex[51] = 60;

  const cashIn = Array(54).fill(null);
  cashIn[0] = 'Приход всего';
  cashIn[1] = 100; cashIn[2] = 60; cashIn[3] = 20; cashIn[4] = 20;
  cashIn[49] = 100; cashIn[50] = 60; cashIn[51] = 20; cashIn[52] = 20;

  const cashOut = Array(54).fill(null);
  cashOut[0] = 'Прочий расход';
  cashOut[1] = 100; cashOut[2] = 100; cashOut[3] = 20; cashOut[4] = 80;
  cashOut[49] = 200; cashOut[50] = 100; cashOut[51] = 20; cashOut[52] = 80;

  const result = buildWorkbookStatements({
    pnl: [{ rowNumber: 179, cells: pnlCells }, { rowNumber: 190, cells: profitAfterCapex }],
    cashFlow: [{ rowNumber: 3, cells: ['Наименование'] }, { rowNumber: 5, cells: cashIn }, { rowNumber: 169, cells: cashOut }],
    balance: [
      { rowNumber: 2, cells: ['Наименование', '2025-12-30T23:00:00.000Z'] },
      { rowNumber: 30, cells: ['Итого актив', 100] },
      { rowNumber: 65, cells: ['Итого пассив', 110] }
    ]
  });

  const operatingProfit = result.reconciliation.pnl.find(row => row.key === 'operatingProfit');
  assert.equal(operatingProfit.annual, 100);
  assert.equal(operatingProfit.monthlySum, 90);
  assert.equal(operatingProfit.variance, 10);
  assert.equal(operatingProfit.balanced, false);

  const receipts = result.reconciliation.cashFlow.find(row => row.label === 'Приход всего');
  assert.equal(receipts.fact.balanced, true);
  const otherExpense = result.reconciliation.cashFlow.find(row => row.label === 'Прочий расход');
  assert.equal(otherExpense.fact.variance, 100);
  assert.equal(otherExpense.bank.balanced, true);
  assert.equal(otherExpense.cash.balanced, true);
  assert.equal(otherExpense.inTransit.balanced, true);

  assert.equal(result.balanceAsOf, '2025-12-31');
  assert.equal(result.reconciliation.balance.assetsTotal, 100);
  assert.equal(result.reconciliation.balance.liabilitiesTotal, 110);
  assert.equal(result.reconciliation.balance.difference, -10);
  assert.equal(result.reconciliation.balance.balanced, false);
});
