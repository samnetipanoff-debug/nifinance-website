-- Universe Accounting Engine — migration 012
-- Versioned starter charts and standard-specific statement templates.
-- IFRS and US GAAP charts are internal starter charts (not prescribed statutory charts).
-- RASBU rows are a starter subset based on the 94н chart; source verification is documented.

BEGIN;

CREATE TABLE reporting.chart_templates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  standard_id uuid NOT NULL REFERENCES accounting.accounting_standards(id) ON DELETE RESTRICT,
  template_code text NOT NULL,
  template_name text NOT NULL,
  version_label text NOT NULL,
  source_reference text,
  effective_from date,
  effective_to date,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','active','retired')),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (standard_id,template_code,version_label)
);

CREATE TABLE reporting.chart_template_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  chart_template_id uuid NOT NULL REFERENCES reporting.chart_templates(id) ON DELETE CASCADE,
  account_code text NOT NULL,
  account_name text NOT NULL,
  account_type text NOT NULL CHECK (account_type IN ('asset','liability','equity','revenue','expense','contra_asset','contra_liability','contra_equity','other_income','other_expense')),
  normal_balance text NOT NULL CHECK (normal_balance IN ('debit','credit')),
  is_postable boolean NOT NULL DEFAULT true,
  cash_flow_class text CHECK (cash_flow_class IN ('operating','investing','financing','non_cash','unclassified')),
  balance_sheet_line_code text,
  income_statement_line_code text,
  cash_flow_line_code text,
  parent_account_code text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  UNIQUE (chart_template_id,account_code)
);

CREATE INDEX chart_template_accounts_order_idx
  ON reporting.chart_template_accounts(chart_template_id,account_code);

CREATE OR REPLACE FUNCTION reporting.apply_chart_template(
  p_workspace_id uuid,
  p_book_id uuid,
  p_chart_template_id uuid,
  p_effective_date date,
  p_actor text DEFAULT 'SYSTEM_TEMPLATE'
)
RETURNS integer
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = accounting, reporting, public, pg_temp
AS $$
DECLARE
  v_template reporting.chart_templates%ROWTYPE;
  v_book accounting.books%ROWTYPE;
  v_count integer;
  v_template_id uuid;
  v_statement record;
BEGIN
  SELECT * INTO v_template FROM reporting.chart_templates
  WHERE id=p_chart_template_id AND status='active';
  IF NOT FOUND THEN RAISE EXCEPTION 'Active chart template not found'; END IF;

  SELECT * INTO v_book FROM accounting.books
  WHERE workspace_id=p_workspace_id AND id=p_book_id AND status='active'
  FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Active accounting book not found'; END IF;
  IF v_book.standard_id<>v_template.standard_id THEN
    RAISE EXCEPTION 'Chart template standard does not match book standard';
  END IF;
  IF (v_template.effective_from IS NOT NULL AND p_effective_date<v_template.effective_from)
     OR (v_template.effective_to IS NOT NULL AND p_effective_date>v_template.effective_to) THEN
    RAISE EXCEPTION 'Chart template is not effective on requested date';
  END IF;
  IF EXISTS (SELECT 1 FROM accounting.accounts a WHERE a.workspace_id=p_workspace_id AND a.book_id=p_book_id) THEN
    RAISE EXCEPTION 'Book already has accounts; chart template application is not destructive and will not overwrite an existing chart';
  END IF;

  INSERT INTO accounting.accounts(
    workspace_id,book_id,account_code,account_name,account_type,normal_balance,
    is_postable,cash_flow_class,reporting_tags
  )
  SELECT p_workspace_id,p_book_id,ta.account_code,ta.account_name,ta.account_type,ta.normal_balance,
    ta.is_postable,ta.cash_flow_class,
    jsonb_build_object('chart_template_id',v_template.id,'chart_template_code',v_template.template_code,
      'balance_sheet_line_code',ta.balance_sheet_line_code,
      'income_statement_line_code',ta.income_statement_line_code,
      'cash_flow_line_code',ta.cash_flow_line_code)
  FROM reporting.chart_template_accounts ta
  WHERE ta.chart_template_id=v_template.id
  ORDER BY ta.account_code;

  UPDATE accounting.accounts child
  SET parent_account_id=parent.id
  FROM reporting.chart_template_accounts ta
  JOIN accounting.accounts parent
    ON parent.workspace_id=p_workspace_id AND parent.book_id=p_book_id
   AND parent.account_code=ta.parent_account_code
  WHERE child.workspace_id=p_workspace_id AND child.book_id=p_book_id
    AND child.account_code=ta.account_code AND ta.chart_template_id=v_template.id
    AND ta.parent_account_code IS NOT NULL;

  GET DIAGNOSTICS v_count=ROW_COUNT;

  FOR v_statement IN
    SELECT DISTINCT x.statement_code,x.template_code
    FROM (
      SELECT 'balance_sheet'::text AS statement_code,
        v_template.template_code || '_BS_' || CASE WHEN v_template.standard_id=(SELECT id FROM accounting.accounting_standards WHERE standard_code='IFRS') AND p_effective_date>='2027-01-01' THEN '2027' ELSE 'BASE' END AS template_code
      UNION ALL
      SELECT 'income_statement',
        v_template.template_code || '_PL_' || CASE WHEN v_template.standard_id=(SELECT id FROM accounting.accounting_standards WHERE standard_code='IFRS') AND p_effective_date>='2027-01-01' THEN '2027' ELSE 'BASE' END
    ) x
  LOOP
    SELECT id INTO v_template_id FROM reporting.statement_templates st
    WHERE st.standard_id=v_template.standard_id AND st.template_code=v_statement.template_code
      AND st.status='active'
      AND (st.effective_from IS NULL OR st.effective_from<=p_effective_date)
      AND (st.effective_to IS NULL OR st.effective_to>=p_effective_date)
    ORDER BY st.effective_from DESC NULLS LAST LIMIT 1;

    IF v_template_id IS NOT NULL THEN
      INSERT INTO reporting.account_mappings(
        workspace_id,book_id,account_id,statement_line_id,status,mapping_source,
        sign_multiplier,notes,approved_at,approved_by
      )
      SELECT p_workspace_id,p_book_id,a.id,sl.id,'approved','imported',1,
        'Generated from approved chart template ' || v_template.template_code,
        now(),p_actor
      FROM accounting.accounts a
      JOIN reporting.chart_template_accounts ta
        ON ta.chart_template_id=v_template.id AND ta.account_code=a.account_code
      JOIN reporting.statement_lines sl
        ON sl.template_id=v_template_id
       AND sl.line_code=CASE WHEN v_statement.statement_code='balance_sheet'
         THEN ta.balance_sheet_line_code ELSE ta.income_statement_line_code END
      WHERE a.workspace_id=p_workspace_id AND a.book_id=p_book_id
        AND CASE WHEN v_statement.statement_code='balance_sheet'
          THEN ta.balance_sheet_line_code ELSE ta.income_statement_line_code END IS NOT NULL
      ON CONFLICT DO NOTHING;
    END IF;
  END LOOP;

  SELECT count(*) INTO v_count FROM accounting.accounts
  WHERE workspace_id=p_workspace_id AND book_id=p_book_id;
  RETURN v_count;
