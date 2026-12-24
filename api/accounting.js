import { randomUUID } from 'node:crypto';
import { neon } from '@neondatabase/serverless';
import { workspaceTokenMatches, isWorkspaceId, isWorkspaceToken } from './_lib/workspace-auth.js';

const send = (res, status, body) => res.status(status).json(body);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const EVENT_TYPES = new Set([
  'sale','customer_receipt','customer_refund','purchase','supplier_payment',
  'payroll','payroll_tax','tax_accrual','tax_payment','loan_issuance',
  'loan_repayment','interest_accrual','interest_payment','asset_acquisition',
  'depreciation','disposal','inventory_movement','owner_contribution',
  'owner_distribution','internal_transfer','fx_exchange','lease',
  'provision','impairment','accrual','prepayment','other'
]);
const ENTRY_TYPES = new Set(['standard','adjustment','accrual','revaluation','closing','opening','reversal','consolidation']);
const ORIGIN_TYPES = new Set(['bank_statement','invoice','contract','payroll','inventory','tax_document','management_workbook','manual','other']);
const validUuid = value => UUID.test(String(value || ''));
const validDate = value => { if (!DATE.test(String(value || ''))) return false; const d = new Date(String(value) + 'T00:00:00Z'); return !Number.isNaN(d.valueOf()) && d.toISOString().slice(0,10) === String(value); };
const cleanText = (value, max = 500) => String(value || '').trim().slice(0, max);

async function authenticate(sql, workspaceId, token) {
  if (!isWorkspaceId(workspaceId) || !isWorkspaceToken(token)) return false;
  const rows = await sql`SELECT token_hash FROM public.dc_workspaces WHERE workspace_id = ${workspaceId}::uuid LIMIT 1`;
  return !!rows[0] && workspaceTokenMatches(rows[0].token_hash, token);
}

