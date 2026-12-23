export const MANAGEMENT_CHART = [
  { code:'1000', name:'Cash and cash equivalents', type:'asset', group:'Current assets', report:'balance', keywords:['cash','bank','касса','банк'] },
  { code:'1100', name:'Accounts receivable', type:'asset', group:'Current assets', report:'balance' },
  { code:'1200', name:'Inventory', type:'asset', group:'Current assets', report:'balance' },
  { code:'1300', name:'Advances and prepayments', type:'asset', group:'Current assets', report:'balance' },
  { code:'1500', name:'Property, plant & equipment and intangibles', type:'asset', group:'Non-current assets', report:'balance' },
  { code:'2000', name:'Accounts payable', type:'liability', group:'Current liabilities', report:'balance' },
  { code:'2100', name:'Taxes payable', type:'liability', group:'Current liabilities', report:'balance' },
  { code:'2200', name:'Payroll liabilities', type:'liability', group:'Current liabilities', report:'balance' },
  { code:'2300', name:'Short-term loans and borrowings', type:'liability', group:'Current liabilities', report:'balance' },
  { code:'2500', name:'Long-term loans and borrowings', type:'liability', group:'Non-current liabilities', report:'balance' },
  { code:'3000', name:'Contributed capital', type:'equity', group:'Equity', report:'balance' },
  { code:'3100', name:'Retained earnings', type:'equity', group:'Equity', report:'balance' },
  { code:'4000', name:'Sales revenue', type:'income', group:'Revenue', report:'pnl', keywords:['sales','revenue','выручк','продаж','оплат от клиент','покупател','реализац'] },
  { code:'4100', name:'Other operating income', type:'income', group:'Other income', report:'pnl', keywords:['other income','прочие доходы'] },
  { code:'5000', name:'Cost of sales', type:'expense', group:'Cost of sales', report:'pnl', keywords:['cost of goods','cogs','себестоим','материал','товар','suppliers & materials','поставщик','закупк','сырь'] },
  { code:'6000', name:'Payroll expenses', type:'expense', group:'Operating expenses', report:'pnl', keywords:['payroll','salary','зарплат','заработн','оплат труда','оклад','персонал'] },
  { code:'6100', name:'Rent and utilities', type:'expense', group:'Operating expenses', report:'pnl', keywords:['rent','utility','аренд','коммунал','электроэнерг','водоснабж','газоснабж'] },
  { code:'6200', name:'Marketing and advertising', type:'expense', group:'Operating expenses', report:'pnl', keywords:['marketing','advert','маркет','реклам','продвижен'] },
  { code:'6300', name:'Professional and contractor services', type:'expense', group:'Operating expenses', report:'pnl', keywords:['contractor','service','услуг','подряд','консалт','юридическ','бухгалтерск'] },
  { code:'6400', name:'IT and subscriptions', type:'expense', group:'Operating expenses', report:'pnl', keywords:['software','subscription','hosting','софт','подписк','программ','хостинг'] },
  { code:'6500', name:'Bank fees', type:'expense', group:'Operating expenses', report:'pnl', keywords:['bank fee','commission','комисс','эквайр','банковск'] },
  { code:'6600', name:'Taxes and statutory charges', type:'expense', group:'Operating expenses', report:'pnl', keywords:['tax','налог','взнос','ндс','страхов'] },
  { code:'6700', name:'Transport and travel', type:'expense', group:'Operating expenses', report:'pnl', keywords:['travel','transport','транспорт','командир','топлив','бензин','гсм'] },
  { code:'6800', name:'Other operating expenses', type:'expense', group:'Operating expenses', report:'pnl', keywords:['other expenses','other expense','прочие расходы','прочие операционные','office','supplies','офис','канцеляр'] },
  { code:'6900', name:'Franchise fees and royalties', type:'expense', group:'Operating expenses', report:'pnl', keywords:['royalty','franchise','роялти','паушальн','коммерческ концесс'] },
  { code:'7000', name:'Depreciation', type:'expense', group:'Depreciation', report:'pnl' },
  { code:'8000', name:'Interest and finance costs', type:'expense', group:'Finance costs', report:'pnl', keywords:['interest','процент'] },
  { code:'9000', name:'Income taxes and statutory payments', type:'expense', group:'Taxes', report:'pnl' },
  { code:'9900', name:'Unclassified transactions — provisional', type:'mixed', group:'Requires review', report:'pnl' }
];