END;
$$;

-- Standard version records: presentation and recognition standards must remain time-aware.
INSERT INTO accounting.standard_versions(standard_id,version_label,effective_from,effective_to,source_url,notes)
SELECT id,'IAS1-2026',DATE '2020-01-01',DATE '2026-12-31',
  'https://www.ifrs.org/issued-standards/list-of-standards/ias-1-presentation-of-financial-statements/',
  'IAS 1 presentation framework for periods beginning before IFRS 18 effective date.'
FROM accounting.accounting_standards WHERE standard_code='IFRS'
ON CONFLICT DO NOTHING;
INSERT INTO accounting.standard_versions(standard_id,version_label,effective_from,source_url,notes)
SELECT id,'IFRS18-2027',DATE '2027-01-01',
  'https://www.ifrs.org/issued-standards/list-of-standards/ifrs-18-presentation-and-disclosure-in-financial-statements/',
  'IFRS 18 applies for annual periods beginning on or after 1 January 2027; early application permitted.'
FROM accounting.accounting_standards WHERE standard_code='IFRS'
ON CONFLICT DO NOTHING;
INSERT INTO accounting.standard_versions(standard_id,version_label,effective_from,effective_to,source_url,notes)
SELECT id,'US-GAAP-2025',DATE '2025-01-01',DATE '2025-12-31',
  'https://fasb.org/standards',
  'Internal period marker for 2025 reporting. FASB ASC remains authoritative; this is not a complete Codification snapshot.'
FROM accounting.accounting_standards WHERE standard_code='US_GAAP'
ON CONFLICT DO NOTHING;
INSERT INTO accounting.standard_versions(standard_id,version_label,effective_from,source_url,notes)
SELECT id,'US-GAAP-2026',DATE '2026-01-01',
  'https://fasb.org/standards',
  'FASB Accounting Standards Codification is authoritative US GAAP source; this is a system version marker, not a complete codification snapshot.'
FROM accounting.accounting_standards WHERE standard_code='US_GAAP'
ON CONFLICT DO NOTHING;
INSERT INTO accounting.standard_versions(standard_id,version_label,effective_from,source_url,notes)
SELECT id,'RASBU-94N-2010-STARTER',DATE '2011-01-01',
  'https://www.consultant.ru/document/cons_doc_LAW_29165/',
  'Starter chart subset derived from Order 94н amended through 08.11.2010. Confirm official text and current applicability before statutory use.'
FROM accounting.accounting_standards WHERE standard_code='RASBU'
ON CONFLICT DO NOTHING;

-- Chart template headers.
INSERT INTO reporting.chart_templates(standard_id,template_code,template_name,version_label,source_reference,effective_from,status,metadata)
SELECT s.id,x.code,x.name,x.version,x.source,x.effective::date,'active',x.meta::jsonb
FROM accounting.accounting_standards s
JOIN (VALUES
 ('IFRS','IFRS_BASE','IFRS general-purpose starter chart','v1','https://www.ifrs.org/issued-standards/','2020-01-01','{"nature":"internal_starter_chart","not_prescribed_by_ifrs":true}'),
 ('US_GAAP','USGAAP_BASE','US GAAP general-purpose starter chart','v1','https://fasb.org/standards','2025-01-01','{"nature":"internal_starter_chart","not_prescribed_by_fasb":true}'),
 ('RASBU','RASBU_94N','РСБУ — рабочий стартовый план счетов','94н subset v1','https://www.consultant.ru/document/cons_doc_LAW_29165/','2011-01-01','{"nature":"starter_subset","official_source_verification_required":true}')
) AS x(standard_code,code,name,version,source,effective,meta) ON s.standard_code=x.standard_code
ON CONFLICT (standard_id,template_code,version_label) DO NOTHING;

