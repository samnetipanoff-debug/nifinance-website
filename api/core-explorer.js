import { neon } from '@neondatabase/serverless';
import { workspaceTokenMatches, isWorkspaceId, isWorkspaceToken } from './_lib/workspace-auth.js';

const send = (res, status, body) => res.status(status).json(body);
const PAGE_MAX = 200;

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (req.method !== 'POST') return send(res, 405, { error: 'Method not allowed' });
  if (!process.env.DATABASE_URL) return send(res, 503, { error: 'Database connection is not configured' });

  const workspaceId = req.headers['x-workspace-id'];
  const token = req.headers['x-workspace-token'];
  if (!isWorkspaceId(workspaceId) || !isWorkspaceToken(token)) return send(res, 401, { error: 'Valid workspace credentials are required' });

  try {
    const sql = neon(process.env.DATABASE_URL);
    const workspaces = await sql`SELECT token_hash FROM public.dc_workspaces WHERE workspace_id = ${workspaceId}::uuid LIMIT 1`;
    if (!workspaces[0] || !workspaceTokenMatches(workspaces[0].token_hash, token)) return send(res, 401, { error: 'Workspace credentials were not accepted' });

    const view = String(req.body?.view || '');
    const page = Math.max(1, Math.trunc(Number(req.body?.page) || 1));
    const pageSize = Math.min(PAGE_MAX, Math.max(1, Math.trunc(Number(req.body?.pageSize) || 100)));
    const offset = (page - 1) * pageSize;
    const q = String(req.body?.query || '').trim().slice(0, 160);
    const pattern = '%' + q + '%';

    if (!['review', 'treasury', 'counterparties', 'categories', 'controls'].includes(view)) return send(res, 400, { error: 'Unsupported explorer view' });

    if (view === 'counterparties') {
      const rows = await sql`
        WITH grouped AS (
          SELECT COALESCE(NULLIF(BTRIM(counterparty_name), ''), 'Not specified') AS name,
            COALESCE(NULLIF(UPPER(currency), ''), 'UNSPECIFIED') AS currency,
            COUNT(*)::int AS count,
            COALESCE(SUM(amount) FILTER (WHERE amount > 0), 0)::numeric AS income,
            COALESCE(SUM(ABS(amount)) FILTER (WHERE amount < 0), 0)::numeric AS expense,
            STRING_AGG(DISTINCT NULLIF(source_data->>'role',''), ', ') AS roles
          FROM public.dc_transactions
          WHERE workspace_id = ${workspaceId}::uuid
            AND (${q} = '' OR counterparty_name ILIKE ${pattern})
          GROUP BY 1,2
        )
        SELECT *, COUNT(*) OVER()::int AS total FROM grouped
        ORDER BY count DESC, name, currency LIMIT ${pageSize} OFFSET ${offset}
      `;
      return send(res, 200, { view, page, pageSize, total: Number(rows[0]?.total || 0), items: rows.map(({ total, ...row }) => row) });
    }

    if (view === 'categories') {
      const rows = await sql`
        WITH grouped AS (
          SELECT COALESCE(NULLIF(BTRIM(category_name), ''), 'Unassigned') AS name,
            COALESCE(NULLIF(UPPER(currency), ''), 'UNSPECIFIED') AS currency,
            COUNT(*)::int AS count,
            COALESCE(SUM(amount) FILTER (WHERE amount > 0), 0)::numeric AS income,
            COALESCE(SUM(ABS(amount)) FILTER (WHERE amount < 0), 0)::numeric AS expense
          FROM public.dc_transactions
          WHERE workspace_id = ${workspaceId}::uuid
            AND NOT (LOWER(COALESCE(category_name,'')) ~ '(internal transfers?|loans received|loans issued|loan repayments|owner contributions|owner withdrawals|investments)')
            AND (${q} = '' OR category_name ILIKE ${pattern})
          GROUP BY 1,2
        )
        SELECT *, COUNT(*) OVER()::int AS total FROM grouped
        ORDER BY currency, count DESC, name LIMIT ${pageSize} OFFSET ${offset}
      `;
      return send(res, 200, { view, page, pageSize, total: Number(rows[0]?.total || 0), items: rows.map(({ total, ...row }) => row) });
    }

    if (view === 'controls') {
      const rows = await sql`
        WITH duplicate_keys AS (
          SELECT COALESCE(NULLIF(BTRIM(fingerprint), ''), CONCAT_WS('|',
            COALESCE(NULLIF(source_data->>'accountingBasis',''), NULLIF(source_data->>'basis',''), NULLIF(source_data->>'sourceBasis',''), NULLIF(source_data->>'sourceType',''), 'unknown'),
            COALESCE(transaction_date,''), LOWER(REGEXP_REPLACE(COALESCE(counterparty_name,''), '[^[:alnum:]]+', ' ', 'g')),
            amount::text, UPPER(COALESCE(currency,'')), LOWER(REGEXP_REPLACE(COALESCE(description,''), '[^[:alnum:]]+', ' ', 'g')),
            LOWER(COALESCE(reference,''))
          )) AS duplicate_key, COUNT(*)::int AS duplicate_count
          FROM public.dc_transactions
          WHERE workspace_id = ${workspaceId}::uuid AND transaction_date IS NOT NULL
            AND NULLIF(BTRIM(counterparty_name),'') IS NOT NULL AND NULLIF(BTRIM(currency),'') IS NOT NULL
          GROUP BY 1 HAVING COUNT(*) > 1
        )
        SELECT COUNT(*)::int AS total,
          COUNT(*) FILTER (WHERE NULLIF(BTRIM(category_name),'') IS NULL OR LOWER(COALESCE(status,'')) IN ('review','needs_review'))::int AS unclassified,
          COUNT(*) FILTER (WHERE transaction_date IS NULL OR transaction_date::text !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$')::int AS missing_date,
          COUNT(*) FILTER (WHERE NULLIF(BTRIM(counterparty_name),'') IS NULL)::int AS missing_counterparty,
          COUNT(*) FILTER (WHERE amount = 0)::int AS zero_amount,
          COUNT(*) FILTER (WHERE NULLIF(BTRIM(source_data->>'accountingBasis'),'') IS NULL AND NULLIF(BTRIM(source_data->>'basis'),'') IS NULL AND NULLIF(BTRIM(source_data->>'sourceBasis'),'') IS NULL AND NULLIF(BTRIM(source_data->>'sourceType'),'') IS NULL)::int AS missing_basis,
          COUNT(*) FILTER (WHERE NULLIF(BTRIM(source_data->>'role'),'') IS NULL OR LOWER(COALESCE(source_data->>'role','')) IN ('unknown','unconfirmed'))::int AS missing_role,
          (SELECT COUNT(*)::int FROM duplicate_keys) AS duplicate_groups,
          (SELECT COALESCE(SUM(duplicate_count),0)::int FROM duplicate_keys) AS duplicate_records
        FROM public.dc_transactions WHERE workspace_id = ${workspaceId}::uuid
      `;
      return send(res, 200, { view, aggregates: rows[0] || {} });
    }

    const isTreasury = view === 'treasury';
    const countRows = await sql`
      SELECT COUNT(*)::int AS total FROM public.dc_transactions
      WHERE workspace_id = ${workspaceId}::uuid
        AND (
          (${isTreasury} AND (
            LOWER(COALESCE(category_name,'') || ' ' || COALESCE(description,'')) ~ '(internal transfers?|own account|между своими счетами|внутренн.*перевод|перевод между собственн|собственный сч[её]т|loan|credit|займ|заем|кредит|owner contribution|owner withdrawal|equity|инвестици.*собственник|взнос собственник|дивиденд)'
            OR LOWER(COALESCE(category_name,'')) IN ('internal transfers','loans received','loans issued','loan repayments','owner contributions','owner withdrawals','investments')
          ))
          OR (NOT ${isTreasury} AND (
            NULLIF(BTRIM(category_name),'') IS NULL
            OR LOWER(COALESCE(status,'')) IN ('review','needs_review')
            OR NULLIF(BTRIM(source_data->>'role'),'') IS NULL
            OR LOWER(COALESCE(source_data->>'role','')) IN ('unknown','unconfirmed')
            OR amount=0 OR transaction_date IS NULL
          ))
        )
        AND (${q} = '' OR COALESCE(counterparty_name,'') ILIKE ${pattern}
          OR COALESCE(description,'') ILIKE ${pattern}
          OR COALESCE(category_name,'') ILIKE ${pattern}
          OR COALESCE(reference,'') ILIKE ${pattern})
    `;
    const rows = await sql`
      SELECT transaction_key AS id, transaction_date AS date, amount, currency, direction,
        counterparty_name AS counterparty, description, reference, category_name AS category,
        status, confidence, source, fingerprint, source_data
      FROM public.dc_transactions
      WHERE workspace_id = ${workspaceId}::uuid
        AND (
          (${isTreasury} AND (
            LOWER(COALESCE(category_name,'') || ' ' || COALESCE(description,'')) ~ '(internal transfers?|own account|между своими счетами|внутренн.*перевод|перевод между собственн|собственный сч[её]т|loan|credit|займ|заем|кредит|owner contribution|owner withdrawal|equity|инвестици.*собственник|взнос собственник|дивиденд)'
            OR LOWER(COALESCE(category_name,'')) IN ('internal transfers','loans received','loans issued','loan repayments','owner contributions','owner withdrawals','investments')
          ))
          OR (NOT ${isTreasury} AND (
            NULLIF(BTRIM(category_name),'') IS NULL
            OR LOWER(COALESCE(status,'')) IN ('review','needs_review')
            OR NULLIF(BTRIM(source_data->>'role'),'') IS NULL
            OR LOWER(COALESCE(source_data->>'role','')) IN ('unknown','unconfirmed')
            OR amount=0 OR transaction_date IS NULL
          ))
        )
        AND (${q} = '' OR COALESCE(counterparty_name,'') ILIKE ${pattern}
          OR COALESCE(description,'') ILIKE ${pattern}
          OR COALESCE(category_name,'') ILIKE ${pattern}
          OR COALESCE(reference,'') ILIKE ${pattern})
      ORDER BY transaction_date DESC NULLS LAST, transaction_key
      LIMIT ${pageSize} OFFSET ${offset}
    `;
    const items = rows.map(row => ({
      ...(row.source_data && typeof row.source_data === 'object' ? row.source_data : {}),
      id: row.id, date: row.date || '', amount: Number(row.amount) || 0,
      currency: row.currency || '', direction: row.direction || '',
      counterparty: row.counterparty || '', description: row.description || '',
      reference: row.reference || '', category: row.category || '',
      status: row.status || '', confidence: row.confidence || '',
      source: row.source || '', fingerprint: row.fingerprint || ''
    }));
    return send(res, 200, { view, page, pageSize, total: Number(countRows[0]?.total || 0), items });
  } catch (error) {
    console.error('Core SQL explorer failed:', error);
    return send(res, 500, { error: error.message || 'Core SQL explorer failed' });
  }
}
)::int AS missing_date,
          COUNT(*) FILTER (WHERE NULLIF(BTRIM(counterparty_name),'') IS NULL)::int AS missing_counterparty,
          COUNT(*) FILTER (WHERE amount = 0)::int AS zero_amount,
          COUNT(*) FILTER (WHERE NULLIF(BTRIM(source_data->>'accountingBasis'),'') IS NULL AND NULLIF(BTRIM(source_data->>'basis'),'') IS NULL AND NULLIF(BTRIM(source_data->>'sourceBasis'),'') IS NULL AND NULLIF(BTRIM(source_data->>'sourceType'),'') IS NULL)::int AS missing_basis,
          COUNT(*) FILTER (WHERE NULLIF(BTRIM(source_data->>'role'),'') IS NULL OR LOWER(COALESCE(source_data->>'role','')) IN ('unknown','unconfirmed'))::int AS missing_role,
          (SELECT COUNT(*)::int FROM duplicate_keys) AS duplicate_groups,
          (SELECT COALESCE(SUM(duplicate_count),0)::int FROM duplicate_keys) AS duplicate_records
        FROM public.dc_transactions WHERE workspace_id = ${workspaceId}::uuid
      `;
      return send(res, 200, { view, aggregates: rows[0] || {} });
    }

    const isTreasury = view === 'treasury';
    const countRows = await sql`
      SELECT COUNT(*)::int AS total FROM public.dc_transactions
      WHERE workspace_id = ${workspaceId}::uuid
        AND (
          (${isTreasury} AND (
            LOWER(COALESCE(category_name,'') || ' ' || COALESCE(description,'')) ~ '(internal transfers?|own account|между своими счетами|внутренн.*перевод|перевод между собственн|собственный сч[её]т|loan|credit|займ|заем|кредит|owner contribution|owner withdrawal|equity|инвестици.*собственник|взнос собственник|дивиденд)'
            OR LOWER(COALESCE(category_name,'')) IN ('internal transfers','loans received','loans issued','loan repayments','owner contributions','owner withdrawals','investments')
          ))
          OR (NOT ${isTreasury} AND (
            NULLIF(BTRIM(category_name),'') IS NULL
            OR LOWER(COALESCE(status,'')) IN ('review','needs_review')
            OR NULLIF(BTRIM(source_data->>'role'),'') IS NULL
            OR LOWER(COALESCE(source_data->>'role','')) IN ('unknown','unconfirmed')
            OR amount=0 OR transaction_date IS NULL
          ))
        )
        AND (${q} = '' OR COALESCE(counterparty_name,'') ILIKE ${pattern}
          OR COALESCE(description,'') ILIKE ${pattern}
          OR COALESCE(category_name,'') ILIKE ${pattern}
          OR COALESCE(reference,'') ILIKE ${pattern})
    `;
    const rows = await sql`
      SELECT transaction_key AS id, transaction_date AS date, amount, currency, direction,
        counterparty_name AS counterparty, description, reference, category_name AS category,
        status, confidence, source, fingerprint, source_data
      FROM public.dc_transactions
      WHERE workspace_id = ${workspaceId}::uuid
        AND (
          (${isTreasury} AND (
            LOWER(COALESCE(category_name,'') || ' ' || COALESCE(description,'')) ~ '(internal transfers?|own account|между своими счетами|внутренн.*перевод|перевод между собственн|собственный сч[её]т|loan|credit|займ|заем|кредит|owner contribution|owner withdrawal|equity|инвестици.*собственник|взнос собственник|дивиденд)'
            OR LOWER(COALESCE(category_name,'')) IN ('internal transfers','loans received','loans issued','loan repayments','owner contributions','owner withdrawals','investments')
          ))
          OR (NOT ${isTreasury} AND (
            NULLIF(BTRIM(category_name),'') IS NULL
            OR LOWER(COALESCE(status,'')) IN ('review','needs_review')
            OR NULLIF(BTRIM(source_data->>'role'),'') IS NULL
            OR LOWER(COALESCE(source_data->>'role','')) IN ('unknown','unconfirmed')
            OR amount=0 OR transaction_date IS NULL
          ))
        )
        AND (${q} = '' OR COALESCE(counterparty_name,'') ILIKE ${pattern}
          OR COALESCE(description,'') ILIKE ${pattern}
          OR COALESCE(category_name,'') ILIKE ${pattern}
          OR COALESCE(reference,'') ILIKE ${pattern})
      ORDER BY transaction_date DESC NULLS LAST, transaction_key
      LIMIT ${pageSize} OFFSET ${offset}
    `;
    const items = rows.map(row => ({
      ...(row.source_data && typeof row.source_data === 'object' ? row.source_data : {}),
      id: row.id, date: row.date || '', amount: Number(row.amount) || 0,
      currency: row.currency || '', direction: row.direction || '',
      counterparty: row.counterparty || '', description: row.description || '',
      reference: row.reference || '', category: row.category || '',
      status: row.status || '', confidence: row.confidence || '',
      source: row.source || '', fingerprint: row.fingerprint || ''
    }));
    return send(res, 200, { view, page, pageSize, total: Number(countRows[0]?.total || 0), items });
  } catch (error) {
    console.error('Core SQL explorer failed:', error);
    return send(res, 500, { error: error.message || 'Core SQL explorer failed' });
  }
}