const textOf = t => [t.category,t.description,t.operationType,t.kbsCode,t.accountCode].filter(Boolean).join(' ').toLowerCase();
const operationOf = t => String(t.operationType || t.operation_type || '').trim().toLowerCase();
const descriptionOf = t => String(t.description || t.paymentPurpose || t.purpose || '').trim().toLowerCase();
const result = (code,name,type,activity='operating',confidence='rule') => ({code,name,type,activity,confidence});

function classifySupplierPayment(t) {
  const text = [descriptionOf(t),String(t.counterparty||'').toLowerCase(),String(t.category||'').toLowerCase()].join(' ');
  if (/продукт|питан|мяс|рыб|морепродукт|алкогол|вино|пив[оа]|напит|кофе|чай|сироп|овощ|фрукт|сыр\b|молоч|хлеб|бакале|кревет|лосос|мидии|барабул|имбир|масл[оа]|сахар|кондитер|десерт|сок\b/.test(text))
    return result('5000','Cost of sales','expense','operating','suggested');
  if (/процент|interest/.test(text)) return result('8000','Interest and finance costs','expense','operating','suggested');
  if (/роялти|паушальн|коммерческ.{0,20}концесс|франшиз/.test(text))
    return result('6900','Franchise fees and royalties','expense','operating','suggested');
  if (/строитель|строймат|оборудован|мебел|стул|стол|кухн|вентиляц|кондиц|светильник|электромат|конструкц|потол|дизайн.проект|земельн|недвижим|купли.продажи|навес|окн|двер|плитк|керамогранит|монтаж|интерьер|капитальн|сантех|обшив|каркас|смр|отделоч|забор|поликарбонат|алюминиев|композит|экран|вывеск|озеленен|ковр|кашпо|декор|аквакомплекс|винный шкаф|посуд|тарел|скатерт|текстиль|пекарн|печь|холодиль|морозиль|система охлажд|сигнализац|пожарн|огнезащ|система безопас|освещени|профил|инженерн|материал|договор подряда|предоплат.{0,30}договор|аванс.{0,30}договор|производств.{0,30}монтаж|выполнен.{0,30}работ|общестрой|архитектурн|изделия из дерева|винный шкаф|система охлаждения/.test(text))
    return result('1500','Capital expenditure / fixed assets','investing','investing','suggested');
  if (/аренд|коммунал|электроэнерг|водоснабж|газоснабж|тко|вывоз отход|связь|интернет|прачеч|стирк|уборк|охрана/.test(text))
    return result('6100','Rent and utilities','expense','operating','suggested');
  if (/реклам|маркет|smm|продвиж|headhunter|таргет|пост|рейтинг/.test(text))
    return result('6200','Marketing and advertising','expense','operating','suggested');
  if (/лицензи|программ|облачн|iiko|сайт|хостинг|подписк/.test(text))
    return result('6400','IT and subscriptions','expense','operating','suggested');
  if (/доставк|перевоз|транспорт|топлив|бензин|гсм|такси|курьер|авиабилет|командиров|проживан/.test(text))
    return result('6700','Transport and travel','expense','operating','suggested');
  if (/канцеляр|хозтовар|бумаг|картридж|офис|почтов|периодик|салфет|пакет/.test(text))
    return result('6800','Office and operating supplies','expense','operating','suggested');
  if (/услуг|консультац|юридическ|бухгалтер|аудит|нотари|проектн|разработк|обслуживан|работы по договор/.test(text))
    return result('6300','Professional and contractor services','expense','operating','suggested');
  return null;
}

