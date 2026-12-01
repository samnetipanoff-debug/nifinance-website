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
    key: 'ооо ромашка',
    counterparty: 'ООО Ромашка',
    category: 'Suppliers & materials',
    role: 'supplier',
    updatedAt: '2026-12-02T00:00:00.000Z'
  });
  assert.throws(() => createCounterpartyRule({ counterparty: '' }, 'Other expenses'), /контрагент/i);
  assert.throws(() => createCounterpartyRule({ counterparty: 'Vendor' }, ''), /статью/i);
});

test('applies a rule only to exact normalized counterparty matches and preserves unrelated rows', () => {
  const source = [
    { id: '1', counterparty: 'ООО Ромашка', amount: -10, category: 'Unclassified' },
    { id: '2', counterparty: 'ооо   РОМАШКА', amount: -20, category: 'Other expenses' },
    { id: '3', counterparty: 'Ромашка LLC', amount: -30, category: 'Unclassified' },
    { id: '4', counterparty: '', amount: -40, category: 'Unclassified' }
  ];
  const result = applyCounterpartyRule(source, {
    counterparty: 'ООО Ромашка',
    category: 'Suppliers & materials',
    role: 'supplier'
  });
  assert.deepEqual(result.changedIndices, [0, 1]);
  assert.equal(result.transactions[0].status, 'classified');
  assert.equal(result.transactions[0].confidence, 'Rule');
  assert.equal(result.transactions[1].category, 'Suppliers & materials');
  assert.equal(result.transactions[2], source[2]);
  assert.equal(result.transactions[3], source[3]);
});

test('rejects incomplete rules instead of silently changing records', () => {
  assert.throws(() => applyCounterpartyRule([], { counterparty: 'Vendor', category: '' }), /контрагента и статью/i);
});
