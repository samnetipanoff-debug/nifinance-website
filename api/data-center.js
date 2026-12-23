import { neon } from '@neondatabase/serverless';
import { randomBytes, randomUUID } from 'node:crypto';
import { hashWorkspaceToken, isWorkspaceId, isWorkspaceToken, workspaceTokenMatches } from './_lib/workspace-auth.js';

const MAX_PAYLOAD_BYTES = 5 * 1024 * 1024;
const normalize = (value = '') => String(value).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9а-яё]+/gi, ' ').trim() || 'unknown';

function send(res, status, body) {
  return res.status(status).json(body);
}

async function ensureSchema(sql) {
  await sql`CREATE TABLE IF NOT EXISTS public.dc_workspaces (
    workspace_id UUID PRIMARY KEY,
    token_hash CHAR(64) NOT NULL,
    payload JSONB NOT NULL DEFAULT '{"transactions":[],"rules":[]}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`;
  await sql`CREATE INDEX IF NOT EXISTS dc_workspaces_updated_at_idx ON public.dc_workspaces (updated_at)`;

  await sql`CREATE TABLE IF NOT EXISTS public.dc_counterparties (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES public.dc_workspaces(workspace_id) ON DELETE CASCADE,
    normalized_name TEXT NOT NULL,
    display_name TEXT NOT NULL,
    roles TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (workspace_id, normalized_name)
  )`;
  await sql`CREATE TABLE IF NOT EXISTS public.dc_categories (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES public.dc_workspaces(workspace_id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'mixed' CHECK (kind IN ('income','expense','mixed')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (workspace_id, name)
  )`;
  await sql`CREATE TABLE IF NOT EXISTS public.dc_transactions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES public.dc_workspaces(workspace_id) ON DELETE CASCADE,
    transaction_key TEXT NOT NULL,
    transaction_date TEXT,
    amount NUMERIC(20, 4) NOT NULL DEFAULT 0,
    currency TEXT,
    direction TEXT,
    counterparty_id UUID REFERENCES public.dc_counterparties(id) ON DELETE SET NULL,
    counterparty_name TEXT,
    description TEXT,
    reference TEXT,
    category_id UUID REFERENCES public.dc_categories(id) ON DELETE SET NULL,
    category_name TEXT,
    status TEXT,
    confidence TEXT,
    source TEXT,
    fingerprint TEXT,
    original_data JSONB NOT NULL DEFAULT '[]'::jsonb,
    source_data JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (workspace_id, transaction_key)
  )`;
  await sql`CREATE INDEX IF NOT EXISTS dc_transactions_date_idx ON public.dc_transactions (workspace_id, transaction_date)`;
  await sql`CREATE INDEX IF NOT EXISTS dc_transactions_category_idx ON public.dc_transactions (workspace_id, category_name)`;
  await sql`CREATE INDEX IF NOT EXISTS dc_transactions_counterparty_idx ON public.dc_transactions (workspace_id, counterparty_id)`;

  await sql`CREATE TABLE IF NOT EXISTS public.dc_classification_rules (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES public.dc_workspaces(workspace_id) ON DELETE CASCADE,
    rule_key TEXT NOT NULL,
    counterparty_name TEXT,
    category_name TEXT,
    role TEXT,
    rule_data JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (workspace_id, rule_key)
  )`;
  await sql`CREATE TABLE IF NOT EXISTS public.dc_imports (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES public.dc_workspaces(workspace_id) ON DELETE CASCADE,
    source_name TEXT NOT NULL,
    imported_count INTEGER NOT NULL DEFAULT 0,
    skipped_count INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'completed',
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`;
  await sql`CREATE TABLE IF NOT EXISTS public.dc_transaction_matches (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES public.dc_workspaces(workspace_id) ON DELETE CASCADE,
    transaction_id UUID NOT NULL REFERENCES public.dc_transactions(id) ON DELETE CASCADE,
    match_type TEXT NOT NULL,
    matched_record_type TEXT NOT NULL,
    matched_record_id TEXT,
    confidence NUMERIC(5,4),
    status TEXT NOT NULL DEFAULT 'suggested',
    match_data JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`;
  await sql`CREATE TABLE IF NOT EXISTS public.dc_audit_log (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES public.dc_workspaces(workspace_id) ON DELETE CASCADE,
    entity_type TEXT NOT NULL,
    entity_key TEXT,
    action TEXT NOT NULL,
    details JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`;
}

