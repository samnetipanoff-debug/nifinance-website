import { neon } from '@neondatabase/serverless';
import { workspaceTokenMatches, isWorkspaceId, isWorkspaceToken } from './_lib/workspace-auth.js';
import { buildPeriodReports } from '../src/financial-reports.js';
import { MANAGEMENT_CHART, LEGACY_KBS_ACCOUNTS } from '../src/management-chart-of-accounts.js';

const send = (res, status, body) => res.status(status).json(body);
const accountList = [...LEGACY_KBS_ACCOUNTS, ...MANAGEMENT_CHART];
const allowedAccounts = new Map(accountList.map(a => [String(a.code), a]));

async function ensureCoreSchema(sql) {
  await sql\`CREATE TABLE IF NOT EXISTS public.core_account_mappings (
    workspace_id UUID NOT NULL REFERENCES public.dc_workspaces(workspace_id) ON DELETE CASCADE,
    transaction_key TEXT NOT NULL,
    account_code TEXT NOT NULL,
    account_name TEXT NOT NULL,
    account_type TEXT NOT NULL,
    activity TEXT NOT NULL DEFAULT 'operating',
    source TEXT NOT NULL DEFAULT 'manual',
    confidence NUMERIC(5,4),
    reason TEXT,
    approved BOOLEAN NOT NULL DEFAULT FALSE,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (workspace_id, transaction_key)
  )\`;
  await sql\`CREATE TABLE IF NOT EXISTS public.core_report_runs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES public.dc_workspaces(workspace_id) ON DELETE CASCADE,
    report_type TEXT NOT NULL DEFAULT 'management',
    period_from DATE,
    period_to DATE,
    entity_filter TEXT,
    transaction_count INTEGER NOT NULL DEFAULT 0,
    report_data JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )\`;
  await sql\`CREATE INDEX IF NOT EXISTS core_report_runs_workspace_idx ON public.core_report_runs (workspace_id, created_at DESC)\`;
  await sql\`CREATE TABLE IF NOT EXISTS public.core_management_workbooks (
    workspace_id UUID NOT NULL REFERENCES public.dc_workspaces(workspace_id) ON DELETE CASCADE,
    workbook_key TEXT NOT NULL,
    file_name TEXT NOT NULL,
    sheets JSONB NOT NULL,
    imported_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (workspace_id, workbook_key)
  )\`;
  await sql\`CREATE TABLE IF NOT EXISTS public.core_source_registry (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES public.dc_workspaces(workspace_id) ON DELETE CASCADE,
    source_key TEXT NOT NULL,
    file_name TEXT NOT NULL,
    source_type TEXT NOT NULL,
    period_from DATE,
    period_to DATE,
    supported_reports TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    authority TEXT NOT NULL DEFAULT 'primary',
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    imported_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (workspace_id, source_key)
  )\`;
  await sql\`CREATE INDEX IF NOT EXISTS core_source_registry_workspace_idx ON public.core_source_registry (workspace_id, period_from, period_to)\`;
}


function buildWorkbookStatements(sheets, periodFrom = '2025-01-01', periodTo = '2025-12-31') {
  if (!sheets || !Array.isArray(sheets.pnl) || !Array.isArray(sheets.cashFlow) || !Array.isArray(sheets.balance)) return null;
  const rows = sheets.pnl.map(x => ({ rowNumber: x.rowNumber, cells: x.cells || [] }));
  const find = label => rows.find(x => String(x.cells?.[0] || '').trim().toLowerCase() === label.toLowerCase());
  const months = ['2025-01','2025-02','2025-03','2025-04','2025-05','2025-06','2025-07','2025-08','2025-09','2025-10','2025-11','2025-12'].filter(period => period + '-01' <= periodTo && period + '-31' >= periodFrom);
  const fullYearSelected = periodFrom <= '2025-01-01' && periodTo >= '2025-12-31';
  const metrics = [
    ['revenue','ОБЩАЯ ВЫРУЧКА'],['costOfSales','СЕБЕСТОИМОСТЬ ОБЩАЯ'],
    ['grossProfit','МАРЖИНАЛЬНАЯ ПРИБЫЛЬ'],['operatingProfit','Операционная прибыль'],
    ['operatingProfitWithOther','Операционная прибыль с учетом маркетинговой выручки и прочего прихода'],
    ['capex','КАПИТАЛЬНЫЕ ВЛОЖЕНИЯ'],['profitAfterCapex','ПРИБЫЛЬ ПОСЛЕ КАП.ВЛОЖЕНИЙ']
  ];
  const number = value => typeof value === 'number' && Number.isFinite(value) ? value : null;
  const pnl = metrics.map(([key,label]) => {
    const row=find(label); if(!row)return {key,label,annualPlan:null,annualFact:null,monthly:months.map(period=>({period,plan:null,fact:null}))};
    const c=row.cells;
    return {key,label,annualPlan:number(c[49]),annualFact:number(c[51]),
      monthly:months.map((period,i)=>({period,plan:number(c[1+i*4]),fact:number(c[3+i*4])}))};
  });
  const cfRows=sheets.cashFlow.map(x=>({rowNumber:x.rowNumber,cells:x.cells||[]})).filter(x=>x.cells[0]);
  const balanceRows=sheets.balance.map(x=>({rowNumber:x.rowNumber,cells:x.cells||[]})).filter(x=>x.cells[1]);
  return {source:'ОПУ 2025_КЛЁВО / ДДС 2025_КЛЁВО / Баланс',period:'2025-01-01..2025-12-31',
    sheets:{pnlRows:rows.length,cashFlowRows:cfRows.length,balanceRows:balanceRows.length},
    pnl, cashFlow:cfRows, balance:balanceRows};
}

function validateMapping(input) {
  const code = String(input?.code || '').trim();
  const account = allowedAccounts.get(code);
  if (!account) throw new Error('Unknown management account code: ' + code);
  return {
    code,
    name: String(input.name || account.name),
    type: String(input.type || account.type),
    activity: String(input.activity || (account.report === 'balance' ? 'balance' : 'operating')),
    source: String(input.source || 'manual').slice(0, 40),
    confidence: Number.isFinite(Number(input.confidence)) ? Math.max(0, Math.min(1, Number(input.confidence))) : null,
    reason: String(input.reason || '').slice(0, 1000)
  };
}

function applyMappings(transactions, mappings) {
  const byKey = new Map(mappings.filter(m => m.approved).map(m => [m.transaction_key, m]));
  return transactions.map((tx, index) => {
    const key = String(tx.id || tx.fingerprint || 'legacy-' + index);
    const m = byKey.get(key);
    if (!m) return tx;
    return { ...tx, managementAccountOverride: {
      code: m.account_code, name: m.account_name, type: m.account_type,
      activity: m.activity, source: m.source, reason: m.reason
    }};
  });
}

async function readWorkspace(sql, workspaceId, token) {
  const rows = await sql\`SELECT workspace_id, token_hash, payload
    FROM public.dc_workspaces WHERE workspace_id = \${workspaceId}::uuid LIMIT 1\`;
  const workspace = rows[0];
  if (!workspace || !workspaceTokenMatches(workspace.token_hash, token)) return null;
  const payload = workspace.payload || { transactions: [], rules: [], imports: [] };
  const normalizedRows = await sql`SELECT transaction_key, transaction_date, amount, currency, direction,
      counterparty_name, description, reference, category_name, status, confidence, source, fingerprint, source_data
    FROM public.dc_transactions
    WHERE workspace_id = ${workspaceId}::uuid
    ORDER BY transaction_date ASC NULLS LAST, transaction_key ASC`;
  const transactions = normalizedRows.length
    ? normalizedRows.map(row => ({
        ...(row.source_data && typeof row.source_data === 'object' ? row.source_data : {}),
        id: row.transaction_key,
        date: row.transaction_date || row.source_data?.date || '',
        amount: Number(row.amount) || 0,
        currency: row.currency && !['—', '-'].includes(row.currency) ? row.currency : (row.source_data?.currency || ''),
        direction: row.direction || row.source_data?.direction || '',
        counterparty: row.counterparty_name || row.source_data?.counterparty || '',
        description: row.description || row.source_data?.description || '',
        reference: row.reference || row.source_data?.reference || '',
        category: row.category_name || row.source_data?.category || '',
        status: row.status || row.source_data?.status || '',
        confidence: row.confidence || row.source_data?.confidence || '',
        source: row.source || row.source_data?.source || '',
        fingerprint: row.fingerprint || row.source_data?.fingerprint || ''
      }))
    : (Array.isArray(payload.transactions) ? payload.transactions : []);
  const mappingRows = await sql`SELECT transaction_key, account_code, account_name, account_type, activity, source, confidence, reason, approved
    FROM public.core_account_mappings WHERE workspace_id = ${workspaceId}::uuid`;
  return { payload: { ...payload, transactions }, mappingRows, dataSource: normalizedRows.length ? 'Neon normalized ledger' : 'Neon workspace payload' };
}

async function suggestWithAI(transactions) {
  const apiKey = process.env.OPENROUTER_API_KEY || '';
  if (!apiKey) return { available: false, reason: 'OPENROUTER_API_KEY is not configured in Vercel environment variables.' };
  const model = process.env.CORE_AI_MODEL || 'openai/gpt-4o-mini';
  const candidates = transactions.slice(0, 80).map((t, index) => ({
    transactionId: String(t.id || t.fingerprint || 'legacy-' + index),
    date: t.date, amount: t.amount, currency: t.currency,
    operationType: t.operationType, counterparty: t.counterparty,
    description: t.description, category: t.category, role: t.role,
    source: t.source
  }));
  const system = [
    'You are a management-accounting transaction classification assistant.',
    'Classify bank transactions for a restaurant/hospitality business.',
    'Never change amounts, dates, currency, or transaction identity.',
    'Do not classify loan principal, owner capital, deposits, or own-account transfers as P&L revenue or expense.',
    'Separate capital expenditure from operating expenses. Food and beverage purchases are cost of sales.',
    'Use only the supplied account codes. If evidence is insufficient, return code 9900 and low confidence.',
    'Return strict JSON only: {"suggestions":[{"transactionId":"...","code":"...","confidence":0.0,"reason":"..."}]}.'
  ].join(' ');
  const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json', 'HTTP-Referer': 'https://nifinance.space', 'X-Title': 'NIFINANCE Core' },
    body: JSON.stringify({
      model,
      temperature: 0.1,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: system + ' Accounts: ' + accountList.map(a => a.code + ' ' + a.name + ' [' + a.type + ']').join('; ') },
        { role: 'user', content: JSON.stringify(candidates) }
      ]
    })
  });
  const raw = await response.text();
  if (!response.ok) throw new Error('AI provider error (' + response.status + '): ' + raw.slice(0, 500));
  const envelope = JSON.parse(raw);
  const text = envelope.choices?.[0]?.message?.content || '{}';
  const parsed = JSON.parse(text);
  const validIds = new Set(candidates.map(x => x.transactionId));
  const suggestions = (Array.isArray(parsed.suggestions) ? parsed.suggestions : []).flatMap(item => {
    const account = allowedAccounts.get(String(item.code || ''));
    if (!account || !validIds.has(String(item.transactionId))) return [];
    const mappedType = account.code === '1500' || account.code === '1100' || account.code === '1300' ? 'investing' : (['2300','2500','3000','3100'].includes(account.code) ? 'financing' : account.type);
    return [{ transactionId: String(item.transactionId), code: account.code, name: account.name, type: mappedType,
      activity: account.code === '1500' || account.code === '1100' || account.code === '1300' ? 'investing' : (['2300','2500','3000','3100'].includes(account.code) ? 'financing' : 'operating'),
      confidence: Math.max(0, Math.min(1, Number(item.confidence) || 0)),
      reason: String(item.reason || '').slice(0, 500), approved: false }];
  });
  return { available: true, model, suggestions };
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (!process.env.DATABASE_URL) return send(res, 503, { error: 'Database connection is not configured', code: 'DATABASE_NOT_CONFIGURED' });
  if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return send(res, 405, { error: 'Method not allowed' }); }
  const workspaceId = req.headers['x-workspace-id'];
  const token = req.headers['x-workspace-token'];
  if (!isWorkspaceId(workspaceId) || !isWorkspaceToken(token)) return send(res, 401, { error: 'Valid workspace credentials are required' });

  try {
    const sql = neon(process.env.DATABASE_URL);
    await ensureCoreSchema(sql);
    const workspace = await readWorkspace(sql, workspaceId, token);
    if (!workspace) return send(res, 401, { error: 'Workspace credentials were not accepted' });
    const transactions = Array.isArray(workspace.payload.transactions) ? workspace.payload.transactions : [];
    const action = req.body?.action || 'generate';

    if (action === 'import-management-workbook') {
      const sheets = req.body?.sheets;
      if (!sheets || !['pnl','cashFlow','balance'].every(k => Array.isArray(sheets[k]) && sheets[k].length)) {
        return send(res, 400, { error: 'Workbook must contain ОПУ 2025_КЛЁВО, ДДС 2025_КЛЁВО and Баланс sheets.' });
      }
      const totalRows = ['pnl','cashFlow','balance'].reduce((n,k)=>n+sheets[k].length,0);
      if (totalRows > 2500) return send(res, 413, { error: 'Workbook contains too many rows.' });
      const fileName = String(req.body?.fileName || 'KLEVO management workbook').slice(0,255);
      const key = 'klevo-management-2025';
      await sql`INSERT INTO public.core_management_workbooks (workspace_id, workbook_key, file_name, sheets, imported_at)
        VALUES (${workspaceId}::uuid, ${key}, ${fileName}, ${JSON.stringify(sheets)}::jsonb, NOW())
        ON CONFLICT (workspace_id, workbook_key) DO UPDATE SET
          file_name = EXCLUDED.file_name, sheets = EXCLUDED.sheets, imported_at = NOW()`;

      await sql\`INSERT INTO public.core_source_registry
        (workspace_id, source_key, file_name, source_type, period_from, period_to, supported_reports, authority, metadata, imported_at)
        VALUES (${workspaceId}::uuid, ${key}, ${fileName}, 'management_workbook', '2025-01-01', '2025-12-31',
          ARRAY['pnl','cash_flow','balance_sheet']::TEXT[], 'primary',
          ${JSON.stringify({ sheets: ['ОПУ 2025_КЛЁВО','ДДС 2025_КЛЁВО','Баланс'], currency: 'RUB', basis: 'management', description: 'Управленческая книга: план/факт ОПУ, управленческий ДДС и остатки баланса.' })}::jsonb, NOW())
        ON CONFLICT (workspace_id, source_key) DO UPDATE SET file_name=EXCLUDED.file_name,
          source_type=EXCLUDED.source_type, period_from=EXCLUDED.period_from, period_to=EXCLUDED.period_to,
          supported_reports=EXCLUDED.supported_reports, authority=EXCLUDED.authority,
          metadata=EXCLUDED.metadata, imported_at=NOW()\`;
      return send(res, 200, { ok:true, fileName, totalRows,
        sheets:{pnl:sheets.pnl.length,cashFlow:sheets.cashFlow.length,balance:sheets.balance.length},
        importedAt:new Date().toISOString() });
    }

    if (action === 'generate') {
      const mapped = applyMappings(transactions, workspace.mappingRows);
      const from = req.body?.from || '';
      const to = req.body?.to || '';
      const organization = String(req.body?.organization || '');
      const scoped = organization ? mapped.filter(t => String(t.organization || '').trim() === organization) : mapped;

      const report = buildPeriodReports(scoped, { from, to });
      const sourceRows = await sql\`SELECT file_name, sheets, imported_at FROM public.core_management_workbooks WHERE workspace_id = ${workspaceId}::uuid AND workbook_key = 'klevo-management-2025' LIMIT 1\`;
      const catalogRows = await sql\`SELECT source_key, file_name, source_type, period_from, period_to, supported_reports, authority, metadata, imported_at
        FROM public.core_source_registry WHERE workspace_id = ${workspaceId}::uuid ORDER BY imported_at DESC\`;
      const requestedFrom = from || report.from || '0001-01-01';
      const requestedTo = to || report.to || '9999-12-31';
      const overlaps = (a,b) => (!a || String(a) <= requestedTo) && (!b || String(b) >= requestedFrom);
      const catalog = catalogRows.map(s => ({key:s.source_key,fileName:s.file_name,type:s.source_type,periodFrom:s.period_from,
        periodTo:s.period_to,supportedReports:s.supported_reports||[],authority:s.authority,metadata:s.metadata||{},
        importedAt:s.imported_at,selected:overlaps(s.period_from,s.period_to),
        selectionReason:overlaps(s.period_from,s.period_to)?'Период источника пересекается с периодом отчёта.':'Источник не используется: период не пересекается с отчётом.'}));
      const workbookSelected = catalog.some(s=>s.key==='klevo-management-2025' && s.selected);
      const bankRows = await sql\`SELECT COUNT(*)::int AS row_count, MIN(transaction_date) AS period_from,
        MAX(transaction_date) AS period_to, ARRAY_REMOVE(ARRAY_AGG(DISTINCT currency), NULL) AS currencies
        FROM public.dc_transactions WHERE workspace_id=${workspaceId}::uuid
        AND (source_data->>'sourceType'='bank_statement' OR source='bank_statement')\`;
      const bank = bankRows[0] || {};
      const bankSelected = Number(bank.row_count||0)>0 && overlaps(bank.period_from,bank.period_to);
      report.sourceAnalysis = {period:{from:report.from,to:report.to},sources:[
        ...(bankSelected?[{key:'bank-ledger',type:'bank_statement',fileName:'Банковские выписки / нормализованный реестр',
          periodFrom:bank.period_from,periodTo:bank.period_to,rowCount:Number(bank.row_count),currencies:bank.currencies||[],
          supports:['cash_flow','cash_basis_pnl'],selected:true,
          reason:'Используется для фактического движения денег и кассового приближения P&L.'}]:[]),
        ...catalog.map(s=>({...s,supports:s.supportedReports}))],
        rules:[
          'Банковская выписка подтверждает факт движения денег, дату, сумму и валюту; сама по себе не подтверждает начисленный доход или расход.',
          'ОПУ является источником управленческого дохода, себестоимости, расходов и прибыли; банковские платежи не подменяют начисления.',
          'ДДС берётся из управленческого листа ДДС, если он покрывает период; иначе строится по банковским операциям с явной пометкой о кассовой основе.',
          'Баланс берётся из листа баланса на отчётную дату; выписка подтверждает только денежную часть баланса при наличии остатков.',
          'Источники с непересекающимися периодами не включаются в расчёт выбранного периода.'
        ]};
      if (sourceRows[0] && workbookSelected) report.managementSource = {fileName:sourceRows[0].file_name,importedAt:sourceRows[0].imported_at,statements:buildWorkbookStatements(sourceRows[0].sheets, requestedFrom, requestedTo)};
      report.managementSourceAvailable = Boolean(sourceRows[0] && workbookSelected);
import { neon } from '@neondatabase/serverless';
import { workspaceTokenMatches, isWorkspaceId, isWorkspaceToken } from './_lib/workspace-auth.js';
import { buildPeriodReports } from '../src/financial-reports.js';
import { MANAGEMENT_CHART, LEGACY_KBS_ACCOUNTS } from '../src/management-chart-of-accounts.js';
import { buildSourceCatalog, selectReportSources } from '../src/source-intelligence.js';

const send = (res, status, body) => res.status(status).json(body);
const accountList = [...LEGACY_KBS_ACCOUNTS, ...MANAGEMENT_CHART];
const allowedAccounts = new Map(accountList.map(a => [String(a.code), a]));

async function ensureCoreSchema(sql) {
  await sql\`CREATE TABLE IF NOT EXISTS public.core_account_mappings (
    workspace_id UUID NOT NULL REFERENCES public.dc_workspaces(workspace_id) ON DELETE CASCADE,
    transaction_key TEXT NOT NULL,
    account_code TEXT NOT NULL,
    account_name TEXT NOT NULL,
    account_type TEXT NOT NULL,
    activity TEXT NOT NULL DEFAULT 'operating',
    source TEXT NOT NULL DEFAULT 'manual',
    confidence NUMERIC(5,4),
    reason TEXT,
    approved BOOLEAN NOT NULL DEFAULT FALSE,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (workspace_id, transaction_key)
  )\`;
  await sql\`CREATE TABLE IF NOT EXISTS public.core_report_runs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES public.dc_workspaces(workspace_id) ON DELETE CASCADE,
    report_type TEXT NOT NULL DEFAULT 'management',
    period_from DATE,
    period_to DATE,
    entity_filter TEXT,
    transaction_count INTEGER NOT NULL DEFAULT 0,
    report_data JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )\`;
  await sql\`CREATE INDEX IF NOT EXISTS core_report_runs_workspace_idx ON public.core_report_runs (workspace_id, created_at DESC)\`;
  await sql\`CREATE TABLE IF NOT EXISTS public.core_management_workbooks (
    workspace_id UUID NOT NULL REFERENCES public.dc_workspaces(workspace_id) ON DELETE CASCADE,
    workbook_key TEXT NOT NULL,
    file_name TEXT NOT NULL,
    sheets JSONB NOT NULL,
    imported_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (workspace_id, workbook_key)
  )\`;
  await sql\`CREATE TABLE IF NOT EXISTS public.core_source_registry (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES public.dc_workspaces(workspace_id) ON DELETE CASCADE,
    source_key TEXT NOT NULL,
    file_name TEXT NOT NULL,
    source_type TEXT NOT NULL,
    period_from DATE,
    period_to DATE,
    supported_reports TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    authority TEXT NOT NULL DEFAULT 'primary',
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    imported_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (workspace_id, source_key)
  )\`;
  await sql\`CREATE INDEX IF NOT EXISTS core_source_registry_workspace_idx ON public.core_source_registry (workspace_id, period_from, period_to)\`;
}


function buildWorkbookStatements(sheets, periodFrom = '2025-01-01', periodTo = '2025-12-31') {
  if (!sheets || !Array.isArray(sheets.pnl) || !Array.isArray(sheets.cashFlow) || !Array.isArray(sheets.balance)) return null;
  const rows = sheets.pnl.map(x => ({ rowNumber: x.rowNumber, cells: x.cells || [] }));
  const find = label => rows.find(x => String(x.cells?.[0] || '').trim().toLowerCase() === label.toLowerCase());
  const months = ['2025-01','2025-02','2025-03','2025-04','2025-05','2025-06','2025-07','2025-08','2025-09','2025-10','2025-11','2025-12'].filter(period => period + '-01' <= periodTo && period + '-31' >= periodFrom);
  const fullYearSelected = periodFrom <= '2025-01-01' && periodTo >= '2025-12-31';
  const metrics = [
    ['revenue','ОБЩАЯ ВЫРУЧКА'],['costOfSales','СЕБЕСТОИМОСТЬ ОБЩАЯ'],
    ['grossProfit','МАРЖИНАЛЬНАЯ ПРИБЫЛЬ'],['operatingProfit','Операционная прибыль'],
    ['operatingProfitWithOther','Операционная прибыль с учетом маркетинговой выручки и прочего прихода'],
    ['capex','КАПИТАЛЬНЫЕ ВЛОЖЕНИЯ'],['profitAfterCapex','ПРИБЫЛЬ ПОСЛЕ КАП.ВЛОЖЕНИЙ']
  ];
  const number = value => typeof value === 'number' && Number.isFinite(value) ? value : null;
  const pnl = metrics.map(([key,label]) => {
    const row=find(label); if(!row)return {key,label,annualPlan:null,annualFact:null,monthly:months.map(period=>({period,plan:null,fact:null}))};
    const c=row.cells;
    return {key,label,annualPlan:number(c[49]),annualFact:number(c[51]),
      monthly:months.map((period,i)=>({period,plan:number(c[1+i*4]),fact:number(c[3+i*4])}))};
  });
  const cfRows=sheets.cashFlow.map(x=>({rowNumber:x.rowNumber,cells:x.cells||[]})).filter(x=>x.cells[0]);
  const balanceRows=sheets.balance.map(x=>({rowNumber:x.rowNumber,cells:x.cells||[]})).filter(x=>x.cells[1]);
  return {source:'ОПУ 2025_КЛЁВО / ДДС 2025_КЛЁВО / Баланс',period:'2025-01-01..2025-12-31',
    sheets:{pnlRows:rows.length,cashFlowRows:cfRows.length,balanceRows:balanceRows.length},
    pnl, cashFlow:cfRows, balance:balanceRows};
}

function validateMapping(input) {
  const code = String(input?.code || '').trim();
  const account = allowedAccounts.get(code);
  if (!account) throw new Error('Unknown management account code: ' + code);
  return {
    code,
    name: String(input.name || account.name),
    type: String(input.type || account.type),
    activity: String(input.activity || (account.report === 'balance' ? 'balance' : 'operating')),
    source: String(input.source || 'manual').slice(0, 40),
    confidence: Number.isFinite(Number(input.confidence)) ? Math.max(0, Math.min(1, Number(input.confidence))) : null,
    reason: String(input.reason || '').slice(0, 1000)
  };
}

function applyMappings(transactions, mappings) {
  const byKey = new Map(mappings.filter(m => m.approved).map(m => [m.transaction_key, m]));
  return transactions.map((tx, index) => {
    const key = String(tx.id || tx.fingerprint || 'legacy-' + index);
    const m = byKey.get(key);
    if (!m) return tx;
    return { ...tx, managementAccountOverride: {
      code: m.account_code, name: m.account_name, type: m.account_type,
      activity: m.activity, source: m.source, reason: m.reason
    }};
  });
}

async function readWorkspace(sql, workspaceId, token) {
  const rows = await sql\`SELECT workspace_id, token_hash, payload
    FROM public.dc_workspaces WHERE workspace_id = \${workspaceId}::uuid LIMIT 1\`;
  const workspace = rows[0];
  if (!workspace || !workspaceTokenMatches(workspace.token_hash, token)) return null;
  const payload = workspace.payload || { transactions: [], rules: [], imports: [] };
  const normalizedRows = await sql`SELECT transaction_key, transaction_date, amount, currency, direction,
      counterparty_name, description, reference, category_name, status, confidence, source, fingerprint, source_data
    FROM public.dc_transactions
    WHERE workspace_id = ${workspaceId}::uuid
    ORDER BY transaction_date ASC NULLS LAST, transaction_key ASC`;
  const transactions = normalizedRows.length
    ? normalizedRows.map(row => ({
        ...(row.source_data && typeof row.source_data === 'object' ? row.source_data : {}),
        id: row.transaction_key,
        date: row.transaction_date || row.source_data?.date || '',
        amount: Number(row.amount) || 0,
        currency: row.currency && !['—', '-'].includes(row.currency) ? row.currency : (row.source_data?.currency || ''),
        direction: row.direction || row.source_data?.direction || '',
        counterparty: row.counterparty_name || row.source_data?.counterparty || '',
        description: row.description || row.source_data?.description || '',
        reference: row.reference || row.source_data?.reference || '',
        category: row.category_name || row.source_data?.category || '',
        status: row.status || row.source_data?.status || '',
        confidence: row.confidence || row.source_data?.confidence || '',
        source: row.source || row.source_data?.source || '',
        fingerprint: row.fingerprint || row.source_data?.fingerprint || ''
      }))
    : (Array.isArray(payload.transactions) ? payload.transactions : []);
  const mappingRows = await sql`SELECT transaction_key, account_code, account_name, account_type, activity, source, confidence, reason, approved
    FROM public.core_account_mappings WHERE workspace_id = ${workspaceId}::uuid`;
  return { payload: { ...payload, transactions }, mappingRows, dataSource: normalizedRows.length ? 'Neon normalized ledger' : 'Neon workspace payload' };
}

async function suggestWithAI(transactions) {
  const apiKey = process.env.OPENROUTER_API_KEY || '';
  if (!apiKey) return { available: false, reason: 'OPENROUTER_API_KEY is not configured in Vercel environment variables.' };
  const model = process.env.CORE_AI_MODEL || 'openai/gpt-4o-mini';
  const candidates = transactions.slice(0, 80).map((t, index) => ({
    transactionId: String(t.id || t.fingerprint || 'legacy-' + index),
    date: t.date, amount: t.amount, currency: t.currency,
    operationType: t.operationType, counterparty: t.counterparty,
    description: t.description, category: t.category, role: t.role,
    source: t.source
  }));
  const system = [
    'You are a management-accounting transaction classification assistant.',
    'Classify bank transactions for a restaurant/hospitality business.',
    'Never change amounts, dates, currency, or transaction identity.',
    'Do not classify loan principal, owner capital, deposits, or own-account transfers as P&L revenue or expense.',
    'Separate capital expenditure from operating expenses. Food and beverage purchases are cost of sales.',
    'Use only the supplied account codes. If evidence is insufficient, return code 9900 and low confidence.',
    'Return strict JSON only: {"suggestions":[{"transactionId":"...","code":"...","confidence":0.0,"reason":"..."}]}.'
  ].join(' ');
  const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json', 'HTTP-Referer': 'https://nifinance.space', 'X-Title': 'NIFINANCE Core' },
    body: JSON.stringify({
      model,
      temperature: 0.1,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: system + ' Accounts: ' + accountList.map(a => a.code + ' ' + a.name + ' [' + a.type + ']').join('; ') },
        { role: 'user', content: JSON.stringify(candidates) }
      ]
    })
  });
  const raw = await response.text();
  if (!response.ok) throw new Error('AI provider error (' + response.status + '): ' + raw.slice(0, 500));
  const envelope = JSON.parse(raw);
  const text = envelope.choices?.[0]?.message?.content || '{}';
  const parsed = JSON.parse(text);
  const validIds = new Set(candidates.map(x => x.transactionId));
  const suggestions = (Array.isArray(parsed.suggestions) ? parsed.suggestions : []).flatMap(item => {
    const account = allowedAccounts.get(String(item.code || ''));
    if (!account || !validIds.has(String(item.transactionId))) return [];
    const mappedType = account.code === '1500' || account.code === '1100' || account.code === '1300' ? 'investing' : (['2300','2500','3000','3100'].includes(account.code) ? 'financing' : account.type);
    return [{ transactionId: String(item.transactionId), code: account.code, name: account.name, type: mappedType,
      activity: account.code === '1500' || account.code === '1100' || account.code === '1300' ? 'investing' : (['2300','2500','3000','3100'].includes(account.code) ? 'financing' : 'operating'),
      confidence: Math.max(0, Math.min(1, Number(item.confidence) || 0)),
      reason: String(item.reason || '').slice(0, 500), approved: false }];
  });
  return { available: true, model, suggestions };
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (!process.env.DATABASE_URL) return send(res, 503, { error: 'Database connection is not configured', code: 'DATABASE_NOT_CONFIGURED' });
  if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return send(res, 405, { error: 'Method not allowed' }); }
  const workspaceId = req.headers['x-workspace-id'];
  const token = req.headers['x-workspace-token'];
  if (!isWorkspaceId(workspaceId) || !isWorkspaceToken(token)) return send(res, 401, { error: 'Valid workspace credentials are required' });

  try {
    const sql = neon(process.env.DATABASE_URL);
    await ensureCoreSchema(sql);
    const workspace = await readWorkspace(sql, workspaceId, token);
    if (!workspace) return send(res, 401, { error: 'Workspace credentials were not accepted' });
    const transactions = Array.isArray(workspace.payload.transactions) ? workspace.payload.transactions : [];
    const action = req.body?.action || 'generate';

    if (action === 'import-management-workbook') {
      const sheets = req.body?.sheets;
      if (!sheets || !['pnl','cashFlow','balance'].every(k => Array.isArray(sheets[k]) && sheets[k].length)) {
        return send(res, 400, { error: 'Workbook must contain ОПУ 2025_КЛЁВО, ДДС 2025_КЛЁВО and Баланс sheets.' });
      }
      const totalRows = ['pnl','cashFlow','balance'].reduce((n,k)=>n+sheets[k].length,0);
      if (totalRows > 2500) return send(res, 413, { error: 'Workbook contains too many rows.' });
      const fileName = String(req.body?.fileName || 'KLEVO management workbook').slice(0,255);
      const key = 'klevo-management-2025';
      await sql`INSERT INTO public.core_management_workbooks (workspace_id, workbook_key, file_name, sheets, imported_at)
        VALUES (${workspaceId}::uuid, ${key}, ${fileName}, ${JSON.stringify(sheets)}::jsonb, NOW())
        ON CONFLICT (workspace_id, workbook_key) DO UPDATE SET
          file_name = EXCLUDED.file_name, sheets = EXCLUDED.sheets, imported_at = NOW()`;

      await sql\`INSERT INTO public.core_source_registry
        (workspace_id, source_key, file_name, source_type, period_from, period_to, supported_reports, authority, metadata, imported_at)
        VALUES (${workspaceId}::uuid, ${key}, ${fileName}, 'management_workbook', '2025-01-01', '2025-12-31',
          ARRAY['pnl','cash_flow','balance_sheet']::TEXT[], 'primary',
          ${JSON.stringify({ sheets: ['ОПУ 2025_КЛЁВО','ДДС 2025_КЛЁВО','Баланс'], currency: 'RUB', basis: 'management', description: 'Управленческая книга: план/факт ОПУ, управленческий ДДС и остатки баланса.' })}::jsonb, NOW())
        ON CONFLICT (workspace_id, source_key) DO UPDATE SET file_name=EXCLUDED.file_name,
          source_type=EXCLUDED.source_type, period_from=EXCLUDED.period_from, period_to=EXCLUDED.period_to,
          supported_reports=EXCLUDED.supported_reports, authority=EXCLUDED.authority,
          metadata=EXCLUDED.metadata, imported_at=NOW()\`;
      return send(res, 200, { ok:true, fileName, totalRows,
        sheets:{pnl:sheets.pnl.length,cashFlow:sheets.cashFlow.length,balance:sheets.balance.length},
        importedAt:new Date().toISOString() });
    }

    if (action === 'generate') {
      const mapped = applyMappings(transactions, workspace.mappingRows);
      const from = req.body?.from || '';
      const to = req.body?.to || '';
      const organization = String(req.body?.organization || '');
      const scoped = organization ? mapped.filter(t => String(t.organization || '').trim() === organization) : mapped;

      const report = buildPeriodReports(scoped, { from, to });
      const sourceRows = await sql\`SELECT file_name, sheets, imported_at FROM public.core_management_workbooks WHERE workspace_id = ${workspaceId}::uuid AND workbook_key = 'klevo-management-2025' LIMIT 1\`;
      const catalogRows = await sql\`SELECT source_key, file_name, source_type, period_from, period_to, supported_reports, authority, metadata, imported_at
        FROM public.core_source_registry WHERE workspace_id = ${workspaceId}::uuid ORDER BY imported_at DESC\`;
      const requestedFrom = from || report.from || '0001-01-01';
      const requestedTo = to || report.to || '9999-12-31';
      const overlaps = (a,b) => (!a || String(a) <= requestedTo) && (!b || String(b) >= requestedFrom);
      const catalog = catalogRows.map(s => ({key:s.source_key,fileName:s.file_name,type:s.source_type,periodFrom:s.period_from,
        periodTo:s.period_to,supportedReports:s.supported_reports||[],authority:s.authority,metadata:s.metadata||{},
        importedAt:s.imported_at,selected:overlaps(s.period_from,s.period_to),
        selectionReason:overlaps(s.period_from,s.period_to)?'Период источника пересекается с периодом отчёта.':'Источник не используется: период не пересекается с отчётом.'}));
      const workbookSelected = catalog.some(s=>s.key==='klevo-management-2025' && s.selected);
      const bankRows = await sql\`SELECT COUNT(*)::int AS row_count, MIN(transaction_date) AS period_from,
        MAX(transaction_date) AS period_to, ARRAY_REMOVE(ARRAY_AGG(DISTINCT currency), NULL) AS currencies
        FROM public.dc_transactions WHERE workspace_id=${workspaceId}::uuid
        AND (source_data->>'sourceType'='bank_statement' OR source='bank_statement')\`;
      const bank = bankRows[0] || {};
      const bankSelected = Number(bank.row_count||0)>0 && overlaps(bank.period_from,bank.period_to);
      report.sourceAnalysis = {period:{from:report.from,to:report.to},sources:[
        ...(bankSelected?[{key:'bank-ledger',type:'bank_statement',fileName:'Банковские выписки / нормализованный реестр',
          periodFrom:bank.period_from,periodTo:bank.period_to,rowCount:Number(bank.row_count),currencies:bank.currencies||[],
          supports:['cash_flow','cash_basis_pnl'],selected:true,
          reason:'Используется для фактического движения денег и кассового приближения P&L.'}]:[]),
        ...catalog.map(s=>({...s,supports:s.supportedReports}))],
        rules:[
          'Банковская выписка подтверждает факт движения денег, дату, сумму и валюту; сама по себе не подтверждает начисленный доход или расход.',
          'ОПУ является источником управленческого дохода, себестоимости, расходов и прибыли; банковские платежи не подменяют начисления.',
          'ДДС берётся из управленческого листа ДДС, если он покрывает период; иначе строится по банковским операциям с явной пометкой о кассовой основе.',
          'Баланс берётся из листа баланса на отчётную дату; выписка подтверждает только денежную часть баланса при наличии остатков.',
          'Источники с непересекающимися периодами не включаются в расчёт выбранного периода.'
        ]};
      if (sourceRows[0] && workbookSelected) report.managementSource = {fileName:sourceRows[0].file_name,importedAt:sourceRows[0].imported_at,statements:buildWorkbookStatements(sourceRows[0].sheets, requestedFrom, requestedTo)};
      report.managementSourceAvailable = Boolean(sourceRows[0] && workbookSelected);
      const sourceRows = await sql`SELECT file_name, sheets, imported_at FROM public.core_management_workbooks WHERE workspace_id = ${workspaceId}::uuid AND workbook_key = 'klevo-management-2025' LIMIT 1`;
      if (sourceRows[0]) report.managementSource = { fileName: sourceRows[0].file_name, importedAt: sourceRows[0].imported_at, statements: buildWorkbookStatements(sourceRows[0].sheets) };
      const sourceCatalog = buildSourceCatalog(transactions, report.managementSource || null);
      const sourceSelection = selectReportSources(sourceCatalog, { from: report.from || from, to: report.to || to });
      report.sourceCatalog = sourceCatalog;
      report.sourceSelection = sourceSelection;
      for (const source of sourceCatalog) {
      return send(res, 200, {
        report, reportRunId: inserted[0]?.id, generatedAt: inserted[0]?.created_at,
        source: workspace.dataSource, transactionCount: transactions.length,
        mappedCount: workspace.mappingRows.filter(m => m.approved).length,
        aiAvailable: Boolean(process.env.OPENROUTER_API_KEY),
        reviewQueue
      });
    }

    if (action === 'ai-suggest') {
      const candidates = transactions.filter((t, index) => {
        const key = String(t.id || t.fingerprint || 'legacy-' + index);
        const category = String(t.category || '').toLowerCase();
        const needsReview = !t.managementAccountCode || String(t.managementAccountCode) === '9900' || /needs review|unclassified|требует проверки|не определено/.test(category) || String(t.operationType || '').toLowerCase() === 'оплата поставщику';
        return needsReview && !workspace.mappingRows.some(m => m.transaction_key === key && m.approved);
      }).filter(t => !t.managementAccountOverride).slice(0, 80);
      const result = await suggestWithAI(candidates);
      return send(res, 200, result);
    }

    if (action === 'save-mappings') {
      const mappings = Array.isArray(req.body?.mappings) ? req.body.mappings : [];
      if (!mappings.length || mappings.length > 1000) return send(res, 400, { error: 'Provide between 1 and 1000 mappings.' });
      let saved = 0;
      for (const item of mappings) {
        const key = String(item.transactionId || '').trim();
        if (!key || key.length > 500) continue;
        const m = validateMapping(item);
        await sql\`INSERT INTO public.core_account_mappings
          (workspace_id, transaction_key, account_code, account_name, account_type, activity, source, confidence, reason, approved)
          VALUES (\${workspaceId}::uuid, \${key}, \${m.code}, \${m.name}, \${m.type}, \${m.activity}, \${m.source},
            \${m.confidence}, \${m.reason}, TRUE)
          ON CONFLICT (workspace_id, transaction_key) DO UPDATE SET
            account_code = EXCLUDED.account_code, account_name = EXCLUDED.account_name,
            account_type = EXCLUDED.account_type, activity = EXCLUDED.activity, source = EXCLUDED.source,
            confidence = EXCLUDED.confidence, reason = EXCLUDED.reason, approved = TRUE, updated_at = NOW()\`;
        saved++;
      }
      await sql`INSERT INTO public.dc_audit_log (workspace_id, entity_type, entity_key, action, details)
        VALUES (${workspaceId}::uuid, 'account_mapping', NULL, 'approve_core_account_mappings',
          ${JSON.stringify({ saved, source: 'core-reporting-engine', at: new Date().toISOString() })}::jsonb)`;
      return send(res, 200, { ok: true, saved });
    }

    return send(res, 400, { error: 'Unsupported Core reporting action' });
  } catch (error) {
    console.error('Core reporting engine failed:', error);
    return send(res, 500, { error: error.message || 'Core reporting engine failed' });
  }
}