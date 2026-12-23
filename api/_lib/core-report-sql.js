// SQL-backed aggregation for bank-ledger management reports.
// PostgreSQL performs filtering, classification, grouping and financial totals.
// The API receives only compact aggregate rows, never the transaction ledger.
export async function buildSqlPeriodReports(sql, workspaceId, period = {}) {
  const requestedFrom = /^\d{4}-\d{2}-\d{2}$/.test(String(period.from || '')) ? String(period.from) : '';
  const requestedTo = /^\d{4}-\d{2}-\d{2}$/.test(String(period.to || '')) ? String(period.to) : '';
  const organization = String(period.organization || '').trim();
  const result = await sql`
    WITH source_rows AS (
      SELECT t.transaction_key, t.transaction_date, t.amount::numeric AS amount,
        COALESCE(NULLIF(UPPER(BTRIM(t.currency)), ''), NULLIF(UPPER(BTRIM(t.source_data->>'currency')), ''), 'UNSPECIFIED') AS currency,
        COALESCE(NULLIF(t.counterparty_name,''), NULLIF(t.source_data->>'counterparty',''), '') AS counterparty,
        COALESCE(NULLIF(t.description,''), NULLIF(t.source_data->>'description',''), '') AS description,
        COALESCE(NULLIF(t.category_name,''), NULLIF(t.source_data->>'category',''), '') AS category,
        COALESCE(NULLIF(t.source_data->>'operationType',''), '') AS operation_type,
        COALESCE(NULLIF(t.source_data->>'accountingBasis',''), NULLIF(t.source_data->>'basis',''), NULLIF(t.source_data->>'sourceBasis',''), NULLIF(t.source_data->>'sourceType',''), '') AS accounting_basis,
        COALESCE(NULLIF(t.source_data->>'managementAccountCode',''), NULLIF(t.source_data->>'managementAccount',''), '') AS imported_code,
        COALESCE(NULLIF(t.source_data->>'kbsCode',''), NULLIF(t.source_data->>'accountCode',''), NULLIF(t.source_data->>'code',''), '') AS legacy_code,
        COALESCE(t.source_data->>'pnlStatus', '') AS pnl_status,
        COALESCE(t.source_data->>'cashFlowActivity', '') AS cash_flow_activity,
        COALESCE(t.source_data->>'managementCategory', '') AS management_category,
        COALESCE(NULLIF(t.source_data->>'bankAccount',''), NULLIF(t.source_data->>'account',''), NULLIF(t.source_data->>'accountNumber',''), 'Bank account') AS bank_account,
        COALESCE(t.source_data->>'accountBalance', t.source_data->>'runningBalance', t.source_data->>'balanceAfter', t.source_data->>'closingBalance') AS raw_balance,
        COALESCE(t.source_data->>'sourceType', '') AS source_type,
        COALESCE(t.source_data->>'role', '') AS counterparty_role,
        COALESCE(t.source_data->>'status', t.status, '') AS transaction_status,
        COALESCE(m.account_code, '') AS mapped_code,
        m.account_name AS mapped_name, m.account_type AS mapped_type, m.activity AS mapped_activity,
        CASE
          WHEN COALESCE(NULLIF(t.transaction_date,''), NULLIF(t.source_data->>'date',''), '') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' THEN substring(COALESCE(t.transaction_date, t.source_data->>'date') from 1 for 10)::date
          WHEN COALESCE(NULLIF(t.transaction_date,''), NULLIF(t.source_data->>'date',''), '') ~ '^[0-9]{1,2}[.][0-9]{1,2}[.][0-9]{4}$' THEN to_date(COALESCE(t.transaction_date, t.source_data->>'date'), 'DD.MM.YYYY')
          ELSE NULL
        END AS report_date
      FROM public.dc_transactions t
      LEFT JOIN public.core_account_mappings m
        ON m.workspace_id=t.workspace_id AND m.transaction_key=t.transaction_key AND m.approved=TRUE
      WHERE t.workspace_id=${workspaceId}::uuid
        AND (
          lower(COALESCE(t.source_data->>'accountingBasis', t.source_data->>'basis', t.source_data->>'sourceBasis', t.source_data->>'sourceType','')) IN ('cash','cash_basis','bank_statement','bank statement','bank')
          OR lower(COALESCE(t.source_data->>'sourceType',''))='bank_statement'
        )
        AND (${organization}='' OR BTRIM(COALESCE(t.source_data->>'organization',''))=${organization})
    ), classified AS (
      SELECT s.*,
        COALESCE(NULLIF(s.mapped_code,''), NULLIF(s.imported_code,''), CASE
          WHEN lower(s.operation_type) LIKE '%поступление по платежным картам%' THEN '4000'
          WHEN lower(s.operation_type)='оплата от покупателя' AND lower(s.description) ~ 'аренд' THEN '4100'
          WHEN lower(s.operation_type)='оплата от покупателя' THEN '4000'
          WHEN lower(s.operation_type)='возврат покупателю' THEN '4000'
          WHEN lower(s.operation_type)='возврат от поставщика' THEN '9900'
          WHEN lower(s.operation_type)='перечисление заработной платы' THEN '6000'
          WHEN lower(s.operation_type)='выплаты самозанятым по реестру' THEN '6300'
          WHEN lower(s.operation_type)='комиссия банка' THEN '6500'
          WHEN lower(s.operation_type)='уплата налога' THEN '9000'
          WHEN lower(s.operation_type) IN ('получение займа от контрагента','получение кредита в банке','возврат займа контрагенту') THEN '2300'
          WHEN lower(s.operation_type)='выдача займа контрагенту' THEN '1100'
          WHEN lower(s.operation_type) IN ('взнос в уставный капитал','личные средства предпринимателя') THEN '3000'
          WHEN lower(s.operation_type) IN ('перевод на другой счет организации','перевод с другого счета','инкассация') THEN '1000'
          WHEN lower(s.operation_type)='депозит' THEN '1300'
          WHEN lower(s.operation_type) IN ('перечисление подотчетному лицу','возврат от подотчетного лица') THEN '1300'
          WHEN lower(s.operation_type)='прочее поступление' THEN '4100'
          WHEN lower(s.operation_type)='оплата поставщику' AND lower(concat_ws(' ',s.description,s.counterparty,s.category)) ~ '(продукт|питан|мяс|рыб|морепродукт|алкогол|вино|пив|напит|кофе|чай|сироп|овощ|фрукт|сыр|молоч|хлеб|бакале|кревет|лосос|мидии|барабул|имбир|масл|сахар|кондитер|десерт|сок)' THEN '5000'
          WHEN lower(s.operation_type)='оплата поставщику' AND lower(concat_ws(' ',s.description,s.counterparty,s.category)) ~ '(процент|interest)' THEN '8000'
          WHEN lower(s.operation_type)='оплата поставщику' AND lower(concat_ws(' ',s.description,s.counterparty,s.category)) ~ '(роялти|паушальн|коммерческ.{0,20}концесс|франшиз)' THEN '6900'
          WHEN lower(s.operation_type)='оплата поставщику' AND lower(concat_ws(' ',s.description,s.counterparty,s.category)) ~ '(строитель|строймат|оборудован|мебел|стул|стол|кухн|вентиляц|кондиц|светильник|электромат|конструкц|потол|дизайн.проект|земельн|недвижим|купли.продажи|навес|окн|двер|плитк|керамогранит|монтаж|интерьер|капитальн|сантех|обшив|каркас|смр|отделоч|забор|поликарбонат|алюминиев|композит|экран|вывеск|озеленен|ковр|кашпо|декор|аквакомплекс|винный шкаф|посуд|тарел|скатерт|текстиль|пекарн|печь|холодиль|морозиль|система охлажд|сигнализац|пожарн|огнезащ|система безопас|освещени|профил|инженерн|материал|договор подряда|предоплат.{0,30}договор|аванс.{0,30}договор|производств.{0,30}монтаж|выполнен.{0,30}работ|общестрой|архитектурн|изделия из дерева)' THEN '1500'
          WHEN lower(s.operation_type)='оплата поставщику' AND lower(concat_ws(' ',s.description,s.counterparty,s.category)) ~ '(аренд|коммунал|электроэнерг|водоснабж|газоснабж|тко|вывоз отход|связь|интернет|прачеч|стирк|уборк|охрана)' THEN '6100'
          WHEN lower(s.operation_type)='оплата поставщику' AND lower(concat_ws(' ',s.description,s.counterparty,s.category)) ~ '(реклам|маркет|smm|продвиж|headhunter|таргет|пост|рейтинг)' THEN '6200'
          WHEN lower(s.operation_type)='оплата поставщику' AND lower(concat_ws(' ',s.description,s.counterparty,s.category)) ~ '(лицензи|программ|облачн|iiko|сайт|хостинг|подписк)' THEN '6400'
          WHEN lower(s.operation_type)='оплата поставщику' AND lower(concat_ws(' ',s.description,s.counterparty,s.category)) ~ '(доставк|перевоз|транспорт|топлив|бензин|гсм|такси|курьер|авиабилет|командиров|проживан)' THEN '6700'
          WHEN lower(s.operation_type)='оплата поставщику' AND lower(concat_ws(' ',s.description,s.counterparty,s.category)) ~ '(канцеляр|хозтовар|бумаг|картридж|офис|почтов|периодик|салфет|пакет)' THEN '6800'
          WHEN lower(s.operation_type)='оплата поставщику' AND lower(concat_ws(' ',s.description,s.counterparty,s.category)) ~ '(услуг|консультац|юридическ|бухгалтер|аудит|нотари|проектн|разработк|обслуживан|работы по договор)' THEN '6300'
          WHEN lower(s.operation_type)='оплата поставщику' THEN '9900'
          ELSE NULLIF(s.legacy_code,'')
        END, '9900') AS account_code,
        COALESCE(s.mapped_name,
          CASE COALESCE(NULLIF(s.mapped_code,''), NULLIF(s.imported_code,''), '9900')
            WHEN '4000' THEN 'Sales revenue' WHEN '4100' THEN 'Other operating income'
            WHEN '5000' THEN 'Cost of sales' WHEN '6000' THEN 'Payroll expenses'
            WHEN '6100' THEN 'Rent and utilities' WHEN '6200' THEN 'Marketing and advertising'
            WHEN '6300' THEN 'Professional and contractor services' WHEN '6400' THEN 'IT and subscriptions'
            WHEN '6500' THEN 'Bank fees' WHEN '6600' THEN 'Taxes and statutory charges'
            WHEN '6700' THEN 'Transport and travel' WHEN '6800' THEN 'Other operating expenses'
            WHEN '6900' THEN 'Franchise fees and royalties' WHEN '7000' THEN 'Depreciation'
            WHEN '8000' THEN 'Interest and finance costs' WHEN '9000' THEN 'Income taxes and statutory payments'
            WHEN '9900' THEN 'Unclassified transactions — provisional'
            WHEN '1000' THEN 'Internal cash movement' WHEN '1100' THEN 'Loans issued / receivable'
            WHEN '1300' THEN 'Deposits and other financial placements' WHEN '1500' THEN 'Capital expenditure / fixed assets'
            WHEN '2005' THEN 'Loans issued' WHEN '2006' THEN 'Repayment of loans issued'
            WHEN '2007' THEN 'Repayment of loans and borrowings received' WHEN '2008' THEN 'Loans and borrowings received'
            WHEN '2300' THEN 'Loans and borrowings' WHEN '3000' THEN 'Owner contributions and withdrawals'
            ELSE COALESCE(NULLIF(category,''), 'Management account ' || COALESCE(NULLIF(imported_code,''),'9900'))
          END) AS account_name,
        CASE
          WHEN s.mapped_type IS NOT NULL THEN s.mapped_type
          WHEN lower(s.pnl_status) LIKE 'excluded%' THEN CASE WHEN lower(s.cash_flow_activity) LIKE '%transfer%' THEN 'transfer' ELSE 'non_pnl' END
          WHEN COALESCE(NULLIF(s.imported_code,''),NULLIF(s.legacy_code,''),'')='4000' AND (lower(s.operation_type)='возврат покупателю' OR lower(s.management_category || ' ' || s.operation_type) ~ '(refund|возврат)') THEN 'income_adjustment'
          WHEN lower(s.operation_type)='возврат от поставщика' THEN 'non_pnl'
          WHEN COALESCE(NULLIF(s.imported_code,''),NULLIF(s.legacy_code,''),CASE WHEN lower(s.operation_type)='возврат от поставщика' THEN '9900' END,'9900')='9900' THEN CASE WHEN s.amount>=0 AND lower(s.operation_type)<>'возврат от поставщика' THEN 'income' ELSE 'expense' END
          WHEN COALESCE(NULLIF(s.imported_code,''),NULLIF(s.legacy_code,''),CASE WHEN lower(s.operation_type) IN ('оплата от покупателя','возврат покупателю','прочее поступление') THEN CASE WHEN lower(s.operation_type)='оплата от покупателя' AND lower(s.description) ~ 'аренд' THEN '4100' ELSE '4000' END END,'9900') IN ('4000','4100','1001','1002','1003','1004','1005','1006','1007','1008','2001','2002','2003','2004','2009','2016','3003') THEN 'income'
          WHEN COALESCE(NULLIF(s.imported_code,''),NULLIF(s.legacy_code,''),CASE WHEN lower(s.operation_type) IN ('перевод на другой счет организации','перевод с другого счета','инкассация') THEN '1000' END,'9900') IN ('1000') THEN 'transfer'
          WHEN COALESCE(NULLIF(s.imported_code,''),NULLIF(s.legacy_code,''),CASE WHEN lower(s.operation_type) IN ('выдача займа контрагенту','депозит','перечисление подотчетному лицу','возврат от подотчетного лица') THEN '1100' END,'9900') IN ('1100','1300','1500','2005','2006','2007','2008') THEN CASE WHEN COALESCE(NULLIF(s.imported_code,''),NULLIF(s.legacy_code,''),'') IN ('2005','2006','2007','2008') OR lower(s.operation_type) IN ('получение займа от контрагента','получение кредита в банке','возврат займа контрагенту') THEN 'financing' ELSE 'investing' END
          ELSE 'expense'
        END AS account_type,
        CASE
          WHEN s.mapped_activity IS NOT NULL THEN s.mapped_activity
          WHEN lower(s.cash_flow_activity) LIKE '%financ%' THEN 'financing'
          WHEN lower(s.cash_flow_activity) LIKE '%invest%' THEN 'investing'
          WHEN lower(s.cash_flow_activity) LIKE '%transfer%' THEN 'transfers'
          WHEN COALESCE(NULLIF(s.imported_code,''),'') IN ('2005','2006','2007','2008','2300','2500','3000','3100') THEN 'financing'
          WHEN COALESCE(NULLIF(s.imported_code,''),'') IN ('1100','1300','1500','2001','2002','2003','2004','2009','3003') THEN 'investing'
          WHEN COALESCE(NULLIF(s.imported_code,''),'')='1000' THEN 'transfers'
          ELSE 'operating'
        END AS activity
      FROM source_rows s
    ), dated AS (
      SELECT c.*,
        (c.account_type='transfer' OR c.activity='transfers') AS is_transfer,
        (c.account_type='financing' OR c.activity='financing') AS is_financing,
        (c.account_type='investing' OR c.activity='investing') AS is_investing,
        (c.account_type='non_pnl') AS is_non_pnl,
        (c.mapped_code='' AND c.account_code='9900') AS is_fallback
      FROM classified c
    ), bounds AS (
      SELECT COALESCE(NULLIF(${requestedFrom},'')::date, MIN(report_date)) AS date_from,
             COALESCE(NULLIF(${requestedTo},'')::date, MAX(report_date)) AS date_to
      FROM dated
    ), scoped AS (
      SELECT d.*, b.date_from, b.date_to
      FROM dated d CROSS JOIN bounds b
      WHERE d.report_date BETWEEN b.date_from AND b.date_to
    ), meta AS (
      SELECT jsonb_build_object(
        'from', (SELECT date_from::text FROM bounds), 'to', (SELECT date_to::text FROM bounds),
        'periodCount', COUNT(*),
        'currencies', COALESCE(jsonb_agg(DISTINCT currency ORDER BY currency) FILTER (WHERE currency IS NOT NULL),'[]'::jsonb),
        'fallbackCount', COUNT(*) FILTER (WHERE is_fallback),
        'unclassifiedCount', COUNT(*) FILTER (WHERE is_fallback),
        'pnlIncludedCount', COUNT(*) FILTER (WHERE NOT is_transfer AND NOT is_financing AND NOT is_investing AND NOT is_non_pnl AND amount<>0),
        'excludedNonOperatingCount', COUNT(*) FILTER (WHERE is_transfer OR is_financing OR is_investing),
        'zeroAmountCount', COUNT(*) FILTER (WHERE amount=0)
      ) AS value FROM scoped
    ), elimination AS (
      SELECT currency,
        LEAST(
          COALESCE(SUM(CASE WHEN lower(operation_type)='оплата от покупателя' AND lower(description) LIKE '%аренд%' AND lower(counterparty) LIKE '%александр%' THEN GREATEST(amount,0) ELSE 0 END),0),
          COALESCE(SUM(CASE WHEN lower(operation_type)='оплата поставщику' AND lower(description) LIKE '%аренд%' AND lower(counterparty) LIKE '%москал%' THEN ABS(LEAST(amount,0)) ELSE 0 END),0)
        ) AS eliminated
      FROM scoped GROUP BY currency
    ), pnl_group AS (
      SELECT currency, account_code AS code,
        (ARRAY_AGG(account_name ORDER BY report_date,transaction_key))[1] AS name,
        (ARRAY_AGG(account_type ORDER BY report_date,transaction_key))[1] AS type,
        SUM(CASE WHEN account_type='income_adjustment' THEN amount WHEN amount>0 THEN amount ELSE 0 END) AS income_raw,
        SUM(CASE WHEN account_type<>'income_adjustment' AND amount<0 THEN ABS(amount) ELSE 0 END) AS expenses_raw,
        COUNT(*)::int AS count, BOOL_OR(is_fallback) AS provisional
      FROM scoped
      WHERE NOT is_transfer AND NOT is_financing AND NOT is_investing AND NOT is_non_pnl AND amount<>0
      GROUP BY currency,account_code
    ), pnl_rows AS (
      SELECT p.currency,p.code,p.name,p.type,
        GREATEST(0,p.income_raw-CASE WHEN p.code='4100' THEN COALESCE(e.eliminated,0) ELSE 0 END) AS income,
        GREATEST(0,p.expenses_raw-CASE WHEN p.code='6100' THEN COALESCE(e.eliminated,0) ELSE 0 END) AS expenses,
        p.count,p.provisional
      FROM pnl_group p LEFT JOIN elimination e USING(currency)
    ), pnl_totals_calc AS (
      SELECT currency, SUM(income) AS income,
        CASE WHEN COUNT(*) FILTER (WHERE code='5000')>0 THEN SUM(expenses) FILTER (WHERE code='5000') ELSE NULL END AS cost_of_sales,
        CASE WHEN COUNT(*) FILTER (WHERE code='8000')>0 THEN SUM(expenses) FILTER (WHERE code='8000') ELSE NULL END AS finance_costs,
        CASE WHEN COUNT(*) FILTER (WHERE code='9000')>0 THEN SUM(expenses) FILTER (WHERE code='9000') ELSE NULL END AS tax,
        SUM(expenses) AS expenses
      FROM pnl_rows GROUP BY currency
    ), pnl_totals AS (
      SELECT c.currency, COALESCE(p.income,0) AS income, p.cost_of_sales,
        p.finance_costs, p.tax, COALESCE(p.expenses,0) AS expenses
      FROM (SELECT DISTINCT currency FROM scoped) c
      LEFT JOIN pnl_totals_calc p USING(currency)
    ), pnl_totals_json AS (
      SELECT jsonb_agg(jsonb_build_object(
        'currency',currency,'income',income,'costOfSales',cost_of_sales,
        'grossProfit',income-COALESCE(cost_of_sales,0),
        'operatingExpenses',expenses-COALESCE(cost_of_sales,0)-COALESCE(finance_costs,0)-COALESCE(tax,0),
        'ebitda',(income-COALESCE(cost_of_sales,0))-(expenses-COALESCE(cost_of_sales,0)-COALESCE(finance_costs,0)-COALESCE(tax,0)),
        'da',NULL,
        'ebit',(income-COALESCE(cost_of_sales,0))-(expenses-COALESCE(cost_of_sales,0)-COALESCE(finance_costs,0)-COALESCE(tax,0)),
        'financeCosts',finance_costs,'tax',tax,
        'netIncome',(income-COALESCE(cost_of_sales,0))-(expenses-COALESCE(cost_of_sales,0)-COALESCE(finance_costs,0)-COALESCE(tax,0))-COALESCE(finance_costs,0)-COALESCE(tax,0),
        'result',(income-COALESCE(cost_of_sales,0))-(expenses-COALESCE(cost_of_sales,0)-COALESCE(finance_costs,0)-COALESCE(tax,0))-COALESCE(finance_costs,0)-COALESCE(tax,0)
      )) AS value FROM pnl_totals
    ), cf_detail AS (
      SELECT currency,
        CASE WHEN is_transfer THEN 'transfers' WHEN is_financing THEN 'financing' WHEN is_investing THEN 'investing' ELSE activity END AS activity,
        account_code AS code, account_name AS name,
        SUM(GREATEST(amount,0)) AS inflows, SUM(ABS(LEAST(amount,0))) AS outflows,
        SUM(amount) AS net, COUNT(*)::int AS count, BOOL_OR(is_fallback) AS provisional
      FROM scoped GROUP BY currency,2,account_code,account_name
    ), cf_summary AS (
      SELECT currency,activity,SUM(inflows) AS inflows,SUM(outflows) AS outflows,
        SUM(net) AS net,SUM(count)::int AS count,BOOL_OR(provisional) AS provisional
      FROM cf_detail GROUP BY currency,activity
    ), cf_totals AS (
      SELECT currency,SUM(count)::int AS count,SUM(inflows) AS inflows,SUM(outflows) AS outflows,
        SUM(net) AS gross_net,SUM(net) FILTER (WHERE activity<>'transfers') AS net,
        SUM(net) FILTER (WHERE activity='operating') AS operating,
        SUM(net) FILTER (WHERE activity='investing') AS investing,
        SUM(net) FILTER (WHERE activity='financing') AS financing,
        SUM(net) FILTER (WHERE activity='transfers') AS transfers
      FROM cf_summary GROUP BY currency
    ), cash_ranked AS (
      SELECT bank_account AS account,currency,report_date::text AS date,
        CASE WHEN raw_balance ~ '^-?[0-9]+([.][0-9]+)?$' THEN raw_balance::numeric ELSE NULL END AS balance,
        ROW_NUMBER() OVER(PARTITION BY bank_account,currency ORDER BY report_date DESC) AS rn
      FROM dated CROSS JOIN bounds
      WHERE report_date IS NOT NULL AND report_date<=bounds.date_to AND NULLIF(BTRIM(raw_balance),'') IS NOT NULL
    ), cash_rows AS (
      SELECT account,currency,date,balance FROM cash_ranked WHERE rn=1 AND balance IS NOT NULL
    ), undated AS (
      SELECT * FROM dated WHERE report_date IS NULL
    ), undated_totals AS (
      SELECT currency,COUNT(*)::int AS count,SUM(amount) AS net FROM undated GROUP BY currency
    ), review_queue AS (
      SELECT jsonb_agg(jsonb_build_object(
        'transactionId',transaction_key,'date',COALESCE(transaction_date,''),'amount',amount,'currency',currency,
        'counterparty',counterparty,'operationType',operation_type,'description',description,
        'accountCode',account_code,'approved',mapped_code<>'','category',category
      )) AS value
      FROM (
        SELECT * FROM scoped
        WHERE mapped_code='' AND (account_code='9900' OR lower(category) ~ '(unclassified|needs review|не определено|требует проверки)')
        ORDER BY report_date,transaction_key LIMIT 500
      ) q
    )
    SELECT
      (SELECT value FROM meta) AS meta,
      COALESCE((SELECT jsonb_agg(to_jsonb(p) ORDER BY currency,code) FROM pnl_rows p),'[]'::jsonb) AS pnl_rows,
      COALESCE((SELECT value FROM pnl_totals_json),'[]'::jsonb) AS pnl_totals,
      COALESCE((SELECT jsonb_agg(to_jsonb(c) ORDER BY currency,activity,code) FROM cf_detail c),'[]'::jsonb) AS cf_details,
      COALESCE((SELECT jsonb_agg(to_jsonb(c) ORDER BY currency,activity) FROM cf_summary c),'[]'::jsonb) AS cf_summary,
      COALESCE((SELECT jsonb_agg(to_jsonb(c) ORDER BY currency) FROM cf_totals c),'[]'::jsonb) AS cf_totals,
      COALESCE((SELECT jsonb_agg(to_jsonb(c) ORDER BY account,currency) FROM cash_rows c),'[]'::jsonb) AS cash_rows,
      COALESCE((SELECT jsonb_agg(to_jsonb(u) ORDER BY currency) FROM undated_totals u),'[]'::jsonb) AS undated_totals,
      (SELECT COUNT(*)::int FROM undated) AS no_date_count,
      (SELECT COUNT(*)::int FROM dated WHERE amount=0 AND report_date BETWEEN (SELECT date_from FROM bounds) AND (SELECT date_to FROM bounds)) AS zero_amount_count,
      (SELECT value FROM review_queue) AS review_queue,
      (SELECT COALESCE(jsonb_object_agg(currency,eliminated) FILTER (WHERE eliminated>0),'{}'::jsonb) FROM elimination) AS eliminations
  `;
  const row = result[0] || {};
  const meta = row.meta || {};
  const pnlRows = row.pnl_rows || [];
  const pnlTotals = row.pnl_totals || [];
  const cfDetails = row.cf_details || [];
  const cfSummary = row.cf_summary || [];
  const cfTotals = row.cf_totals || [];
  const cashRows = row.cash_rows || [];
  const undatedTotals = row.undated_totals || [];
  const currencies = Array.isArray(meta.currencies) ? meta.currencies : [];
  const balanceByCurrency = [...new Set(cashRows.map(x => x.currency))].map(currency => ({
    currency, amount: cashRows.filter(x => x.currency === currency).reduce((sum,x) => sum + Number(x.balance || 0),0)
  }));
  const balanceKnown = cashRows.length > 0;
  const balanceSections = [
    {title:'ASSETS',groups:[{title:'Current assets',items:balanceByCurrency.map(x=>({name:'Cash and cash equivalents',currency:x.currency,amount:x.amount,code:'1000',known:true}))},{title:'Non-current assets',items:[{name:'Property, plant & equipment and intangibles',amount:null,known:false},{name:'Other non-current assets',amount:null,known:false}]}]},
    {title:'EQUITY AND LIABILITIES',groups:[{title:'Equity',items:[{name:'Contributed capital',amount:null,known:false},{name:'Retained earnings',amount:null,known:false}]},{title:'Non-current liabilities',items:[{name:'Loans and borrowings',amount:null,known:false}]},{title:'Current liabilities',items:[{name:'Accounts payable',amount:null,known:false},{name:'Taxes and payroll liabilities',amount:null,known:false}]}]}
  ];
  const report = {
    from: meta.from || '', to: meta.to || '', periodCount: Number(meta.periodCount || 0), currencies,
    pnlRows, pnlTotals, intercompanyRentEliminations: row.eliminations || {},
    cashFlowRows: cfSummary, cashFlowDetails: cfDetails, cashFlowTotals: cfTotals,
    cashRows, balanceKnown, balanceAvailable: balanceKnown, balanceSections, balanceByCurrency,
    balanceAsOf: cashRows.map(x=>x.date).sort().at(-1) || meta.to || '',
    fallbackCount: Number(meta.fallbackCount || 0), unclassifiedCount: Number(meta.unclassifiedCount || 0),
    pnlIncludedCount: Number(meta.pnlIncludedCount || 0), excludedNonOperatingCount: Number(meta.excludedNonOperatingCount || 0),
    noDateCount: Number(row.no_date_count || 0), zeroAmountCount: Number(meta.zeroAmountCount || 0),
    undatedRows: [], undatedTotals, accountChart: []
  };
  return { report, reviewQueue: row.review_queue || [] };
}