async function syncNormalizedData(sql, workspaceId, payload) {
  const transactions = payload.transactions || [];
  const rules = payload.rules || [];
  const counterpartyMap = new Map();
  const categoryMap = new Map();

  for (const tx of transactions) {
    const name = String(tx.counterparty || 'Unknown counterparty').trim() || 'Unknown counterparty';
    const key = normalize(name);
    const role = String(tx.role || 'unknown');
    const current = counterpartyMap.get(key) || { name, roles: new Set() };
    if (role) current.roles.add(role);
    counterpartyMap.set(key, current);
    const category = String(tx.category || '').trim();
    if (category) {
      const kind = Number(tx.amount) > 0 ? 'income' : Number(tx.amount) < 0 ? 'expense' : 'mixed';
      const old = categoryMap.get(category);
      categoryMap.set(category, old && old !== kind ? 'mixed' : kind);
    }
  }
  for (const rule of rules) {
    const name = String(rule.counterparty || '').trim();
    if (name) {
      const key = normalize(name);
      if (!counterpartyMap.has(key)) counterpartyMap.set(key, { name, roles: new Set([String(rule.role || 'unknown')]) });
    }
    if (rule.category) categoryMap.set(String(rule.category), categoryMap.get(String(rule.category)) || 'mixed');
  }

  const counterparties = new Map();
  for (const [key, item] of counterpartyMap) {
    const rows = await sql`INSERT INTO public.dc_counterparties
      (workspace_id, normalized_name, display_name, roles)
      VALUES (${workspaceId}::uuid, ${key}, ${item.name}, ${[...item.roles]})
      ON CONFLICT (workspace_id, normalized_name) DO UPDATE SET
        display_name = EXCLUDED.display_name,
        roles = ARRAY(SELECT DISTINCT role FROM unnest(public.dc_counterparties.roles || EXCLUDED.roles) AS u(role)),
        updated_at = NOW()
      RETURNING id`;
    counterparties.set(key, rows[0].id);
  }

  const categories = new Map();
  for (const [name, kind] of categoryMap) {
    const rows = await sql`INSERT INTO public.dc_categories (workspace_id, name, kind)
      VALUES (${workspaceId}::uuid, ${name}, ${kind})
      ON CONFLICT (workspace_id, name) DO UPDATE SET
        kind = CASE WHEN public.dc_categories.kind = EXCLUDED.kind THEN public.dc_categories.kind ELSE 'mixed' END,
        updated_at = NOW()
      RETURNING id`;
    categories.set(name, rows[0].id);
  }

  for (let i = 0; i < transactions.length; i++) {
    const tx = transactions[i] || {};
    const key = String(tx.id || tx.fingerprint || `legacy-${i}`);
    const cpKey = normalize(tx.counterparty || 'Unknown counterparty');
    const categoryName = String(tx.category || '').trim();
    const originalData = JSON.stringify(Array.isArray(tx.original) ? tx.original : []);
    const sourceData = JSON.stringify(tx);
    const amount = Number.isFinite(Number(tx.amount)) ? Number(tx.amount) : 0;
    await sql`INSERT INTO public.dc_transactions (
      workspace_id, transaction_key, transaction_date, amount, currency, direction,
      counterparty_id, counterparty_name, description, reference, category_id, category_name,
      status, confidence, source, fingerprint, original_data, source_data
    ) VALUES (
      ${workspaceId}::uuid, ${key}, ${tx.date || null}, ${amount}, ${tx.currency || null}, ${tx.direction || null},
      ${counterparties.get(cpKey) || null}::uuid, ${tx.counterparty || null}, ${tx.description || null}, ${tx.reference || null},
      ${categories.get(categoryName) || null}::uuid, ${categoryName || null}, ${tx.status || null}, ${tx.confidence || null},
      ${tx.source || null}, ${tx.fingerprint || null}, ${originalData}::jsonb, ${sourceData}::jsonb
    ) ON CONFLICT (workspace_id, transaction_key) DO UPDATE SET
      transaction_date = EXCLUDED.transaction_date, amount = EXCLUDED.amount, currency = EXCLUDED.currency,
      direction = EXCLUDED.direction, counterparty_id = EXCLUDED.counterparty_id,
      counterparty_name = EXCLUDED.counterparty_name, description = EXCLUDED.description,
      reference = EXCLUDED.reference, category_id = EXCLUDED.category_id, category_name = EXCLUDED.category_name,
      status = EXCLUDED.status, confidence = EXCLUDED.confidence, source = EXCLUDED.source,
      fingerprint = EXCLUDED.fingerprint, original_data = EXCLUDED.original_data,
      source_data = EXCLUDED.source_data, updated_at = NOW()`;
  }

  for (const rule of rules) {
    const key = String(rule.key || normalize(rule.counterparty || 'unknown'));
    await sql`INSERT INTO public.dc_classification_rules
      (workspace_id, rule_key, counterparty_name, category_name, role, rule_data)
      VALUES (${workspaceId}::uuid, ${key}, ${rule.counterparty || null}, ${rule.category || null}, ${rule.role || null}, ${JSON.stringify(rule)}::jsonb)
      ON CONFLICT (workspace_id, rule_key) DO UPDATE SET
        counterparty_name = EXCLUDED.counterparty_name, category_name = EXCLUDED.category_name,
        role = EXCLUDED.role, rule_data = EXCLUDED.rule_data, updated_at = NOW()`;
  }
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');

  if (!process.env.DATABASE_URL) {
    return send(res, 503, { error: 'Database connection is not configured', code: 'DATABASE_NOT_CONFIGURED' });
  }

  let sql;
  try {
    sql = neon(process.env.DATABASE_URL);
    await ensureSchema(sql);
  } catch (error) {
    console.error('Data Center database initialization failed:', error);
    return send(res, 500, { error: 'Could not initialize Data Center storage' });
  }

  if (req.method === 'POST' && req.body?.action === 'create') {
    try {
      const workspaceId = randomUUID();
      const token = randomBytes(32).toString('base64url');
      await sql`INSERT INTO public.dc_workspaces (workspace_id, token_hash, payload)
        VALUES (${workspaceId}::uuid, ${hashWorkspaceToken(token)}, '{"transactions":[],"rules":[]}'::jsonb)`;
      return send(res, 201, { workspaceId, token, payload: { transactions: [], rules: [] } });
    } catch (error) {
      console.error('Data Center workspace creation failed:', error);
      return send(res, 500, { error: 'Could not create Data Center workspace' });
    }
  }

  if (!['GET', 'POST'].includes(req.method)) {
    res.setHeader('Allow', 'GET, POST');
    return send(res, 405, { error: 'Method not allowed' });
  }

  const workspaceId = req.headers['x-workspace-id'];
  const token = req.headers['x-workspace-token'];
  if (!isWorkspaceId(workspaceId) || !isWorkspaceToken(token)) {
    return send(res, 401, { error: 'A valid workspace credential is required', code: 'INVALID_CREDENTIALS' });
  }

  try {
    const rows = await sql`SELECT workspace_id, token_hash, updated_at
      FROM public.dc_workspaces WHERE workspace_id = ${workspaceId}::uuid LIMIT 1`;
    const workspace = rows[0];
    if (!workspace || !workspaceTokenMatches(workspace.token_hash, token)) {
      return send(res, 401, { error: 'Workspace credential was not accepted', code: 'INVALID_CREDENTIALS' });
    }

    if (req.method === 'POST' && req.body?.action === 'status') {
      const counts = await sql`SELECT COUNT(*)::int AS transaction_count
        FROM public.dc_transactions WHERE workspace_id = ${workspaceId}::uuid`;
      return send(res, 200, {
        updatedAt: workspace.updated_at,
        transactionCount: Number(counts[0]?.transaction_count || 0)
      });
    }

    const payloadRows = (req.method === 'GET' || req.body?.action === 'load')
      ? await sql`SELECT payload FROM public.dc_workspaces WHERE workspace_id = ${workspaceId}::uuid LIMIT 1`
      : [];
    const currentPayload = payloadRows[0]?.payload || { transactions: [], rules: [] };
    if (req.method === 'POST' && req.body?.action === 'load') {
      return send(res, 200, { payload: currentPayload, updatedAt: workspace.updated_at });
    }
    if (req.method === 'GET') {
      // Backfill only legacy workspaces; normalized ledgers are already the durable source.
      const normalizedCount = await sql`SELECT COUNT(*)::int AS row_count FROM public.dc_transactions WHERE workspace_id = ${workspaceId}::uuid`;
      if (!Number(normalizedCount[0]?.row_count || 0) && Array.isArray(currentPayload.transactions) && currentPayload.transactions.length) {
        await syncNormalizedData(sql, workspaceId, currentPayload);
      }
      return send(res, 200, { payload: currentPayload, updatedAt: workspace.updated_at });
    }

    if (req.method === 'POST' && req.body?.action === 'clear-data') {
      // Clear imported workspace data only. Keep the workspace identity/token and an audit record.
      // Foreign-key cascades remove transaction matches together with their transactions.
      await sql`DELETE FROM public.dc_transactions WHERE workspace_id = ${workspaceId}::uuid`;
      await sql`DELETE FROM public.dc_counterparties WHERE workspace_id = ${workspaceId}::uuid`;
      await sql`DELETE FROM public.dc_categories WHERE workspace_id = ${workspaceId}::uuid`;
      await sql`DELETE FROM public.dc_classification_rules WHERE workspace_id = ${workspaceId}::uuid`;
      await sql`DELETE FROM public.dc_imports WHERE workspace_id = ${workspaceId}::uuid`;
      await sql`UPDATE public.dc_workspaces
        SET payload = '{"transactions":[],"rules":[],"imports":[]}'::jsonb, updated_at = NOW()
        WHERE workspace_id = ${workspaceId}::uuid`;
      await sql`INSERT INTO public.dc_audit_log (workspace_id, entity_type, entity_key, action, details)
        VALUES (${workspaceId}::uuid, 'workspace', ${workspaceId}, 'clear_imported_data',
          ${JSON.stringify({ source: 'data-center-ui', clearedAt: new Date().toISOString() })}::jsonb)`;
      return send(res, 200, { ok: true, cleared: true, payload: { transactions: [], rules: [], imports: [] } });
    }

    if (!['save', 'save-batch', 'confirm-one', 'confirm-all'].includes(req.body?.action)) return send(res, 400, { error: 'Unsupported action' });
    const payload = req.body.payload;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return send(res, 400, { error: 'Payload must be an object' });
    }
    if (!Array.isArray(payload.transactions) || !Array.isArray(payload.rules)) {
      return send(res, 400, { error: 'Payload must contain transactions and rules arrays' });
    }
    if (payload.imports !== undefined && !Array.isArray(payload.imports)) {
      return send(res, 400, { error: 'Payload imports must be an array' });
    }
    const normalizedPayload = { transactions: payload.transactions, rules: payload.rules, imports: Array.isArray(payload.imports) ? payload.imports : [] };
    const serialized = JSON.stringify(normalizedPayload);
    if (Buffer.byteLength(serialized, 'utf8') > MAX_PAYLOAD_BYTES) {
      return send(res, 413, { error: 'Workspace data exceeds the 5 MB prototype limit' });
    }

    if (req.body?.action === 'save-batch') {
      const batch = normalizedPayload.transactions;
      const finalBatch = req.body.finalBatch === true;
      if (batch.length > 1000) return send(res, 413, { error: 'A save batch may contain at most 1000 transactions' });
      const batchBytes = Buffer.byteLength(JSON.stringify(batch), 'utf8');
      if (batchBytes > 1024 * 1024) return send(res, 413, { error: 'A transaction batch exceeds the 1 MB limit' });
      const rulesForBatch = finalBatch ? normalizedPayload.rules : [];
      await syncNormalizedData(sql, workspaceId, { transactions: batch, rules: rulesForBatch });
      const batchKeys = batch.map((tx, index) => String(tx.id || tx.fingerprint || ''));
      const batchJson = JSON.stringify(batch);
      const rulesJson = JSON.stringify(normalizedPayload.rules);
      const importsJson = JSON.stringify(normalizedPayload.imports);
      const updatedRows = await sql`UPDATE public.dc_workspaces
        SET payload = jsonb_set(
          jsonb_set(
            jsonb_set(
              COALESCE(payload, '{"transactions":[],"rules":[],"imports":[]}'::jsonb),
              '{transactions}',
              (
                SELECT COALESCE(jsonb_agg(item), '[]'::jsonb)
                FROM jsonb_array_elements(COALESCE(payload->'transactions', '[]'::jsonb)) AS items(item)
                WHERE COALESCE(item->>'id', item->>'fingerprint', '') <> ALL(${batchKeys}::text[])
              ) || ${batchJson}::jsonb,
              true
            ),
            '{rules}',
            CASE WHEN ${finalBatch} THEN ${rulesJson}::jsonb ELSE COALESCE(payload->'rules', '[]'::jsonb) END,
            true
          ),
          '{imports}',
          CASE WHEN ${finalBatch} THEN ${importsJson}::jsonb ELSE COALESCE(payload->'imports', '[]'::jsonb) END,
          true
        ),
        updated_at = NOW()
        WHERE workspace_id = ${workspaceId}::uuid
        RETURNING updated_at`;
      if (finalBatch) {
        for (const item of normalizedPayload.imports) {
          const importId = String(item.id || '');
          if (!importId) continue;
          const sourceName = String(item.sourceName || 'Imported file').slice(0, 500);
          const importedCount = Math.max(0, Math.trunc(Number(item.importedCount) || 0));
          const skippedCount = Math.max(0, Math.trunc(Number(item.skippedCount) || 0));
          const metadata = JSON.stringify({ ...item, importId });
          await sql`INSERT INTO public.dc_imports
            (workspace_id, source_name, imported_count, skipped_count, status, metadata)
            SELECT ${workspaceId}::uuid, ${sourceName}, ${importedCount}, ${skippedCount}, ${String(item.status || 'completed')}, ${metadata}::jsonb
            WHERE NOT EXISTS (
              SELECT 1 FROM public.dc_imports
              WHERE workspace_id = ${workspaceId}::uuid AND metadata->>'importId' = ${importId}
            )`;
        }
        if (req.body.auditAction === 'confirm-all' || req.body.auditAction === 'confirm-one') {
          const action = req.body.auditAction === 'confirm-all' ? 'confirm_all' : 'confirm_one';
          const confirmedCount = req.body.auditAction === 'confirm-all'
            ? Math.max(0, Math.trunc(Number(req.body.totalTransactions) || batch.length))
            : 1;
          await sql`INSERT INTO public.dc_audit_log (workspace_id, entity_type, entity_key, action, details)
            VALUES (${workspaceId}::uuid, ${req.body.auditAction === 'confirm-all' ? 'transaction_batch' : 'transaction'}, NULL, ${action},
              ${JSON.stringify({ confirmedCount, totalTransactions: Math.max(0, Math.trunc(Number(req.body.totalTransactions) || batch.length)), source: 'data-center-ui' })}::jsonb)`;
        }
      }
      return send(res, 200, { ok: true, updatedAt: updatedRows[0]?.updated_at || null, normalized: true, batchCount: batch.length, finalBatch });
    }

    await syncNormalizedData(sql, workspaceId, normalizedPayload);
    if (req.body?.action === 'confirm-all' || req.body?.action === 'confirm-one') {
      const action = req.body.action === 'confirm-all' ? 'confirm_all' : 'confirm_one';
      const confirmedCount = req.body.action === 'confirm-all'
        ? normalizedPayload.transactions.filter(tx => tx.status === 'classified' && tx.confidence === 'Confirmed').length
        : 1;
      await sql`INSERT INTO public.dc_audit_log (workspace_id, entity_type, entity_key, action, details)
        VALUES (${workspaceId}::uuid, ${req.body.action === 'confirm-all' ? 'transaction_batch' : 'transaction'}, NULL, ${action},
          ${JSON.stringify({ confirmedCount, totalTransactions: normalizedPayload.transactions.length, source: 'data-center-ui' })}::jsonb)`;
    }
    for (const item of normalizedPayload.imports) {
      const importId = String(item.id || '');
      if (!importId) continue;
      const sourceName = String(item.sourceName || 'Imported file').slice(0, 500);
      const importedCount = Math.max(0, Math.trunc(Number(item.importedCount) || 0));
      const skippedCount = Math.max(0, Math.trunc(Number(item.skippedCount) || 0));
      const metadata = JSON.stringify({ ...item, importId });
      await sql`INSERT INTO public.dc_imports
        (workspace_id, source_name, imported_count, skipped_count, status, metadata)
        SELECT ${workspaceId}::uuid, ${sourceName}, ${importedCount}, ${skippedCount}, ${String(item.status || 'completed')}, ${metadata}::jsonb
        WHERE NOT EXISTS (
          SELECT 1 FROM public.dc_imports
          WHERE workspace_id = ${workspaceId}::uuid AND metadata->>'importId' = ${importId}
        )`;
    }
    const updatedRows = await sql`UPDATE public.dc_workspaces
      SET payload = ${serialized}::jsonb, updated_at = NOW()
      WHERE workspace_id = ${workspaceId}::uuid
      RETURNING updated_at`;
    return send(res, 200, { ok: true, updatedAt: updatedRows[0]?.updated_at || null, normalized: true });
  } catch (error) {
    console.error('Data Center request failed:', error);
    return send(res, 500, { error: 'Could not access Data Center storage' });
  }
}
