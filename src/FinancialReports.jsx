import React,{useEffect,useMemo,useState} from 'react';
import * as XLSX from 'xlsx';
import {buildPeriodReports} from './financial-reports.js';
import './management-reporting.css';
const money=(n,c='')=>n===null||n===undefined?'—':new Intl.NumberFormat('en-US',{maximumFractionDigits:2}).format(Number(n)||0)+(c?' '+c:'');
export default function FinancialReports({transactions=[]}){
 const [from,setFrom]=useState(''),[to,setTo]=useState(''),[view,setView]=useState('pnl'),[organization,setOrganization]=useState('');
 const [engine,setEngine]=useState({loading:true,report:null,error:'',source:'Neon'});
 const [refreshKey,setRefreshKey]=useState(0),[aiLoading,setAiLoading]=useState(false),[aiSuggestions,setAiSuggestions]=useState([]),[aiMessage,setAiMessage]=useState('');
 const [workbookLoading,setWorkbookLoading]=useState(false),[workbookMessage,setWorkbookMessage]=useState('');
 const organizations=useMemo(()=>[...new Set(transactions.map(t=>String(t.organization||'').trim()).filter(Boolean))].sort((a,b)=>a.localeCompare(b)),[transactions]);
 const scopedTransactions=useMemo(()=>organization?transactions.filter(t=>String(t.organization||'').trim()===organization):transactions,[transactions,organization]);
 const localPreview=useMemo(()=>buildPeriodReports(scopedTransactions,{from,to}),[scopedTransactions,from,to]);
 useEffect(()=>{
  let cancelled=false;
  const run=async()=>{
   setEngine(old=>({...old,loading:true,error:''}));
   let credentials=null;try{credentials=JSON.parse(localStorage.getItem('nifinance-data-center-credentials-v1')||'null')}catch{}
   if(!credentials?.workspaceId||!credentials?.token){if(!cancelled)setEngine({loading:false,report:null,error:'Core is not connected to the Neon workspace. Connect Data Center first.',source:'Neon'});return}
   try{
    const response=await fetch('/api/core-reports',{method:'POST',headers:{'Content-Type':'application/json','X-Workspace-Id':credentials.workspaceId,'X-Workspace-Token':credentials.token},body:JSON.stringify({action:'generate',from,to,organization})});
    const raw=await response.text();let data={};try{data=raw?JSON.parse(raw):{}}catch{throw new Error('Core API returned a non-JSON response: '+raw.slice(0,180))}
    if(!response.ok)throw new Error(data.error||'Core could not generate the report from Neon');
    if(!cancelled)setEngine({loading:false,report:data.report,error:'',source:'Neon',generatedAt:data.generatedAt,reportRunId:data.reportRunId,transactionCount:data.transactionCount,mappedCount:data.mappedCount,aiAvailable:data.aiAvailable,reviewQueue:data.reviewQueue||[]});
   }catch(error){if(!cancelled)setEngine({loading:false,report:null,error:error.message||'Core report generation failed',source:'Neon'})}
  };
  run();return()=>{cancelled=true};
 },[from,to,organization,refreshKey,transactions.length]);
 const r=engine.report||localPreview;
 const chosen=(from||r.from)+' — '+(to||r.to);
 const coreCredentials=()=>{try{return JSON.parse(localStorage.getItem('nifinance-data-center-credentials-v1')||'null')}catch{return null}};

 const importManagementWorkbook=async file=>{
  if(!file)return;
  const credentials=coreCredentials();
  if(!credentials?.workspaceId||!credentials?.token){setWorkbookMessage('Сначала подключите Data Center к Neon.');return}
  setWorkbookLoading(true);setWorkbookMessage('');
  try{
   const workbook=XLSX.read(await file.arrayBuffer(),{type:'array',cellDates:true});
   const required=[['pnl','ОПУ 2025_КЛЁВО'],['cashFlow','ДДС 2025_КЛЁВО'],['balance','Баланс']];
   const sheets={};
   for(const [key,name] of required){
    if(!workbook.Sheets[name])throw new Error('В книге не найден лист «'+name+'».');
    sheets[key]=XLSX.utils.sheet_to_json(workbook.Sheets[name],{header:1,raw:true,defval:null,blankrows:false})
     .map((cells,index)=>({rowNumber:index+1,cells:cells.map(value=>value instanceof Date?value.toISOString():value)}))
     .filter(row=>row.cells.some(value=>value!==null&&value!==''&&value!==undefined));
   }
   const response=await fetch('/api/core-reports',{method:'POST',headers:{'Content-Type':'application/json','X-Workspace-Id':credentials.workspaceId,'X-Workspace-Token':credentials.token},body:JSON.stringify({action:'import-management-workbook',fileName:file.name,sheets})});
   const raw=await response.text();let data={};try{data=raw?JSON.parse(raw):{}}catch{throw new Error('Core вернул некорректный ответ при импорте.')}
   if(!response.ok)throw new Error(data.error||'Не удалось сохранить управленческую книгу в Neon.');
   setWorkbookMessage('Сохранено в Neon: ОПУ '+data.sheets.pnl+' строк, ДДС '+data.sheets.cashFlow+', Баланс '+data.sheets.balance+'.');
   setRefreshKey(x=>x+1);
  }catch(error){setWorkbookMessage(error.message||'Ошибка импорта книги.')}
  finally{setWorkbookLoading(false)}
 };
 const runAiClassification=async()=>{
  const credentials=coreCredentials();if(!credentials?.workspaceId||!credentials?.token){setAiMessage('Neon workspace is not connected.');return}
  setAiLoading(true);setAiMessage('');setAiSuggestions([]);
  try{
   const response=await fetch('/api/core-reports',{method:'POST',headers:{'Content-Type':'application/json','X-Workspace-Id':credentials.workspaceId,'X-Workspace-Token':credentials.token},body:JSON.stringify({action:'ai-suggest'})});
   const raw=await response.text();let data={};try{data=raw?JSON.parse(raw):{}}catch{throw new Error('Invalid AI response from Core API')}
   if(!response.ok)throw new Error(data.error||'AI classification failed');
   if(!data.available){setAiMessage(data.reason||'AI provider is not configured.');return}
   setAiSuggestions(data.suggestions||[]);setAiMessage('AI suggestions: '+(data.suggestions||[]).length+'. They are not applied until saved.');
  }catch(error){setAiMessage(error.message||'AI classification failed')}finally{setAiLoading(false)}
 };
 const applyAiSuggestions=async()=>{
  const credentials=coreCredentials();if(!credentials?.workspaceId||!credentials?.token||!aiSuggestions.length)return;
  setAiLoading(true);
  try{
   const mappings=aiSuggestions.map(x=>({...x,source:'ai',approved:true}));
   const response=await fetch('/api/core-reports',{method:'POST',headers:{'Content-Type':'application/json','X-Workspace-Id':credentials.workspaceId,'X-Workspace-Token':credentials.token},body:JSON.stringify({action:'save-mappings',mappings})});
   const data=await response.json();if(!response.ok)throw new Error(data.error||'Could not save mappings');
   setAiMessage('Saved '+data.saved+' account mappings in Neon. Regenerating report.');setAiSuggestions([]);setRefreshKey(x=>x+1);
  }catch(error){setAiMessage(error.message||'Could not save mappings')}finally{setAiLoading(false)}
 };
 return <section className="mgmt-report">
  <header className="mgmt-hero"><div><small>NIFINANCE / MANAGEMENT ACCOUNTS</small><h2>Management Reports</h2><p>One management account structure · one reporting period across all statements · currencies are kept separate.</p></div><span>MANAGEMENT + BANK DATA</span></header>
  <div className="mgmt-period"><div><small>REPORTING PERIOD</small><b>{chosen}</b></div><label>Entity <select value={organization} onChange={e=>setOrganization(e.target.value)}><option value="">All entities</option>{organizations.map(name=><option key={name} value={name}>{name}</option>)}</select></label><label>From <input type="date" value={from||r.from} onChange={e=>setFrom(e.target.value)}/></label><label>To <input type="date" value={to||r.to} onChange={e=>setTo(e.target.value)}/></label><button onClick={()=>{setFrom('');setTo('')}}>Full period</button><button onClick={()=>setRefreshKey(x=>x+1)} disabled={engine.loading}>Recalculate from Neon</button><label className="mgmt-upload">Загрузить управленческую книгу<input type="file" accept=".xlsx,.xls" disabled={workbookLoading} onChange={e=>{importManagementWorkbook(e.target.files?.[0]);e.target.value=''}}/></label><small>{engine.loading?'CORE IS CALCULATING…':(engine.report?'NEON · '+Number(engine.transactionCount||0).toLocaleString('en-US')+' source transactions':'LOCAL PREVIEW ONLY')}</small></div>
  {engine.error&&<div className="mgmt-note">Core / Neon error: {engine.error}</div>}
  {workbookMessage&&<div className="mgmt-note">{workbookLoading?'Сохранение книги в Neon…':workbookMessage}</div>}
  {engine.report&&<div className="mgmt-note">Generated inside Core from Neon · {engine.mappedCount||0} approved account mappings · Run {String(engine.reportRunId||'').slice(0,8)} · {engine.generatedAt?new Date(engine.generatedAt).toLocaleString('en-US'):''}</div>}
  {engine.report?.sourceAnalysis&&<div className="mgmt-detail"><h5>Source intelligence · какие документы Core выбрал для отчёта</h5>
   <p className="mgmt-note">Core сопоставляет назначение документа, покрываемый период и тип отчёта. Неподходящие по периоду источники не включаются.</p>
   <div className="mgmt-source-decisions">{[['P&L',engine.report.sourceSelection?.pnl],['Cash Flow',engine.report.sourceSelection?.cashFlow],['Balance Sheet',engine.report.sourceSelection?.balance]].filter(x=>x[1]).map(([label,item])=><article key={label}><b>{label}</b><strong>{item.selected==='management_workbook'?'Управленческая книга':item.selected==='bank_statement'?'Банковская выписка':'Источник не найден'}</strong><small>{item.basis||'—'} · {item.source||'—'}</small><p>{item.reason}</p></article>)}</div>
   {engine.report.sourceAnalysis.sources.map(s=><div key={s.key}><span><b>{s.fileName}</b><br/><small>{s.type} · {s.periodFrom||'дата не определена'} — {s.periodTo||'дата не определена'} · {s.supports?.join(', ')}</small><br/><small>{s.reason||s.selectionReason}</small></span><strong>{s.selected?'SELECTED':'NOT SELECTED'}</strong></div>)}
   {engine.report.sourceAnalysis.rules.map((rule,i)=><p className="mgmt-note" key={i}>{rule}</p>)}
  </div>}
  <div className="mgmt-period"><button onClick={runAiClassification} disabled={aiLoading||!engine.report}>{aiLoading?'AI WORKING…':'AI classify unresolved'}</button>{aiSuggestions.length>0&&<button onClick={applyAiSuggestions} disabled={aiLoading}>Save {aiSuggestions.length} AI mappings to Neon</button>}<small>{engine.aiAvailable?'AI provider connected':'AI provider not configured in Vercel'}</small></div>
  {aiMessage&&<div className="mgmt-note">{aiMessage}</div>}
  {aiSuggestions.length>0&&<div className="mgmt-detail"><h5>AI suggestions — not yet applied</h5>{aiSuggestions.slice(0,30).map(x=><div key={x.transactionId}><span><b>{x.code}</b> {x.name} · {Math.round(x.confidence*100)}%<br/><small>{x.reason}</small></span><strong>{x.transactionId.slice(0,12)}</strong></div>)}</div>}
  {engine.report&&<div className="mgmt-detail"><h5>Classification control · {engine.reviewQueue?.length||0} unresolved / provisional records shown</h5>{(engine.reviewQueue||[]).slice(0,20).map(x=><div key={x.transactionId}><span><b>{x.date||'No date'}</b> · {x.counterparty||'Unknown counterparty'}<br/><small>{x.operationType} · {x.description}</small></span><strong>{money(x.amount,x.currency)}</strong></div>)}{(engine.reviewQueue||[]).length===0&&<p className="mgmt-empty">No unresolved transactions in the current source snapshot.</p>}</div>}
  <nav className="mgmt-tabs">{[['pnl','P&L'],['cash','Cash Flow'],['balance','Balance Sheet'],['coa','Chart of Accounts']].map(([id,label])=><button key={id} className={view===id?'active':''} onClick={()=>setView(id)}>{label}</button>)}</nav>
  {view==='pnl'&&<section className="mgmt-statement"><div className="mgmt-statement-head"><div><small>01 / PROFIT & LOSS</small><h3>Profit & Loss Statement</h3><p>{r.sourceSelection?.pnl?.selected==='management_workbook'?'Банковский P&L на кассовой основе показан отдельно для сверки и не подменяет выбранный управленческий ОПУ.':'Предварительный P&L на кассовой основе из банковских операций. EBITDA и прибыль до налога являются кассовыми приближениями, а не показателями метода начисления.'}</p></div><b>{r.pnlIncludedCount} INCLUDED</b></div>
   {r.managementSource?.statements?.pnl&&<div className="mgmt-detail"><h5>Управленческий ОПУ · 2025 · источник: {r.managementSource.fileName}</h5><p className="mgmt-note">Данные из листа «ОПУ 2025_КЛЁВО», сохранённые в Neon. Факт и план берутся непосредственно из исходной управленческой таблицы.</p><table><thead><tr><th>Показатель</th><th>План 2025</th><th>Факт 2025</th></tr></thead><tbody>{r.managementSource.statements.pnl.map(x=><tr key={x.key}><td>{x.label}</td><td>{money(x.annualPlan,'RUB')}</td><td>{money(x.annualFact,'RUB')}</td></tr>)}</tbody></table><details><summary>Помесячный план / факт</summary><table><thead><tr><th>Показатель</th>{r.managementSource.statements.pnl[0]?.monthly.map(m=><th key={m.period}>{m.period.slice(5)}</th>)}</tr></thead><tbody>{r.managementSource.statements.pnl.flatMap(x=>[{...x,series:'План',value:'plan'},{...x,series:'Факт',value:'fact'}].map(line=><tr key={x.key+'-'+line.series}><td>{x.label} · {line.series.toLowerCase()}</td>{line.monthly.map(m=><td key={m.period}>{money(m[line.value])}</td>)}</tr>))}</tbody></table></details><small>Загружено: {new Date(r.managementSource.importedAt).toLocaleString('ru-RU')}</small></div>}
   {r.sourceSelection?.pnl?.selected==='management_workbook'&&<h4 className="mgmt-note">Банковский P&L · кассовая сверка, не основной управленческий отчёт</h4>}
   {r.sourceSelection?.pnl?.selected!=='management_workbook'&&r.currencies.map(c=><div className="mgmt-currency" key={c}><h4>{c}</h4><table><tbody>{[['Revenue and other income',r.pnlTotals.find(x=>x.currency===c)?.income],['Cost of sales',r.pnlTotals.find(x=>x.currency===c)?.costOfSales],['Gross profit',r.pnlTotals.find(x=>x.currency===c)?.grossProfit],['Operating expenses',r.pnlTotals.find(x=>x.currency===c)?.operatingExpenses],['EBITDA · cash approximation',r.pnlTotals.find(x=>x.currency===c)?.ebitda],['Depreciation',0],['EBIT · cash approximation',r.pnlTotals.find(x=>x.currency===c)?.ebit],['Finance costs',r.pnlTotals.find(x=>x.currency===c)?.financeCosts],['Income tax',r.pnlTotals.find(x=>x.currency===c)?.tax],['NET RESULT · CASH BASIS',r.pnlTotals.find(x=>x.currency===c)?.netIncome]].map(([n,v],i)=><tr key={n} className={i===2||i===4||i===6||i===9?'total':''}><td>{n}</td><td>{money(v,c)}</td></tr>)}</tbody></table>
    <div className="mgmt-detail"><h5>Management account details</h5>{r.pnlRows.filter(x=>x.currency===c).map(x=><div key={x.code}><span><b>{x.code}</b> {x.name}{x.provisional?<em> · provisional classification</em>:null}</span><strong>{money(x.income-x.expenses,c)}</strong></div>)}</div></div>)}
   {!r.pnlRows.length&&r.sourceSelection?.pnl?.selected!=='management_workbook'&&<p className="mgmt-empty">No transactions in the selected period.</p>}
   {Object.entries(r.intercompanyRentEliminations||{}).map(([currency,value])=><div className="mgmt-note" key={'intercompany-'+currency}>Matched intercompany rent eliminated from consolidated P&amp;L: {money(value,currency)}. Any unmatched payment/receipt difference remains visible for reconciliation.</div>)}
   {r.zeroAmountCount>0&&<div className="mgmt-note">Unrecognized amounts: {r.zeroAmountCount} transactions. Rows are preserved but excluded from monetary totals until the amount is restored.</div>}{r.noDateCount>0&&<div className="mgmt-note">Excluded from the selected period because the date is missing: {r.noDateCount} transactions. They remain in the source data and need a valid date. {r.undatedTotals.map(x=>x.currency+': '+money(x.net,x.currency)+' ('+x.count+' transactions)').join(' · ')}</div>}<p className="mgmt-note">Unrecognized transactions are retained under provisional account 9900. Own-account transfers, loan principal and equity movements are excluded from income and expenses. Provisionally classified transactions: {r.fallbackCount}.</p>
  </section>}
  {view==='cash'&&<section className="mgmt-statement"><div className="mgmt-statement-head"><div><small>02 / CASH FLOW · DIRECT METHOD</small><h3>Cash Flow Statement</h3><p>{r.sourceSelection?.cashFlow?.selected==='management_workbook'?'Управленческий ДДС из книги является основным отчётом; банковские данные используются только для сверки.':'Прямой метод: денежные поступления и выплаты по операционной, инвестиционной и финансовой деятельности.'}</p></div><b>{r.periodCount} TRANSACTIONS</b></div>
   {r.managementSource?.statements?.cashFlow&&<div className="mgmt-note">В Neon также сохранён исходный лист «ДДС 2025_КЛЁВО» ({r.managementSource.statements.sheets.cashFlow} строк). Его помесячная детализация и разрез банк / касса / в пути показаны ниже отдельно от банковского ДДС.</div>}
   {r.sourceSelection?.cashFlow?.selected==='management_workbook'&&<h4 className="mgmt-note">Банковский ДДС · отдельная сверка, не основной управленческий источник</h4>}
   {r.sourceSelection?.cashFlow?.selected==='management_workbook'&&r.managementSource?.statements?.cashFlow?.length>0&&<div className="mgmt-detail"><h5>Управленческий ДДС · факт по выбранным месяцам · {r.managementSource.fileName}</h5><table><thead><tr><th>Статья</th>{r.managementSource.statements.cashFlow[0]?.monthly.map(m=><th key={m.period}>{m.period.slice(5)}</th>)}</tr></thead><tbody>{r.managementSource.statements.cashFlow.map(row=><tr key={row.rowNumber}><td>{row.label}</td>{row.monthly.map(m=><td key={m.period}>{money(m.fact,'RUB')}</td>)}</tr>)}</tbody></table><details><summary>Разбивка по банку, кассе и деньгам в пути</summary><table><thead><tr><th>Статья / компонент</th>{r.managementSource.statements.cashFlow[0]?.monthly.map(m=><th key={m.period}>{m.period.slice(5)}</th>)}</tr></thead><tbody>{r.managementSource.statements.cashFlow.flatMap(row=>['bank','cash','inTransit'].map(key=><tr key={row.rowNumber+'-'+key}><td>{row.label} · {key==='bank'?'банк':key==='cash'?'касса':'в пути'}</td>{row.monthly.map(m=><td key={m.period}>{money(m[key],'RUB')}</td>)}</tr>))}</tbody></table></details></div>}
   {r.sourceSelection?.cashFlow?.selected!=='management_workbook'&&r.currencies.map(c=><div className="mgmt-currency" key={c}><h4>{c}</h4><table><tbody>{[['Operating activities',r.cashFlowTotals.find(x=>x.currency===c)?.operating],['Investing activities',r.cashFlowTotals.find(x=>x.currency===c)?.investing],['Financing activities',r.cashFlowTotals.find(x=>x.currency===c)?.financing],['Internal transfers (excluded from net cash flow)',r.cashFlowTotals.find(x=>x.currency===c)?.transfers],['Net change in cash',r.cashFlowTotals.find(x=>x.currency===c)?.net]].map(([n,v],i)=><tr key={n} className={i===4?'total':''}><td>{n}</td><td>{money(v,c)}</td></tr>)}</tbody></table>
    <div className="mgmt-detail"><h5>Cash flow breakdown</h5>{r.cashFlowDetails.filter(x=>x.currency===c).map(x=><div key={x.activity+'|'+x.code}><span>{({operating:'Operating',investing:'Investing',financing:'Financing',transfers:'Internal transfers'})[x.activity]} · <b>{x.code}</b> {x.name} · {x.count} txns<br/><small>Inflows {money(x.inflows,c)} / outflows {money(x.outflows,c)}</small>{x.provisional?<em> · provisional classification</em>:null}</span><strong>{money(x.net,c)}</strong></div>)}</div></div>)}
   <p className="mgmt-note">Internal transfers are shown for control purposes but do not change consolidated net cash flow. Unrecognized items are provisionally included in operating cash flow.</p>
  </section>}
  {view==='balance'&&<section className="mgmt-statement"><div className="mgmt-statement-head"><div><small>03 / STATEMENT OF FINANCIAL POSITION</small><h3>Balance Sheet</h3><p>Assets = Equity + Liabilities. Unknown balances are clearly marked rather than presented as zero.</p></div><b>AS OF {r.balanceAsOf||'—'}</b></div>
   {r.managementSource?.statements?.balance&&<div className="mgmt-note">В Neon сохранён лист «Баланс» ({r.managementSource.statements.sheets.balance} строк). Ниже показаны остатки по строкам исходного баланса на последнюю доступную отчётную дату; отсутствующие значения не подменяются нулями.</div>}
   {r.sourceSelection?.balance?.selected==='management_workbook'&&r.managementSource?.statements?.balance?.length>0&&<div className="mgmt-detail"><h5>Управленческий баланс · на {r.managementSource.statements.balanceAsOf} · {r.managementSource.fileName}</h5><table><thead><tr><th>Статья</th><th>Остаток, RUB</th></tr></thead><tbody>{r.managementSource.statements.balance.map(row=><tr key={row.rowNumber}><td>{row.label}</td><td>{money(row.value,'RUB')}</td></tr>)}</tbody></table><p className="mgmt-note">{r.managementSource.statements.balanceExactDateMatch?'Совпадает с запрошенной отчётной датой.':'Использована последняя доступная дата до запрошенной; см. пояснение источника выше.'}</p></div>}
   {r.sourceSelection?.balance?.selected==='management_workbook'&&<h4 className="mgmt-note">Банковские остатки ниже — только сверка денежной части баланса</h4>}
   {r.sourceSelection?.balance?.selected!=='management_workbook'&&r.currencies.map(c=><div className="mgmt-currency" key={c}><h4>{c}</h4><div className="mgmt-balance-grid"><div><h5>ASSETS</h5><h6>Current assets</h6><div><span>Cash and cash equivalents</span><b>{r.balanceKnown?money(r.cashRows.filter(x=>x.currency===c).reduce((s,x)=>s+x.balance,0),c):'—'}</b></div><div><span>Accounts receivable</span><b>—</b></div><div><span>Inventory and prepayments</span><b>—</b></div><h6>Non-current assets</h6><div><span>Property, plant & equipment and intangibles</span><b>—</b></div><div className="total"><span>TOTAL ASSETS (known portion)</span><b>{r.balanceKnown?money(r.cashRows.filter(x=>x.currency===c).reduce((s,x)=>s+x.balance,0),c):'—'}</b></div></div><div><h5>EQUITY AND LIABILITIES</h5><h6>Equity</h6><div><span>Contributed capital</span><b>—</b></div><div><span>Retained earnings</span><b>—</b></div><h6>Non-current liabilities</h6><div><span>Loans and borrowings</span><b>—</b></div><h6>Current liabilities</h6><div><span>Accounts payable</span><b>—</b></div><div><span>Taxes and payroll liabilities</span><b>—</b></div><div className="total"><span>TOTAL EQUITY AND LIABILITIES</span><b>Not calculated</b></div></div></div></div>)}
   <p className="mgmt-note">The balance sheet separates assets from equity and liabilities. A bank statement supports cash balances only when closing balances are present. Receivables, inventory, fixed assets, payables, debt and equity require additional source balances. The accounting equation is not presented as reconciled without supporting data; cash movements are not substituted for closing balances.</p>
  </section>}
  {view==='coa'&&<section className="mgmt-statement"><div className="mgmt-statement-head"><div><small>04 / MANAGEMENT CHART OF ACCOUNTS</small><h3>Management Chart of Accounts</h3><p>A shared code directory for transaction classification and financial reporting.</p></div><b>{r.accountChart.length} ACCOUNTS</b></div><table className="mgmt-coa"><thead><tr><th>Code</th><th>Account</th><th>Section</th><th>Type</th></tr></thead><tbody>{r.accountChart.map(x=><tr key={x.code}><td>{x.code}</td><td>{x.name}</td><td>{x.group}</td><td>{x.report==='balance'?'Balance Sheet':'P&L'}</td></tr>)}</tbody></table></section>}
 </section>;
}