function validateLines(lines) {
  if (!Array.isArray(lines) || lines.length < 2 || lines.length > 500) {
    throw new Error('A journal entry must contain between 2 and 500 lines');
  }
  return lines.map((line, index) => {
    if (!validUuid(line?.accountId)) throw new Error('Invalid account ID on line ' + (index + 1));
    const debit = Number(line.debitAmount || 0);
    const credit = Number(line.creditAmount || 0);
    if (!Number.isFinite(debit) || !Number.isFinite(credit) || debit < 0 || credit < 0) {
      throw new Error('Invalid debit or credit amount on line ' + (index + 1));
    }
    if ((debit > 0) === (credit > 0)) throw new Error('Each line must contain exactly one positive side');
    if (Math.max(debit, credit) > 999999999999999999) throw new Error('Amount is outside supported range');
    const currency = cleanText(line.transactionCurrency, 3).toUpperCase();
    if (currency && !/^[A-Z]{3}$/.test(currency)) throw new Error('Currency must be a three-letter code');
    if (line.counterpartyId && !validUuid(line.counterpartyId)) throw new Error('Invalid counterparty ID on line ' + (index + 1));
    const transactionAmount = line.transactionAmount == null ? null : Number(line.transactionAmount);
    const exchangeRate = line.exchangeRate == null ? null : Number(line.exchangeRate);
    if (transactionAmount != null && (!Number.isFinite(transactionAmount) || transactionAmount < 0)) throw new Error('Invalid transaction amount');
    if (exchangeRate != null && (!Number.isFinite(exchangeRate) || exchangeRate <= 0)) throw new Error('Invalid exchange rate');
    if ((transactionAmount == null) !== (!currency)) throw new Error('Transaction amount and currency must be provided together');
    return {
      line_number: index + 1,
      account_id: line.accountId,
      debit_amount: debit,
      credit_amount: credit,
      transaction_currency: currency || null,
      transaction_amount: transactionAmount,
      exchange_rate: exchangeRate,
      counterparty_id: line.counterpartyId || null,
      description: cleanText(line.description, 1000) || null,
      metadata: line.metadata && typeof line.metadata === 'object' && !Array.isArray(line.metadata) ? line.metadata : {}
    };
  });
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return send(res, 405, { error: 'Method not allowed' });
  }
  if (!process.env.DATABASE_URL) return send(res, 503, { error: 'Database connection is not configured' });

  const workspaceId = req.headers['x-workspace-id'];
  const token = req.headers['x-workspace-token'];
  if (!isWorkspaceId(workspaceId) || !isWorkspaceToken(token)) {
    return send(res, 401, { error: 'Valid workspace credentials are required' });
  }

  try {
    const sql = neon(process.env.DATABASE_URL);
    if (!await authenticate(sql, workspaceId, token)) return send(res, 401, { error: 'Workspace credentials were not accepted' });
    const body = req.body || {};
    const action = cleanText(body.action, 60);

    if (action === 'list-books') {
      const [entities, books, periods] = await Promise.all([
        sql`SELECT id,entity_key,legal_name,display_name,country_code,functional_currency,status
          FROM accounting.entities WHERE workspace_id=${workspaceId}::uuid ORDER BY legal_name`,
        sql`SELECT b.id,b.entity_id,b.book_code,b.book_name,b.book_type,b.status,
            s.standard_code,s.standard_name,b.presentation_currency,
            sv.version_label,sv.effective_from AS standard_effective_from,
            (SELECT count(*)::int FROM accounting.accounts a WHERE a.workspace_id=b.workspace_id AND a.book_id=b.id) AS account_count
          FROM accounting.books b JOIN accounting.accounting_standards s ON s.id=b.standard_id
          LEFT JOIN accounting.standard_versions sv ON sv.id=b.standard_version_id
          WHERE b.workspace_id=${workspaceId}::uuid ORDER BY b.created_at,b.book_code`,
        sql`SELECT p.id,p.book_id,p.period_code,p.period_type,p.date_from,p.date_to,p.status
          FROM accounting.periods p WHERE p.workspace_id=${workspaceId}::uuid
          ORDER BY p.date_from DESC LIMIT 500`
      ]);
      return send(res, 200, { entities, books, periods });
    }

    if (action === 'create-entity') {
      const entityKey = cleanText(body.entityKey,80);
      const legalName = cleanText(body.legalName,300);
      const currency = cleanText(body.functionalCurrency,3).toUpperCase();
      const countryCode = cleanText(body.countryCode,2).toUpperCase() || null;
      if (!/^[A-Za-z0-9._-]{2,80}$/.test(entityKey) || !legalName || !/^[A-Z]{3}$/.test(currency)) {
        return send(res, 400, { error: 'entityKey, legalName and a three-letter functionalCurrency are required' });
      }
      const rows = await sql`INSERT INTO accounting.entities(
          workspace_id,entity_key,legal_name,display_name,country_code,functional_currency,created_at,updated_at
        )
        SELECT ${workspaceId}::uuid,${entityKey},${legalName},${cleanText(body.displayName,200) || null},
          ${countryCode},c.currency_code,now(),now()
        FROM accounting.currencies c WHERE c.currency_code=${currency}
        RETURNING id,entity_key,legal_name,country_code,functional_currency,status`;
      if (!rows[0]) return send(res, 400, { error: 'Currency is not configured in the accounting currency registry' });
      return send(res, 201, { entity: rows[0] });
    }

    if (action === 'create-book') {
      if (!validUuid(body.entityId)) return send(res, 400, { error: 'Valid entityId is required' });
      const standardCode = cleanText(body.standardCode,40).toUpperCase();
      const bookCode = cleanText(body.bookCode,80);
      const bookName = cleanText(body.bookName,200);
      const versionId = body.standardVersionId || null;
      const effectiveDate = validDate(body.effectiveDate) ? body.effectiveDate : new Date().toISOString().slice(0,10);
      if (!standardCode || !bookCode || !bookName || (versionId && !validUuid(versionId))) {
        return send(res, 400, { error: 'standardCode, bookCode and bookName are required' });
      }
      const rows = await sql`INSERT INTO accounting.books(
          workspace_id,entity_id,standard_id,standard_version_id,book_code,book_name,book_type,presentation_currency
        )
        SELECT e.workspace_id,e.id,s.id,COALESCE(${versionId}::uuid,(SELECT sv.id FROM accounting.standard_versions sv
          WHERE sv.standard_id=s.id AND (sv.effective_from IS NULL OR sv.effective_from<=${effectiveDate}::date)
            AND (sv.effective_to IS NULL OR sv.effective_to>=${effectiveDate}::date)
          ORDER BY sv.effective_from DESC NULLS LAST LIMIT 1)),${bookCode},${bookName},
          CASE WHEN ${standardCode}='MANAGEMENT' THEN 'management' ELSE 'statutory' END,
          nullif(${cleanText(body.presentationCurrency,3).toUpperCase()},'')::char(3)
        FROM accounting.entities e
        JOIN accounting.accounting_standards s ON s.standard_code=${standardCode} AND s.status='active'
        WHERE e.workspace_id=${workspaceId}::uuid AND e.id=${body.entityId}::uuid
        RETURNING id,entity_id,book_code,book_name,book_type,status`;
      if (!rows[0]) return send(res, 404, { error: 'Entity or accounting standard was not found' });
      return send(res, 201, { book: rows[0] });
    }

    if (action === 'create-period') {
      if (!validUuid(body.bookId) || !validDate(body.dateFrom) || !validDate(body.dateTo) || body.dateFrom > body.dateTo) {
        return send(res, 400, { error: 'Valid bookId, dateFrom and dateTo are required' });
      }
      const periodCode = cleanText(body.periodCode,80);
      if (!periodCode) return send(res, 400, { error: 'periodCode is required' });
      const periodType = ['month','quarter','year','custom'].includes(body.periodType) ? body.periodType : 'custom';
      const rows = await sql`INSERT INTO accounting.periods(workspace_id,book_id,period_code,period_type,date_from,date_to)
        SELECT ${workspaceId}::uuid,b.id,${periodCode},${periodType},${body.dateFrom}::date,${body.dateTo}::date
        FROM accounting.books b
        WHERE b.workspace_id=${workspaceId}::uuid AND b.id=${body.bookId}::uuid AND b.status='active'
        RETURNING id,book_id,period_code,period_type,date_from,date_to,status`;
      if (!rows[0]) return send(res, 404, { error: 'Active book was not found' });
      return send(res, 201, { period: rows[0] });
    }

    if (action === 'create-account') {
      if (!validUuid(body.bookId)) return send(res, 400, { error: 'Valid bookId is required' });
      const accountCode = cleanText(body.accountCode,60);
      const accountName = cleanText(body.accountName,200);
      const accountType = cleanText(body.accountType,40);
      const normalBalance = cleanText(body.normalBalance,10);
      const accountTypes = new Set(['asset','liability','equity','revenue','expense','contra_asset','contra_liability','contra_equity','other_income','other_expense']);
      if (!accountCode || !accountName || !accountTypes.has(accountType) || !['debit','credit'].includes(normalBalance)) {
        return send(res, 400, { error: 'Valid accountCode, accountName, accountType and normalBalance are required' });
      }
      const cashFlowClass = ['operating','investing','financing','non_cash','unclassified'].includes(body.cashFlowClass) ? body.cashFlowClass : null;
      const rows = await sql`INSERT INTO accounting.accounts(
          workspace_id,book_id,account_code,account_name,account_type,normal_balance,
          is_postable,requires_counterparty,requires_currency,cash_flow_class,reporting_tags
        )
        SELECT ${workspaceId}::uuid,b.id,${accountCode},${accountName},${accountType},${normalBalance},
          ${body.isPostable !== false},${body.requiresCounterparty === true},${body.requiresCurrency === true},
          ${cashFlowClass},${JSON.stringify(body.reportingTags || {})}::jsonb
        FROM accounting.books b
        WHERE b.workspace_id=${workspaceId}::uuid AND b.id=${body.bookId}::uuid
        RETURNING id,book_id,account_code,account_name,account_type,normal_balance,is_postable`;
      if (!rows[0]) return send(res, 404, { error: 'Book was not found' });
      return send(res, 201, { account: rows[0] });
    }

    if (action === 'create-source-alias') {
      if (!validUuid(body.entityId)) return send(res, 400, { error: 'Valid entityId is required' });
      const sourceValue = cleanText(body.sourceValue,300);
      const sourceSystem = ['data_center','bank_statement','management_workbook','invoice','other'].includes(body.sourceSystem) ? body.sourceSystem : 'data_center';
      if (!sourceValue) return send(res, 400, { error: 'sourceValue is required' });
      const rows = await sql`INSERT INTO accounting.entity_source_aliases(
          workspace_id,entity_id,source_system,source_value,normalized_value,effective_from,effective_to,status,metadata,created_by
        )
        SELECT ${workspaceId}::uuid,e.id,${sourceSystem},${sourceValue},lower(btrim(${sourceValue})),
          ${body.effectiveFrom || null}::date,${body.effectiveTo || null}::date,'draft',
          ${JSON.stringify(body.metadata || {})}::jsonb,${cleanText(body.actor,120) || null}
        FROM accounting.entities e
        WHERE e.workspace_id=${workspaceId}::uuid AND e.id=${body.entityId}::uuid
        RETURNING id,entity_id,source_system,source_value,status,effective_from,effective_to`;
      if (!rows[0]) return send(res, 404, { error: 'Entity was not found' });
      return send(res, 201, { alias: rows[0], note: 'Alias must be approved before source transactions can be assigned to this entity' });
    }

    if (action === 'approve-source-alias') {
      if (!validUuid(body.aliasId)) return send(res, 400, { error: 'Valid aliasId is required' });
      const rows = await sql`
        WITH changed AS (
          UPDATE accounting.entity_source_aliases
          SET status='approved',approved_at=now(),approved_by=${cleanText(body.actor,120) || null}
          WHERE workspace_id=${workspaceId}::uuid AND id=${body.aliasId}::uuid AND status='draft'
          RETURNING id,entity_id,source_system,source_value,status
        ), audit AS (
          INSERT INTO accounting.audit_events(workspace_id,entity_type,entity_id,action,actor_id,after_data)
          SELECT ${workspaceId}::uuid,'entity_source_alias',id,'approved',${cleanText(body.actor,120) || null},
            jsonb_build_object('entity_id',entity_id,'source_system',source_system,'source_value',source_value)
          FROM changed RETURNING id
        )
        SELECT * FROM changed
      `;
      if (!rows[0]) return send(res, 409, { error: 'Alias was not found or is not awaiting approval' });
      return send(res, 200, { alias: rows[0] });
    }

    if (action === 'unlinked-source-transactions') {
      const limit = Math.max(1, Math.min(200, Number(body.limit) || 100));
      const offset = Math.max(0, Number(body.offset) || 0);
      const organization = cleanText(body.organization,300);
      const status = cleanText(body.entityMatchStatus,40);
      const [rows,count] = await Promise.all([
        sql`SELECT source_transaction_id,transaction_key,source_date_raw,source_date_parsed,date_parse_status,
            amount,currency_raw,direction,counterparty_name,description,reference,data_center_category,
            data_center_status,source_organization,source_operation_type,source_role,source_accounting_basis,
            matched_entity_id,entity_match_status
          FROM accounting.v_unlinked_source_transactions
          WHERE workspace_id=${workspaceId}::uuid
            AND (${organization}='' OR source_organization=${organization})
            AND (${status}='' OR entity_match_status=${status})
          ORDER BY source_date_parsed DESC NULLS LAST,transaction_key
          LIMIT ${limit} OFFSET ${offset}`,
        sql`SELECT count(*)::int AS total
          FROM accounting.v_unlinked_source_transactions
          WHERE workspace_id=${workspaceId}::uuid
            AND (${organization}='' OR source_organization=${organization})
            AND (${status}='' OR entity_match_status=${status})`
      ]);
      return send(res, 200, { rows, total: Number(count[0]?.total || 0), limit, offset });
    }

    if (action === 'list-chart-templates') {
      const [charts, statements] = await Promise.all([
        sql`SELECT ct.id,ct.template_code,ct.template_name,ct.version_label,ct.effective_from,ct.effective_to,
            ct.status,ct.source_reference,s.standard_code,s.standard_name,
            count(ta.id)::int AS account_count
          FROM reporting.chart_templates ct
          JOIN accounting.accounting_standards s ON s.id=ct.standard_id
          LEFT JOIN reporting.chart_template_accounts ta ON ta.chart_template_id=ct.id
          WHERE ct.status='active'
          GROUP BY ct.id,s.standard_code,s.standard_name
          ORDER BY s.standard_code,ct.effective_from DESC`,
        sql`SELECT st.id,st.standard_id,s.standard_code,st.statement_code,st.template_code,
            st.template_name,st.version_label,st.effective_from,st.effective_to,st.status,
            count(sl.id)::int AS line_count
          FROM reporting.statement_templates st
          JOIN accounting.accounting_standards s ON s.id=st.standard_id
          LEFT JOIN reporting.statement_lines sl ON sl.template_id=st.id
          WHERE st.status IN ('active','draft')
          GROUP BY st.id,s.standard_code
          ORDER BY s.standard_code,st.statement_code,st.effective_from DESC NULLS LAST`
      ]);
      return send(res, 200, { charts, statements });
    }

    if (action === 'apply-chart-template') {
      if (!validUuid(body.bookId) || !validUuid(body.chartTemplateId) || !validDate(body.effectiveDate)) {
        return send(res, 400, { error: 'Valid bookId, chartTemplateId and effectiveDate are required' });
      }
      const result = await sql`SELECT reporting.apply_chart_template(
        ${workspaceId}::uuid,${body.bookId}::uuid,${body.chartTemplateId}::uuid,
        ${body.effectiveDate}::date,${cleanText(body.actor,120) || 'workspace-user'}
      ) AS account_count`;
      const mappings = await sql`SELECT count(*)::int AS mapping_count
        FROM reporting.account_mappings WHERE workspace_id=${workspaceId}::uuid
          AND book_id=${body.bookId}::uuid AND status='approved'`;
      return send(res, 200, { accountCount: Number(result[0]?.account_count || 0), approvedMappingCount: Number(mappings[0]?.mapping_count || 0) });
    }

    if (action === 'list-statement-templates') {
      if (!validUuid(body.bookId)) return send(res, 400, { error: 'Valid bookId is required' });
      const rows = await sql`SELECT st.id,st.statement_code,st.template_code,st.template_name,
          st.version_label,st.effective_from,st.effective_to,st.status,
          count(sl.id)::int AS line_count
        FROM accounting.books b
        JOIN reporting.statement_templates st ON st.standard_id=b.standard_id
        LEFT JOIN reporting.statement_lines sl ON sl.template_id=st.id
        WHERE b.workspace_id=${workspaceId}::uuid AND b.id=${body.bookId}::uuid
          AND st.status IN ('active','draft')
        GROUP BY st.id
        ORDER BY st.statement_code,st.effective_from DESC NULLS LAST`;
      return send(res, 200, { templates: rows });
    }

    if (action === 'cash-flow-statement') {
      if (!validUuid(body.bookId) || !validUuid(body.templateId) || !validDate(body.dateFrom) || !validDate(body.dateTo) || body.dateFrom > body.dateTo) {
        return send(res, 400, { error: 'Valid bookId, templateId, dateFrom and dateTo are required' });
      }
      const rows = await sql`SELECT * FROM reporting.cash_flow_statement(
        ${workspaceId}::uuid,${body.bookId}::uuid,${body.templateId}::uuid,
        ${body.dateFrom}::date,${body.dateTo}::date
      )`;
      return send(res, 200, { rows, count: rows.length });
    }

    if (action === 'list-source-organizations') {
      const rows = await sql`SELECT lower(btrim(source_data->>'organization')) AS normalized_value,
          min(source_data->>'organization') AS source_value,count(*)::int AS transaction_count,
          min(accounting.try_parse_source_date(transaction_date)) AS first_date,
          max(accounting.try_parse_source_date(transaction_date)) AS last_date
        FROM public.dc_transactions
        WHERE workspace_id=${workspaceId}::uuid
          AND NULLIF(btrim(source_data->>'organization'),'') IS NOT NULL
        GROUP BY lower(btrim(source_data->>'organization'))
        ORDER BY transaction_count DESC`;
      return send(res, 200, { organizations: rows });
    }

    if (action === 'list-source-aliases') {
      const rows = await sql`SELECT a.id,a.entity_id,e.legal_name,a.source_system,a.source_value,
          a.normalized_value,a.status,a.effective_from,a.effective_to,a.approved_at
        FROM accounting.entity_source_aliases a
        JOIN accounting.entities e ON e.workspace_id=a.workspace_id AND e.id=a.entity_id
        WHERE a.workspace_id=${workspaceId}::uuid
        ORDER BY a.created_at DESC`;
      return send(res, 200, { aliases: rows });
    }

    if (action === 'list-management-workbooks') {
      const rows = await sql`SELECT w.workbook_key,w.file_name,w.imported_at,
          l.id AS link_id,l.entity_id,l.source_alias_id,e.legal_name AS entity_name,l.status AS link_status,l.source_note
        FROM public.core_management_workbooks w
        LEFT JOIN accounting.management_workbook_entity_links l
          ON l.workspace_id=w.workspace_id AND l.workbook_key=w.workbook_key
        LEFT JOIN accounting.entities e ON e.workspace_id=l.workspace_id AND e.id=l.entity_id
        WHERE w.workspace_id=${workspaceId}::uuid
        ORDER BY w.imported_at DESC`;
      return send(res, 200, { workbooks: rows });
    }

    if (action === 'create-management-workbook-link') {
      const workbookKey = cleanText(body.workbookKey,120);
      if (!workbookKey || !validUuid(body.entityId) || !validUuid(body.sourceAliasId)) return send(res, 400, { error: 'workbookKey, entityId and sourceAliasId are required' });
      const exists = await sql`SELECT 1 FROM public.core_management_workbooks
        WHERE workspace_id=${workspaceId}::uuid AND workbook_key=${workbookKey} LIMIT 1`;
      if (!exists[0]) return send(res, 404, { error: 'Management workbook was not found' });
      const alias = await sql`SELECT id FROM accounting.entity_source_aliases
        WHERE workspace_id=${workspaceId}::uuid AND entity_id=${body.entityId}::uuid
          AND id=${body.sourceAliasId}::uuid AND source_system='data_center' AND status='approved' LIMIT 1`;
      if (!alias[0]) return send(res, 409, { error: 'Approve a Data Center organization alias for this entity before linking the workbook' });
      const rows = await sql`INSERT INTO accounting.management_workbook_entity_links(
          workspace_id,workbook_key,entity_id,source_alias_id,status,source_note,created_by
        )
        SELECT ${workspaceId}::uuid,${workbookKey},e.id,${body.sourceAliasId}::uuid,'draft',${cleanText(body.sourceNote,1000) || null},${cleanText(body.actor,120) || null}
        FROM accounting.entities e
        WHERE e.workspace_id=${workspaceId}::uuid AND e.id=${body.entityId}::uuid
        RETURNING id,workbook_key,entity_id,status`;
      if (!rows[0]) return send(res, 409, { error: 'Workbook link already exists or entity was not found' });
      return send(res, 201, { link: rows[0] });
    }

    if (action === 'approve-management-workbook-link') {
      if (!validUuid(body.linkId)) return send(res, 400, { error: 'Valid linkId is required' });
      const rows = await sql`
        WITH changed AS (
          UPDATE accounting.management_workbook_entity_links l
          SET status='approved',approved_at=now(),approved_by=${cleanText(body.actor,120) || null}
          WHERE l.workspace_id=${workspaceId}::uuid AND l.id=${body.linkId}::uuid AND l.status='draft'
            AND EXISTS (
              SELECT 1 FROM accounting.entity_source_aliases a
              WHERE a.workspace_id=l.workspace_id AND a.entity_id=l.entity_id
                AND a.id=l.source_alias_id AND a.source_system='data_center' AND a.status='approved'
            )
          RETURNING id,workbook_key,entity_id,status
        ), audit AS (
          INSERT INTO accounting.audit_events(workspace_id,entity_type,entity_id,action,actor_id,after_data)
          SELECT ${workspaceId}::uuid,'management_workbook_link',id,'approved',${cleanText(body.actor,120) || null},
            jsonb_build_object('workbook_key',workbook_key,'entity_id',entity_id)
          FROM changed RETURNING id
        )
        SELECT * FROM changed
      `;
      if (!rows[0]) return send(res, 409, { error: 'Workbook link was not found, is not draft, or lacks an approved source alias' });
      return send(res, 200, { link: rows[0] });
    }

    if (action === 'management-reconciliation') {
      const workbookKey = cleanText(body.workbookKey,120);
      const [monthly,balance] = await Promise.all([
        sql`SELECT * FROM accounting.v_management_bank_reconciliation
          WHERE workspace_id=${workspaceId}::uuid AND (${workbookKey}='' OR workbook_key=${workbookKey})
          ORDER BY workbook_key,period_start`,
        sql`SELECT * FROM accounting.v_management_balance_reconciliation
          WHERE workspace_id=${workspaceId}::uuid AND (${workbookKey}='' OR workbook_key=${workbookKey})
          ORDER BY workbook_key`
      ]);
      return send(res, 200, { monthly, balance });
    }

    if (action === 'list-accounts') {
      if (!validUuid(body.bookId)) return send(res, 400, { error: 'Valid bookId is required' });
      const rows = await sql`SELECT id,account_code,account_name,account_type,normal_balance,is_postable,is_active,
          requires_counterparty,requires_currency,cash_flow_class,reporting_tags
        FROM accounting.accounts WHERE workspace_id=${workspaceId}::uuid AND book_id=${body.bookId}::uuid
        ORDER BY account_code LIMIT 1000`;
      return send(res, 200, { accounts: rows });
    }

    if (action === 'trial-balance') {
      if (!validUuid(body.bookId) || !validDate(body.dateFrom) || !validDate(body.dateTo) || body.dateFrom > body.dateTo) {
        return send(res, 400, { error: 'Valid bookId, dateFrom and dateTo are required' });
      }
      const rows = await sql`SELECT * FROM reporting.trial_balance(
        ${workspaceId}::uuid,${body.bookId}::uuid,${body.dateFrom}::date,${body.dateTo}::date
      )`;
      return send(res, 200, { rows, count: rows.length });
    }

    if (action === 'general-ledger') {
      if (!validUuid(body.bookId) || !validUuid(body.accountId) || !validDate(body.dateFrom) || !validDate(body.dateTo) || body.dateFrom > body.dateTo) {
        return send(res, 400, { error: 'Valid bookId, accountId, dateFrom and dateTo are required' });
      }
      const limit = Math.max(1, Math.min(500, Number(body.limit) || 200));
      const offset = Math.max(0, Number(body.offset) || 0);
      const rows = await sql`SELECT * FROM reporting.general_ledger(
        ${workspaceId}::uuid,${body.bookId}::uuid,${body.accountId}::uuid,${body.dateFrom}::date,${body.dateTo}::date
      ) LIMIT ${limit} OFFSET ${offset}`;
      return send(res, 200, { rows, limit, offset });
    }

    if (action === 'financial-statement') {
      if (!validUuid(body.bookId) || !validUuid(body.templateId) || !validDate(body.dateFrom) || !validDate(body.dateTo) || body.dateFrom > body.dateTo) {
        return send(res, 400, { error: 'Valid bookId, templateId, dateFrom and dateTo are required' });
      }
      const rows = await sql`SELECT * FROM reporting.financial_statement(
        ${workspaceId}::uuid,${body.bookId}::uuid,${body.templateId}::uuid,${body.dateFrom}::date,${body.dateTo}::date
      )`;
      return send(res, 200, { rows, count: rows.length });
    }

    if (action === 'create-statement-template') {
      const standardCode = cleanText(body.standardCode,40).toUpperCase();
      const statementCode = cleanText(body.statementCode,40);
      const templateCode = cleanText(body.templateCode,80);
      const templateName = cleanText(body.templateName,200);
      const versionLabel = cleanText(body.versionLabel,80);
      if (!['income_statement','balance_sheet','cash_flow','changes_in_equity'].includes(statementCode) ||
          !standardCode || !templateCode || !templateName || !versionLabel) {
        return send(res, 400, { error: 'standardCode, valid statementCode, templateCode, templateName and versionLabel are required' });
      }
      if (body.effectiveFrom && !validDate(body.effectiveFrom)) return send(res, 400, { error: 'Invalid effectiveFrom' });
      if (body.effectiveTo && !validDate(body.effectiveTo)) return send(res, 400, { error: 'Invalid effectiveTo' });
      const rows = await sql`INSERT INTO reporting.statement_templates(
          standard_id,statement_code,template_code,template_name,version_label,effective_from,effective_to,status,metadata
        )
        SELECT s.id,${statementCode},${templateCode},${templateName},${versionLabel},
          ${body.effectiveFrom || null}::date,${body.effectiveTo || null}::date,'draft',
          ${JSON.stringify(body.metadata || {})}::jsonb
        FROM accounting.accounting_standards s
        WHERE s.standard_code=${standardCode} AND s.status='active'
        RETURNING id,statement_code,template_code,template_name,version_label,status`;
      if (!rows[0]) return send(res, 404, { error: 'Accounting standard was not found' });
      return send(res, 201, { template: rows[0] });
    }

    if (action === 'create-statement-line') {
      if (!validUuid(body.templateId)) return send(res, 400, { error: 'Valid templateId is required' });
      const lineCode = cleanText(body.lineCode,80);
      const lineLabel = cleanText(body.lineLabel,200);
      const parentLineCode = cleanText(body.parentLineCode,80);
      const lineKind = ['heading','account','subtotal','formula'].includes(body.lineKind) ? body.lineKind : 'account';
      const signMultiplier = Number(body.signMultiplier) === -1 ? -1 : 1;
      if (!lineCode || !lineLabel) return send(res, 400, { error: 'lineCode and lineLabel are required' });
      const rows = await sql`INSERT INTO reporting.statement_lines(
          template_id,line_code,line_label,parent_line_id,sort_order,line_kind,sign_multiplier,formula_json,is_visible
        )
        SELECT t.id,${lineCode},${lineLabel},p.id,${Number(body.sortOrder) || 0},${lineKind},${signMultiplier},
          ${JSON.stringify(body.formula || {})}::jsonb,${body.isVisible !== false}
        FROM reporting.statement_templates t
        LEFT JOIN reporting.statement_lines p
          ON p.template_id=t.id AND p.line_code=${parentLineCode}
        WHERE t.id=${body.templateId}::uuid AND t.status='draft'
          AND (${parentLineCode}='' OR p.id IS NOT NULL)
        RETURNING id,template_id,line_code,line_label,parent_line_id,sort_order,line_kind`;
      if (!rows[0]) return send(res, 409, { error: 'Draft template or parent line was not found' });
      return send(res, 201, { line: rows[0] });
    }

    if (action === 'activate-statement-template') {
      if (!validUuid(body.templateId)) return send(res, 400, { error: 'Valid templateId is required' });
      const rows = await sql`UPDATE reporting.statement_templates t
        SET status='active'
        WHERE t.id=${body.templateId}::uuid AND EXISTS (
          SELECT 1 FROM reporting.statement_lines sl WHERE sl.template_id=t.id
        )
        RETURNING id,standard_id,statement_code,template_code,version_label,status`;
      if (!rows[0]) return send(res, 409, { error: 'Template was not found or contains no statement lines' });
      return send(res, 200, { template: rows[0] });
    }

    if (action === 'create-account-mapping') {
      if (!validUuid(body.bookId) || !validUuid(body.accountId) || !validUuid(body.statementLineId)) {
        return send(res, 400, { error: 'Valid bookId, accountId and statementLineId are required' });
      }
      if (body.effectiveFrom && !validDate(body.effectiveFrom)) return send(res, 400, { error: 'Invalid effectiveFrom' });
      if (body.effectiveTo && !validDate(body.effectiveTo)) return send(res, 400, { error: 'Invalid effectiveTo' });
      const rows = await sql`INSERT INTO reporting.account_mappings(
          workspace_id,book_id,account_id,statement_line_id,effective_from,effective_to,
          status,mapping_source,sign_multiplier,notes
        )
        SELECT ${workspaceId}::uuid,b.id,a.id,sl.id,${body.effectiveFrom || null}::date,${body.effectiveTo || null}::date,
          'draft',${['manual','imported','rule','ai_suggested'].includes(body.mappingSource) ? body.mappingSource : 'manual'},
          ${Number(body.signMultiplier) === -1 ? -1 : 1},${cleanText(body.notes,1000) || null}
        FROM accounting.books b
        JOIN accounting.accounts a ON a.workspace_id=b.workspace_id AND a.book_id=b.id AND a.id=${body.accountId}::uuid
        JOIN reporting.statement_lines sl ON sl.id=${body.statementLineId}::uuid
        WHERE b.workspace_id=${workspaceId}::uuid AND b.id=${body.bookId}::uuid
        RETURNING id,book_id,account_id,statement_line_id,status,effective_from,effective_to`;
      if (!rows[0]) return send(res, 404, { error: 'Book, account or statement line was not found' });
      return send(res, 201, { mapping: rows[0] });
    }

    if (action === 'approve-account-mapping') {
      if (!validUuid(body.mappingId)) return send(res, 400, { error: 'Valid mappingId is required' });
      const rows = await sql`
        WITH changed AS (
          UPDATE reporting.account_mappings
          SET status='approved',approved_at=now(),approved_by=${cleanText(body.actor,120) || null}
          WHERE workspace_id=${workspaceId}::uuid AND id=${body.mappingId}::uuid AND status='draft'
          RETURNING id,book_id,account_id,statement_line_id,status
        ), audit AS (
          INSERT INTO accounting.audit_events(workspace_id,entity_type,entity_id,action,actor_id,after_data)
          SELECT ${workspaceId}::uuid,'account_mapping',id,'approved',${cleanText(body.actor,120) || null},
            jsonb_build_object('book_id',book_id,'account_id',account_id,'statement_line_id',statement_line_id)
          FROM changed RETURNING id
        )
        SELECT * FROM changed
      `;
      if (!rows[0]) return send(res, 409, { error: 'Mapping was not found or is not awaiting approval' });
      return send(res, 200, { mapping: rows[0] });
    }

    if (action === 'mapping-gaps') {
      if (!validUuid(body.bookId)) return send(res, 400, { error: 'Valid bookId is required' });
      const rows = await sql`SELECT account_id,account_code,account_name,account_type
        FROM reporting.v_account_mapping_gaps
        WHERE workspace_id=${workspaceId}::uuid AND book_id=${body.bookId}::uuid
        ORDER BY account_code LIMIT 1000`;
      return send(res, 200, { rows, count: rows.length });
    }

    if (action === 'create-event') {
      const entityId = body.entityId;
      const eventType = cleanText(body.eventType, 60);
      const description = cleanText(body.description, 2000);
      const sourceTransactionId = body.sourceTransactionId || null;
      const amount = body.grossAmount == null ? null : Number(body.grossAmount);
      const currency = cleanText(body.currency, 3).toUpperCase() || null;
      if (!validUuid(entityId) || !EVENT_TYPES.has(eventType) || !description) {
        return send(res, 400, { error: 'Valid entityId, eventType and description are required' });
      }
      if (body.eventDate && !validDate(body.eventDate)) return send(res, 400, { error: 'Invalid eventDate' });
      if (body.recognitionDate && !validDate(body.recognitionDate)) return send(res, 400, { error: 'Invalid recognitionDate' });
      if (sourceTransactionId && !validUuid(sourceTransactionId)) return send(res, 400, { error: 'Invalid sourceTransactionId' });
      if (amount != null && (!Number.isFinite(amount) || amount < 0)) return send(res, 400, { error: 'grossAmount must be a non-negative number' });
      if (currency && !/^[A-Z]{3}$/.test(currency)) return send(res, 400, { error: 'Currency must be a three-letter code' });
      const originType = ORIGIN_TYPES.has(body.originType) ? body.originType : (sourceTransactionId ? 'bank_statement' : 'manual');
      const eventKey = 'evt-' + randomUUID();
      const rows = await sql`
        WITH new_event AS (
          INSERT INTO accounting.economic_events(
            workspace_id,entity_id,event_key,event_type,event_date,recognition_date,description,
            gross_amount,currency,status,origin_type,source_metadata,created_by
          )
          SELECT ${workspaceId}::uuid,e.id,${eventKey},${eventType},
            ${body.eventDate || null}::date,${body.recognitionDate || null}::date,${description},
            ${amount},${currency},'review',${originType},${JSON.stringify(body.metadata || {})}::jsonb,${cleanText(body.actor,120) || null}
          FROM accounting.entities e
          WHERE e.workspace_id=${workspaceId}::uuid AND e.id=${entityId}::uuid
            AND (
              ${sourceTransactionId}::uuid IS NULL OR EXISTS (
                SELECT 1
                FROM public.dc_transactions t
                JOIN accounting.entity_source_aliases a
                  ON a.workspace_id=t.workspace_id
                 AND a.source_system='data_center'
                 AND a.entity_id=e.id
                 AND a.normalized_value=lower(btrim(t.source_data->>'organization'))
                 AND a.status='approved'
                 AND (a.effective_from IS NULL OR a.effective_from<=accounting.try_parse_source_date(t.transaction_date))
                 AND (a.effective_to IS NULL OR a.effective_to>=accounting.try_parse_source_date(t.transaction_date))
                WHERE t.workspace_id=${workspaceId}::uuid AND t.id=${sourceTransactionId}::uuid
              )
            )
          RETURNING id,event_key
        ), source_link AS (
          INSERT INTO accounting.event_sources(
            workspace_id,entity_id,event_id,source_type,source_key,source_transaction_id,source_role,metadata
          )
          SELECT ${workspaceId}::uuid,${entityId}::uuid,n.id,'bank_transaction',${sourceTransactionId},
            ${sourceTransactionId}::uuid,'cash_movement',jsonb_build_object('origin','Data Center')
          FROM new_event n WHERE ${sourceTransactionId}::uuid IS NOT NULL
          RETURNING id
        )
        SELECT id,event_key FROM new_event
      `;
      if (!rows[0]) return send(res, 404, { error: 'Entity or source transaction not found in this workspace' });
      return send(res, 201, { event: rows[0], status: 'review' });
    }

    if (action === 'approve-event') {
      if (!validUuid(body.eventId)) return send(res, 400, { error: 'Valid eventId is required' });
      const rows = await sql`
        WITH changed AS (
          UPDATE accounting.economic_events
          SET status='approved',approved_at=now(),approved_by=${cleanText(body.actor,120) || null},updated_at=now()
          WHERE workspace_id=${workspaceId}::uuid AND id=${body.eventId}::uuid AND status IN ('draft','review')
          RETURNING id,event_key,event_type,status
        ), audit AS (
          INSERT INTO accounting.audit_events(workspace_id,entity_type,entity_id,action,actor_id,after_data)
          SELECT ${workspaceId}::uuid,'economic_event',id,'approved',${cleanText(body.actor,120) || null},
            jsonb_build_object('event_key',event_key,'event_type',event_type)
          FROM changed RETURNING id
        )
        SELECT * FROM changed
      `;
      if (!rows[0]) return send(res, 409, { error: 'Event was not found or is not awaiting approval' });
      return send(res, 200, { event: rows[0] });
    }

    if (action === 'create-draft-entry') {
      const { bookId, entityId, periodId } = body;
      const entryDate = body.entryDate;
      const description = cleanText(body.description, 2000);
      const eventId = body.eventId || null;
      if (!validUuid(bookId) || !validUuid(entityId) || !validUuid(periodId) || !validDate(entryDate) || !description) {
        return send(res, 400, { error: 'Valid bookId, entityId, periodId, entryDate and description are required' });
      }
      if (eventId && !validUuid(eventId)) return send(res, 400, { error: 'Invalid eventId' });
      const lines = validateLines(body.lines);
      const entryType = ENTRY_TYPES.has(body.entryType) ? body.entryType : 'standard';
      const idempotencyKey = cleanText(body.idempotencyKey, 200) || randomUUID();
      const entryNumber = cleanText(body.entryNumber, 100) || 'JE-' + randomUUID().replace(/-/g,'').slice(0,16).toUpperCase();
      const rows = await sql`
        WITH selected_event AS (
          SELECT id,event_key FROM accounting.economic_events
          WHERE workspace_id=${workspaceId}::uuid AND id=${eventId}::uuid
            AND entity_id=${entityId}::uuid AND status='approved'
        ), new_entry AS (
          INSERT INTO accounting.journal_entries(
            workspace_id,entity_id,book_id,period_id,entry_number,entry_date,document_date,
            description,entry_type,idempotency_key,source_system,created_by,metadata
          )
          SELECT ${workspaceId}::uuid,b.entity_id,b.id,p.id,${entryNumber},${entryDate}::date,
            ${body.documentDate || null}::date,${description},${entryType},${idempotencyKey},
            ${cleanText(body.sourceSystem,100) || 'universe'},${cleanText(body.actor,120) || null},
            ${JSON.stringify(body.metadata || {})}::jsonb
          FROM accounting.books b
          JOIN accounting.periods p ON p.workspace_id=b.workspace_id AND p.book_id=b.id
          WHERE b.workspace_id=${workspaceId}::uuid AND b.id=${bookId}::uuid
            AND b.entity_id=${entityId}::uuid AND b.status='active'
            AND p.id=${periodId}::uuid AND p.status='open'
            AND (${eventId}::uuid IS NULL OR EXISTS (SELECT 1 FROM selected_event))
          RETURNING id,workspace_id,entity_id,book_id,entry_number
        ), inserted_lines AS (
          INSERT INTO accounting.journal_lines(
            workspace_id,book_id,journal_entry_id,line_number,account_id,debit_amount,credit_amount,
            transaction_currency,transaction_amount,exchange_rate,counterparty_id,description,metadata
          )
          SELECT ${workspaceId}::uuid,e.book_id,e.id,x.line_number,x.account_id::uuid,
            x.debit_amount::numeric(24,6),x.credit_amount::numeric(24,6),
            nullif(x.transaction_currency,'')::char(3),x.transaction_amount::numeric(24,6),
            x.exchange_rate::numeric(24,12),nullif(x.counterparty_id,'')::uuid,x.description,x.metadata
          FROM new_entry e
          CROSS JOIN jsonb_to_recordset(${JSON.stringify(lines)}::jsonb) AS x(
            line_number integer,account_id text,debit_amount numeric,credit_amount numeric,
            transaction_currency text,transaction_amount numeric,exchange_rate numeric,
            counterparty_id text,description text,metadata jsonb
          )
          RETURNING id
        ), event_link AS (
          INSERT INTO accounting.event_journal_links(workspace_id,entity_id,event_id,book_id,journal_entry_id)
          SELECT e.workspace_id,e.entity_id,${eventId}::uuid,e.book_id,e.id
          FROM new_entry e WHERE ${eventId}::uuid IS NOT NULL
          RETURNING journal_entry_id
        ), source_link AS (
          INSERT INTO accounting.entry_sources(workspace_id,book_id,journal_entry_id,source_type,source_key,metadata)
          SELECT e.workspace_id,e.book_id,e.id,'economic_event',se.event_key || ':' || e.entry_number,
            jsonb_build_object('event_id',se.id)
          FROM new_entry e JOIN selected_event se ON true
          RETURNING id
        )
        SELECT e.id,e.entry_number,(SELECT count(*)::int FROM inserted_lines) AS line_count
        FROM new_entry e
      `;
      if (!rows[0]) return send(res, 409, { error: 'Book, entity, open period or approved economic event was not found' });
      return send(res, 201, { entry: rows[0], status: 'draft' });
    }

    if (action === 'post-entry') {
      if (!validUuid(body.entryId)) return send(res, 400, { error: 'Valid entryId is required' });
      const rows = await sql`SELECT accounting.post_journal_entry(
        ${workspaceId}::uuid,${body.entryId}::uuid,${cleanText(body.actor,120) || null}
      ) AS entry_id`;
      await sql`UPDATE accounting.economic_events ev
        SET status=CASE WHEN EXISTS (
          SELECT 1 FROM accounting.event_journal_links l
          JOIN accounting.journal_entries j ON j.workspace_id=l.workspace_id AND j.book_id=l.book_id AND j.id=l.journal_entry_id
          WHERE l.workspace_id=ev.workspace_id AND l.event_id=ev.id AND j.status NOT IN ('posted','reversed')
        ) THEN 'partially_posted' ELSE 'posted' END,updated_at=now()
        WHERE ev.workspace_id=${workspaceId}::uuid
          AND ev.id IN (SELECT event_id FROM accounting.event_journal_links
            WHERE workspace_id=${workspaceId}::uuid AND journal_entry_id=${body.entryId}::uuid)`;
      return send(res, 200, { entryId: rows[0]?.entry_id, status: 'posted' });
    }

    if (action === 'reverse-entry') {
      if (!validUuid(body.entryId) || !validDate(body.reversalDate)) {
        return send(res, 400, { error: 'Valid entryId and reversalDate are required' });
      }
      const idempotencyKey = cleanText(body.idempotencyKey,200) || 'reverse-' + body.entryId;
      const rows = await sql`SELECT accounting.reverse_journal_entry(
        ${workspaceId}::uuid,${body.entryId}::uuid,${body.reversalDate}::date,
        ${cleanText(body.actor,120) || null},${idempotencyKey}
      ) AS reversal_entry_id`;
      const reversalId = rows[0]?.reversal_entry_id;
      await sql`INSERT INTO accounting.event_journal_links(workspace_id,entity_id,event_id,book_id,journal_entry_id)
        SELECT l.workspace_id,l.entity_id,l.event_id,l.book_id,${reversalId}::uuid
        FROM accounting.event_journal_links l
        WHERE l.workspace_id=${workspaceId}::uuid AND l.journal_entry_id=${body.entryId}::uuid
        ON CONFLICT DO NOTHING`;
      return send(res, 200, { reversalEntryId: reversalId, status: 'posted' });
    }

    return send(res, 400, { error: 'Unknown accounting action' });
  } catch (error) {
    console.error('Accounting API failed:', error);
    return send(res, 500, { error: error.message || 'Accounting operation failed' });
  }
}
