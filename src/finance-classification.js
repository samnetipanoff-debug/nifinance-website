export const normalizeCounterparty = (value = '') => String(value)
  .toLowerCase()
  .normalize('NFD')
  .replace(/[\\u0300-\\u036f]/g, '')
  .replace(/ё/g, 'е')
  .replace(/[^a-z0-9а-яё]+/gi, ' ')
  .trim();

export function createCounterpartyRule(transaction, category, role, updatedAt = new Date().toISOString()) {
  const counterparty = String(transaction?.counterparty || '').trim();
  const normalized = normalizeCounterparty(counterparty);
  const selectedCategory = String(category || '').trim();
  if (!normalized) throw new Error('Для правила нужен подтверждённый контрагент.');
  if (!selectedCategory) throw new Error('Сначала выберите статью операции.');
  return {
    key: normalized,
    counterparty,
    category: selectedCategory,
    role: String(role || transaction?.role || 'unknown'),
    updatedAt
  };
}

export function applyCounterpartyRule(transactions, rule) {
  const key = normalizeCounterparty(rule?.counterparty || rule?.key || '');
  if (!key || !String(rule?.category || '').trim()) {
    throw new Error('Правило должно содержать контрагента и статью.');
  }
  const changedIndices = [];
  const nextTransactions = (Array.isArray(transactions) ? transactions : []).map((transaction, index) => {
    if (normalizeCounterparty(transaction?.counterparty) !== key) return transaction;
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
