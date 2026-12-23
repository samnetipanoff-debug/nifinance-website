const MONTHS = Array.from({ length: 12 }, (_, i) => '2025-' + String(i + 1).padStart(2, '0'));

const numeric = value => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const raw = value.trim().replace(/\s/g, '').replace(',', '.');
  if (!raw || /^#|^(?:н\/д|n\/a)$/i.test(raw)) return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : null;
};

function dateOnly(value, utcOffsetHours = 0) {
  if (value instanceof Date && Number.isFinite(value.getTime())) {
    return new Date(value.getTime() + utcOffsetHours * 3600000).toISOString().slice(0, 10);
  }
  const raw = String(value ?? '').trim();
  const iso = raw.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (iso) {
    if (/T\d{2}:\d{2}/.test(raw) && utcOffsetHours) {
      const parsed = new Date(raw);
      if (Number.isFinite(parsed.getTime())) return new Date(parsed.getTime() + utcOffsetHours * 3600000).toISOString().slice(0, 10);
    }
    return iso[1] + '-' + iso[2].padStart(2, '0') + '-' + iso[3].padStart(2, '0');
  }
  if (typeof value === 'number' && value > 20000 && value < 80000) {
    return new Date(Date.UTC(1899, 11, 30) + value * 86400000).toISOString().slice(0, 10);
  }
  return '';
}

const normalizedLabel = value => String(value ?? '').trim().toLocaleLowerCase('ru-RU').replace(/\s+/g, ' ');
const inPeriod = (month, from, to) => month + '-01' <= to && month + '-31' >= from;
const sumNumeric = values => {
  const parsed = values.map(numeric).filter(value => value !== null);
  return parsed.length ? parsed.reduce((sum, value) => sum + value, 0) : null;
};
const reconciliation = (annual, monthly) => {
  const monthlySum = sumNumeric(monthly);
  return annual === null || monthlySum === null ? null : {
    annual, monthlySum, variance: annual - monthlySum,
    balanced: Math.abs(annual - monthlySum) <= 0.05
  };
};