export function mapManagementAccount(transaction = {}) {
  const text = textOf(transaction);
  const operation = operationOf(transaction);
  const description = descriptionOf(transaction);
  // Approved Core account mappings are stored in Neon and take precedence over heuristics.
  const override = transaction.managementAccountOverride;
  if (override && /^[0-9]{3,4}$/.test(String(override.code || '')) && override.name && override.type) {
    return result(String(override.code), String(override.name), String(override.type),
      String(override.activity || 'operating'), 'rule');
  }
  // Preserve an explicit management classification supplied by a reviewed source workbook.
  const importedCode = String(transaction.managementAccountCode || transaction.managementAccount || '').trim();
  if (/^[0-9]{3,4}$/.test(importedCode)) {
    const account = [...MANAGEMENT_CHART, ...LEGACY_KBS_ACCOUNTS].find(item => String(item.code) === importedCode);
    const status = String(transaction.pnlStatus || '').trim().toLowerCase();
    const activityText = String(transaction.cashFlowActivity || '').trim().toLowerCase();
    const activity = /financ/.test(activityText) ? 'financing'
      : /invest/.test(activityText) ? 'investing'
      : /transfer/.test(activityText) ? 'transfers' : 'operating';
    const category = String(transaction.managementCategory || '').trim();
    const excluded = /^excluded/.test(status);
    const amount = Number(transaction.amount) || 0;
    let type = account?.type || (amount >= 0 ? 'income' : 'expense');
    if (excluded) type = activity === 'transfers' ? 'transfer' : 'non_pnl';
    else if (importedCode === '4000' && /refund|возврат/i.test(category + ' ' + operationOf(transaction))) type = 'income_adjustment';
    else if (importedCode === '9900') type = amount >= 0 ? 'income' : 'expense';
    const name = importedCode === '9900' ? (account?.name || 'Unclassified transactions — provisional')
      : (account?.name || category || 'Management account ' + importedCode);
    return result(importedCode, name, type, activity, importedCode === '9900' ? 'fallback' : 'rule');
  }
  // Bank operation type is stronger evidence than an imported or manually assigned account code.
  // This prevents loans, owner movements, deposits and internal transfers from becoming P&L revenue/expense.
  if (operation.includes('поступление по платежным картам')) return result('4000','Sales revenue','income');
  if (operation === 'оплата от покупателя') {
    if (/аренд/.test(description)) return result('4100','Rental and other operating income','income');
    return result('4000','Sales revenue','income');
  }
  if (operation === 'возврат покупателю') return result('4000','Customer refunds and revenue adjustments','income_adjustment');
  if (operation === 'возврат от поставщика') return result('9900','Supplier refunds — excluded pending source matching','non_pnl','operating','suggested');
  if (operation === 'оплата поставщику') return classifySupplierPayment(transaction) || result('9900','Unclassified supplier payment — provisional','expense','operating','fallback');
  if (/перечисление заработной платы/.test(operation)) return result('6000','Payroll expenses','expense');
  if (operation === 'выплаты самозанятым по реестру') return result('6300','Self-employed and contractor expenses','expense');
  if (operation === 'комиссия банка') return result('6500','Bank fees','expense');
  if (operation === 'уплата налога') return result('9000','Income taxes and statutory payments','expense');
  if (operation === 'получение займа от контрагента' || operation === 'получение кредита в банке' || operation === 'возврат займа контрагенту')
    return result('2300','Loans and borrowings','financing','financing');
  if (operation === 'выдача займа контрагенту') return result('1100','Loans issued / receivable','investing','investing');
  if (operation === 'взнос в уставный капитал' || operation === 'личные средства предпринимателя')
    return result('3000','Owner contributions and withdrawals','financing','financing');
  if (operation === 'перевод на другой счет организации' || operation === 'перевод с другого счета' || operation === 'инкассация')
    return result('1000','Internal cash movement','transfer','transfers');
  if (operation === 'депозит') return result('1300','Deposits and other financial placements','investing','investing');
  if (operation === 'перечисление подотчетному лицу' || operation === 'возврат от подотчетного лица')
    return result('1300','Employee advances / accountable funds','non_pnl','operating');
  if (operation === 'прочее поступление') return result('4100','Other operating and financial income','income','operating','suggested');

  const explicitCode = String(transaction.kbsCode ?? transaction.accountCode ?? transaction.code ?? '').trim();
  const inferredCode = explicitCode || (String(transaction.category||'').trim().match(/^(?:KBS[- ]?)?(\d{3,4})\b/i)?.[1] || '');
  const explicit = LEGACY_KBS_ACCOUNTS.find(a => a.code === inferredCode);
  if (explicit) return { code:explicit.code, name:explicit.name, type:explicit.type, activity:explicit.activity, confidence:'rule' };
  const categoryText = String(transaction.category || '').trim().toLowerCase();
  const byLegacyName = LEGACY_KBS_ACCOUNTS.find(a => categoryText === a.name.toLowerCase());
  if (byLegacyName) return { code:byLegacyName.code, name:byLegacyName.name, type:byLegacyName.type, activity:byLegacyName.activity, confidence:'rule' };
  if (/internal transfer|own account|между своими счетами|внутренн.*перевод|собственный сч[её]т|перевод на другой счет|перевод с другого счета/.test(text)) return result('1000','Internal cash transfer','transfer','transfers');
  if (/loan proceeds|loan received|loans received|loan repayments|loan principal|principal repayment|займ получ|кредит получ|поступление кредита|погашение займа|возврат займа|тело кредита/.test(text)) return result('2300','Loan / credit movements','financing','financing');
  if (/owner contribution|owner withdrawal|capital contribution|вклад собственник|взнос собственник|изъятие собственник|дивиденд|личные средства предпринимателя/.test(text)) return result('3000','Equity transactions','financing','financing');
  if (/investment|purchase.*asset|оборудован|основн.*средств|инвестици|строитель|строймат|мебел|монтаж|капитальн/.test(text)) return result('1500','Investments / fixed assets','investing','investing','suggested');
  if (/refund|возврат|сторно/.test(text) || categoryText.includes('refund')) return result('4000','Refunds and revenue adjustments','income_adjustment','operating','suggested');
  const matched = MANAGEMENT_CHART.filter(a => a.keywords?.some(k => text.includes(k))).sort((a,b) => (b.keywords?.length||0)-(a.keywords?.length||0))[0];
  if (matched) return { code:matched.code, name:matched.name, type:matched.type, activity:matched.activity, confidence:'suggested' };
  if (Number(transaction.amount) >= 0) return result('9900','Unclassified receipts','income','operating','fallback');
  return result('9900','Unclassified payments','expense','operating','fallback');
}


