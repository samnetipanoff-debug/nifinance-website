const normalizeDate = value => {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  const iso = raw.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (iso) return iso[1] + '-' + iso[2].padStart(2, '0') + '-' + iso[3].padStart(2, '0');
  const local = raw.match(/^(\d{1,2})[.\-/](\d{1,2})[.\-/](\d{2,4})/);
  if (local) return (local[3].length === 2 ? '20' + local[3] : local[3]) + '-' + local[2].padStart(2, '0') + '-' + local[1].padStart(2, '0');
  return '';
};

const unique = values => [...new Set(values.filter(Boolean))].sort();
const inRange = (from, to, start, end) => Boolean(start && end && start <= to && end >= from);

export function buildSourceCatalog(transactions = [], managementSource = null) {
  const groups = new Map();
  for (const tx of transactions) {
    const name = String(tx.source || tx.sourceFile || 'Unknown source').trim();
    const type = String(tx.sourceType || tx.accountingBasis || '').toLowerCase();
    const item = groups.get(name) || { sourceKey: name, fileName: name, sourceType: type.includes('bank') || type === 'cash' ? 'bank_statement' : 'transaction_import', rows: 0, dates: [], currencies: [], entities: [], accountingBases: [] };
    item.rows++;
    const date = normalizeDate(tx.date || tx.transaction_date);
    if (date) item.dates.push(date);
    if (tx.currency) item.currencies.push(String(tx.currency).toUpperCase());
    if (tx.organization) item.entities.push(String(tx.organization));
    if (tx.accountingBasis) item.accountingBases.push(String(tx.accountingBasis));
    groups.set(name, item);
  }
  const sources = [...groups.values()].map(item => {
    const dates = item.dates.sort();
    const isBank = item.sourceType === 'bank_statement' || item.sourceType === 'cash';
    return {
      ...item, dateFrom: dates[0] || null, dateTo: dates.at(-1) || null,
      currencies: unique(item.currencies), entities: unique(item.entities), accountingBases: unique(item.accountingBases),
      capabilities: isBank ? ['cash_flow_actual', 'cash_basis_pnl', 'cash_balance_if_closing_balance_exists'] : ['transaction_detail'],
      limitations: isBank ? ['No accruals or non-cash journals unless separately supplied', 'Closing cash balance is available only when the source contains an explicit balance column'] : []
    };
  });
  if (managementSource?.statements) {
    const statement = managementSource.statements;
    const monthly = statement.pnl?.find(x => x.key === 'revenue')?.monthly || [];
    const months = monthly.filter(x => x.fact !== null && x.fact !== undefined).map(x => x.period);
    sources.push({
      sourceKey: 'klevo-management-2025', fileName: managementSource.fileName || 'Management workbook',
      sourceType: 'management_workbook', rows: statement.sheets?.pnlRows || 0,
      dateFrom: months.length ? months[0] + '-01' : '2025-01-01',
      dateTo: months.length ? months.at(-1) + '-31' : '2025-12-31',
      currencies: ['RUB'], entities: [], accountingBases: ['management'],
      capabilities: ['management_pnl_plan_fact', 'management_cash_flow_plan_fact', 'balance_sheet_as_of_date'],
      limitations: ['Management statements are authoritative only for periods/dates represented in the workbook']
    });
  }
  return sources;
}

export function selectReportSources(catalog = [], period = {}) {
  const from = normalizeDate(period.from) || '0001-01-01';
  const to = normalizeDate(period.to) || '9999-12-31';
  const bank = catalog.filter(x => x.sourceType === 'bank_statement' && inRange(from, to, x.dateFrom, x.dateTo));
  const management = catalog.find(x => x.sourceType === 'management_workbook');
  const months = [];
  if (from !== '0001-01-01' && to !== '9999-12-31') {
    const cursor = new Date(from + 'T00:00:00Z');
    cursor.setUTCDate(1);
    const end = new Date(to + 'T00:00:00Z');
    end.setUTCDate(1);
    while (cursor <= end && months.length < 60) {
      months.push(cursor.getUTCFullYear() + '-' + String(cursor.getUTCMonth() + 1).padStart(2, '0'));
      cursor.setUTCMonth(cursor.getUTCMonth() + 1);
    }
  }
  const managementMonths = management ? Array.from({ length: 12 }, (_, i) => '2025-' + String(i + 1).padStart(2, '0')) : [];
  const managementCoversPnl = Boolean(management && months.length && months.every(m => managementMonths.includes(m)));
  const managementOverlaps = Boolean(management && inRange(from, to, management.dateFrom, management.dateTo));
  const bankNames = bank.map(x => x.fileName);
  return {
    period: { from: period.from || null, to: period.to || null },
    pnl: managementCoversPnl
      ? { selected: 'management_workbook', basis: 'management', source: management.fileName, reason: 'Управленческий ОПУ покрывает все месяцы выбранного периода; банковская выписка не добавляется в P&L повторно.' }
      : { selected: bank.length ? 'bank_statement' : 'unavailable', basis: 'cash', source: bankNames, reason: managementOverlaps ? 'Управленческий ОПУ покрывает только часть выбранного периода. Для единого сопоставимого P&L используется банковская выписка на кассовой основе; управленческий источник показан отдельно.' : 'Для выбранного периода нет полного покрытия управленческим ОПУ; используется банковская выписка на кассовой основе, если она доступна.' },
    cashFlow: managementOverlaps
      ? { selected: 'management_workbook', basis: 'management', source: management.fileName, reason: 'В управленческой книге есть лист ДДС за 2025 год. Банковская выписка остаётся независимым источником для сверки фактических движений.' }
      : { selected: bank.length ? 'bank_statement' : 'unavailable', basis: 'cash', source: bankNames, reason: 'Используется банковская выписка за выбранный период.' },
    balance: managementOverlaps
      ? { selected: 'management_workbook', basis: 'management', source: management.fileName, reason: 'Лист «Баланс» содержит остатки на отчётные даты 2025 года; выбор конкретной даты требует наличия остатка на эту дату.' }
      : { selected: 'unavailable', basis: null, source: [], reason: 'В доступных источниках нет подтверждённого управленческого баланса за выбранную дату. Движение денег не подменяет остатки.' },
    reconciliation: { available: bank.length > 0 && Boolean(managementOverlaps), sources: [...bankNames, ...(managementOverlaps ? [management.fileName] : [])], note: 'Источники можно сопоставлять и сверять, но нельзя суммировать между собой.' }
  };
}
