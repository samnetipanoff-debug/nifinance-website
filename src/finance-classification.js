export const normalizeCounterparty = (value = '') => String(value)
  .toLowerCase()
  .normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '')
  .replace(/ё/g, 'е')
  .replace(/[^a-z0-9а-яё]+/gi, ' ')
  .trim();

const directionOf = transaction => Number(transaction?.amount) > 0 ? 'income' : Number(transaction?.amount) < 0 ? 'expense' : 'unknown';

export function createCounterpartyRule(transaction, category, role, updatedAt = new Date().toISOString()) {
  const counterparty = String(transaction?.counterparty || '').trim();
  const normalized = normalizeCounterparty(counterparty);
  const selectedCategory = String(category || '').trim();
  if (!normalized) throw new Error('Для правила нужен подтверждённый контрагент.');
  if (!selectedCategory || ['needs review', 'unclassified', 'не определено', 'требует проверки'].includes(selectedCategory.toLowerCase())) throw new Error('Сначала выберите подтверждённую статью операции.');
  const selectedRole = String(role || transaction?.role || 'unknown');
  if (!selectedRole || ['unknown', 'unconfirmed'].includes(selectedRole.toLowerCase())) throw new Error('Сначала укажите роль контрагента.');
  const direction = directionOf(transaction);
  return {
    key: normalized + '|' + direction,
    counterparty,
    direction,
    category: selectedCategory,
    role: selectedRole,
    updatedAt
  };
}

export function applyCounterpartyRule(transactions, rule) {
  const counterpartyKey = normalizeCounterparty(rule?.counterparty || '');
  const direction = String(rule?.direction || '');
  const key = counterpartyKey && direction ? counterpartyKey + '|' + direction : counterpartyKey;
  if (!counterpartyKey || !String(rule?.category || '').trim()) {
    throw new Error('Правило должно содержать контрагента и статью.');
  }
  const changedIndices = [];
  const nextTransactions = (Array.isArray(transactions) ? transactions : []).map((transaction, index) => {
    const transactionKey = normalizeCounterparty(transaction?.counterparty);
    const transactionDirection = directionOf(transaction);
    if (transactionKey !== counterpartyKey || (direction && transactionDirection !== direction)) return transaction;
    changedIndices.push(index);
    return {
      ...transaction,
      category: String(rule.category).trim(),
      role: String(rule.role || transaction.role || 'unknown'),
      status: 'classified',
      confidence: 'Rule'
    };
  });
  return { transactions: nextTransactions, changedIndices };
}

export function accountingBasisOf(transaction = {}) {
  const basis = String(
    transaction.accountingBasis ||
    transaction.basis ||
    transaction.sourceBasis ||
    transaction.sourceType ||
    ''
  ).toLowerCase();
  if (['cash', 'cash_basis', 'bank_statement', 'bank statement', 'bank'].includes(basis)) return 'cash';
  if (['accrual', 'accrual_basis', 'accounting_journal', 'accounting journal', 'crm_export', '1c', '1с'].includes(basis)) return 'accrual';
  return 'unknown';
}

export function transactionReadiness(transaction = {}) {
  const issues = [];
  const category = String(transaction.category || '').trim().toLowerCase();
  const status = String(transaction.status || '').trim().toLowerCase();
  const date = String(transaction.date || '').slice(0, 10);
  const amount = Number(transaction.amount);
  const basis = accountingBasisOf(transaction);
  if (!category || ['needs review', 'unclassified', 'не определено', 'требует проверки'].includes(category)) issues.push('category');
  if (basis === 'unknown') issues.push('basis');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date))) issues.push('date');
  if (!String(transaction.counterparty || '').trim()) issues.push('counterparty');
  if (!String(transaction.role || '').trim() || ['unknown', 'unconfirmed'].includes(String(transaction.role).toLowerCase())) issues.push('role');
  if (!Number.isFinite(amount) || amount === 0) issues.push('amount');
  if (/review|pending|unclassified|needs review/.test(status)) issues.push('status');
  return { ready: issues.length === 0, issues, basis };
}

export function findCounterpartyRule(transaction, rules = []) {
  const counterpartyKey = normalizeCounterparty(transaction?.counterparty);
  if (!counterpartyKey) return null;
  const direction = directionOf(transaction);
  const list = Array.isArray(rules) ? rules : [];
  return list.find(rule => rule.key === counterpartyKey + '|' + direction) ||
    list.find(rule => rule.key === counterpartyKey && (!rule.direction || rule.direction === direction)) ||
    null;
}

const textOf = transaction => [
  transaction?.category,
  transaction?.description,
  transaction?.counterparty,
  transaction?.role
].filter(Boolean).join(' ').toLowerCase();

export function financialLane(transaction = {}) {
  const text = textOf(transaction);
  const category = String(transaction?.category || '').toLowerCase();
  if (/internal transfers?|own account|между своими счетами|внутренн.*перевод|перевод между собственн|собственный сч[её]т/.test(text) || category === 'internal transfers') return 'treasury';
  if (/owner contribution|owner withdrawal|capital contribution|equity|инвестици.*собственник|вклад собственник|взнос собственник|изъятие собственник|дивиденд/.test(text) || /^(owner contributions|owner withdrawals|investments)$/.test(category)) return 'equity';
  if (/loan|credit received|loan principal|principal repayment|займ|заем|кредит|тело кредита|погашение основного долга/.test(text) || /^loans (received|issued|repayments)$/.test(category)) return 'financing';
  if (/tax|налог|ндфл|ндс|страхов.*взнос|пфр|соц.*взнос/.test(text)) return 'tax';
  if (/salary|payroll|зарплат|аванс|отпускн|преми/.test(text)) return 'people';
  if (/refund|возврат|сторно/.test(text)) return 'refund';
  if (/rent|аренд|коммунал|электроэнерг/.test(text)) return 'operations';
  if (Number(transaction?.amount) > 0) return 'revenue';
  if (Number(transaction?.amount) < 0) return 'expenses';
  return 'review';
}

export function potentialDuplicateGroups(transactions = []) {
  const groups = new Map();
  (Array.isArray(transactions) ? transactions : []).forEach((transaction, index) => {
    const fingerprint = String(transaction?.fingerprint || '').trim();
    const date = String(transaction?.date || transaction?.transaction_date || '').slice(0, 10);
    const amount = Number(transaction?.amount);
    const counterparty = normalizeCounterparty(transaction?.counterparty || transaction?.counterparty_name || '');
    const currency = String(transaction?.currency || '').trim().toUpperCase();
    const description = normalizeCounterparty(transaction?.description || '');
    const reference = String(transaction?.reference || '').trim().toLowerCase();
    if (!date || !Number.isFinite(amount) || !counterparty || !currency) return;
    const key = fingerprint || [accountingBasisOf(transaction), date, counterparty, amount, currency, description, reference].join('|');
    if (!key.replace(/\|/g, '')) return;
    const entry = groups.get(key) || [];
    entry.push({ index, id: transaction?.id || transaction?.fingerprint || String(index), transaction });
    groups.set(key, entry);
  });
  return [...groups.entries()]
    .filter(([, entries]) => entries.length > 1)
    .map(([key, entries]) => ({ key, count: entries.length, entries }));
}
