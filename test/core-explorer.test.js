import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('../api/core-explorer.js', import.meta.url), 'utf8');

test('SQL explorer uses PostgreSQL-compatible ILIKE predicates without invalid ESCAPE clauses', () => {
  assert.equal(source.includes('ESCAPE'), false, 'ILIKE must not use a multi-character escape literal');
  assert.ok(source.includes('counterparty_name ILIKE ${pattern}'));
  assert.ok(source.includes('category_name ILIKE ${pattern}'));
});

test('SQL explorer keeps user search text parameterized', () => {
  assert.match(source, /const pattern = '%' \+ q \+ '%'/);
  assert.ok(source.includes('COALESCE(description,\'\') ILIKE ${pattern}'));
  assert.ok(source.includes('COALESCE(reference,\'\') ILIKE ${pattern}'));
  assert.equal(source.includes('${q} ILIKE'), false);
});

test('SQL explorer caps page size and validates supported views', () => {
  assert.match(source, /const PAGE_MAX = 200/);
  assert.match(source, /Math\.min\(PAGE_MAX, Math\.max\(1,/);
  assert.match(source, /\['review', 'treasury', 'counterparties', 'categories', 'controls'\]\.includes\(view\)/);
});


test('Data Controls duplicate totals are calculated by SQL without downloading transaction rows', () => {
  assert.ok(source.includes('WITH duplicate_keys AS'));
  assert.ok(source.includes('AS duplicate_groups'));
  assert.ok(source.includes('AS duplicate_records'));
});

test('Core read-only analytics tabs use paginated SQL explorer data', async () => {
  const ui = await readFile(new URL('../src/UniverseCore.jsx', import.meta.url), 'utf8');
  assert.ok(ui.includes("['counterparties','categories','treasury','controls'].includes(id)"));
  assert.ok(ui.includes("loadExplorer('counterparties',explorerPage+1,query)"));
  assert.ok(ui.includes("loadExplorer('categories',explorerPage+1,query)"));
  assert.ok(ui.includes("loadExplorer('treasury',explorerPage+1,query)"));
  assert.ok(ui.includes('LOAD DUPLICATE DETAILS'));
});