-- Chart rows. IFRS and US GAAP are internal starter charts, not charts prescribed by the standard setter.
INSERT INTO reporting.chart_template_accounts(
 chart_template_id,account_code,account_name,account_type,normal_balance,is_postable,cash_flow_class,
 balance_sheet_line_code,income_statement_line_code,cash_flow_line_code
)
SELECT ct.id,v.account_code,v.account_name,v.account_type,v.normal_balance,v.is_postable,v.cash_flow_class,
       v.bs_line,v.pl_line,NULL::text
FROM (VALUES
('IFRS','1000','Cash and cash equivalents','asset','debit',true,'operating','BS_CASH',NULL),
('IFRS','1100','Trade receivables','asset','debit',true,'operating','BS_RECEIVABLES',NULL),
('IFRS','1200','Contract assets','asset','debit',true,'operating','BS_CONTRACT_ASSETS',NULL),
('IFRS','1300','Inventories','asset','debit',true,'operating','BS_INVENTORY',NULL),
('IFRS','1400','Prepayments and other current assets','asset','debit',true,'operating','BS_OTHER_CURRENT_ASSETS',NULL),
('IFRS','1500','Property, plant and equipment','asset','debit',true,'investing','BS_PPE',NULL),
('IFRS','1590','Accumulated depreciation — PPE','contra_asset','credit',true,'investing','BS_PPE',NULL),
('IFRS','1600','Intangible assets','asset','debit',true,'investing','BS_INTANGIBLES',NULL),
('IFRS','1690','Accumulated amortisation — intangibles','contra_asset','credit',true,'investing','BS_INTANGIBLES',NULL),
('IFRS','1700','Right-of-use assets','asset','debit',true,'investing','BS_ROU',NULL),
('IFRS','1800','Deferred tax assets','asset','debit',true,'operating','BS_DTA',NULL),
('IFRS','1900','Other non-current assets','asset','debit',true,'investing','BS_OTHER_NCA',NULL),
('IFRS','2000','Trade payables','liability','credit',true,'operating','BS_PAYABLES',NULL),
('IFRS','2100','Accrued expenses and other current liabilities','liability','credit',true,'operating','BS_ACCRUALS',NULL),
('IFRS','2200','Current tax liabilities','liability','credit',true,'operating','BS_TAX_PAYABLE',NULL),
('IFRS','2300','Current borrowings','liability','credit',true,'financing','BS_BORROWINGS_CURRENT',NULL),
('IFRS','2400','Current lease liabilities','liability','credit',true,'financing','BS_LEASE_CURRENT',NULL),
('IFRS','2500','Non-current borrowings','liability','credit',true,'financing','BS_BORROWINGS_NONCURRENT',NULL),
('IFRS','2600','Non-current lease liabilities','liability','credit',true,'financing','BS_LEASE_NONCURRENT',NULL),
('IFRS','2700','Deferred tax liabilities','liability','credit',true,'operating','BS_DTL',NULL),
('IFRS','3000','Share capital','equity','credit',true,'financing','BS_SHARE_CAPITAL',NULL),
('IFRS','3100','Retained earnings','equity','credit',true,'financing','BS_RETAINED_EARNINGS',NULL),
('IFRS','3200','Other components of equity / OCI','equity','credit',true,'financing','BS_OCI',NULL),
('IFRS','4000','Revenue from contracts with customers','revenue','credit',true,'operating',NULL,'PL_REVENUE'),
('IFRS','4100','Other operating income','other_income','credit',true,'operating',NULL,'PL_OTHER_OPERATING'),
('IFRS','5000','Cost of sales','expense','debit',true,'operating',NULL,'PL_COGS'),
('IFRS','5100','Employee benefits expense','expense','debit',true,'operating',NULL,'PL_EMPLOYEE'),
('IFRS','5200','Occupancy and utilities','expense','debit',true,'operating',NULL,'PL_OCCUPANCY'),
('IFRS','5300','Selling and marketing expense','expense','debit',true,'operating',NULL,'PL_MARKETING'),
('IFRS','5400','Depreciation and amortisation','expense','debit',true,'operating',NULL,'PL_DA'),
('IFRS','5500','General and administrative expense','expense','debit',true,'operating',NULL,'PL_GA'),
('IFRS','5600','Impairment and provisions','expense','debit',true,'operating',NULL,'PL_IMPAIRMENT'),
('IFRS','5700','Finance costs','expense','debit',true,'financing',NULL,'PL_FINANCE'),
('IFRS','5800','Income tax expense','expense','debit',true,'operating',NULL,'PL_TAX'),
('US_GAAP','1000','Cash and cash equivalents','asset','debit',true,'operating','BS_CASH',NULL),
('US_GAAP','1100','Accounts receivable, net','asset','debit',true,'operating','BS_RECEIVABLES',NULL),
('US_GAAP','1200','Inventory','asset','debit',true,'operating','BS_INVENTORY',NULL),
('US_GAAP','1300','Prepaid expenses and other current assets','asset','debit',true,'operating','BS_OTHER_CURRENT_ASSETS',NULL),
('US_GAAP','1400','Other current assets','asset','debit',true,'operating','BS_OTHER_CURRENT_ASSETS',NULL),
('US_GAAP','1500','Property and equipment','asset','debit',true,'investing','BS_PPE',NULL),
('US_GAAP','1590','Accumulated depreciation','contra_asset','credit',true,'investing','BS_PPE',NULL),
('US_GAAP','1600','Intangible assets','asset','debit',true,'investing','BS_INTANGIBLES',NULL),
('US_GAAP','1700','Operating lease right-of-use assets','asset','debit',true,'investing','BS_ROU',NULL),
('US_GAAP','1800','Deferred tax assets','asset','debit',true,'operating','BS_DTA',NULL),
('US_GAAP','1900','Other non-current assets','asset','debit',true,'investing','BS_OTHER_NCA',NULL),
('US_GAAP','2000','Accounts payable','liability','credit',true,'operating','BS_PAYABLES',NULL),
('US_GAAP','2100','Accrued expenses','liability','credit',true,'operating','BS_ACCRUALS',NULL),
('US_GAAP','2200','Income taxes payable','liability','credit',true,'operating','BS_TAX_PAYABLE',NULL),
('US_GAAP','2300','Current debt','liability','credit',true,'financing','BS_BORROWINGS_CURRENT',NULL),
('US_GAAP','2400','Current operating lease liabilities','liability','credit',true,'financing','BS_LEASE_CURRENT',NULL),
('US_GAAP','2500','Long-term debt','liability','credit',true,'financing','BS_BORROWINGS_NONCURRENT',NULL),
('US_GAAP','2600','Long-term operating lease liabilities','liability','credit',true,'financing','BS_LEASE_NONCURRENT',NULL),
('US_GAAP','2700','Deferred tax liabilities','liability','credit',true,'operating','BS_DTL',NULL),
('US_GAAP','3000','Common stock and additional paid-in capital','equity','credit',true,'financing','BS_SHARE_CAPITAL',NULL),
('US_GAAP','3100','Retained earnings','equity','credit',true,'financing','BS_RETAINED_EARNINGS',NULL),
('US_GAAP','3200','Accumulated other comprehensive income','equity','credit',true,'financing','BS_OCI',NULL),
('US_GAAP','4000','Net sales','revenue','credit',true,'operating',NULL,'PL_REVENUE'),
('US_GAAP','4100','Other operating income','other_income','credit',true,'operating',NULL,'PL_OTHER_OPERATING'),
('US_GAAP','5000','Cost of revenue','expense','debit',true,'operating',NULL,'PL_COGS'),
('US_GAAP','5100','Compensation and benefits','expense','debit',true,'operating',NULL,'PL_EMPLOYEE'),
('US_GAAP','5200','Occupancy and utilities','expense','debit',true,'operating',NULL,'PL_OCCUPANCY'),
('US_GAAP','5300','Selling, general and administrative — marketing','expense','debit',true,'operating',NULL,'PL_MARKETING'),
('US_GAAP','5400','Depreciation and amortization','expense','debit',true,'operating',NULL,'PL_DA'),
('US_GAAP','5500','General and administrative expense','expense','debit',true,'operating',NULL,'PL_GA'),
('US_GAAP','5600','Impairment and credit losses','expense','debit',true,'operating',NULL,'PL_IMPAIRMENT'),
('US_GAAP','5700','Interest expense','expense','debit',true,'financing',NULL,'PL_FINANCE'),
('US_GAAP','5800','Income tax expense','expense','debit',true,'operating',NULL,'PL_TAX'),
('RASBU','01','Основные средства','asset','debit',true,'investing','BS_PPE',NULL),
('RASBU','02','Амортизация основных средств','contra_asset','credit',true,'investing','BS_PPE',NULL),
('RASBU','04','Нематериальные активы','asset','debit',true,'investing','BS_INTANGIBLES',NULL),
('RASBU','05','Амортизация нематериальных активов','contra_asset','credit',true,'investing','BS_INTANGIBLES',NULL),
('RASBU','08','Вложения во внеоборотные активы','asset','debit',true,'investing','BS_OTHER_NCA',NULL),
('RASBU','10','Материалы','asset','debit',true,'operating','BS_INVENTORY',NULL),
('RASBU','19','НДС по приобретенным ценностям','asset','debit',true,'operating','BS_OTHER_CURRENT_ASSETS',NULL),
('RASBU','20','Основное производство','asset','debit',true,'operating','BS_INVENTORY',NULL),
('RASBU','23','Вспомогательные производства','asset','debit',true,'operating','BS_INVENTORY',NULL),
('RASBU','25','Общепроизводственные расходы','expense','debit',true,'operating',NULL,'PL_COGS'),
('RASBU','26','Общехозяйственные расходы','expense','debit',true,'operating',NULL,'PL_GA'),
('RASBU','41','Товары','asset','debit',true,'operating','BS_INVENTORY',NULL),
('RASBU','43','Готовая продукция','asset','debit',true,'operating','BS_INVENTORY',NULL),
('RASBU','44','Расходы на продажу','expense','debit',true,'operating',NULL,'PL_MARKETING'),
('RASBU','50','Касса','asset','debit',true,'operating','BS_CASH',NULL),
('RASBU','51','Расчетные счета','asset','debit',true,'operating','BS_CASH',NULL),
('RASBU','52','Валютные счета','asset','debit',true,'operating','BS_CASH',NULL),
('RASBU','55','Специальные счета в банках','asset','debit',true,'operating','BS_CASH',NULL),
('RASBU','58','Финансовые вложения','asset','debit',true,'investing','BS_OTHER_NCA',NULL),
('RASBU','60','Расчеты с поставщиками и подрядчиками','liability','credit',true,'operating','BS_PAYABLES',NULL),
('RASBU','62','Расчеты с покупателями и заказчиками','asset','debit',true,'operating','BS_RECEIVABLES',NULL),
('RASBU','66','Расчеты по краткосрочным кредитам и займам','liability','credit',true,'financing','BS_BORROWINGS_CURRENT',NULL),
('RASBU','67','Расчеты по долгосрочным кредитам и займам','liability','credit',true,'financing','BS_BORROWINGS_NONCURRENT',NULL),
('RASBU','68','Расчеты по налогам и сборам','liability','credit',true,'operating','BS_TAX_PAYABLE',NULL),
('RASBU','69','Расчеты по социальному страхованию и обеспечению','liability','credit',true,'operating','BS_ACCRUALS',NULL),
('RASBU','70','Расчеты с персоналом по оплате труда','liability','credit',true,'operating','BS_ACCRUALS',NULL),
('RASBU','71','Расчеты с подотчетными лицами','asset','debit',true,'operating','BS_OTHER_CURRENT_ASSETS',NULL),
('RASBU','73','Расчеты с персоналом по прочим операциям','asset','debit',true,'operating','BS_OTHER_CURRENT_ASSETS',NULL),
('RASBU','75','Расчеты с учредителями','equity','credit',true,'financing','BS_SHARE_CAPITAL',NULL),
('RASBU','76','Расчеты с разными дебиторами и кредиторами','liability','credit',true,'operating','BS_ACCRUALS',NULL),
('RASBU','80','Уставный капитал','equity','credit',true,'financing','BS_SHARE_CAPITAL',NULL),
('RASBU','82','Резервный капитал','equity','credit',true,'financing','BS_RETAINED_EARNINGS',NULL),
('RASBU','83','Добавочный капитал','equity','credit',true,'financing','BS_OCI',NULL),
('RASBU','84','Нераспределенная прибыль (непокрытый убыток)','equity','credit',true,'financing','BS_RETAINED_EARNINGS',NULL),
('RASBU','90','Продажи','revenue','credit',true,'operating',NULL,'PL_REVENUE'),
('RASBU','91','Прочие доходы и расходы','other_income','credit',true,'operating',NULL,'PL_OTHER_OPERATING'),
('RASBU','94','Недостачи и потери от порчи ценностей','expense','debit',true,'operating',NULL,'PL_IMPAIRMENT'),
('RASBU','96','Резервы предстоящих расходов','liability','credit',true,'operating','BS_ACCRUALS',NULL),
('RASBU','97','Расходы будущих периодов','asset','debit',true,'operating','BS_OTHER_CURRENT_ASSETS',NULL),
('RASBU','98','Доходы будущих периодов','liability','credit',true,'operating','BS_ACCRUALS',NULL),
('RASBU','99','Прибыли и убытки','other_expense','debit',true,'operating',NULL,'PL_TAX')
) AS v(standard_code,account_code,account_name,account_type,normal_balance,is_postable,cash_flow_class,bs_line,pl_line)
JOIN accounting.accounting_standards s ON s.standard_code=v.standard_code
JOIN reporting.chart_templates ct ON ct.standard_id=s.id
 AND ct.template_code=CASE v.standard_code WHEN 'IFRS' THEN 'IFRS_BASE' WHEN 'US_GAAP' THEN 'USGAAP_BASE' ELSE 'RASBU_94N' END
