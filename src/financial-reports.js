import { accountingBasisOf, financialLane } from './finance-classification.js';

export function normalizeReportDate(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  const iso = raw.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (iso) return iso[1] + '-' + iso[2].padStart(2, '0') + '-' + iso[3].padStart(2, '0');
  const local = raw.match(/^(\d{1,2})[.\-/](\d{1,2})[.\-/](\d{2,4})/);
  if (local) {
    const year = local[3].length === 2 ? '20' + local[3] : local[3];
    return year + '-' + local[2].padStart(2, '0') + '-' + local[1].padStart(2, '0');
  }
  return '';
}

const amountOf = row => Number(row?.amount) || 0;
const currencyOf = row => String(row?.currency || 'UNSPECIFIED').trim().toUpperCase() || 'UNSPECIFIED';
const categoryOf = row => String(row?.category || '').trim() || 'Без статьи';
const isBankMovement = row => accountingBasisOf(row) === 'cash' || String(row?.sourceType || '').toLowerCase() === 'bank_statement';
const excludedFromOperating = row => ['treasury', 'financing', 'equity'].includes(financialLane(row));
const validCategory = row => !['needs review', 'unclassified', 'не определено', 'требует проверки'].includes(categoryOf(row).toLowerCase());

export function buildPeriodReports(transactions = [], period = {}) {
  const all = Array.isArray(transactions) ? transactions : [];
  const dates = all.map(row => normalizeReportDate(row.date || row.transaction_date)).filter(Boolean).sort();
  const from = normalizeReportDate(period.from) || dates[0] || '';
  const to = normalizeReportDate(period.to) || dates.at(-1) || '';
  const inPeriod = row => {
    const date = normalizeReportDate(row.date || row.transaction_date);
    return Boolean(date && (!from || date >= from) && (!to || date <= to));
  };
  const periodRows = all.filter(row => isBankMovement(row) && inPeriod(row));
  const balanceRows = all.filter(row => isBankMovement(row) && normalizeReportDate(row.date || row.transaction_date) && (!to || normalizeReportDate(row.date || row.transaction_date) <= to));

  const monthly = new Map();
  for (const row of periodRows) {
    const date = normalizeReportDate(row.date || row.transaction_date);
    const currency = currencyOf(row);
    const key = currency + '|' + date.slice(0, 7);
    const item = monthly.get(key) || { currency, month: date.slice(0, 7), count: 0, inflows: 0, outflows: 0, net: 0, operating: 0, financing: 0, investing: 0, transfers: 0 };
    const amount = amountOf(row);
    const lane = financialLane(row);
    item.count++;
    if (amount > 0) item.inflows += amount;
    if (amount < 0) item.outflows += Math.abs(amount);
    item.net += amount;
    if (lane === 'treasury') item.transfers += amount;
    else if (lane === 'financing') item.financing += amount;
    else if (lane === 'equity') item.investing += amount;
    else item.operating += amount;
    monthly.set(key, item);
  }
  const cashFlowRows = [...monthly.values()].sort((a, b) => a.currency.localeCompare(b.currency) || a.month.localeCompare(b.month));

  const pnlGroups = new Map();
  let pnlIncludedCount = 0;
  let pnlExcludedCount = 0;
  for (const row of periodRows) {
    if (!validCategory(row) || excludedFromOperating(row) || !Number.isFinite(Number(row.amount)) || amountOf(row) === 0) {
      pnlExcludedCount++;
      continue;
    }
    const currency = currencyOf(row);
    const category = categoryOf(row);
    const key = currency + '|' + category;
    const item = pnlGroups.get(key) || { currency, category, count: 0, income: 0, expenses: 0, net: 0 };
    const amount = amountOf(row);
    item.count++;
    if (amount > 0) item.income += amount;
    if (amount < 0) item.expenses += Math.abs(amount);
    item.net += amount;
    pnlGroups.set(key, item);
    pnlIncludedCount++;
  }
  const pnlRows = [...pnlGroups.values()].sort((a, b) => a.currency.localeCompare(b.currency) || b.expenses - a.expenses);

  // A balance is reported only when the source supplied a running/account balance.
  // We never turn period net movement into a bank balance without an opening balance.
  const latestBalances = new Map();
  for (const row of balanceRows) {
    const rawBalance = row.accountBalance ?? row.runningBalance ?? row.balanceAfter ?? row.closingBalance;
    if (rawBalance === null || rawBalance === undefined || String(rawBalance).trim() === '') continue;
    const value = Number(rawBalance);
    if (!Number.isFinite(value)) continue;
    const date = normalizeReportDate(row.date || row.transaction_date);
    const account = String(row.bankAccount || row.account || row.accountNumber || 'Банковский счёт').trim();
    const currency = currencyOf(row);
    const key = account + '|' + currency;
    const previous = latestBalances.get(key);
    if (!previous || date >= previous.date) latestBalances.set(key, { account, currency, date, balance: value });
  }
  const balanceRowsReport = [...latestBalances.values()].sort((a, b) => a.currency.localeCompare(b.currency) || a.account.localeCompare(b.account));
  const balanceByCurrency = new Map();
  for (const row of balanceRowsReport) balanceByCurrency.set(row.currency, (balanceByCurrency.get(row.currency) || 0) + row.balance);

  const currencies = [...new Set(periodRows.map(currencyOf))].sort();
  return {
    from, to, periodCount: periodRows.length, currencies, cashFlowRows, pnlRows,
    pnlIncludedCount, pnlExcludedCount,
    balanceRows: balanceRowsReport,
    balanceByCurrency: [...balanceByCurrency.entries()].map(([currency, amount]) => ({ currency, amount })),
    balanceAvailable: balanceRowsReport.length > 0,
    balanceAsOf: to || dates.at(-1) || '',
    cashFlowTotals: currencies.map(currency => {
      const rows = periodRows.filter(row => currencyOf(row) === currency);
      return { currency, inflows: rows.reduce((sum, row) => sum + Math.max(0, amountOf(row)), 0), outflows: rows.reduce((sum, row) => sum + Math.max(0, -amountOf(row)), 0), net: rows.reduce((sum, row) => sum + amountOf(row), 0), count: rows.length };
    }),
    pnlTotals: [...new Set(pnlRows.map(row => row.currency))].map(currency => {
      const rows = pnlRows.filter(row => row.currency === currency);
      const income = rows.reduce((sum, row) => sum + row.income, 0);
      const expenses = rows.reduce((sum, row) => sum + row.expenses, 0);
      return { currency, income, expenses, result: income - expenses };
    }),
    unclassifiedCount: periodRows.filter(row => !validCategory(row)).length,
    excludedNonOperatingCount: periodRows.filter(excludedFromOperating).length
  };
}
