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
const validDate = value => DATE.test(String(value || '')) && !Number.isNaN(Date.parse(value));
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
            (SELECT count(*)::int FROM accounting.accounts a WHERE a.workspace_id=b.workspace_id AND a.book_id=b.id) AS account_count
          FROM accounting.books b JOIN accounting.accounting_standards s ON s.id=b.standard_id
          WHERE b.workspace_id=${workspaceId}::uuid ORDER BY b.created_at,b.book_code`,
        sql`SELECT p.id,p.book_id,p.period_code,p.period_type,p.date_from,p.date_to,p.status
          FROM accounting.periods p WHERE p.workspace_id=${workspaceId}::uuid
          ORDER BY p.date_from DESC LIMIT 500`
      ]);
      return send(res, 200, { entities, books, periods });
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
            AND (${sourceTransactionId}::uuid IS NULL OR EXISTS (
              SELECT 1 FROM public.dc_transactions t
              WHERE t.workspace_id=${workspaceId}::uuid AND t.id=${sourceTransactionId}::uuid
            ))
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
