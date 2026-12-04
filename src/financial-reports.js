import { accountingBasisOf } from './finance-classification.js';
import { MANAGEMENT_CHART, LEGACY_KBS_ACCOUNTS, mapManagementAccount } from './management-chart-of-accounts.js';

export function normalizeReportDate(value) {
  const raw=String(value??'').trim(); if(!raw)return '';
  const iso=raw.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if(iso)return iso[1]+'-'+iso[2].padStart(2,'0')+'-'+iso[3].padStart(2,'0');
  const local=raw.match(/^(\d{1,2})[.\-/](\d{1,2})[.\-/](\d{2,4})/);
  if(local){const y=local[3].length===2?'20'+local[3]:local[3];return y+'-'+local[2].padStart(2,'0')+'-'+local[1].padStart(2,'0');}
  return '';
}
const amountOf=t=>Number(t?.amount)||0;
const currencyOf=t=>String(t?.currency||'UNSPECIFIED').trim().toUpperCase()||'UNSPECIFIED';
const laneOf=t=>mapManagementAccount(t);
const isCash=t=>accountingBasisOf(t)==='cash'||String(t?.sourceType||'').toLowerCase()==='bank_statement';
const dateOf=t=>normalizeReportDate(t.date||t.transaction_date);
const inRange=(d,from,to)=>Boolean(d&&(!from||d>=from)&&(!to||d<=to));
const isTransfer=t=>laneOf(t).type==='transfer';
const isFinancing=t=>laneOf(t).type==='financing'||laneOf(t).activity==='financing';
const isInvesting=t=>laneOf(t).type==='investing'||laneOf(t).activity==='investing';