export const LEGACY_KBS_ACCOUNTS = [
 {code:'1001',name:'Guarantee application support product revenue',group:'Operating revenue',type:'income',activity:'operating'},
 {code:'1002',name:'Guarantee application support product revenue',group:'Operating revenue',type:'income',activity:'operating'},
 {code:'1003',name:'Guarantee application support product revenue',group:'Operating revenue',type:'income',activity:'operating'},
 {code:'1004',name:'Guarantee application support product revenue',group:'Operating revenue',type:'income',activity:'operating'},
 {code:'1005',name:'Bank guarantee product revenue',group:'Operating revenue',type:'income',activity:'operating'},
 {code:'1006',name:'Bank guarantee product revenue',group:'Operating revenue',type:'income',activity:'operating'},
 {code:'1007',name:'Bank guarantee product revenue',group:'Operating revenue',type:'income',activity:'operating'},
 {code:'1008',name:'Bank guarantee product revenue',group:'Operating revenue',type:'income',activity:'operating'},
 {code:'111',name:'Employee payroll and personal allowances',group:'Personnel budget',type:'expense',activity:'operating'},
 {code:'112',name:'Contractor agreements',group:'Personnel budget',type:'expense',activity:'operating'},
 {code:'113',name:'Other employee payment expenses',group:'Personnel budget',type:'expense',activity:'operating'},
 {code:'114',name:'Employee bonuses',group:'Personnel budget',type:'expense',activity:'operating'},
 {code:'115',name:'Payroll taxes and contributions',group:'Personnel budget',type:'expense',activity:'operating'},
 {code:'116',name:'Incentive payments fund',group:'Personnel budget',type:'expense',activity:'operating'},
 {code:'117',name:'Employee social programme',group:'Personnel budget',type:'expense',activity:'operating'},
 {code:'118',name:'Employee financial assistance',group:'Personnel budget',type:'expense',activity:'operating'},
 {code:'119',name:'Employee sports programme',group:'Personnel budget',type:'expense',activity:'operating'},
 {code:'120',name:'Corporate training and professional development',group:'Personnel budget',type:'expense',activity:'operating'},
 {code:'121',name:'External training and professional development',group:'Personnel budget',type:'expense',activity:'operating'},
 {code:'122',name:'Corporate events',group:'Personnel budget',type:'expense',activity:'operating'},
 {code:'211',name:'Land lease',group:'Administrative and facility budget',type:'expense',activity:'operating'},
 {code:'212',name:'Premises and building rent',group:'Administrative and facility budget',type:'expense',activity:'operating'},
 {code:'213',name:'Lease agreement registration',group:'Administrative and facility budget',type:'expense',activity:'operating'},
 {code:'214',name:'Fire and security alarm maintenance',group:'Administrative and facility budget',type:'expense',activity:'operating'},
 {code:'215',name:'Sanitary and epidemiological services',group:'Administrative and facility budget',type:'expense',activity:'operating'},
 {code:'216',name:'Building and engineering systems maintenance',group:'Administrative and facility budget',type:'expense',activity:'operating'},
 {code:'217',name:'Utilities',group:'Administrative and facility budget',type:'expense',activity:'operating'},
 {code:'218',name:'Office security',group:'Administrative and facility budget',type:'expense',activity:'operating'},
 {code:'219',name:'Property insurance',group:'Administrative and facility budget',type:'expense',activity:'operating'},
 {code:'220',name:'Cleaning services',group:'Administrative and facility budget',type:'expense',activity:'operating'},
 {code:'221',name:'Air conditioning installation and maintenance',group:'Administrative and facility budget',type:'expense',activity:'operating'},
 {code:'222',name:'Routine repairs',group:'Administrative and facility budget',type:'expense',activity:'operating'},
 {code:'223',name:'Fuel and lubricants',group:'Transport budget',type:'expense',activity:'operating'},
 {code:'224',name:'Vehicle maintenance',group:'Transport budget',type:'expense',activity:'operating'},
 {code:'225',name:'Vehicle insurance',group:'Transport budget',type:'expense',activity:'operating'},
 {code:'226',name:'Vehicle inspection and registration',group:'Transport budget',type:'expense',activity:'operating'},
 {code:'227',name:'Third-party transport services',group:'Transport budget',type:'expense',activity:'operating'},
 {code:'228',name:'Vehicle rental',group:'Transport budget',type:'expense',activity:'operating'},
 {code:'229',name:'Parking',group:'Transport budget',type:'expense',activity:'operating'},
 {code:'230',name:'Vehicle leasing',group:'Transport budget',type:'expense',activity:'operating'},
 {code:'231',name:'Personal vehicle reimbursement',group:'Transport budget',type:'expense',activity:'operating'},
 {code:'232',name:'Furniture and non-IT office equipment',group:'Administrative and facility budget',type:'expense',activity:'operating'},
 {code:'233',name:'Property insurance',group:'Administrative and facility budget',type:'expense',activity:'operating'},
 {code:'234',name:'Stationery',group:'Administrative and facility budget',type:'expense',activity:'operating'},
 {code:'235',name:'Drinking water',group:'Administrative and facility budget',type:'expense',activity:'operating'},
 {code:'236',name:'Cleaning equipment and supplies',group:'Administrative and facility budget',type:'expense',activity:'operating'},
 {code:'237',name:'Other facility expenses',group:'Administrative and facility budget',type:'expense',activity:'operating'},
 {code:'238',name:'Postage and telecommunications',group:'Administrative and facility budget',type:'expense',activity:'operating'},
 {code:'239',name:'Periodicals and subscriptions',group:'Administrative and facility budget',type:'expense',activity:'operating'},
 {code:'240',name:'Archive services',group:'Administrative and facility budget',type:'expense',activity:'operating'},
 {code:'311',name:'Employee telephone calls',group:'IT budget',type:'expense',activity:'operating'},
 {code:'312',name:'Mobile communications',group:'IT budget',type:'expense',activity:'operating'},
 {code:'313',name:'Internet and communication channels',group:'IT budget',type:'expense',activity:'operating'},
 {code:'314',name:'Telephone equipment',group:'IT budget',type:'expense',activity:'operating'},
 {code:'315',name:'Office equipment',group:'IT budget',type:'expense',activity:'investing'},
 {code:'316',name:'Computing and telecommunications equipment',group:'IT budget',type:'expense',activity:'investing'},
 {code:'317',name:'Standard workstation equipment',group:'IT budget',type:'expense',activity:'investing'},
 {code:'318',name:'Software and software development',group:'IT budget',type:'expense',activity:'investing'},
 {code:'319',name:'Communication equipment maintenance',group:'IT budget',type:'expense',activity:'operating'},
 {code:'320',name:'IT equipment maintenance',group:'IT budget',type:'expense',activity:'operating'},
 {code:'321',name:'Software support and maintenance',group:'IT budget',type:'expense',activity:'operating'},
 {code:'322',name:'IT equipment insurance',group:'IT budget',type:'expense',activity:'operating'},
 {code:'323',name:'IT equipment leasing',group:'IT budget',type:'expense',activity:'operating'},
 {code:'411',name:'Marketing research and reliability ratings',group:'Marketing budget',type:'expense',activity:'operating'},
 {code:'412',name:'Press conferences and round tables',group:'Marketing budget',type:'expense',activity:'operating'},
 {code:'413',name:'Awards and nominations',group:'Marketing budget',type:'expense',activity:'operating'},
 {code:'414',name:'Media monitoring and news reviews',group:'Marketing budget',type:'expense',activity:'operating'},
 {code:'415',name:'Television advertising',group:'Marketing budget',type:'expense',activity:'operating'},
 {code:'416',name:'Radio advertising',group:'Marketing budget',type:'expense',activity:'operating'},
 {code:'417',name:'Press and directories advertising',group:'Marketing budget',type:'expense',activity:'operating'},
 {code:'418',name:'Outdoor and transit advertising',group:'Marketing budget',type:'expense',activity:'operating'},
 {code:'419',name:'Creative development and design',group:'Marketing budget',type:'expense',activity:'operating'},
 {code:'420',name:'Online promotion',group:'Marketing budget',type:'expense',activity:'operating'},
 {code:'421',name:'BTL campaigns and promotional events',group:'Marketing budget',type:'expense',activity:'operating'},
 {code:'422',name:'Conferences, exhibitions and sponsorships',group:'Marketing budget',type:'expense',activity:'operating'},
 {code:'423',name:'Office branding and decoration',group:'Marketing budget',type:'expense',activity:'operating'},
 {code:'424',name:'Promotional merchandise and printing',group:'Marketing budget',type:'expense',activity:'operating'},
 {code:'511',name:'Business travel',group:'Functional expenses',type:'expense',activity:'operating'},
 {code:'512',name:'Seals and stamps',group:'Functional expenses',type:'expense',activity:'operating'},
 {code:'513',name:'Representation expenses',group:'Functional expenses',type:'expense',activity:'operating'},
 {code:'514',name:'Membership fees',group:'Functional expenses',type:'expense',activity:'operating'},
 {code:'515',name:'Licensing',group:'Functional expenses',type:'expense',activity:'operating'},
 {code:'516',name:'Government duties and legal services',group:'Functional expenses',type:'expense',activity:'operating'},
 {code:'517',name:'Audit services',group:'Functional expenses',type:'expense',activity:'operating'},
 {code:'518',name:'Notary services',group:'Functional expenses',type:'expense',activity:'operating'},
 {code:'519',name:'Information and consulting services',group:'Functional expenses',type:'expense',activity:'operating'},
 {code:'520',name:'Payroll card production',group:'Functional expenses',type:'expense',activity:'operating'},
 {code:'521',name:'Cash and settlement services',group:'Functional expenses',type:'expense',activity:'operating'},
 {code:'522',name:'Translation services',group:'Functional expenses',type:'expense',activity:'operating'},
 {code:'523',name:'Cash register maintenance',group:'Functional expenses',type:'expense',activity:'operating'},
 {code:'524',name:'Local taxes',group:'Functional expenses',type:'expense',activity:'operating'},
 {code:'525',name:'Other functional expenses',group:'Functional expenses',type:'expense',activity:'operating'},
 {code:'611',name:'Information systems and software capital expenditure',group:'Capital expenditure',type:'expense',activity:'investing'},
 {code:'612',name:'Communications equipment capital expenditure',group:'Capital expenditure',type:'expense',activity:'investing'},
 {code:'613',name:'Computer and server equipment',group:'Capital expenditure',type:'expense',activity:'investing'},
 {code:'614',name:'Office equipment capital expenditure',group:'Capital expenditure',type:'expense',activity:'investing'},
 {code:'615',name:'Building construction and reconstruction',group:'Capital expenditure',type:'expense',activity:'investing'},
 {code:'616',name:'Major building repairs',group:'Capital expenditure',type:'expense',activity:'investing'},
 {code:'617',name:'Building engineering equipment',group:'Capital expenditure',type:'expense',activity:'investing'},
 {code:'618',name:'Buildings and premises',group:'Capital expenditure',type:'expense',activity:'investing'},
 {code:'619',name:'Construction on leased premises',group:'Capital expenditure',type:'expense',activity:'investing'},
 {code:'620',name:'Transport capital expenditure',group:'Capital expenditure',type:'expense',activity:'investing'},
 {code:'621',name:'Furniture capital expenditure',group:'Capital expenditure',type:'expense',activity:'investing'},
 {code:'622',name:'Non-IT equipment capital expenditure',group:'Capital expenditure',type:'expense',activity:'investing'},
 {code:'623',name:'Security equipment capital expenditure',group:'Capital expenditure',type:'expense',activity:'investing'},
 {code:'624',name:'Fire alarm systems',group:'Capital expenditure',type:'expense',activity:'investing'},
 {code:'625',name:'Access control systems',group:'Capital expenditure',type:'expense',activity:'investing'},
 {code:'626',name:'Other capital expenditure',group:'Capital expenditure',type:'expense',activity:'investing'},
 {code:'712',name:'Interest on deposits',group:'Financing costs',type:'expense',activity:'operating'},
 {code:'713',name:'Interest on loans',group:'Financing costs',type:'expense',activity:'operating'},
 {code:'714',name:'Interest on funds',group:'Financing costs',type:'expense',activity:'operating'},
 {code:'716',name:'Other financing sources',group:'Financing costs',type:'expense',activity:'operating'},
 {code:'811',name:'Guarantee application support product fee',group:'Commission expenses',type:'expense',activity:'operating'},
 {code:'812',name:'Bank guarantee product fee',group:'Commission expenses',type:'expense',activity:'operating'},
 {code:'911',name:'VAT payments',group:'Taxes',type:'expense',activity:'operating'},
 {code:'912',name:'Corporate income tax payments',group:'Taxes',type:'expense',activity:'operating'},
 {code:'913',name:'Simplified tax payments',group:'Taxes',type:'expense',activity:'operating'},
 {code:'2016',name:'Other income',group:'Other income',type:'income',activity:'operating'},
 {code:'2024',name:'Other expenses',group:'Other expenses',type:'expense',activity:'operating'},
 {code:'2009',name:'Investment activity income',group:'Investing',type:'income',activity:'investing'}
];

LEGACY_KBS_ACCOUNTS.push(
 {code:'2001',name:'General contracting product revenue',group:'Investing income',type:'income',activity:'investing'},
 {code:'2002',name:'General contracting product revenue',group:'Investing income',type:'income',activity:'investing'},
 {code:'2003',name:'General contracting product revenue',group:'Investing income',type:'income',activity:'investing'},
 {code:'2004',name:'General contracting product revenue',group:'Investing income',type:'income',activity:'investing'},
 {code:'2005',name:'Loans issued',group:'Financing',type:'financing',activity:'financing'},
 {code:'2006',name:'Repayment of loans issued',group:'Financing',type:'financing',activity:'financing'},
 {code:'2007',name:'Repayment of loans and borrowings received',group:'Financing',type:'financing',activity:'financing'},
 {code:'2008',name:'Loans and borrowings received',group:'Financing',type:'financing',activity:'financing'},
 {code:'3003',name:'Other investment income',group:'Investing income',type:'income',activity:'investing'}
);
