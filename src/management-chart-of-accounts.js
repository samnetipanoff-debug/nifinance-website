export const MANAGEMENT_CHART = [
  { code:'1000', name:'Денежные средства и эквиваленты', type:'asset', group:'Оборотные активы', report:'balance', keywords:['cash','bank','касса','банк'] },
  { code:'1100', name:'Дебиторская задолженность', type:'asset', group:'Оборотные активы', report:'balance' },
  { code:'1200', name:'Запасы', type:'asset', group:'Оборотные активы', report:'balance' },
  { code:'1300', name:'Авансы и предоплаты', type:'asset', group:'Оборотные активы', report:'balance' },
  { code:'1500', name:'Основные средства и НМА', type:'asset', group:'Внеоборотные активы', report:'balance' },
  { code:'2000', name:'Кредиторская задолженность', type:'liability', group:'Краткосрочные обязательства', report:'balance' },
  { code:'2100', name:'Налоги к уплате', type:'liability', group:'Краткосрочные обязательства', report:'balance' },
  { code:'2200', name:'Расчёты с персоналом', type:'liability', group:'Краткосрочные обязательства', report:'balance' },
  { code:'2300', name:'Краткосрочные кредиты и займы', type:'liability', group:'Краткосрочные обязательства', report:'balance' },
  { code:'2500', name:'Долгосрочные кредиты и займы', type:'liability', group:'Долгосрочные обязательства', report:'balance' },
  { code:'3000', name:'Уставный / вложенный капитал', type:'equity', group:'Капитал', report:'balance' },
  { code:'3100', name:'Нераспределённая прибыль', type:'equity', group:'Капитал', report:'balance' },
  { code:'4000', name:'Выручка от реализации', type:'income', group:'Выручка', report:'pnl', keywords:['sales','revenue','выручк','продаж','оплат от клиент','покупател','реализац'] },
  { code:'4100', name:'Прочие операционные доходы', type:'income', group:'Прочие доходы', report:'pnl', keywords:['other income','прочие доходы'] },
  { code:'5000', name:'Себестоимость продаж', type:'expense', group:'Себестоимость', report:'pnl', keywords:['cost of goods','cogs','себестоим','материал','товар','suppliers & materials','поставщик','закупк','сырь'] },
  { code:'6000', name:'Оплата труда', type:'expense', group:'Операционные расходы', report:'pnl', keywords:['payroll','salary','зарплат','заработн','оплат труда','оклад','персонал'] },
  { code:'6100', name:'Аренда и коммунальные расходы', type:'expense', group:'Операционные расходы', report:'pnl', keywords:['rent','utility','аренд','коммунал','электроэнерг','водоснабж','газоснабж'] },
  { code:'6200', name:'Маркетинг и реклама', type:'expense', group:'Операционные расходы', report:'pnl', keywords:['marketing','advert','маркет','реклам','продвижен'] },
  { code:'6300', name:'Профессиональные и подрядные услуги', type:'expense', group:'Операционные расходы', report:'pnl', keywords:['contractor','service','услуг','подряд','консалт','юридическ','бухгалтерск'] },
  { code:'6400', name:'ИТ и подписки', type:'expense', group:'Операционные расходы', report:'pnl', keywords:['software','subscription','hosting','софт','подписк','программ','хостинг'] },
  { code:'6500', name:'Банковские комиссии', type:'expense', group:'Операционные расходы', report:'pnl', keywords:['bank fee','commission','комисс','эквайр','банковск'] },
  { code:'6600', name:'Налоги и обязательные платежи', type:'expense', group:'Операционные расходы', report:'pnl', keywords:['tax','налог','взнос','ндс','страхов'] },
  { code:'6700', name:'Транспорт и командировки', type:'expense', group:'Операционные расходы', report:'pnl', keywords:['travel','transport','транспорт','командир','топлив','бензин','гсм'] },
  { code:'6800', name:'Прочие операционные расходы', type:'expense', group:'Операционные расходы', report:'pnl', keywords:['other expenses','other expense','прочие расходы','прочие операционные','office','supplies','офис','канцеляр'] },
  { code:'7000', name:'Амортизация', type:'expense', group:'Амортизация', report:'pnl' },
  { code:'8000', name:'Проценты и финансовые расходы', type:'expense', group:'Финансовые расходы', report:'pnl', keywords:['interest','процент'] },
  { code:'9000', name:'Налог на прибыль', type:'expense', group:'Налог на прибыль', report:'pnl' },
  { code:'9900', name:'Нераспределённые операции — временная статья', type:'mixed', group:'Требует аналитики', report:'pnl' }
];

const textOf = t => [t.category,t.description,t.operationType].filter(Boolean).join(' ').toLowerCase();
export function mapManagementAccount(transaction = {}) {
  const text = textOf(transaction);
  const category = String(transaction.category || '').toLowerCase();
  if (/internal transfer|own account|между своими счетами|внутренн.*перевод|собственный сч[её]т/.test(text)) return { code:'1000', name:'Внутреннее перемещение денежных средств', type:'transfer', confidence:'rule' };
  if (/loan proceeds|loan received|loans received|loan repayments|loans issued|займ получ|кредит получ|поступление кредита|погашение займа/.test(text)) return { code:'2300', name:'Получение займа / кредита', type:'financing', confidence:'rule' };
  if (/loan principal|principal repayment|погашение основного долга|тело кредита/.test(text)) return { code:'2300', name:'Погашение тела займа', type:'financing', confidence:'rule' };
  if (/owner contribution|owner withdrawal|capital contribution|вклад собственник|взнос собственник|изъятие собственник|дивиденд/.test(text)) return { code:'3000', name:'Операции с капиталом', type:'financing', confidence:'rule' };
  if (/investment|purchase.*asset|оборудован|основн.*средств|инвестици/.test(text)) return { code:'1500', name:'Инвестиции / основные средства', type:'investing', confidence:'suggested' };
  if (/refund|возврат|сторно/.test(text) || category.includes('refund')) return { code:'4000', name:'Возвраты и корректировки выручки', type:'income_adjustment', confidence:'suggested' };
  const matched = MANAGEMENT_CHART.filter(a => a.keywords?.some(k => text.includes(k))).sort((a,b) => (b.keywords?.length||0)-(a.keywords?.length||0))[0];
  if (matched) return { code:matched.code, name:matched.name, type:matched.type, confidence:'suggested' };
  if (Number(transaction.amount) >= 0) return { code:'9900', name:'Нераспределённые поступления', type:'income', confidence:'fallback' };
  return { code:'9900', name:'Нераспределённые выплаты', type:'expense', confidence:'fallback' };
}