export function buildPeriodReports(transactions=[],period={}) {
 const all=Array.isArray(transactions)?transactions:[];
 const dates=all.filter(isCash).map(dateOf).filter(Boolean).sort();
 const from=normalizeReportDate(period.from)||dates[0]||'', to=normalizeReportDate(period.to)||dates.at(-1)||'';
 const bank=all.filter(isCash), periodRows=bank.filter(t=>inRange(dateOf(t),from,to));
 const beforeEnd=bank.filter(t=>dateOf(t)&&(!to||dateOf(t)<=to));
 const currencies=[...new Set(periodRows.map(currencyOf))].sort();
 const grouped=(rows,keyFn)=>{const m=new Map();for(const row of rows){const k=keyFn(row);const v=m.get(k)||{...k,count:0,amount:0};v.count++;v.amount+=amountOf(row);m.set(k,v);}return [...m.values()];};

 const pnlMap=new Map(), cfDetailMap=new Map();
 let fallbackCount=0, pnlIncludedCount=0, noDateCount=0;
 for(const t of periodRows){
  const map=laneOf(t), amount=amountOf(t), currency=currencyOf(t);
  if(!dateOf(t))noDateCount++;
  if(map.confidence==='fallback')fallbackCount++;
  if(!isTransfer(t)&&!isFinancing(t)&&map.type!=='investing'&&map.type!=='non_pnl'&&amount!==0){
   const key=currency+'|'+map.code;
   const item=pnlMap.get(key)||{currency,code:map.code,name:map.name,type:map.type,income:0,expenses:0,count:0,provisional:map.confidence==='fallback'};
   item.count++; if(map.type==='income_adjustment')item.income+=amount; else if(amount>0)item.income+=amount; else item.expenses+=Math.abs(amount);
   item.provisional=item.provisional||map.confidence==='fallback';pnlMap.set(key,item);pnlIncludedCount++;
  }
  const activity=isTransfer(t)?'transfers':isFinancing(t)?'financing':isInvesting(t)?'investing':(map.activity||'operating');
  const key=currency+'|'+activity+'|'+map.code;
  const cf=cfDetailMap.get(key)||{currency,activity,code:map.code,name:map.name,inflows:0,outflows:0,net:0,count:0,provisional:false};
  cf.count++;if(amount>0)cf.inflows+=amount;else cf.outflows+=Math.abs(amount);cf.net+=amount;
  cf.provisional=cf.provisional||map.confidence==='fallback';cfDetailMap.set(key,cf);
 }
 const intercompanyRentEliminations={};
 const intercompanyRentIncome=new Map(), intercompanyRentExpense=new Map();
 for(const t of periodRows){
  const op=String(t.operationType||'').trim().toLowerCase(), description=String(t.description||'').toLowerCase(), party=String(t.counterparty||'').toLowerCase(), currency=currencyOf(t);
  if(op==='оплата от покупателя'&&/аренд/.test(description)&&/александр/.test(party)) intercompanyRentIncome.set(currency,(intercompanyRentIncome.get(currency)||0)+Math.max(0,amountOf(t)));
  if(op==='оплата поставщику'&&/аренд/.test(description)&&/москал/.test(party)) intercompanyRentExpense.set(currency,(intercompanyRentExpense.get(currency)||0)+Math.abs(Math.min(0,amountOf(t))));
 }
 for(const currency of currencies){
  const eliminated=Math.min(intercompanyRentIncome.get(currency)||0,intercompanyRentExpense.get(currency)||0);
  if(eliminated>0){
   const incomeItem=pnlMap.get(currency+'|4100'), expenseItem=pnlMap.get(currency+'|6100');
   if(incomeItem) incomeItem.income=Math.max(0,incomeItem.income-eliminated);
   if(expenseItem) expenseItem.expenses=Math.max(0,expenseItem.expenses-eliminated);
   intercompanyRentEliminations[currency]=eliminated;
  }
 }
 const pnlRows=[...pnlMap.values()].sort((a,b)=>a.currency.localeCompare(b.currency)||a.code.localeCompare(b.code));
 const pnlTotals=currencies.map(currency=>{
  const rows=pnlRows.filter(x=>x.currency===currency);
  const income=rows.reduce((s,x)=>s+x.income,0);
  const costRows=rows.filter(x=>x.code==='5000'); const costOfSales=costRows.length?costRows.reduce((s,x)=>s+x.expenses,0):null;
  const financeRows=rows.filter(x=>x.code==='8000'); const financeCosts=financeRows.length?financeRows.reduce((s,x)=>s+x.expenses,0):null;
  const taxRows=rows.filter(x=>x.code==='9000'); const tax=taxRows.length?taxRows.reduce((s,x)=>s+x.expenses,0):null;
  const expenses=rows.reduce((s,x)=>s+x.expenses,0);
  const operatingExpenses=expenses-(costOfSales??0)-(financeCosts??0)-(tax??0);
  const grossProfit=income-(costOfSales??0), ebitda=grossProfit-operatingExpenses, ebit=ebitda;
  const netIncome=ebit-(financeCosts??0)-(tax??0); return {currency,income,costOfSales,grossProfit,operatingExpenses,ebitda,da:null,ebit,financeCosts,tax,netIncome,result:netIncome};
 });
 const cashFlowDetails=[...cfDetailMap.values()].sort((a,b)=>a.currency.localeCompare(b.currency)||a.activity.localeCompare(b.activity)||a.code.localeCompare(b.code));
 const cfSummary=new Map();
 for(const detail of cashFlowDetails){const key=detail.currency+'|'+detail.activity;const row=cfSummary.get(key)||{currency:detail.currency,activity:detail.activity,inflows:0,outflows:0,net:0,count:0,provisional:false};row.inflows+=detail.inflows;row.outflows+=detail.outflows;row.net+=detail.net;row.count+=detail.count;row.provisional=row.provisional||detail.provisional;cfSummary.set(key,row);}
 const cashFlowRows=[...cfSummary.values()].sort((a,b)=>a.currency.localeCompare(b.currency)||a.activity.localeCompare(b.activity));
 const cashFlowTotals=currencies.map(currency=>{const rows=cashFlowRows.filter(x=>x.currency===currency);return {currency,count:rows.reduce((s,x)=>s+x.count,0),inflows:rows.reduce((s,x)=>s+x.inflows,0),outflows:rows.reduce((s,x)=>s+x.outflows,0),grossNet:rows.reduce((s,x)=>s+x.net,0),net:rows.filter(x=>x.activity!=='transfers').reduce((s,x)=>s+x.net,0),operating:rows.filter(x=>x.activity==='operating').reduce((s,x)=>s+x.net,0),investing:rows.filter(x=>x.activity==='investing').reduce((s,x)=>s+x.net,0),financing:rows.filter(x=>x.activity==='financing').reduce((s,x)=>s+x.net,0),transfers:rows.filter(x=>x.activity==='transfers').reduce((s,x)=>s+x.net,0)};});

 const latestBalances=new Map();
 for(const t of beforeEnd){const raw=t.accountBalance??t.runningBalance??t.balanceAfter??t.closingBalance;if(raw===null||raw===undefined||String(raw).trim()==='')continue;const balance=Number(raw);if(!Number.isFinite(balance))continue;const account=String(t.bankAccount||t.account||t.accountNumber||'Bank account').trim(),currency=currencyOf(t),date=dateOf(t),key=account+'|'+currency,old=latestBalances.get(key);if(!old||date>=old.date)latestBalances.set(key,{account,currency,date,balance});}
 const cashRows=[...latestBalances.values()];
 const balanceByCurrency=[...new Set(cashRows.map(x=>x.currency))].map(currency=>({currency,amount:cashRows.filter(x=>x.currency===currency).reduce((s,x)=>s+x.balance,0)}));
 const balanceKnown=cashRows.length>0;
 const balanceSections=[
  {title:'ASSETS',groups:[{title:'Current assets',items:balanceByCurrency.map(x=>({name:'Cash and cash equivalents',currency:x.currency,amount:x.amount,code:'1000',known:true}))},{title:'Non-current assets',items:[{name:'Property, plant & equipment and intangibles',amount:null,known:false},{name:'Other non-current assets',amount:null,known:false}]}]},
  {title:'EQUITY AND LIABILITIES',groups:[{title:'Equity',items:[{name:'Contributed capital',amount:null,known:false},{name:'Retained earnings',amount:null,known:false}]},{title:'Non-current liabilities',items:[{name:'Loans and borrowings',amount:null,known:false}]},{title:'Current liabilities',items:[{name:'Accounts payable',amount:null,known:false},{name:'Taxes and payroll liabilities',amount:null,known:false}]}]}
 ];
 const undatedRows=bank.filter(t=>!dateOf(t));
 const undatedCurrencies=[...new Set(undatedRows.map(currencyOf))].sort(); const undatedTotals=undatedCurrencies.map(currency=>{const rows=undatedRows.filter(t=>currencyOf(t)===currency);return {currency,count:rows.length,net:rows.reduce((sum,t)=>sum+amountOf(t),0)};});
 const unclassified=periodRows.filter(t=>laneOf(t).confidence==='fallback');
 return {from,to,periodCount:periodRows.length,currencies,pnlRows,pnlTotals,intercompanyRentEliminations,cashFlowRows,cashFlowDetails,cashFlowTotals,cashRows,balanceKnown,balanceAvailable:balanceKnown,balanceSections,balanceByCurrency,balanceAsOf:cashRows.map(x=>x.date).sort().at(-1)||to||dates.at(-1)||'',fallbackCount,unclassifiedCount:unclassified.length,pnlIncludedCount,excludedNonOperatingCount:periodRows.filter(t=>isTransfer(t)||isFinancing(t)||isInvesting(t)).length,noDateCount:undatedRows.length,zeroAmountCount:periodRows.filter(t=>amountOf(t)===0).length,undatedRows,undatedTotals,accountChart:[...LEGACY_KBS_ACCOUNTS,...MANAGEMENT_CHART]};
}