ON CONFLICT (chart_template_id,account_code) DO NOTHING;

-- Statement templates and line definitions are intentionally versioned by standard and effective period.
DO $seed$
DECLARE
  s record;
  t record;
  ln jsonb;
  v_template uuid;
  v_parent uuid;
  v_status text;
  v_version text;
  v_effective_from date;
  v_effective_to date;
  v_lines jsonb;
BEGIN
  FOR s IN SELECT standard_code,id FROM accounting.accounting_standards WHERE standard_code IN ('IFRS','US_GAAP','RASBU') LOOP
    FOR t IN
      SELECT * FROM (VALUES
        ('balance_sheet','BS_BASE','Statement of financial position / balance sheet','BASE',DATE '2011-01-01',NULL::date,'active'),
        ('income_statement','PL_BASE','Statement of profit or loss / income statement','BASE',DATE '2011-01-01',NULL::date,'active'),
        ('cash_flow','CF_BASE','Statement of cash flows','BASE',DATE '2011-01-01',NULL::date,'draft'),
        ('changes_in_equity','EQ_BASE','Statement of changes in equity','BASE',DATE '2011-01-01',NULL::date,'draft')
      ) x(statement_code,template_code,template_name,version_label,effective_from,effective_to,status)
      WHERE s.standard_code<>'IFRS' OR true
    LOOP
      IF s.standard_code='IFRS' AND t.statement_code='income_statement' THEN
        v_effective_to:=DATE '2026-12-31';
      ELSE v_effective_to:=t.effective_to;
      END IF;
      v_status:=t.status;
      v_version:=t.version_label;
      INSERT INTO reporting.statement_templates(standard_id,statement_code,template_code,template_name,version_label,effective_from,effective_to,status,metadata)
      VALUES(s.id,t.statement_code,t.template_code || CASE WHEN s.standard_code='IFRS' THEN '_IAS1' ELSE '' END,
        t.template_name,v_version,t.effective_from,v_effective_to,v_status,
        jsonb_build_object('template_kind','starter_presentation','standard_code',s.standard_code,'requires_policy_and_disclosure_review',true))
      ON CONFLICT DO NOTHING;
      SELECT id INTO v_template FROM reporting.statement_templates
      WHERE standard_id=s.id AND template_code=t.template_code || CASE WHEN s.standard_code='IFRS' THEN '_IAS1' ELSE '' END
      ORDER BY created_at DESC LIMIT 1;

      IF t.statement_code='balance_sheet' THEN
        v_lines:=jsonb_build_array(
          jsonb_build_object('code','ASSETS','label','ASSETS','kind','heading','sort',10),
          jsonb_build_object('code','BS_CURRENT_ASSETS','label','Current assets','kind','subtotal','parent','ASSETS','sort',20),
          jsonb_build_object('code','BS_CASH','label','Cash and cash equivalents','kind','account','parent','BS_CURRENT_ASSETS','sort',30),
          jsonb_build_object('code','BS_RECEIVABLES','label','Trade and other receivables','kind','account','parent','BS_CURRENT_ASSETS','sort',40),
          jsonb_build_object('code','BS_CONTRACT_ASSETS','label','Contract assets','kind','account','parent','BS_CURRENT_ASSETS','sort',50),
          jsonb_build_object('code','BS_INVENTORY','label','Inventories','kind','account','parent','BS_CURRENT_ASSETS','sort',60),
          jsonb_build_object('code','BS_OTHER_CURRENT_ASSETS','label','Other current assets','kind','account','parent','BS_CURRENT_ASSETS','sort',70),
          jsonb_build_object('code','BS_NONCURRENT_ASSETS','label','Non-current assets','kind','subtotal','parent','ASSETS','sort',80),
          jsonb_build_object('code','BS_PPE','label','Property, plant and equipment','kind','account','parent','BS_NONCURRENT_ASSETS','sort',90),
          jsonb_build_object('code','BS_INTANGIBLES','label','Intangible assets','kind','account','parent','BS_NONCURRENT_ASSETS','sort',100),
          jsonb_build_object('code','BS_ROU','label','Right-of-use assets','kind','account','parent','BS_NONCURRENT_ASSETS','sort',110),
          jsonb_build_object('code','BS_DTA','label','Deferred tax assets','kind','account','parent','BS_NONCURRENT_ASSETS','sort',120),
          jsonb_build_object('code','BS_OTHER_NCA','label','Other non-current assets','kind','account','parent','BS_NONCURRENT_ASSETS','sort',130),
          jsonb_build_object('code','BS_TOTAL_ASSETS','label','TOTAL ASSETS','kind','subtotal','sort',140),
          jsonb_build_object('code','LIABILITIES_EQUITY','label','LIABILITIES AND EQUITY','kind','heading','sort',150),
          jsonb_build_object('code','BS_CURRENT_LIABILITIES','label','Current liabilities','kind','subtotal','parent','LIABILITIES_EQUITY','sort',160),
          jsonb_build_object('code','BS_PAYABLES','label','Trade payables','kind','account','parent','BS_CURRENT_LIABILITIES','sort',170),
          jsonb_build_object('code','BS_ACCRUALS','label','Accrued and other current liabilities','kind','account','parent','BS_CURRENT_LIABILITIES','sort',180),
          jsonb_build_object('code','BS_TAX_PAYABLE','label','Current tax liabilities','kind','account','parent','BS_CURRENT_LIABILITIES','sort',190),
          jsonb_build_object('code','BS_BORROWINGS_CURRENT','label','Current borrowings','kind','account','parent','BS_CURRENT_LIABILITIES','sort',200),
          jsonb_build_object('code','BS_LEASE_CURRENT','label','Current lease liabilities','kind','account','parent','BS_CURRENT_LIABILITIES','sort',210),
          jsonb_build_object('code','BS_NONCURRENT_LIABILITIES','label','Non-current liabilities','kind','subtotal','parent','LIABILITIES_EQUITY','sort',220),
          jsonb_build_object('code','BS_BORROWINGS_NONCURRENT','label','Non-current borrowings','kind','account','parent','BS_NONCURRENT_LIABILITIES','sort',230),
          jsonb_build_object('code','BS_LEASE_NONCURRENT','label','Non-current lease liabilities','kind','account','parent','BS_NONCURRENT_LIABILITIES','sort',240),
          jsonb_build_object('code','BS_DTL','label','Deferred tax liabilities','kind','account','parent','BS_NONCURRENT_LIABILITIES','sort',250),
          jsonb_build_object('code','BS_EQUITY','label','Equity','kind','subtotal','parent','LIABILITIES_EQUITY','sort',260),
          jsonb_build_object('code','BS_SHARE_CAPITAL','label','Share capital','kind','account','parent','BS_EQUITY','sort',270),
          jsonb_build_object('code','BS_RETAINED_EARNINGS','label','Retained earnings','kind','account','parent','BS_EQUITY','sort',280),
          jsonb_build_object('code','BS_OCI','label','Other components of equity','kind','account','parent','BS_EQUITY','sort',290),
          jsonb_build_object('code','BS_TOTAL_LIABILITIES_EQUITY','label','TOTAL LIABILITIES AND EQUITY','kind','subtotal','sort',300),
          jsonb_build_object('code','BS_BALANCE_CHECK','label','Balance check (assets less liabilities and equity)','kind','formula','sort',310,
            'formula',jsonb_build_object('op','sum','terms',jsonb_build_array(
              jsonb_build_object('line','BS_TOTAL_ASSETS','sign',1),
              jsonb_build_object('line','BS_TOTAL_LIABILITIES_EQUITY','sign',-1))))
        );
      ELSIF t.statement_code='income_statement' THEN
        v_lines:=jsonb_build_array(
          jsonb_build_object('code','PL_REVENUE_GROUP','label','Revenue','kind','subtotal','sort',10),
          jsonb_build_object('code','PL_REVENUE','label','Revenue','kind','account','parent','PL_REVENUE_GROUP','sort',20),
          jsonb_build_object('code','PL_OTHER_OPERATING','label','Other operating income','kind','account','parent','PL_REVENUE_GROUP','sort',30),
          jsonb_build_object('code','PL_GROSS_PROFIT','label','Gross profit (revenue less cost of sales)','kind','formula','sort',40,
            'formula',jsonb_build_object('op','sum','terms',jsonb_build_array(jsonb_build_object('line','PL_REVENUE_GROUP','sign',1),jsonb_build_object('line','PL_COGS_GROUP','sign',-1)))),
          jsonb_build_object('code','PL_COGS_GROUP','label','Cost of sales','kind','subtotal','sort',50),
          jsonb_build_object('code','PL_COGS','label','Cost of sales','kind','account','parent','PL_COGS_GROUP','sort',60),
          jsonb_build_object('code','PL_OPERATING_EXPENSES','label','Operating expenses','kind','subtotal','sort',70),
          jsonb_build_object('code','PL_EMPLOYEE','label','Employee costs','kind','account','parent','PL_OPERATING_EXPENSES','sort',80),
          jsonb_build_object('code','PL_OCCUPANCY','label','Occupancy and utilities','kind','account','parent','PL_OPERATING_EXPENSES','sort',90),
          jsonb_build_object('code','PL_MARKETING','label','Selling and marketing','kind','account','parent','PL_OPERATING_EXPENSES','sort',100),
          jsonb_build_object('code','PL_DA','label','Depreciation and amortisation','kind','account','parent','PL_OPERATING_EXPENSES','sort',110),
          jsonb_build_object('code','PL_GA','label','General and administrative','kind','account','parent','PL_OPERATING_EXPENSES','sort',120),
          jsonb_build_object('code','PL_IMPAIRMENT','label','Impairment and provisions','kind','account','parent','PL_OPERATING_EXPENSES','sort',130),
          jsonb_build_object('code','PL_OPERATING_PROFIT','label','Operating profit','kind','formula','sort',140,
            'formula',jsonb_build_object('op','sum','terms',jsonb_build_array(jsonb_build_object('line','PL_GROSS_PROFIT','sign',1),jsonb_build_object('line','PL_OPERATING_EXPENSES','sign',-1)))),
          jsonb_build_object('code','PL_FINANCE','label','Finance costs','kind','account','sort',150),
          jsonb_build_object('code','PL_PROFIT_BEFORE_TAX','label','Profit before tax','kind','formula','sort',160,
            'formula',jsonb_build_object('op','sum','terms',jsonb_build_array(jsonb_build_object('line','PL_OPERATING_PROFIT','sign',1),jsonb_build_object('line','PL_FINANCE','sign',-1)))),
          jsonb_build_object('code','PL_TAX','label','Income tax expense','kind','account','sort',170),
          jsonb_build_object('code','PL_NET_PROFIT','label','Profit for the period','kind','formula','sort',180,
            'formula',jsonb_build_object('op','sum','terms',jsonb_build_array(jsonb_build_object('line','PL_PROFIT_BEFORE_TAX','sign',1),jsonb_build_object('line','PL_TAX','sign',-1))))
        );
      ELSIF t.statement_code='cash_flow' THEN
        v_lines:=jsonb_build_array(
          jsonb_build_object('code','CF_OPERATING','label','Net cash from operating activities','kind','subtotal','sort',10),
          jsonb_build_object('code','CF_INVESTING','label','Net cash from investing activities','kind','subtotal','sort',20),
          jsonb_build_object('code','CF_FINANCING','label','Net cash from financing activities','kind','subtotal','sort',30),
          jsonb_build_object('code','CF_NET_CHANGE','label','Net change in cash and cash equivalents','kind','formula','sort',40,
            'formula',jsonb_build_object('op','sum','terms',jsonb_build_array(jsonb_build_object('line','CF_OPERATING','sign',1),jsonb_build_object('line','CF_INVESTING','sign',1),jsonb_build_object('line','CF_FINANCING','sign',1)))),
          jsonb_build_object('code','CF_OPENING_CASH','label','Cash and cash equivalents at beginning of period','kind','formula','sort',50),
          jsonb_build_object('code','CF_CLOSING_CASH','label','Cash and cash equivalents at end of period','kind','formula','sort',60)
        );
      ELSE
        v_lines:=jsonb_build_array(
          jsonb_build_object('code','EQ_OPENING','label','Equity at beginning of period','kind','account','sort',10),
          jsonb_build_object('code','EQ_OWNER_CHANGES','label','Owner contributions and distributions','kind','account','sort',20),
          jsonb_build_object('code','EQ_PROFIT','label','Profit or loss for the period','kind','account','sort',30),
          jsonb_build_object('code','EQ_OCI','label','Other comprehensive income','kind','account','sort',40),
          jsonb_build_object('code','EQ_CLOSING','label','Equity at end of period','kind','formula','sort',50)
        );
      END IF;

      FOR ln IN SELECT value FROM jsonb_array_elements(v_lines) LOOP
        v_parent:=NULL;
        IF ln ? 'parent' THEN
          SELECT id INTO v_parent FROM reporting.statement_lines
          WHERE template_id=v_template AND line_code=ln->>'parent';
          IF v_parent IS NULL THEN RAISE EXCEPTION 'Parent line % missing in template %',ln->>'parent',t.template_code; END IF;
        END IF;
        INSERT INTO reporting.statement_lines(template_id,line_code,line_label,parent_line_id,sort_order,line_kind,formula_json,is_visible)
        VALUES(v_template,ln->>'code',ln->>'label',v_parent,(ln->>'sort')::integer,ln->>'kind',
          COALESCE(ln->'formula','{}'::jsonb),true)
        ON CONFLICT DO NOTHING;
      END LOOP;
    END LOOP;

    IF s.standard_code='IFRS' THEN
      INSERT INTO reporting.statement_templates(standard_id,statement_code,template_code,template_name,version_label,effective_from,status,metadata)
      VALUES(s.id,'income_statement','IFRS_PL_2027','Statement of profit or loss — IFRS 18','IFRS18',DATE '2027-01-01','active',
        '{"template_kind":"starter_presentation","ifrs18":true,"requires_policy_and_disclosure_review":true}'::jsonb)
      ON CONFLICT DO NOTHING;
      SELECT id INTO v_template FROM reporting.statement_templates WHERE standard_id=s.id AND template_code='IFRS_PL_2027';
      v_lines:=jsonb_build_array(
        jsonb_build_object('code','PL_OPERATING_CATEGORY','label','Operating category','kind','heading','sort',10),
        jsonb_build_object('code','PL_REVENUE_GROUP','label','Revenue','kind','subtotal','parent','PL_OPERATING_CATEGORY','sort',20),
        jsonb_build_object('code','PL_REVENUE','label','Revenue','kind','account','parent','PL_REVENUE_GROUP','sort',30),
        jsonb_build_object('code','PL_OTHER_OPERATING','label','Other operating income','kind','account','parent','PL_OPERATING_CATEGORY','sort',40),
        jsonb_build_object('code','PL_COGS_GROUP','label','Cost of sales','kind','subtotal','parent','PL_OPERATING_CATEGORY','sort',50),
        jsonb_build_object('code','PL_COGS','label','Cost of sales','kind','account','parent','PL_COGS_GROUP','sort',60),
        jsonb_build_object('code','PL_OPERATING_EXPENSES','label','Other operating expenses','kind','subtotal','parent','PL_OPERATING_CATEGORY','sort',70),
        jsonb_build_object('code','PL_EMPLOYEE','label','Employee costs','kind','account','parent','PL_OPERATING_EXPENSES','sort',80),
        jsonb_build_object('code','PL_OCCUPANCY','label','Occupancy and utilities','kind','account','parent','PL_OPERATING_EXPENSES','sort',90),
        jsonb_build_object('code','PL_MARKETING','label','Selling and marketing','kind','account','parent','PL_OPERATING_EXPENSES','sort',100),
        jsonb_build_object('code','PL_DA','label','Depreciation and amortisation','kind','account','parent','PL_OPERATING_EXPENSES','sort',110),
        jsonb_build_object('code','PL_GA','label','General and administrative','kind','account','parent','PL_OPERATING_EXPENSES','sort',120),
        jsonb_build_object('code','PL_IMPAIRMENT','label','Impairment and provisions','kind','account','parent','PL_OPERATING_EXPENSES','sort',130),
        jsonb_build_object('code','PL_OPERATING_PROFIT','label','Operating profit','kind','formula','sort',140,
          'formula',jsonb_build_object('op','sum','terms',jsonb_build_array(jsonb_build_object('line','PL_REVENUE_GROUP','sign',1),jsonb_build_object('line','PL_COGS_GROUP','sign',-1),jsonb_build_object('line','PL_OPERATING_EXPENSES','sign',-1),jsonb_build_object('line','PL_OTHER_OPERATING','sign',1)))),
        jsonb_build_object('code','PL_INVESTING_CATEGORY','label','Investing category','kind','heading','sort',150),
        jsonb_build_object('code','PL_INVESTING_RESULT','label','Income and expenses from investing activities','kind','subtotal','parent','PL_INVESTING_CATEGORY','sort',160),
        jsonb_build_object('code','PL_FINANCING_CATEGORY','label','Financing category','kind','heading','sort',170),
        jsonb_build_object('code','PL_FINANCE','label','Finance costs','kind','account','parent','PL_FINANCING_CATEGORY','sort',180),
        jsonb_build_object('code','PL_PROFIT_BEFORE_TAX','label','Profit before income taxes','kind','formula','sort',190,
          'formula',jsonb_build_object('op','sum','terms',jsonb_build_array(jsonb_build_object('line','PL_OPERATING_PROFIT','sign',1),jsonb_build_object('line','PL_INVESTING_RESULT','sign',1),jsonb_build_object('line','PL_FINANCE','sign',-1)))),
        jsonb_build_object('code','PL_TAX','label','Income tax expense','kind','account','sort',200),
        jsonb_build_object('code','PL_NET_PROFIT','label','Profit for the period','kind','formula','sort',210,
          'formula',jsonb_build_object('op','sum','terms',jsonb_build_array(jsonb_build_object('line','PL_PROFIT_BEFORE_TAX','sign',1),jsonb_build_object('line','PL_TAX','sign',-1))))
      );
      FOR ln IN SELECT value FROM jsonb_array_elements(v_lines) LOOP
        v_parent:=NULL;
        IF ln ? 'parent' THEN SELECT id INTO v_parent FROM reporting.statement_lines WHERE template_id=v_template AND line_code=ln->>'parent'; END IF;
        INSERT INTO reporting.statement_lines(template_id,line_code,line_label,parent_line_id,sort_order,line_kind,formula_json)
        VALUES(v_template,ln->>'code',ln->>'label',v_parent,(ln->>'sort')::integer,ln->>'kind',COALESCE(ln->'formula','{}'::jsonb))
        ON CONFLICT DO NOTHING;
      END LOOP;
    END IF;
  END LOOP;
END;
$seed$;

INSERT INTO accounting.schema_migrations(version,description)
VALUES ('012','Versioned starter charts of accounts and standard-specific statement templates')
ON CONFLICT (version) DO NOTHING;

COMMIT;
