import { neon } from '@neondatabase/serverless';
import { workspaceTokenMatches, isWorkspaceId, isWorkspaceToken } from './_lib/workspace-auth.js';

const send=(res,status,body)=>res.status(status).json(body);

async function ensureSummarySchema(sql){
 await sql`CREATE TABLE IF NOT EXISTS public.core_dashboard_aggregates (
  workspace_id UUID PRIMARY KEY REFERENCES public.dc_workspaces(workspace_id) ON DELETE CASCADE,
  source_updated_at TEXT NOT NULL,
  summary JSONB NOT NULL,
  refreshed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
 )`;
 await sql`ALTER TABLE public.core_dashboard_aggregates ALTER COLUMN source_updated_at TYPE TEXT USING source_updated_at::text`;
}

export default async function handler(req,res){
 res.setHeader('Cache-Control','no-store');
 res.setHeader('X-Content-Type-Options','nosniff');
 if(req.method!=='POST')return send(res,405,{error:'Method not allowed'});
 if(!process.env.DATABASE_URL)return send(res,503,{error:'Database connection is not configured'});
 const workspaceId=req.headers['x-workspace-id'];
 const token=req.headers['x-workspace-token'];
 if(!isWorkspaceId(workspaceId)||!isWorkspaceToken(token))return send(res,401,{error:'Valid workspace credentials are required'});
 try{
  const sql=neon(process.env.DATABASE_URL);
  await ensureSummarySchema(sql);
  const ws=await sql`SELECT workspace_id,token_hash,updated_at::text AS updated_at FROM public.dc_workspaces WHERE workspace_id=${workspaceId}::uuid LIMIT 1`;
  const workspace=ws[0];
  if(!workspace||!workspaceTokenMatches(workspace.token_hash,token))return send(res,401,{error:'Workspace credentials were not accepted'});
  const cached=await sql`SELECT summary FROM public.core_dashboard_aggregates WHERE workspace_id=${workspaceId}::uuid AND source_updated_at=${workspace.updated_at} LIMIT 1`;
  if(cached[0]?.summary)return send(res,200,{summary:cached[0].summary,cached:true});
  const result=await sql`
   WITH base AS (
    SELECT amount,currency,transaction_date,category_name,status,counterparty_name,
      COALESCE(NULLIF(source_data->>'accountingBasis',''),NULLIF(source_data->>'basis',''),NULLIF(source_data->>'sourceBasis',''),NULLIF(source_data->>'sourceType',''),'') AS basis,
      COALESCE(category_name,'') AS category,
      COALESCE(description,'') AS description,
      COALESCE(source_data->>'role','') AS role,
      COALESCE(source_data->>'date',transaction_date,'') AS tx_date,
      COALESCE(source_data->>'status',status,'') AS tx_status,
      COALESCE(source_data->>'counterparty',counterparty_name,'') AS counterparty
    FROM public.dc_transactions WHERE workspace_id=${workspaceId}::uuid
   ), readiness AS (
    SELECT *,
     (
      (NULLIF(BTRIM(category),'') IS NULL OR LOWER(category) IN ('needs review','unclassified','не определено','требует проверки'))
      OR LOWER(basis) NOT IN ('cash','cash_basis','bank_statement','bank statement','bank','accrual','accrual_basis','accounting_journal','accounting journal','crm_export','1c','1с')
      OR tx_date !~ '^\\d{4}-\\d{2}-\\d{2}$'
      OR NULLIF(BTRIM(counterparty),'') IS NULL
      OR NULLIF(BTRIM(role),'') IS NULL OR LOWER(role) IN ('unknown','unconfirmed')
      OR amount=0
      OR LOWER(tx_status) ~ '(review|pending|unclassified|needs review)'
     ) AS not_ready
    FROM base
   ), lane_rows AS (
    SELECT CASE
     WHEN (LOWER(category||' '||description) ~ '(internal transfers?|own account|между своими счетами|внутренн.*перевод|перевод между собственн|собственный сч[её]т)') OR LOWER(category)='internal transfers' THEN 'treasury'
     WHEN (LOWER(category||' '||description) ~ '(owner contribution|owner withdrawal|capital contribution|equity|инвестици.*собственник|вклад собственник|взнос собственник|изъятие собственник|дивиденд)') OR LOWER(category) IN ('owner contributions','owner withdrawals','investments') THEN 'equity'
     WHEN (LOWER(category||' '||description) ~ '(loan|credit received|loan principal|principal repayment|займ|заем|кредит|тело кредита|погашение основного долга)') OR LOWER(category) IN ('loans received','loans issued','loan repayments') THEN 'financing'
     WHEN LOWER(category||' '||description) ~ '(tax|налог|ндфл|ндс|страхов.*взнос|пфр|соц.*взнос)' THEN 'tax'
     WHEN LOWER(category||' '||description) ~ '(salary|payroll|зарплат|аванс|отпускн|преми)' THEN 'people'
     WHEN LOWER(category||' '||description) ~ '(refund|возврат|сторно)' THEN 'refund'
     WHEN LOWER(category||' '||description) ~ '(rent|аренд|коммунал|электроэнерг)' THEN 'operations'
     WHEN amount>0 THEN 'revenue' WHEN amount<0 THEN 'expenses' ELSE 'review' END AS lane
    FROM base
   ), totals AS (
    SELECT COUNT(*)::int AS total_transactions,
      COALESCE(SUM(amount) FILTER(WHERE amount>0),0)::numeric AS inbound,
      COALESCE(SUM(ABS(amount)) FILTER(WHERE amount<0),0)::numeric AS outbound,
      COUNT(*) FILTER(WHERE NULLIF(BTRIM(category),'') IS NULL OR LOWER(tx_status) IN ('review','needs_review'))::int AS unclassified,
      COUNT(*) FILTER(WHERE not_ready)::int AS not_ready,
      COUNT(*) FILTER(WHERE tx_date !~ '^\\d{4}-\\d{2}-\\d{2}$')::int AS missing_date,
      COUNT(*) FILTER(WHERE NULLIF(BTRIM(counterparty),'') IS NULL)::int AS missing_counterparty,
      COUNT(*) FILTER(WHERE LOWER(basis) NOT IN ('cash','cash_basis','bank_statement','bank statement','bank','accrual','accrual_basis','accounting_journal','accounting journal','crm_export','1c','1с'))::int AS missing_basis,
      COUNT(*) FILTER(WHERE NULLIF(BTRIM(role),'') IS NULL OR LOWER(role) IN ('unknown','unconfirmed'))::int AS missing_role,
      COUNT(*) FILTER(WHERE amount=0)::int AS zero_amount,
      COUNT(DISTINCT NULLIF(LOWER(NULLIF(BTRIM(counterparty),'')),'unknown'))::int AS counterparties,
      COUNT(DISTINCT NULLIF(BTRIM(category),''))::int AS categories,
      MIN(NULLIF(tx_date,'')) AS period_from,MAX(NULLIF(tx_date,'')) AS period_to,
      COALESCE(ROUND(100.0*(COUNT(*)-COUNT(*) FILTER(WHERE not_ready))/NULLIF(COUNT(*),0))::int,0) AS ready_percent
    FROM readiness
   ), currency_totals AS (
    SELECT COALESCE(NULLIF(UPPER(currency),''),'UNSPECIFIED') AS currency,
      COALESCE(SUM(amount) FILTER(WHERE amount>0),0)::numeric AS inflows,
      COALESCE(SUM(ABS(amount)) FILTER(WHERE amount<0),0)::numeric AS outflows
    FROM base GROUP BY 1
   ), lane_totals AS (
    SELECT lane,COUNT(*)::int AS count FROM lane_rows GROUP BY lane
   )
   SELECT jsonb_build_object(
    'totalTransactions',t.total_transactions,'inbound',t.inbound,'outbound',t.outbound,
    'unclassified',t.unclassified,'notReady',t.not_ready,'readyPercent',t.ready_percent,
    'missingDate',t.missing_date,'missingCounterparty',t.missing_counterparty,'missingBasis',t.missing_basis,
    'missingRole',t.missing_role,'zeroAmount',t.zero_amount,'counterparties',t.counterparties,
    'cats',t.categories,'from',COALESCE(t.period_from,'—'),'to',COALESCE(t.period_to,'—'),
    'currencies',COALESCE((SELECT jsonb_agg(currency ORDER BY currency) FROM currency_totals WHERE currency<>'UNSPECIFIED'),'[]'::jsonb),
    'inflowsByCurrency',COALESCE((SELECT jsonb_agg(jsonb_build_object('currency',currency,'total',inflows) ORDER BY currency) FROM currency_totals),'[]'::jsonb),
    'outflowsByCurrency',COALESCE((SELECT jsonb_agg(jsonb_build_object('currency',currency,'total',outflows) ORDER BY currency) FROM currency_totals),'[]'::jsonb),
    'lanes',jsonb_build_object(
      'revenue',COALESCE((SELECT count FROM lane_totals WHERE lane='revenue'),0),
      'expenses',COALESCE((SELECT count FROM lane_totals WHERE lane='expenses'),0),
      'tax',COALESCE((SELECT count FROM lane_totals WHERE lane='tax'),0),
      'people',COALESCE((SELECT count FROM lane_totals WHERE lane='people'),0),
      'treasury',COALESCE((SELECT count FROM lane_totals WHERE lane='treasury'),0),
      'financing',COALESCE((SELECT count FROM lane_totals WHERE lane='financing'),0),
      'equity',COALESCE((SELECT count FROM lane_totals WHERE lane='equity'),0),
      'refund',COALESCE((SELECT count FROM lane_totals WHERE lane='refund'),0),
      'operations',COALESCE((SELECT count FROM lane_totals WHERE lane='operations'),0),
      'review',COALESCE((SELECT count FROM lane_totals WHERE lane='review'),0)
    )
   ) AS summary FROM totals t
  `;
  const summary=result[0]?.summary||{};
  await sql`INSERT INTO public.core_dashboard_aggregates(workspace_id,source_updated_at,summary,refreshed_at)
    VALUES(${workspaceId}::uuid,${workspace.updated_at},${JSON.stringify(summary)}::jsonb,NOW())
    ON CONFLICT(workspace_id) DO UPDATE SET source_updated_at=EXCLUDED.source_updated_at,
      summary=EXCLUDED.summary,refreshed_at=NOW()`;
  return send(res,200,{summary,cached:false});
 }catch(error){
  console.error('Core SQL summary failed:',error);
  return send(res,500,{error:error.message||'Core SQL summary failed'});
 }
}