export function buildWorkbookStatements(sheets, periodFrom = '2025-01-01', periodTo = '2025-12-31') {
  if (!sheets || !['pnl', 'cashFlow', 'balance'].every(key => Array.isArray(sheets[key]))) return null;
  const months = MONTHS.filter(month => inPeriod(month, periodFrom, periodTo));
  const fullYearSelected = periodFrom <= '2025-01-01' && periodTo >= '2025-12-31';
  const pnlRows = sheets.pnl.map(row => ({ rowNumber: row.rowNumber, cells: row.cells || [] }));
  const findPnl = label => pnlRows.find(row => normalizedLabel(row.cells[0]) === normalizedLabel(label));
  const metrics = [
    ['revenue', 'ОБЩАЯ ВЫРУЧКА'],
    ['costOfSales', 'СЕБЕСТОИМОСТЬ ОБЩАЯ'],
    ['grossProfit', 'МАРЖИНАЛЬНАЯ ПРИБЫЛЬ'],
    ['operatingProfit', 'Операционная прибыль'],
    ['operatingProfitWithOther', 'Операционная прибыль с учетом маркетинговой выручки и прочего прихода'],
    ['capex', 'КАПИТАЛЬНЫЕ ВЛОЖЕНИЯ'],
    ['profitAfterCapex', 'ПРИБЫЛЬ ПОСЛЕ КАП.ВЛОЖЕНИЙ']
  ];
  const pnl = metrics.map(([key, label]) => {
    const row = findPnl(label);
    if (!row) return { key, label, annualPlan: null, annualFact: null, monthly: months.map(period => ({ period, plan: null, fact: null })) };
    const cells = row.cells;
    return {
      key, label,
      annualPlan: fullYearSelected ? numeric(cells[49]) : null,
      annualFact: fullYearSelected ? numeric(cells[51]) : null,
      monthly: months.map(period => {
        const index = Number(period.slice(5)) - 1;
        return { period, plan: numeric(cells[1 + index * 4]), fact: numeric(cells[3 + index * 4]) };
      }),
      reconciliation: fullYearSelected ? reconciliation(numeric(cells[51]), months.map(period => {
        const index = Number(period.slice(5)) - 1;
        return cells[3 + index * 4];
      })) : null
    };
  });

  const cashFlowRows = sheets.cashFlow
    .map(row => ({ rowNumber: row.rowNumber, cells: row.cells || [] }))
    .filter(row => typeof row.cells[0] === 'string' && row.cells[0].trim() && normalizedLabel(row.cells[0]) !== 'наименование');
  const cashFlow = cashFlowRows.map(row => {
    const monthly = months.map(period => {
      const monthIndex = Number(period.slice(5)) - 1;
      const base = 1 + monthIndex * 4;
      return { period, fact: numeric(row.cells[base]), bank: numeric(row.cells[base + 1]), cash: numeric(row.cells[base + 2]), inTransit: numeric(row.cells[base + 3]) };
    });
    const annual = fullYearSelected ? { fact: numeric(row.cells[49]), bank: numeric(row.cells[50]), cash: numeric(row.cells[51]), inTransit: numeric(row.cells[52]) } : null;
    const rowReconciliation = annual ? Object.fromEntries(['fact','bank','cash','inTransit'].map(key => [
      key, reconciliation(annual[key], monthly.map(item => item[key]))
    ])) : null;
    return { rowNumber: row.rowNumber, label: String(row.cells[0]).trim(), monthly, annual, reconciliation: rowReconciliation };
  });

  const balanceRows = sheets.balance.map(row => ({ rowNumber: row.rowNumber, cells: row.cells || [] }));
  const header = balanceRows.find(row => normalizedLabel(row.cells[0]) === 'наименование' && row.cells.slice(1).some(value => dateOnly(value, 3)));
  const dateColumns = (header?.cells || [])
    .map((value, index) => ({ index, date: index >= 1 ? dateOnly(value, 3) : '' }))
    .filter(column => column.date);
  const requestedDate = periodTo || '2025-12-31';
  const balanceColumn = dateColumns.filter(column => column.date <= requestedDate).sort((a, b) => b.date.localeCompare(a.date))[0] || null;
  const balance = balanceColumn
    ? balanceRows
      .filter(row => typeof row.cells[0] === 'string' && row.cells[0].trim() && normalizedLabel(row.cells[0]) !== 'наименование')
      .map(row => ({ rowNumber: row.rowNumber, label: String(row.cells[0]).trim(), value: numeric(row.cells[balanceColumn.index]) }))
    : [];

  const balanceMetric = label => balance.find(row => normalizedLabel(row.label) === normalizedLabel(label))?.value ?? null;
  const assetsTotal = balanceMetric('Итого актив');
  const liabilitiesTotal = balanceMetric('Итого пассив');
  const balanceDifference = assetsTotal === null || liabilitiesTotal === null ? null : assetsTotal - liabilitiesTotal;
  return {
    source: 'ОПУ 2025_КЛЁВО / ДДС 2025_КЛЁВО / Баланс',
    period: periodFrom + '..' + periodTo,
    sheets: { pnlRows: pnlRows.length, cashFlowRows: cashFlow.length, balanceRows: balance.length },
    pnl, cashFlow, balance,
    reconciliation: {
      pnl: pnl.map(row => ({ key: row.key, label: row.label, ...row.reconciliation })).filter(row => row.annual !== undefined),
      cashFlow: fullYearSelected ? cashFlow.map(row => ({ rowNumber: row.rowNumber, label: row.label, ...row.reconciliation })) : [],
      balance: { assetsTotal, liabilitiesTotal, difference: balanceDifference, balanced: balanceDifference === null ? null : Math.abs(balanceDifference) <= 0.01 }
    },
    balanceAsOf: balanceColumn?.date || null,
    balanceRequestedDate: requestedDate,
    balanceExactDateMatch: Boolean(balanceColumn && balanceColumn.date === requestedDate),
    cashFlowMonths: months
  };
}
