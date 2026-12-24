-- Universe Accounting Engine — migration 019
-- Bind each management workbook to one explicitly approved Data Center organization alias.

BEGIN;

ALTER TABLE accounting.management_workbook_entity_links
  ADD COLUMN IF NOT EXISTS source_alias_id uuid REFERENCES accounting.entity_source_aliases(id) ON DELETE RESTRICT;

CREATE INDEX IF NOT EXISTS management_workbook_entity_links_alias_idx
  ON accounting.management_workbook_entity_links(workspace_id,source_alias_id,status);

CREATE OR REPLACE VIEW accounting.v_management_bank_reconciliation AS
WITH workbook AS (
  SELECT w.workspace_id,w.workbook_key,w.file_name,w.sheets,l.entity_id,l.status AS entity_link_status,
    (SELECT r->'cells' FROM jsonb_array_elements(w.sheets->'pnl') r
      WHERE upper(btrim(COALESCE(r->'cells'->>0,'')))='ОБЩАЯ ВЫРУЧКА' LIMIT 1) AS pnl_revenue_cells,
    (SELECT r->'cells' FROM jsonb_array_elements(w.sheets->'cashFlow') r
      WHERE upper(btrim(COALESCE(r->'cells'->>0,'')))='ОБЩАЯ ВЫРУЧКА' LIMIT 1) AS cf_revenue_cells
  FROM public.core_management_workbooks w
  LEFT JOIN accounting.management_workbook_entity_links l
    ON l.workspace_id=w.workspace_id AND l.workbook_key=w.workbook_key
  WHERE w.sheets ? 'pnl' AND w.sheets ? 'cashFlow'
), months AS (
  SELECT generate_series(1,12)::integer AS month_number
), workbook_months AS (
  SELECT w.workspace_id,w.workbook_key,w.file_name,w.entity_id,w.entity_link_status,m.month_number,
    make_date(2025,m.month_number,1) AS period_start,
    accounting.try_parse_numeric(w.pnl_revenue_cells->>(3+(m.month_number-1)*4)) AS management_pnl_revenue,
    accounting.try_parse_numeric(w.cf_revenue_cells->>(1+(m.month_number-1)*4)) AS management_cashflow_revenue,
    accounting.try_parse_numeric(w.cf_revenue_cells->>(2+(m.month_number-1)*4)) AS management_bank_receipts,
    accounting.try_parse_numeric(w.cf_revenue_cells->>(3+(m.month_number-1)*4)) AS management_cash_receipts,
    accounting.try_parse_numeric(w.cf_revenue_cells->>(4+(m.month_number-1)*4)) AS management_in_transit_receipts
  FROM workbook w CROSS JOIN months m
), bank_months AS (
  SELECT link.workspace_id,link.workbook_key,
    date_trunc('month',accounting.try_parse_source_date(t.transaction_date))::date AS period_start,
    sum(t.amount) FILTER (
      WHERE t.direction='income'
        AND t.source_data->>'operationType' IN ('Поступление по платежным картам','Оплата от покупателя')
    ) AS bank_sales_receipts,
    sum(t.amount) FILTER (WHERE t.direction='income' AND t.currency='RUB') AS all_bank_incoming,
    sum(abs(t.amount)) FILTER (WHERE t.direction='expense' AND t.currency='RUB') AS all_bank_outgoing,
    count(*) FILTER (
      WHERE t.direction='income'
        AND t.source_data->>'operationType' IN ('Поступление по платежным картам','Оплата от покупателя')
    )::integer AS matched_receipt_rows,
    count(*)::integer AS bank_transaction_rows,
    sum(t.amount) FILTER (WHERE t.direction='income' AND t.currency='RUB' AND t.source_data->>'operationType'='Инкассация') AS bank_cash_collection,
    count(*) FILTER (WHERE COALESCE(t.currency,'')<>'RUB')::integer AS non_rub_rows
  FROM public.dc_transactions t
  JOIN accounting.management_workbook_entity_links link
    ON link.workspace_id=t.workspace_id AND link.status='approved'
  JOIN accounting.entity_source_aliases alias
    ON alias.workspace_id=t.workspace_id AND alias.entity_id=link.entity_id
   AND alias.id=link.source_alias_id
   AND alias.source_system='data_center' AND alias.status='approved'
   AND alias.normalized_value=lower(btrim(t.source_data->>'organization'))
   AND (alias.effective_from IS NULL OR alias.effective_from<=accounting.try_parse_source_date(t.transaction_date))
   AND (alias.effective_to IS NULL OR alias.effective_to>=accounting.try_parse_source_date(t.transaction_date))
  WHERE accounting.try_parse_source_date(t.transaction_date) IS NOT NULL
  GROUP BY link.workspace_id,link.workbook_key,date_trunc('month',accounting.try_parse_source_date(t.transaction_date))::date
)
SELECT w.workspace_id,w.workbook_key,w.file_name,w.entity_id,w.entity_link_status,w.month_number,w.period_start,
  w.management_pnl_revenue,w.management_cashflow_revenue,
  (w.management_pnl_revenue-w.management_cashflow_revenue) AS pnl_vs_cashflow_variance,
  w.management_bank_receipts,w.management_cash_receipts,w.management_in_transit_receipts,
  (w.management_bank_receipts+w.management_in_transit_receipts) AS management_bank_plus_transit,
  b.bank_sales_receipts,
  ((w.management_bank_receipts+w.management_in_transit_receipts)-b.bank_sales_receipts) AS bank_vs_management_variance,
  CASE
    WHEN w.management_cashflow_revenue IS NULL THEN 'missing_cashflow_row'
    WHEN COALESCE(w.management_cashflow_revenue,0)=0 AND COALESCE(w.management_pnl_revenue,0)<>0 THEN 'cashflow_data_missing'
    ELSE 'present'
  END AS management_cashflow_status,
  CASE
    WHEN w.management_cashflow_revenue IS NULL OR (COALESCE(w.management_cashflow_revenue,0)=0 AND COALESCE(w.management_pnl_revenue,0)<>0) THEN 'not_comparable'
    WHEN w.entity_link_status IS DISTINCT FROM 'approved' THEN 'entity_link_not_approved'
    WHEN b.bank_sales_receipts IS NULL THEN 'bank_data_missing'
    WHEN abs((w.management_bank_receipts+w.management_in_transit_receipts)-b.bank_sales_receipts)
      <= greatest(1000,abs(w.management_bank_receipts+w.management_in_transit_receipts)*0.005) THEN 'within_0_5_percent'
    ELSE 'variance_over_0_5_percent'
  END AS bank_reconciliation_status,
  COALESCE(b.bank_sales_receipts,0) AS bank_sales_receipts_value,
  COALESCE(b.bank_cash_collection,0) AS bank_cash_collection,
  COALESCE(b.all_bank_incoming,0) AS all_bank_incoming,
  COALESCE(b.all_bank_outgoing,0) AS all_bank_outgoing,
  COALESCE(b.matched_receipt_rows,0) AS matched_receipt_rows,
  COALESCE(b.bank_transaction_rows,0) AS bank_transaction_rows,
  COALESCE(b.non_rub_rows,0) AS non_rub_rows
FROM workbook_months w
LEFT JOIN bank_months b ON b.workspace_id=w.workspace_id AND b.workbook_key=w.workbook_key AND b.period_start=w.period_start;

INSERT INTO accounting.schema_migrations(version,description)
VALUES ('019','Bind management workbook reconciliation to explicit source alias')
ON CONFLICT (version) DO NOTHING;

COMMIT;
