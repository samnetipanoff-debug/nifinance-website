import React,{useEffect,useMemo,useState} from 'react';
import AppNavigation from './AppNavigation.jsx';
import { accountingBasisOf, applyCounterpartyRule, createCounterpartyRule, financialLane, potentialDuplicateGroups, transactionReadiness } from './finance-classification.js';
import FinancialReports from './FinancialReports.jsx';
import './universe-core.css';

const CATEGORIES=['Revenue','Customer refunds','Suppliers & materials','Contractors & services','Payroll','Payroll taxes','Other taxes','Bank fees','Loans received','Loans issued','Loan repayments','Owner contributions','Owner withdrawals','Internal transfers','Investments','Rent & utilities','Travel & logistics','Other income','Other expenses','Unclassified'];
const ROLES=[['customer','Client'],['supplier','Supplier'],['contractor','Contractor'],['tax_authority','Tax authority'],['bank','Bank'],['employee','Employee'],['own_account','Own account'],['borrower','Borrower'],['unknown','Undetermined']];
const money=(n,c='')=>new Intl.NumberFormat('en-US',{maximumFractionDigits:2}).format(Number(n)||0)+(c?' '+c:'');
const moneyByCurrency=(rows,direction)=>{const totals=new Map();rows.forEach(t=>{const amount=amountOf(t);if((direction==='income'&&amount<=0)||(direction==='expense'&&amount>=0))return;const currency=String(t.currency||'UNSPECIFIED').toUpperCase();totals.set(currency,(totals.get(currency)||0)+Math.abs(amount))});return [...totals.entries()].sort((a,b)=>a[0].localeCompare(b[0])).map(([currency,total])=>money(total,currency)).join(' · ')||'0';};
const amountOf=t=>Number(t.amount)||0;
const dateOf=t=>String(t.date||'').slice(0,10);
const norm=s=>String(s||'').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/ё/g,'е');
const getCredentials=()=>{try{return JSON.parse(localStorage.getItem('nifinance-data-center-credentials-v1')||'null')}catch{return null}};
async function apiSummary(credentials){
 const response=await fetch('/api/core-summary',{method:'POST',headers:{'Content-Type':'application/json','X-Workspace-Id':credentials.workspaceId,'X-Workspace-Token':credentials.token},body:JSON.stringify({action:'summary'})});
 const raw=await response.text();let result={};try{result=raw?JSON.parse(raw):{}}catch{throw new Error('Server returned an invalid summary: '+raw.slice(0,160))}
 if(!response.ok)throw new Error(result.error||'Unable to load Core summary');
 return result.summary||null;
}
async function apiExplorer(credentials,view,{page=1,pageSize=100,query=''}={}){
 const response=await fetch('/api/core-explorer',{method:'POST',headers:{'Content-Type':'application/json','X-Workspace-Id':credentials.workspaceId,'X-Workspace-Token':credentials.token},body:JSON.stringify({view,page,pageSize,query})});
 const raw=await response.text();let result={};try{result=raw?JSON.parse(raw):{}}catch{throw new Error('Server returned an invalid explorer response: '+raw.slice(0,160))}
 if(!response.ok)throw new Error(result.error||'Unable to load SQL explorer data');
 return result;
}
async function apiLoad(credentials){
 const response=await fetch('/api/data-center',{method:'POST',headers:{'Content-Type':'application/json','X-Workspace-Id':credentials.workspaceId,'X-Workspace-Token':credentials.token},body:JSON.stringify({action:'load'})});
 const raw=await response.text();let result={};try{result=raw?JSON.parse(raw):{}}catch{throw new Error('Server returned an invalid response: '+raw.slice(0,160))}
 if(!response.ok)throw new Error(result.error||'Unable to load workspace data');
 const payload=result.payload||{transactions:[],rules:[],imports:[]};
 const originalTransactions=Array.isArray(payload.transactions)?payload.transactions:[];
 let currencyCorrections=0;
 payload.transactions=originalTransactions.map(t=>{
  const confirmedRussianStatement=/кле[её]во/i.test(String(t.source||t.sourceName||t.fileName||''))&&String(t.sourceType||'').toLowerCase()==='bank_statement';
  if(confirmedRussianStatement&&String(t.currency||'').toUpperCase()!=='RUB'){currencyCorrections++;return {...t,currency:'RUB',currencyEvidence:'User-confirmed Russian bank statement',currencyConfidence:'user_confirmed'};}
  return {...t,currency:t.currency&&t.currency!=='—'&&t.currency!=='-'?String(t.currency).toUpperCase():''};
 });
 if(currencyCorrections>0) await apiSave({...payload,transactions:payload.transactions},credentials);
 return payload;
}
async function apiSave(payload,credentials){
 const tx=payload.transactions||[];let chunk=[],bytes=0,chunks=[];
 for(const item of tx){const size=new TextEncoder().encode(JSON.stringify(item)).length;if(chunk.length&&(chunk.length>=500||bytes+size>600*1024)){chunks.push(chunk);chunk=[];bytes=0}chunk.push(item);bytes+=size}
 if(chunk.length||!chunks.length)chunks.push(chunk);
 for(let i=0;i<chunks.length;i++){
  const last=i===chunks.length-1;
  const response=await fetch('/api/data-center',{method:'POST',headers:{'Content-Type':'application/json','X-Workspace-Id':credentials.workspaceId,'X-Workspace-Token':credentials.token},body:JSON.stringify({action:'save-batch',finalBatch:last,totalTransactions:tx.length,payload:{transactions:chunks[i],rules:last?(payload.rules||[]):[],imports:last?(payload.imports||[]):[]}})});
  const raw=await response.text();let result={};try{result=raw?JSON.parse(raw):{}}catch{throw new Error('Save error: '+raw.slice(0,160))}
  if(!response.ok)throw new Error(result.error||'Unable to save data package');
 }
}
function classifyLane(t){return financialLane(t);}
function Stat({label,value,sub}){return <div className="core-stat"><span>{label}</span><strong>{value}</strong><small>{sub}</small></div>}
export default function UniverseCore(){
 const [payload,setPayload]=useState({transactions:[],rules:[],imports:[]});
 const [credentials,setCredentials]=useState(null),[loading,setLoading]=useState(true),[detailLoading,setDetailLoading]=useState(false),[detailLoaded,setDetailLoaded]=useState(false),[summary,setSummary]=useState(null),[saving,setSaving]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
 const [tab,setTab]=useState('overview'),[query,setQuery]=useState(''),[filter,setFilter]=useState('all'),[drafts,setDrafts]=useState({}),[queueLimit,setQueueLimit]=useState(150),[counterpartyLimit,setCounterpartyLimit]=useState(200),[treasuryLimit,setTreasuryLimit]=useState(200),[duplicateLimit,setDuplicateLimit]=useState(100),[explorerData,setExplorerData]=useState({}),[explorerLoading,setExplorerLoading]=useState(false),[explorerPage,setExplorerPage]=useState(1);
 useEffect(()=>{let live=true;const c=getCredentials();setCredentials(c);if(!c?.workspaceId||!c?.token){setError('Data Center workspace is not connected. Open Data Center and wait for NEON SYNC / SAVED.');setLoading(false);return}
 apiSummary(c).then(data=>{if(live){setSummary(data);setError('')}}).catch(e=>live&&setError(e.message)).finally(()=>live&&setLoading(false));return()=>{live=false}},[]);
 const tx=payload.transactions;
 const currencies=detailLoaded?[...new Set(tx.map(t=>t.currency).filter(Boolean))]:(summary?.currencies||[]);
 const loadDetails=async(c=credentials)=>{
  if(!c||detailLoaded||detailLoading)return;
  setDetailLoading(true);setError('');
  try{const data=await apiLoad(c);setPayload({...data,transactions:Array.isArray(data.transactions)?data.transactions:[],rules:Array.isArray(data.rules)?data.rules:[],imports:Array.isArray(data.imports)?data.imports:[]});setDetailLoaded(true);}
  catch(e){setError(e.message)}
  finally{setDetailLoading(false)}
 };
 const loadExplorer=async(id,page=1,q='')=>{
  if(!credentials)return;setExplorerLoading(true);setError('');
  try{const data=await apiExplorer(credentials,id,{page,pageSize:100,query:q});setExplorerData(current=>({...current,[id]:data}));setExplorerPage(page)}
  catch(e){setError(e.message)}finally{setExplorerLoading(false)}
 };
 const openTab=async(id)=>{
  setTab(id);setQuery('');setExplorerPage(1);
  if(['counterparties','categories','treasury','controls'].includes(id)){await loadExplorer(id,1,'');return;}
  if(['classification','rules'].includes(id)&&!detailLoaded)await loadDetails();
 };
 const refreshSummary=async()=>{
  if(!credentials)return;
  try{const next=await apiSummary(credentials);setSummary(next)}catch(e){setError(e.message)}
 };
 const primaryCurrency=currencies.length===1?currencies[0]:'';
 const detailStats=useMemo(()=>{
  const inbound=tx.filter(t=>amountOf(t)>0).reduce((s,t)=>s+amountOf(t),0);
  const outbound=tx.filter(t=>amountOf(t)<0).reduce((s,t)=>s+Math.abs(amountOf(t)),0);
  const unclassified=tx.filter(t=>!t.category||t.status==='review'||t.status==='needs_review').length;
  const counterparties=new Set(tx.map(t=>norm(t.counterparty)).filter(x=>x&&x!=='unknown')).size;
  const cats=new Set(tx.map(t=>String(t.category||'').trim()).filter(Boolean)).size;
  const dates=tx.map(dateOf).filter(Boolean).sort();
  const readiness=tx.map(transactionReadiness);
  const notReady=readiness.filter(item=>!item.ready).length;
  const missingDate=readiness.filter(item=>item.issues.includes('date')).length;
  const missingCounterparty=readiness.filter(item=>item.issues.includes('counterparty')).length;
  const missingBasis=readiness.filter(item=>item.issues.includes('basis')).length;
  const missingRole=readiness.filter(item=>item.issues.includes('role')).length;
  const zeroAmount=readiness.filter(item=>item.issues.includes('amount')).length;
  const lanes={revenue:0,expenses:0,tax:0,people:0,treasury:0,financing:0,equity:0,refund:0,operations:0,review:0};
  tx.forEach(t=>{lanes[classifyLane(t)]++});
  return {inbound,outbound,net:inbound-outbound,unclassified,notReady,readyPercent:tx.length?Math.round((tx.length-notReady)/tx.length*100):0,missingDate,missingCounterparty,missingBasis,missingRole,zeroAmount,counterparties,cats,from:dates[0]||'—',to:dates.at(-1)||'—',lanes};
 },[tx]);
 const stats=detailLoaded?detailStats:(summary?.stats||{inbound:0,outbound:0,net:0,unclassified:0,notReady:0,readyPercent:0,missingDate:0,missingCounterparty:0,missingBasis:0,missingRole:0,zeroAmount:0,counterparties:0,cats:0,from:'—',to:'—',lanes:{revenue:0,expenses:0,tax:0,people:0,treasury:0,financing:0,equity:0,refund:0,operations:0,review:0}});
 const aggregateMoney=items=>(items||[]).map(x=>money(x.total,x.currency)).join(' · ')||'0';
 const categoryRows=useMemo(()=>{const map=new Map();tx.filter(t=>!['treasury','financing','equity'].includes(financialLane(t))).forEach(t=>{const k=t.category||'Unassigned';const currency=t.currency||'';const key=currency+'::'+k;const v=map.get(key)||{name:k,count:0,income:0,expense:0,currency};v.count++;if(amountOf(t)>0)v.income+=amountOf(t);else v.expense+=Math.abs(amountOf(t));map.set(key,v)});return [...map.values()].sort((a,b)=>a.currency.localeCompare(b.currency)||b.count-a.count)},[tx]);
 const treasuryRows=useMemo(()=>tx.map((t,i)=>({...t,__index:i,lane:financialLane(t)})).filter(t=>['treasury','financing','equity'].includes(t.lane)),[tx]);
 const duplicateGroups=useMemo(()=>potentialDuplicateGroups(tx),[tx]);
 const counterparties=useMemo(()=>{const map=new Map();tx.forEach(t=>{const k=String(t.counterparty||'Not specified').trim();const normalized=norm(k);const currency=String(t.currency||'UNSPECIFIED').toUpperCase();const key=normalized+'|'+currency;const v=map.get(key)||{name:k,currency,count:0,income:0,expense:0,roles:new Set(),variants:new Set()};v.variants.add(k);v.count++;if(amountOf(t)>0)v.income+=amountOf(t);else v.expense+=Math.abs(amountOf(t));if(t.role)v.roles.add(t.role);map.set(key,v)});return [...map.values()].sort((a,b)=>b.count-a.count)},[tx]);
 const queue=useMemo(()=>tx.map((t,i)=>({...t,__index:i})).filter(t=>!transactionReadiness(t).ready).filter(t=>{const q=norm(query);return !q||norm([t.counterparty,t.description,t.category,t.reference].join(' ')).includes(q)}),[tx,query]);
 const visibleQueue=queue.slice(0,queueLimit);
 const filteredTx=useMemo(()=>tx.map((t,i)=>({...t,__index:i})).filter(t=>filter==='all'||(filter==='incoming'&&amountOf(t)>0)||(filter==='outgoing'&&amountOf(t)<0)||(filter==='uncategorized'&&!t.category)).filter(t=>{const q=norm(query);return !q||norm([t.counterparty,t.description,t.category,t.reference].join(' ')).includes(q)}).slice(0,200),[tx,filter,query]);
 const updateDraft=(index,field,value)=>setDrafts(s=>({...s,[index]:{...(s[index]||{}),[field]:value}}));
 const saveChanges=async(indices)=>{
  if(!credentials)return;setSaving(true);setError('');setNotice('');
  try{const next={...payload,transactions:payload.transactions.map((t,i)=>{if(!indices.includes(i)||!drafts[i])return t;return {...t,...drafts[i],status:'classified',confidence:'Confirmed'}})};
   const changed=next.transactions.filter((t,i)=>indices.includes(i));await apiSave({...next,transactions:changed},credentials);setPayload(next);await refreshSummary();setDrafts(s=>{const n={...s};indices.forEach(i=>delete n[i]);return n});setNotice('Changes saved to Neon.');}
  catch(e){setError(e.message)}finally{setSaving(false)}
 };
 const saveAllDrafts=()=>saveChanges(Object.keys(drafts).map(Number));
 const applyRule=async(index)=>{
  const transaction=payload.transactions[index];
  if(!transaction)return;
  setSaving(true);setError('');setNotice('');
  try{
   const rule=createCounterpartyRule(transaction,drafts[index]?.category??transaction.category,drafts[index]?.role??transaction.role);
   const nextRules=[...payload.rules.filter(item=>item.key!==rule.key),rule];
   const applied=applyCounterpartyRule(payload.transactions,rule);
   if(!applied.changedIndices.length)throw new Error('No transactions found for this counterparty.');
   const changed=applied.changedIndices.map(i=>applied.transactions[i]);
   await apiSave({...payload,transactions:changed,rules:nextRules},credentials);
   setPayload({...payload,transactions:applied.transactions,rules:nextRules});
   setDrafts(current=>{const next={...current};applied.changedIndices.forEach(i=>delete next[i]);return next});
   setNotice('Rule saved. Transactions updated: '+applied.changedIndices.length+'.');
  }catch(e){setError(e.message)}finally{setSaving(false)}
 };
 const clearWorkspaceData=async()=>{
  if(!credentials||saving)return;
  const confirmed=window.confirm('Delete ALL imported transactions, import history, counterparties, categories and classification rules from Neon for this workspace? This action cannot be undone. The workspace and access credentials will remain.');
  if(!confirmed)return;
  setSaving(true);setError('');setNotice('');
  try{
   const response=await fetch('/api/data-center',{method:'POST',headers:{'Content-Type':'application/json','X-Workspace-Id':credentials.workspaceId,'X-Workspace-Token':credentials.token},body:JSON.stringify({action:'clear-data'})});
   const raw=await response.text();let result={};try{result=raw?JSON.parse(raw):{}}catch{throw new Error('Server returned an invalid response while clearing data.')}
   if(!response.ok||!result.cleared)throw new Error(result.error||'Unable to clear Neon data.');
   setPayload({transactions:[],rules:[],imports:[]});setDrafts({});await refreshSummary();try{localStorage.removeItem('nifinance-data-center-v1')}catch{}
   setNotice('Imported Neon data cleared. Workspace and access credentials retained.');
  }catch(e){setError(e.message)}finally{setSaving(false)}
 };
 const removeRule=async(key)=>{
  setSaving(true);setError('');setNotice('');
  try{
   const nextRules=payload.rules.filter(rule=>rule.key!==key);
   await apiSave({...payload,transactions:[],rules:nextRules},credentials);
   setPayload({...payload,rules:nextRules});
   setNotice('Rule deleted. Previously classified transactions were not changed.');
  }catch(e){setError(e.message)}finally{setSaving(false)}
 };
 const navPrimary=[['overview','Overview'],['classification','Review'],['reports','Reports']]; const navSecondary=[['counterparties','Counterparties'],['categories','Categories'],['treasury','Treasury'],['rules','Rules'],['controls','Data Controls']];
 return <><AppNavigation/><main className="core-app">
  <header className="core-header"><div><div className="core-eyebrow">NIFINANCE / ACCOUNTING CORE</div><h1>Management Accounting</h1><p>Preparing data for financial reporting · no double-entry bookkeeping</p></div><div className="core-connection"><i className={loading?'pending':error?'offline':'online'}/><span>{loading?'LOADING':error?'OFFLINE':'NEON WORKSPACE'}</span><button onClick={()=>window.location.href='/data-center'}>DATA CENTER ↗</button></div></header>
  {error&&<div className="core-alert">{error} <a href="/data-center">Open Data Center</a></div>}
  {notice&&<div className="core-notice">{notice}</div>}
  <section className="core-stats"><Stat label="TRANSACTIONS" value={loading?'—':(detailLoaded?tx.length:Number(summary?.totalTransactions||0)).toLocaleString('en-US')} sub="stored in Neon · details load on demand"/><Stat label="INFLOWS" value={loading?'—':detailLoaded?moneyByCurrency(tx,'income'):aggregateMoney(summary?.inflowsByCurrency)} sub="per currency · bank movements"/><Stat label="OUTFLOWS" value={loading?'—':detailLoaded?moneyByCurrency(tx,'expense'):aggregateMoney(summary?.outflowsByCurrency)}/><Stat label="NEEDS REVIEW" value={loading?'—':stats.notReady.toLocaleString('en-US')} sub="have not passed all readiness checks"/></section>
  <div className="core-period"><span>DATA PERIOD</span><b>{stats.from} — {stats.to}</b><span>COUNTERPARTIES <b>{stats.counterparties.toLocaleString('en-US')}</b></span><span>CATEGORIES <b>{stats.cats}</b></span><span>CURRENCIES <b>{currencies.join(', ')||'undetermined'}</b></span></div>
  <nav className="core-tabs"><div className="core-nav-group"><span>WORKSPACE</span>{navPrimary.map(([id,label])=><button key={id} className={tab===id?'active':''} onClick={()=>openTab(id)}>{label}{id==='classification'&&stats.notReady>0?<b>{stats.notReady}</b>:null}</button>)}</div><div className="core-nav-group secondary"><span>DATA & CONTROLS</span>{navSecondary.map(([id,label])=><button key={id} className={tab===id?'active':''} onClick={()=>openTab(id)}>{label}</button>)}</div><button className="core-save" disabled={saving||!Object.keys(drafts).length} onClick={saveAllDrafts}>{saving?'SAVING…':'Save changes'}</button></nav>
  {loading?<div className="core-empty">Loading SQL summary from Neon…</div>:detailLoading?<div className="core-empty">Loading detailed records from Neon…</div>:!error&&<>
   {tab==='overview'&&<section className="core-grid">
    <article className="core-panel core-wide"><div className="core-panel-head"><div><small>WORKFLOW / 01</small><h2>From source transaction to management accounting</h2></div><span className="core-tag">LIVE DATA</span></div><div className="core-flow">{[['01','Source data','Data Center · import and original file',(detailLoaded?tx.length:Number(summary?.totalTransactions||0))>0],['02','Normalization','dates · amounts · currencies · counterparties',(detailLoaded?tx.length:Number(summary?.totalTransactions||0))>0],['03','Classification','categories · roles · descriptions',stats.notReady===0],['04','Validation','duplicates · missing data · exceptions',stats.notReady===0&&duplicateGroups.length===0],['05','Reporting layer','P&L · Cash Flow · statement-based balance',(detailLoaded?tx.length:Number(summary?.totalTransactions||0))>0]].map(([n,t,d,ok])=><div className="core-flow-step" key={n}><i className={ok?'done':''}>{ok?'✓':n}</i><b>{t}</b><small>{d}</small></div>)}</div><p className="core-footnote">The reporting layer is not activated automatically. Ambiguous transactions must first be reviewed and their classification confirmed.</p></article>
    <article className="core-panel"><div className="core-panel-head"><div><small>CLASSIFICATION MAP</small><h2>Transaction types</h2></div></div>{Object.entries(stats.lanes).map(([k,v])=><div className="core-lane" key={k}><span>{({revenue:'Revenue / inflows',expenses:'Expenses / outflows',tax:'Taxes',people:'Personnel',treasury:'Treasury / transfers',financing:'Loans / financing',equity:'Equity / investments',refund:'Refunds',operations:'Operating costs',review:'Undetermined'})[k]}</span><b>{v}</b></div>)}</article>
    <article className="core-panel"><div className="core-panel-head"><div><small>DATA QUALITY</small><h2>Data quality</h2></div></div><div className="core-quality"><strong>{stats.readyPercent}%</strong><span>transactions passed basic reporting-readiness checks</span></div><div className="core-bar"><i style={{width:stats.readyPercent+'%'}}/></div><p className="core-footnote">Preliminary indicator. An assigned category does not confirm the economic substance of a transaction.</p></article>
   </section>}
   {tab==='classification'&&<section className="core-panel"><div className="core-panel-head"><div><small>REVIEW QUEUE</small><h2>Classification queue</h2><p>Assign a category only after reviewing the payment description and counterparty.</p></div><span className="core-tag">{queue.length} IN QUEUE</span></div><input className="core-search" value={query} onChange={e=>{setQuery(e.target.value);setQueueLimit(150)}} placeholder="Search counterparty, description or reference…"/><div className="core-table-wrap"><table className="core-table"><thead><tr><th>Date / amount</th><th>Counterparty & description</th><th>Category</th><th>Counterparty role</th><th>Accounting basis</th><th>Issues</th></tr></thead><tbody>{visibleQueue.map(t=><tr key={t.id||t.fingerprint||t.__index}><td><b>{dateOf(t)||'—'}</b><small className={amountOf(t)>=0?'positive':'negative'}>{money(amountOf(t),t.currency)}</small></td><td><b>{t.counterparty||'Not specified'}</b><small>{t.description||t.reference||'Description is empty'}</small></td><td><select value={(drafts[t.__index]?.category??t.category)||''} onChange={e=>updateDraft(t.__index,'category',e.target.value)}><option value="">Select category…</option>{CATEGORIES.map(c=><option key={c}>{c}</option>)}</select></td><td><select value={drafts[t.__index]?.role??t.role??'unknown'} onChange={e=>updateDraft(t.__index,'role',e.target.value)}>{ROLES.map(([value,label])=><option key={value} value={value}>{label}</option>)}</select></td><td><select value={drafts[t.__index]?.accountingBasis??accountingBasisOf(t)} onChange={e=>updateDraft(t.__index,'accountingBasis',e.target.value)}><option value="cash">Cash basis</option><option value="accrual">Accrual basis</option><option value="unknown">Undetermined</option></select></td><td><span className="core-status">{transactionReadiness(t).issues.map(issue=>({category:'category',basis:'basis',date:'date',counterparty:'counterparty',role:'role',amount:'amount',status:'status'}[issue])).join(' · ')||t.status||'ready'}</span><button className="core-rule-action" disabled={saving||!(drafts[t.__index]?.category??t.category)||!t.counterparty||!amountOf(t)||(drafts[t.__index]?.role??t.role??'unknown')==='unknown'} onClick={()=>applyRule(t.__index)}>CREATE COUNTERPARTY RULE</button></td></tr>)}</tbody></table>{queue.length===0&&<div className="core-empty">The review queue is empty. Check the Data Controls tab.</div>}</div>{queue.length>queueLimit&&<button className="core-rule-action" onClick={()=>setQueueLimit(value=>Math.min(queue.length,value+150))}>SHOW 150 MORE · {queue.length-queueLimit} REMAINING</button>}<p className="core-footnote">Showing {Math.min(queueLimit,queue.length)} of {queue.length} transactions requiring review. Saving submits only modified records.</p></section>}
   {tab==='counterparties'&&<section className="core-panel"><div className="core-panel-head"><div><small>MASTER DATA</small><h2>Counterparties</h2><p>Summary of unique names from bank transactions.</p></div></div><input className="core-search" value={query} onChange={e=>setQuery(e.target.value)} placeholder="Find a counterparty…"/><button className="core-rule-action" onClick={()=>loadExplorer('counterparties',1,query)}>SEARCH</button><div className="core-table-wrap"><table className="core-table"><thead><tr><th>Counterparty / name variants</th><th>Transactions</th><th>Inflows</th><th>Outflows</th></tr></thead><tbody>{(explorerData.counterparties?.items||[]).map(c=><tr key={c.name+'|'+c.currency}><td><b>{c.name}</b><small>{c.roles||'role not specified'}</small></td><td>{c.count}</td><td className="positive">{money(c.income,c.currency)}</td><td className="negative">{money(c.expense,c.currency)}</td></tr>)}</tbody></table></div>{explorerLoading&&<div className="core-empty">Loading SQL aggregation…</div>}<div className="core-pagination"><span>Page {explorerPage} · {explorerData.counterparties?.total||0} grouped counterparties</span>{explorerPage>1&&<button className="core-rule-action" onClick={()=>loadExplorer('counterparties',explorerPage-1,query)}>PREVIOUS</button>}{explorerPage*100<(explorerData.counterparties?.total||0)&&<button className="core-rule-action" onClick={()=>loadExplorer('counterparties',explorerPage+1,query)}>NEXT 100</button>}</div><p className="core-footnote">Aggregated in PostgreSQL. Only the current page is transferred to the browser; amounts remain separated by currency.</p></section>}
   {tab==='categories'&&<section className="core-panel"><div className="core-panel-head"><div><small>MANAGEMENT DIMENSIONS</small><h2>Income and expense categories</h2><p>Amounts are grouped in PostgreSQL by the transaction's current category. No journal entries or accrual accounting.</p></div></div><input className="core-search" value={query} onChange={e=>setQuery(e.target.value)} placeholder="Find a category…"/><button className="core-rule-action" onClick={()=>loadExplorer('categories',1,query)}>SEARCH</button><div className="core-table-wrap"><table className="core-table"><thead><tr><th>Category</th><th>Transactions</th><th>Inflows</th><th>Outflows</th></tr></thead><tbody>{(explorerData.categories?.items||[]).map(c=><tr key={c.currency+'|'+c.name}><td><b>{c.name}</b></td><td>{c.count}</td><td className="positive">{money(c.income,c.currency||primaryCurrency)}</td><td className="negative">{money(c.expense,c.currency||primaryCurrency)}</td></tr>)}</tbody></table></div>{explorerLoading&&<div className="core-empty">Loading SQL aggregation…</div>}<div className="core-pagination"><span>Page {explorerPage} · {explorerData.categories?.total||0} category/currency groups</span>{explorerPage>1&&<button className="core-rule-action" onClick={()=>loadExplorer('categories',explorerPage-1,query)}>PREVIOUS</button>}{explorerPage*100<(explorerData.categories?.total||0)&&<button className="core-rule-action" onClick={()=>loadExplorer('categories',explorerPage+1,query)}>NEXT 100</button>}</div></section>}
   {tab==='reports'&&<FinancialReports/>}
   {tab==='rules'&&<section className="core-panel"><div className="core-panel-head"><div><small>REUSABLE CLASSIFICATION</small><h2>Classification rules</h2><p>A rule applies only to an exact normalized counterparty name. Deleting a rule does not change previously classified transactions.</p></div><span className="core-tag">{payload.rules.length} RULES</span></div>{payload.rules.length===0?<div className="core-empty">No saved rules yet. Select a category in the classification queue and click “Create Counterparty Rule”.</div>:<div className="core-table-wrap"><table className="core-table"><thead><tr><th>Counterparty</th><th>Category</th><th>Role</th><th>Updated</th><th></th></tr></thead><tbody>{payload.rules.map(rule=><tr key={rule.key}><td><b>{rule.counterparty}</b></td><td>{rule.category}</td><td>{rule.role||'—'}</td><td>{rule.updatedAt?new Date(rule.updatedAt).toLocaleDateString('en-US'):'—'}</td><td><button className="core-rule-action danger" disabled={saving} onClick={()=>removeRule(rule.key)}>DELETE RULE</button></td></tr>)}</tbody></table></div>}</section>}
   {tab==='treasury'&&<section className="core-panel"><div className="core-panel-head"><div><small>TREASURY / FINANCING</small><h2>Treasury & Financing</h2><p>Transfers between own accounts, loans, owner contributions and investments are separated from operating categories. Account balances are not calculated without confirmed opening balances and account identifiers.</p></div><span className="core-tag">{explorerData.treasury?.total||0} TRANSACTIONS</span></div><input className="core-search" value={query} onChange={e=>setQuery(e.target.value)} placeholder="Search treasury transactions…"/><button className="core-rule-action" onClick={()=>loadExplorer('treasury',1,query)}>SEARCH</button><div className="core-table-wrap"><table className="core-table"><thead><tr><th>Date / amount</th><th>Counterparty & description</th><th>Activity</th><th>Category</th></tr></thead><tbody>{(explorerData.treasury?.items||[]).map(t=><tr key={t.id||t.fingerprint}><td><b>{dateOf(t)||'—'}</b><small className={amountOf(t)>=0?'positive':'negative'}>{money(amountOf(t),t.currency)}</small></td><td><b>{t.counterparty||'Not specified'}</b><small>{t.description||t.reference||'—'}</small></td><td>{financialLane(t)==='treasury'?'Own-account transfers':financialLane(t)==='equity'?'Equity / investments':'Loans / financing'}</td><td>{t.category||'Unassigned'}</td></tr>)}</tbody></table>{!explorerLoading&&(explorerData.treasury?.total||0)===0&&<div className="core-empty">No treasury or financing transactions detected from the available indicators.</div>}</div>{explorerLoading&&<div className="core-empty">Loading SQL transaction page…</div>}<div className="core-pagination"><span>Page {explorerPage} · {explorerData.treasury?.total||0} transactions</span>{explorerPage>1&&<button className="core-rule-action" onClick={()=>loadExplorer('treasury',explorerPage-1,query)}>PREVIOUS</button>}{explorerPage*100<(explorerData.treasury?.total||0)&&<button className="core-rule-action" onClick={()=>loadExplorer('treasury',explorerPage+1,query)}>NEXT 100</button>}</div><p className="core-footnote">Rows are fetched from PostgreSQL in pages of 100. Data is neither deleted nor re-posted. Text-based classification requires review.</p></section>}
   {tab==='controls'&&<section className="core-grid"><article className="core-panel"><div className="core-panel-head"><div><small>CONTROL CHECKS / SQL</small><h2>Completeness checks</h2></div></div>{[['Total transactions',explorerData.controls?.aggregates?.total],['Missing date',explorerData.controls?.aggregates?.missing_date],['Missing counterparty',explorerData.controls?.aggregates?.missing_counterparty],['Accounting basis not specified',explorerData.controls?.aggregates?.missing_basis],['Counterparty role not specified',explorerData.controls?.aggregates?.missing_role],['Zero / invalid amount',explorerData.controls?.aggregates?.zero_amount],['Unassigned or flagged for review',explorerData.controls?.aggregates?.unclassified],['Potential duplicate groups',explorerData.controls?.aggregates?.duplicate_groups],['Records in duplicate groups',explorerData.controls?.aggregates?.duplicate_records]].map(([k,v])=><div className="core-lane" key={k}><span>{k}</span><b>{v??'—'}</b></div>)}<p className="core-footnote">Quality checks and duplicate totals are calculated in PostgreSQL. Full transaction records are not downloaded for this summary.</p></article><article className="core-panel"><div className="core-panel-head"><div><small>DUPLICATE REVIEW</small><h2>Potential duplicates</h2><span className="core-tag">{explorerData.controls?.aggregates?.duplicate_groups||0} GROUPS</span></div></div>{!detailLoaded?<><div className="core-empty">Duplicate totals are calculated in SQL. Detailed matching records are loaded only when requested.</div><button className="core-rule-action" disabled={detailLoading} onClick={()=>loadDetails()}>{detailLoading?'LOADING…':'LOAD DUPLICATE DETAILS'}</button></>:duplicateGroups.length===0?<div className="core-empty">No potential duplicate groups found. This does not replace reconciliation with the source document.</div>:duplicateGroups.slice(0,duplicateLimit).map((group,index)=><div className="core-lane" key={group.key}><span><b>Group {index+1} · {group.count} records</b><small>{group.entries.map(entry=>{const t=entry.transaction;return [dateOf(t),t.counterparty||'missing counterparty',money(amountOf(t),t.currency),t.reference||t.description||''].filter(Boolean).join(' / ')}).join(' · ')}</small></span><b>REVIEW</b></div>)}<p className="core-footnote">Nothing is deleted automatically. A match is treated as a potential duplicate and must be checked against source documents.</p>{detailLoaded&&duplicateGroups.length>duplicateLimit&&<button className="core-rule-action" onClick={()=>setDuplicateLimit(value=>value+100)}>SHOW 100 MORE GROUPS</button>}</article><article className="core-panel"><div className="core-panel-head"><div><small>ACCOUNTING POLICY</small><h2>Current accounting scope</h2></div></div><ul className="core-policy"><li>Bank transactions produce a preliminary cash-basis P&amp;L and direct Cash Flow.</li><li>Unclassified descriptions are included in provisional account 9900 rather than omitted from reports.</li><li>Transfers between own accounts are neither income nor expenses.</li><li>Loan principal and equity transactions are separated from operating results.</li><li>The balance sheet separates assets from equity and liabilities; unknown balances are not fabricated.</li></ul><div className="core-danger-zone"><small>DESTRUCTIVE ACTION</small><h3>Clear imported Neon data</h3><p>This removes transactions, import history, normalized counterparties, categories and rules for this workspace. The workspace account will remain.</p><button className="core-rule-action danger" disabled={saving||(!tx.length&&!payload.imports.length)} onClick={clearWorkspaceData}>{saving?'CLEARING…':'CLEAR ALL IMPORTED DATA'}</button></div></article></section>}
  </>}
  <footer className="core-footer"><span>NIFINANCE · MANAGEMENT ACCOUNTING PREPARATION</span><span>{(detailLoaded?tx.length:Number(summary?.totalTransactions||0)).toLocaleString('en-US')} RECORDS{detailLoaded?' · '+payload.rules.length+' RULES · '+payload.imports.length+' IMPORTS':' · SUMMARY ONLY'}</span></footer>
 </main></>;
}
