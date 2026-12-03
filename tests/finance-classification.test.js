import test from 'node:test';
import assert from 'node:assert/strict';
import { applyCounterpartyRule, createCounterpartyRule, normalizeCounterparty } from '../src/finance-classification.js';

test('normalizes Serbian and Russian counterparty names for exact rule matching', () => {
  assert.equal(normalizeCounterparty('Čačak Železara'), 'cacak zelezara');
  assert.equal(normalizeCounterparty('ООО «Ромашка»'), 'ооо ромашка');
});

test('creates a validated counterparty rule from an explicitly selected category', () => {
  const rule = createCounterpartyRule(
    { counterparty: 'ООО Ромашка', role: 'supplier' },
    'Suppliers & materials',
    'supplier',
    '2026-12-02T00:00:00.000Z'
  );
  assert.deepEqual(rule, {
    key: 'ооо ромашка|unknown',
    counterparty: 'ООО Ромашка',
    direction: 'unknown',
    category: 'Suppliers & materials',
    role: 'supplier',
    updatedAt: '2026-12-02T00:00:00.000Z'
  });
  assert.throws(() => createCounterpartyRule({ counterparty: '' }, 'Other expenses'), /контрагент/i);
  assert.throws(() => createCounterpartyRule({ counterparty: 'Vendor' }, ''), /статью/i);
  assert.throws(() => createCounterpartyRule({ counterparty: 'Vendor', amount: -10 }, 'Unclassified'), /подтверждённую статью/i);
  assert.throws(() => createCounterpartyRule({ counterparty: 'Vendor', amount: -10 }, 'Suppliers & materials'), /роль контрагента/i);
});

test('applies a rule only to exact normalized counterparty matches and preserves unrelated rows', () => {
  const source = [
    { id: '1', counterparty: 'ООО Ромашка', amount: -10, category: 'Unclassified' },
    { id: '2', counterparty: 'ооо   РОМАШКА', amount: -20, category: 'Other expenses' },
    { id: '3', counterparty: 'Ромашка LLC', amount: -30, category: 'Unclassified' },
    { id: '4', counterparty: '', amount: -40, category: 'Unclassified' },
    { id: '5', counterparty: 'ООО Ромашка', amount: 50, category: 'Customer refunds' }
  ];
  const result = applyCounterpartyRule(source, {
    counterparty: 'ООО Ромашка',
    direction: 'expense',
    category: 'Suppliers & materials',
    role: 'supplier'
  });
  assert.deepEqual(result.changedIndices, [0, 1]);
  assert.equal(result.transactions[4], source[4], 'an incoming refund must not inherit an outgoing supplier rule');
  assert.equal(result.transactions[0].status, 'classified');
  assert.equal(result.transactions[0].confidence, 'Rule');
  assert.equal(result.transactions[1].category, 'Suppliers & materials');
  assert.equal(result.transactions[2], source[2]);
  assert.equal(result.transactions[3], source[3]);
});

test('rejects incomplete rules instead of silently changing records', () => {
  assert.throws(() => applyCounterpartyRule([], { counterparty: 'Vendor', category: '' }), /контрагента и статью/i);
});

import { accountingBasisOf, financialLane, findCounterpartyRule, potentialDuplicateGroups, transactionReadiness } from '../src/finance-classification.js';

test('recognizes source accounting basis without guessing unknown sources', () => {
  assert.equal(accountingBasisOf({ sourceType: 'bank_statement' }), 'cash');
  assert.equal(accountingBasisOf({ accountingBasis: 'accrual' }), 'accrual');
  assert.equal(accountingBasisOf({ sourceType: 'other' }), 'unknown');
});

test('marks only complete and classified transactions as reporting-ready', () => {
  const ready = transactionReadiness({
    date: '2026-11-30',
    amount: -125.5,
    counterparty: 'Utility provider',
    role: 'supplier',
    category: 'Rent & utilities',
    accountingBasis: 'cash',
    status: 'classified'
  });
  assert.equal(ready.ready, true);
  assert.deepEqual(ready.issues, []);
  const incomplete = transactionReadiness({
    amount: 0,
    category: 'Needs review',
    sourceType: 'other',
    status: 'review'
  });
  assert.equal(incomplete.ready, false);
  assert.deepEqual(incomplete.issues.sort(), ['amount', 'basis', 'category', 'counterparty', 'date', 'role', 'status']);
});

test('matches direction-specific rules first and keeps legacy counterparty rules compatible', () => {
  const outgoing = { counterparty: 'Vendor', amount: -100 };
  const incoming = { counterparty: 'Vendor', amount: 100 };
  const rules = [
    { key: 'vendor', category: 'Legacy category' },
    { key: 'vendor|expense', category: 'Suppliers & materials', direction: 'expense' }
  ];
  assert.equal(findCounterpartyRule(outgoing, rules).category, 'Suppliers & materials');
  assert.equal(findCounterpartyRule(incoming, rules).category, 'Legacy category');
});

test('separates treasury transfers and financing from operating income and expenses', () => {
  assert.equal(financialLane({ amount: -500, category: 'Internal transfers', description: 'Transfer to own account' }), 'treasury');
  assert.equal(financialLane({ amount: 1000, category: 'Loans received' }), 'financing');
  assert.equal(financialLane({ amount: 5000, category: 'Owner contributions' }), 'equity');
  assert.equal(financialLane({ amount: -250, category: 'Investments' }), 'equity');
  assert.equal(financialLane({ amount: -100, category: 'Rent & utilities' }), 'operations');
  assert.equal(financialLane({ amount: -100, category: 'Suppliers & materials', counterparty: 'Loan Services Ltd' }), 'expenses');
  assert.equal(financialLane({ amount: 250, category: 'Revenue' }), 'revenue');
});

test('flags exact duplicate source records but does not merge or delete them', () => {
  const rows = [
    { id: 'a', fingerprint: 'cash|same-row', date: '2026-01-01', amount: -50, currency: 'EUR', counterparty: 'Vendor' },
    { id: 'b', fingerprint: 'cash|same-row', date: '2026-01-01', amount: -50, currency: 'EUR', counterparty: 'Vendor' },
    { id: 'c', fingerprint: 'cash|different-row', date: '2026-01-01', amount: -50, currency: 'EUR', counterparty: 'Vendor' },
    { id: 'd', date: '2026-01-02', amount: 25, currency: 'EUR', counterparty: 'Customer' }
  ];
  const groups = potentialDuplicateGroups(rows);
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0].entries.map(entry => entry.id), ['a', 'b']);
  assert.equal(rows.length, 4);
});
