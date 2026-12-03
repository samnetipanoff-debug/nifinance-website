import React,{useEffect,useMemo,useState} from 'react';
import AppNavigation from './AppNavigation.jsx';
import { accountingBasisOf, applyCounterpartyRule, createCounterpartyRule, financialLane, potentialDuplicateGroups, transactionReadiness } from './finance-classification.js';
import { buildPeriodReports } from './financial-reports.js';
import './universe-core.css';

const CATEGORIES=['Revenue','Customer refunds','Suppliers & materials','Contractors & services','Payroll','Payroll taxes','Other taxes','Bank fees','Loans received','Loans issued','Loan repayments','Owner contributions','Owner withdrawals','Internal transfers','Investments','Rent & utilities','Travel & logistics','Other income','Other expenses','Unclassified'];
const ROLES=[['customer','Клиент'],['supplier','Поставщик'],['contractor','Подрядчик'],['tax_authority','Налоговый орган'],['bank','Банк'],['employee','Сотрудник'],['own_account','Собственный счёт'],['borrower','Заёмщик'],['unknown','Не определено']];
const money=(n,c='')=>new Intl.NumberFormat('ru-RU',{maximumFractionDigits:2}).format(Number(n)||0)+(c?' '+c:'');
const moneyByCurrency=(rows,direction)=>{const totals=new Map();rows.forEach(t=>{const amount=amountOf(t);if((direction==='income'&&amount<=0)||(direction==='expense'&&amount>=0))return;const currency=String(t.currency||'UNSPECIFIED').toUpperCase();totals.set(currency,(totals.get(currency)||0)+Math.abs(amount))});return [...totals.entries()].sort((a,b)=>a[0].localeCompare(b[0])).map(([currency,total])=>money(total,currency)).join(' · ')||'0';};
const amountOf=t=>Number(t.amount)||0;
const dateOf=t=>String(t.date||'').slice(0,10);
const norm=s=>String(s||'').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/ё/g,'е');
const getCredentials=()=>{try{return JSON.parse(localStorage.getItem('nifinance-data-center-credentials-v1')||'null')}catch{return null}};
async function apiLoad(credentials){
 const response=await fetch('/api/data-center',{method:'POST',headers:{'Content-Type':'application/json','X-Workspace-Id':credentials.workspaceId,'X-Workspace-Token':credentials.token},body:JSON.stringify({action:'load'})});
 const raw=await response.text();let result={};try{result=raw?JSON.parse(raw):{}}catch{throw new Error('Сервер вернул некорректный ответ: '+raw.slice(0,160))}
 if(!response.ok)throw new Error(result.error||'Не удалось загрузить рабочие данные');
 const payload=result.payload||{transactions:[],rules:[],imports:[]}; payload.transactions=(Array.isArray(payload.transactions)?payload.transactions:[]).map(t=>({...t,currency:t.currency&&t.currency!=='—'&&t.currency!=='-'?String(t.currency).toUpperCase():''})); return payload;
}
async function apiSave(payload,credentials){
 const tx=payload.transactions||[];let chunk=[],bytes=0,chunks=[];
 for(const item of tx){const size=new TextEncoder().encode(JSON.stringify(item)).length;if(chunk.length&&(chunk.length>=500||bytes+size>600*1024)){chunks.push(chunk);chunk=[];bytes=0}chunk.push(item);bytes+=size}
 if(chunk.length||!chunks.length)chunks.push(chunk);
 for(let i=0;i<chunks.length;i++){
  const last=i===chunks.length-1;
  const response=await fetch('/api/data-center',{method:'POST',headers:{'Content-Type':'application/json','X-Workspace-Id':credentials.workspaceId,'X-Workspace-Token':credentials.token},body:JSON.stringify({action:'save-batch',finalBatch:last,totalTransactions:tx.length,payload:{transactions:chunks[i],rules:last?(payload.rules||[]):[],imports:last?(payload.imports||[]):[]}})});
  const raw=await response.text();let result={};try{result=raw?JSON.parse(raw):{}}catch{throw new Error('Ошибка сохранения: '+raw.slice(0,160))}
  if(!response.ok)throw new Error(result.error||'Не удалось сохранить пакет данных');
 }
}
function classifyLane(t){return financialLane(t);}
function Stat({label,value,sub}){return <div className="core-stat"><span>{label}</span><strong>{value}</strong><small>{sub}</small></div>}
export default function UniverseCore(){
 const [payload,setPayload]=useState({transactions:[],rules:[],imports:[]});
 const [credentials,setCredentials]=useState(null),[loading,setLoading]=useState(true),[saving,setSaving]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
 const [tab,setTab]=useState('overview'),[query,setQuery]=useState(''),[filter,setFilter]=useState('all'),[drafts,setDrafts]=useState({}),[queueLimit,setQueueLimit]=useState(150),[counterpartyLimit,setCounterpartyLimit]=useState(200),[treasuryLimit,setTreasuryLimit]=useState(200),[duplicateLimit,setDuplicateLimit]=useState(100);
 const [reportFrom,setReportFrom]=useState(''),[reportTo,setReportTo]=useState('');
 useEffect(()=>{let live=true;const c=getCredentials();setCredentials(c);if(!c?.workspaceId||!c?.token){setError('Рабочее пространство Data Center ещё не подключено. Сначала откройте Data Center и дождитесь статуса NEON SYNC / SAVED.');setLoading(false);return}
 apiLoad(c).then(data=>{if(live){setPayload({...data,transactions:Array.isArray(data.transactions)?data.transactions:[],rules:Array.isArray(data.rules)?data.rules:[],imports:Array.isArray(data.imports)?data.imports:[]});setError('')}}).catch(e=>live&&setError(e.message)).finally(()=>live&&setLoading(false));return()=>{live=false}},[]);
 const tx=payload.transactions;
 const currencies=[...new Set(tx.map(t=>t.currency).filter(Boolean))];
 const primaryCurrency=currencies.length===1?currencies[0]:'';
 const stats=useMemo(()=>{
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
 const categoryRows=useMemo(()=>{const map=new Map();tx.filter(t=>!['treasury','financing','equity'].includes(financialLane(t))).forEach(t=>{const k=t.category||'Без статьи';const currency=t.currency||'';const key=currency+'::'+k;const v=map.get(key)||{name:k,count:0,income:0,expense:0,currency};v.count++;if(amountOf(t)>0)v.income+=amountOf(t);else v.expense+=Math.abs(amountOf(t));map.set(key,v)});return [...map.values()].sort((a,b)=>a.currency.localeCompare(b.currency)||b.count-a.count)},[tx]);
 const treasuryRows=useMemo(()=>tx.map((t,i)=>({...t,__index:i,lane:financialLane(t)})).filter(t=>['treasury','financing','equity'].includes(t.lane)),[tx]);
 const duplicateGroups=useMemo(()=>potentialDuplicateGroups(tx),[tx]);
 const reportData=useMemo(()=>buildPeriodReports(tx,{from:reportFrom,to:reportTo}),[tx,reportFrom,reportTo]);
 const counterparties=useMemo(()=>{const map=new Map();tx.forEach(t=>{const k=String(t.counterparty||'Не указан').trim();const normalized=norm(k);const currency=String(t.currency||'UNSPECIFIED').toUpperCase();const key=normalized+'|'+currency;const v=map.get(key)||{name:k,currency,count:0,income:0,expense:0,roles:new Set(),variants:new Set()};v.variants.add(k);v.count++;if(amountOf(t)>0)v.income+=amountOf(t);else v.expense+=Math.abs(amountOf(t));if(t.role)v.roles.add(t.role);map.set(key,v)});return [...map.values()].sort((a,b)=>b.count-a.count)},[tx]);
 const queue=useMemo(()=>tx.map((t,i)=>({...t,__index:i})).filter(t=>!transactionReadiness(t).ready).filter(t=>{const q=norm(query);return !q||norm([t.counterparty,t.description,t.category,t.reference].join(' ')).includes(q)}),[tx,query]);
 const visibleQueue=queue.slice(0,queueLimit);
 const filteredTx=useMemo(()=>tx.map((t,i)=>({...t,__index:i})).filter(t=>filter==='all'||(filter==='incoming'&&amountOf(t)>0)||(filter==='outgoing'&&amountOf(t)<0)||(filter==='uncategorized'&&!t.category)).filter(t=>{const q=norm(query);return !q||norm([t.counterparty,t.description,t.category,t.reference].join(' ')).includes(q)}).slice(0,200),[tx,filter,query]);
 const updateDraft=(index,field,value)=>setDrafts(s=>({...s,[index]:{...(s[index]||{}),[field]:value}}));
 const saveChanges=async(indices)=>{
  if(!credentials)return;setSaving(true);setError('');setNotice('');
  try{const next={...payload,transactions:payload.transactions.map((t,i)=>{if(!indices.includes(i)||!drafts[i])return t;return {...t,...drafts[i],status:'classified',confidence:'Confirmed'}})};
   const changed=next.transactions.filter((t,i)=>indices.includes(i));await apiSave({...next,transactions:changed},credentials);setPayload(next);setDrafts(s=>{const n={...s};indices.forEach(i=>delete n[i]);return n});setNotice('Изменения сохранены в Neon.');}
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
   if(!applied.changedIndices.length)throw new Error('Не найдены операции этого контрагента.');
   const changed=applied.changedIndices.map(i=>applied.transactions[i]);
   await apiSave({...payload,transactions:changed,rules:nextRules},credentials);
   setPayload({...payload,transactions:applied.transactions,rules:nextRules});
   setDrafts(current=>{const next={...current};applied.changedIndices.forEach(i=>delete next[i]);return next});
   setNotice('Правило сохранено. Обновлено операций: '+applied.changedIndices.length+'.');
  }catch(e){setError(e.message)}finally{setSaving(false)}
 };
 const removeRule=async(key)=>{
  setSaving(true);setError('');setNotice('');
  try{
   const nextRules=payload.rules.filter(rule=>rule.key!==key);
   await apiSave({...payload,transactions:[],rules:nextRules},credentials);
   setPayload({...payload,rules:nextRules});
   setNotice('Правило удалено. Уже классифицированные операции не изменены.');
  }catch(e){setError(e.message)}finally{setSaving(false)}
 };
 const navPrimary=[['overview','Обзор'],['classification','Проверка'],['reports','Отчётность']]; const navSecondary=[['counterparties','Контрагенты'],['categories','Статьи'],['treasury','Казначейство'],['rules','Правила'],['controls','Контроль данных']];
 return <><AppNavigation/><main className="core-app">
  <header className="core-header"><div><div className="core-eyebrow">NIFINANCE / ACCOUNTING CORE</div><h1>Управленческий контур</h1><p>Подготовка данных к финансовой отчётности · без двойной записи</p></div><div className="core-connection"><i className={loading?'pending':error?'offline':'online'}/><span>{loading?'ЗАГРУЗКА':error?'НЕТ СВЯЗИ':'NEON WORKSPACE'}</span><button onClick={()=>window.location.href='/data-center'}>DATA CENTER ↗</button></div></header>
  {error&&<div className="core-alert">{error} <a href="/data-center">Открыть Data Center</a></div>}
  {notice&&<div className="core-notice">{notice}</div>}
  <section className="core-stats"><Stat label="ОПЕРАЦИИ" value={loading?'—':tx.length.toLocaleString('ru-RU')} sub="загружено в рабочее пространство"/><Stat label="ПОСТУПЛЕНИЯ" value={loading?'—':moneyByCurrency(tx,'income')} sub="по каждой валюте отдельно · банковские движения"/><Stat label="ВЫПЛАТЫ" value={loading?'—':moneyByCurrency(tx,'expense')} sub="по каждой валюте отдельно · банковские движения"/><Stat label="ТРЕБУЮТ ПРОВЕРКИ" value={loading?'—':stats.notReady.toLocaleString('ru-RU')} sub="не прошли все проверки готовности"/></section>
  <div className="core-period"><span>ПЕРИОД ДАННЫХ</span><b>{stats.from} — {stats.to}</b><span>КОНТРАГЕНТЫ <b>{stats.counterparties.toLocaleString('ru-RU')}</b></span><span>СТАТЕЙ <b>{stats.cats}</b></span><span>ВАЛЮТЫ <b>{currencies.join(', ')||'не определены'}</b></span></div>
  <nav className="core-tabs"><div className="core-nav-group"><span>РАБОТА</span>{navPrimary.map(([id,label])=><button key={id} className={tab===id?'active':''} onClick={()=>{setTab(id);setQuery('')}}>{label}{id==='classification'&&stats.notReady>0?<b>{stats.notReady}</b>:null}</button>)}</div><div className="core-nav-group secondary"><span>ДАННЫЕ И КОНТРОЛЬ</span>{navSecondary.map(([id,label])=><button key={id} className={tab===id?'active':''} onClick={()=>{setTab(id);setQuery('')}}>{label}</button>)}</div><button className="core-save" disabled={saving||!Object.keys(drafts).length} onClick={saveAllDrafts}>{saving?'СОХРАНЕНИЕ…':'Сохранить изменения'}</button></nav>
  {loading?<div className="core-empty">Загружаем данные из Neon…</div>:!error&&<>
   {tab==='overview'&&<section className="core-grid">
    <article className="core-panel core-wide"><div className="core-panel-head"><div><small>WORKFLOW / 01</small><h2>От исходной операции к управленческому учёту</h2></div><span className="core-tag">LIVE DATA</span></div><div className="core-flow">{[['01','Исходные данные','Data Center · импорт и оригинал',tx.length>0],['02','Нормализация','даты · суммы · валюты · контрагенты',tx.length>0],['03','Классификация','статьи · роли · назначение',stats.notReady===0],['04','Контроль','дубли · пропуски · исключения',stats.notReady===0&&duplicateGroups.length===0],['05','Отчётный слой','Cash Flow · предварительный P&L',false]].map(([n,t,d,ok])=><div className="core-flow-step" key={n}><i className={ok?'done':''}>{ok?'✓':n}</i><b>{t}</b><small>{d}</small></div>)}</div><p className="core-footnote">Отчётный слой не активируется автоматически: сначала требуется разобрать неоднозначные движения и подтвердить классификацию.</p></article>
    <article className="core-panel"><div className="core-panel-head"><div><small>CLASSIFICATION MAP</small><h2>Направления операций</h2></div></div>{Object.entries(stats.lanes).map(([k,v])=><div className="core-lane" key={k}><span>{({revenue:'Выручка / поступления',expenses:'Расходы / выплаты',tax:'Налоги',people:'Персонал',treasury:'Казначейство / переводы',financing:'Займы / финансирование',equity:'Капитал / инвестиции',refund:'Возвраты',operations:'Эксплуатация',review:'Не определено'})[k]}</span><b>{v}</b></div>)}</article>
    <article className="core-panel"><div className="core-panel-head"><div><small>DATA QUALITY</small><h2>Качество данных</h2></div></div><div className="core-quality"><strong>{stats.readyPercent}%</strong><span>операций прошли базовые проверки готовности к отчётности</span></div><div className="core-bar"><i style={{width:stats.readyPercent+'%'}}/></div><p className="core-footnote">Показатель предварительный. Наличие статьи не означает подтверждение экономической сущности операции.</p></article>
   </section>}
   {tab==='classification'&&<section className="core-panel"><div className="core-panel-head"><div><small>REVIEW QUEUE</small><h2>Очередь классификации</h2><p>Назначайте статью только после проверки назначения платежа и контрагента.</p></div><span className="core-tag">{queue.length} В СПИСКЕ</span></div><input className="core-search" value={query} onChange={e=>{setQuery(e.target.value);setQueueLimit(150)}} placeholder="Поиск по контрагенту, назначению или референсу…"/><div className="core-table-wrap"><table className="core-table"><thead><tr><th>Дата / сумма</th><th>Контрагент и назначение</th><th>Статья</th><th>Роль контрагента</th><th>Основа учёта</th><th>Проблемы</th></tr></thead><tbody>{visibleQueue.map(t=><tr key={t.id||t.fingerprint||t.__index}><td><b>{dateOf(t)||'—'}</b><small className={amountOf(t)>=0?'positive':'negative'}>{money(amountOf(t),t.currency)}</small></td><td><b>{t.counterparty||'Не указан'}</b><small>{t.description||t.reference||'Назначение не заполнено'}</small></td><td><select value={(drafts[t.__index]?.category??t.category)||''} onChange={e=>updateDraft(t.__index,'category',e.target.value)}><option value="">Выбрать статью…</option>{CATEGORIES.map(c=><option key={c}>{c}</option>)}</select></td><td><select value={drafts[t.__index]?.role??t.role??'unknown'} onChange={e=>updateDraft(t.__index,'role',e.target.value)}>{ROLES.map(([value,label])=><option key={value} value={value}>{label}</option>)}</select></td><td><select value={drafts[t.__index]?.accountingBasis??accountingBasisOf(t)} onChange={e=>updateDraft(t.__index,'accountingBasis',e.target.value)}><option value="cash">Кассовый метод</option><option value="accrual">Метод начисления</option><option value="unknown">Не определено</option></select></td><td><span className="core-status">{transactionReadiness(t).issues.map(issue=>({category:'статья',basis:'основа',date:'дата',counterparty:'контрагент',role:'роль',amount:'сумма',status:'статус'}[issue])).join(' · ')||t.status||'готово'}</span><button className="core-rule-action" disabled={saving||!(drafts[t.__index]?.category??t.category)||!t.counterparty||!amountOf(t)||(drafts[t.__index]?.role??t.role??'unknown')==='unknown'} onClick={()=>applyRule(t.__index)}>ПРАВИЛО ДЛЯ КОНТРАГЕНТА</button></td></tr>)}</tbody></table>{queue.length===0&&<div className="core-empty">Очередь проверки пуста. Проверьте вкладку «Контроль данных».</div>}</div>{queue.length>queueLimit&&<button className="core-rule-action" onClick={()=>setQueueLimit(value=>Math.min(queue.length,value+150))}>ПОКАЗАТЬ ЕЩЁ 150 · {queue.length-queueLimit} ОСТАЛОСЬ</button>}<p className="core-footnote">Показано {Math.min(queueLimit,queue.length)} из {queue.length} операций, требующих проверки. Сохранение отправляет только изменённые записи.</p></section>}
   {tab==='counterparties'&&<section className="core-panel"><div className="core-panel-head"><div><small>MASTER DATA</small><h2>Контрагенты</h2><p>Свод по уникальным наименованиям из банковских операций.</p></div></div><input className="core-search" value={query} onChange={e=>{setQuery(e.target.value);setCounterpartyLimit(200)}} placeholder="Найти контрагента…"/><div className="core-table-wrap"><table className="core-table"><thead><tr><th>Контрагент / варианты названия</th><th>Операции</th><th>Поступления</th><th>Выплаты</th></tr></thead><tbody>{counterparties.filter(c=>norm(c.name).includes(norm(query))).slice(0,counterpartyLimit).map(c=><tr key={c.name+'|'+c.currency}><td><b>{c.name}</b><small>{[...c.variants].join(' · ')} · {[...c.roles].join(', ')||'роль не определена'}</small></td><td>{c.count}</td><td className="positive">{money(c.income,c.currency)}</td><td className="negative">{money(c.expense,c.currency)}</td></tr>)}</tbody></table></div>{counterparties.filter(c=>norm(c.name).includes(norm(query))).length>counterpartyLimit&&<button className="core-rule-action" onClick={()=>setCounterpartyLimit(value=>value+200)}>ПОКАЗАТЬ ЕЩЁ 200 КОНТРАГЕНТОВ</button>}<p className="core-footnote">Показано {Math.min(counterpartyLimit,counterparties.filter(c=>norm(c.name).includes(norm(query))).length)} из {counterparties.filter(c=>norm(c.name).includes(norm(query))).length} записей. Суммы разделены по валютам.</p></section>}
   {tab==='categories'&&<section className="core-panel"><div className="core-panel-head"><div><small>MANAGEMENT DIMENSIONS</small><h2>Статьи доходов и расходов</h2><p>Суммы сгруппированы по текущей статье операции. Без проводок и метода начисления.</p></div></div><div className="core-table-wrap"><table className="core-table"><thead><tr><th>Статья</th><th>Операции</th><th>Поступления</th><th>Выплаты</th></tr></thead><tbody>{categoryRows.map(c=><tr key={c.currency+'|'+c.name}><td><b>{c.name}</b></td><td>{c.count}</td><td className="positive">{money(c.income,c.currency||primaryCurrency)}</td><td className="negative">{money(c.expense,c.currency||primaryCurrency)}</td></tr>)}</tbody></table></div></section>}
   {tab==='reports'&&<section className="reports-page">
    <div className="reports-hero">
      <div><small>UNIVERSE / REPORTING LAYER</small><h2>Финансовая картина</h2><p>Деньги и начисления разделены. Валюты не смешиваются. Здесь только то, что подтверждено текущими исходными данными.</p></div>
      <div className="reports-status"><i/> PRELIMINARY · NO DOUBLE ENTRY</div>
    </div>
    <div className="reports-kpis">
      <article><small>CASH RECORDS</small><strong>{reportBasisCounts.cash.toLocaleString('ru-RU')}</strong><span>кассовая основа</span></article>
      <article><small>ACCRUAL RECORDS</small><strong>{reportBasisCounts.accrual.toLocaleString('ru-RU')}</strong><span>метод начисления</span></article>
      <article><small>READY FOR P&amp;L</small><strong>{reportBasisCounts.accrualReady.toLocaleString('ru-RU')}</strong><span>прошли проверки</span></article>
      <article className={stats.notReady?'attention':''}><small>DATA QUALITY</small><strong>{stats.readyPercent}%</strong><span>{stats.notReady} операций требуют проверки</span></article>
    </div>
    <section className="report-section report-cash">
      <div className="report-section-head"><div><small>01 / CASH FLOW</small><h3>Движение денег</h3><p>Фактические банковские движения по месяцам и валютам.</p></div><b>{reportBasisCounts.cash} RECORDS</b></div>
      {cashFlowRows.length===0?<div className="report-empty"><strong>Нет подтверждённых cash-basis записей</strong><span>Неопределённые источники не включаются в отчёт автоматически.</span></div>:
      <div className="cash-grid">{cashFlowRows.map(row=><article className="cash-card" key={row.currency+'|'+row.month}>
        <header><b>{row.month}</b><span>{row.currency}</span></header>
        <div className="cash-main"><small>NET MOVEMENT</small><strong className={row.net>=0?'positive':'negative'}>{money(row.net,row.currency)}</strong></div>
        <div className="cash-lines"><div><span>Поступления</span><b className="positive">{money(row.inflows,row.currency)}</b></div><div><span>Выплаты</span><b className="negative">{money(row.outflows,row.currency)}</b></div></div>
        <div className="cash-breakdown"><span>Операции <b>{money(row.operating,row.currency)}</b></span><span>Финансирование <b>{money(row.financing,row.currency)}</b></span><span>Капитал / инвестиции <b>{money(row.investing,row.currency)}</b></span><span>Внутренние переводы <b>{money(row.transfers,row.currency)}</b></span></div>
        <footer>{row.count} операций · {row.currency}</footer>
      </article>)}</div>}
      <p className="report-note">Движение денег не равно прибыли. Внутренние переводы выделены отдельно. Остатки денежных средств пока не рассчитываются без начальных остатков и сверки счетов.</p>
    </section>
    <section className="report-section report-pnl">
      <div className="report-section-head"><div><small>02 / MANAGEMENT P&amp;L</small><h3>Предварительный P&amp;L</h3><p>Только готовые записи на методе начисления. Казначейство, финансирование и капитал исключены.</p></div><b>{reportBasisCounts.accrualReady} READY</b></div>
      {reportBasisCounts.accrual===0?<div className="report-empty"><strong>P&amp;L пока не сформирован</strong><span>В текущем наборе нет операций с подтверждённой основой «метод начисления».</span></div>:
      reportBasisCounts.accrualReady===0?<div className="report-empty"><strong>Начисления есть, но они ещё не готовы</strong><span>Сначала подтвердите дату, статью, контрагента, роль и основу учёта.</span></div>:
      <><div className="pnl-summary">{[...new Set(pnlReportRows.map(r=>r.currency))].map(currency=>{const rows=pnlReportRows.filter(r=>r.currency===currency),income=rows.reduce((s,r)=>s+r.income,0),expenses=rows.reduce((s,r)=>s+r.expenses,0),net=rows.reduce((s,r)=>s+r.net,0);return <div key={currency}><small>{currency} · P&amp;L</small><strong className={net>=0?'positive':'negative'}>{money(net,currency)}</strong><span>Доходы {money(income,currency)} · Расходы {money(expenses,currency)}</span></div>})}</div>
      <div className="pnl-list">{pnlReportRows.map(row=><article key={row.currency+'|'+row.category}><div><span>{row.currency}</span><strong>{row.category}</strong><small>{row.count} операций</small></div><div><b className="positive">{money(row.income,row.currency)}</b><b className="negative">{money(row.expenses,row.currency)}</b><strong>{money(row.net,row.currency)}</strong></div></article>)}</div></>}
      <p className="report-note">Предварительная аналитическая сводка, а не финальная бухгалтерская отчётность: ещё нужны сверка источников, cut-off, начисления, амортизация, резервы, налоги и проверка экономической сущности.</p>
    </section>
    <section className="report-bottom">
      <article className="report-section"><div className="report-section-head"><div><small>03 / REPORTING GATE</small><h3>Готовность</h3></div></div>
        <div className="gate-list">{[['Кассовая основа',reportBasisCounts.cash],['Метод начисления',reportBasisCounts.accrual],['Неопределённая основа',reportBasisCounts.unknown],['Не готово к отчётности',stats.notReady],['Потенциальные дубли',duplicateGroups.length]].map(([label,value])=><div key={label}><span>{label}</span><b>{value.toLocaleString('ru-RU')}</b></div>)}</div>
      </article>
      <article className="report-section"><div className="report-section-head"><div><small>04 / CONTROL PRINCIPLES</small><h3>Что сейчас не считаем</h3></div></div>
        <div className="principles"><span>✕ Остатки по счетам без opening balance</span><span>✕ FX-конвертация между валютами</span><span>✕ Двойная запись</span><span>✕ Финальный бухгалтерский P&amp;L</span><span>✓ Cash и accrual разделены</span><span>✓ Внутренние переводы не считаются выручкой</span></div>
      </article>
    </section>
  </section>}   {tab==='rules'&&<section className="core-panel"><div className="core-panel-head"><div><small>REUSABLE CLASSIFICATION</small><h2>Правила классификации</h2><p>Правило применяется только к точному нормализованному имени контрагента. Удаление правила не меняет историю уже классифицированных операций.</p></div><span className="core-tag">{payload.rules.length} ПРАВИЛ</span></div>{payload.rules.length===0?<div className="core-empty">Пока нет сохранённых правил. В очереди классификации выберите статью и нажмите «Правило для контрагента».</div>:<div className="core-table-wrap"><table className="core-table"><thead><tr><th>Контрагент</th><th>Статья</th><th>Роль</th><th>Обновлено</th><th></th></tr></thead><tbody>{payload.rules.map(rule=><tr key={rule.key}><td><b>{rule.counterparty}</b></td><td>{rule.category}</td><td>{rule.role||'—'}</td><td>{rule.updatedAt?new Date(rule.updatedAt).toLocaleDateString('ru-RU'):'—'}</td><td><button className="core-rule-action danger" disabled={saving} onClick={()=>removeRule(rule.key)}>УДАЛИТЬ ПРАВИЛО</button></td></tr>)}</tbody></table></div>}</section>}
   {tab==='treasury'&&<section className="core-panel"><div className="core-panel-head"><div><small>TREASURY / FINANCING</small><h2>Казначейство и финансирование</h2><p>Переводы между собственными счетами, займы, вклады собственников и инвестиции выделены из операционных статей. Остатки по счетам пока не рассчитываются без подтверждённых начальных остатков и идентификаторов счетов.</p></div><span className="core-tag">{treasuryRows.length} ОПЕРАЦИЙ</span></div><div className="core-table-wrap"><table className="core-table"><thead><tr><th>Дата / сумма</th><th>Контрагент и назначение</th><th>Контур</th><th>Статья</th></tr></thead><tbody>{treasuryRows.slice(0,treasuryLimit).map(t=><tr key={t.id||t.fingerprint||t.__index}><td><b>{dateOf(t)||'—'}</b><small className={amountOf(t)>=0?'positive':'negative'}>{money(amountOf(t),t.currency)}</small></td><td><b>{t.counterparty||'Не указан'}</b><small>{t.description||t.reference||'—'}</small></td><td>{t.lane==='treasury'?'Собственные переводы':t.lane==='equity'?'Капитал / инвестиции':'Займы / финансирование'}</td><td>{t.category||'Без статьи'}</td></tr>)}</tbody></table>{treasuryRows.length===0&&<div className="core-empty">Казначейских и финансовых движений пока не обнаружено по имеющимся признакам.</div>}</div>{treasuryRows.length>treasuryLimit&&<button className="core-rule-action" onClick={()=>setTreasuryLimit(value=>value+200)}>ПОКАЗАТЬ ЕЩЁ 200</button>}<p className="core-footnote">Показано {Math.min(treasuryLimit,treasuryRows.length)} из {treasuryRows.length}. Данные не удаляются и не перепроводятся. Классификация по текстовым признакам требует проверки.</p></section>}
   {tab==='controls'&&<section className="core-grid"><article className="core-panel"><div className="core-panel-head"><div><small>CONTROL CHECKS</small><h2>Контроль полноты</h2></div></div>{[['Нет даты',stats.missingDate],['Нет контрагента',stats.missingCounterparty],['Не определена основа учёта',stats.missingBasis],['Не определена роль контрагента',stats.missingRole],['Нулевая / некорректная сумма',stats.zeroAmount],['Без статьи или review',stats.unclassified],['Всего не готово к отчётности',stats.notReady],['Группы потенциальных дублей',duplicateGroups.length],['Записей в группах дублей',duplicateGroups.reduce((sum,group)=>sum+group.count,0)]].map(([k,v])=><div className="core-lane" key={k}><span>{k}</span><b>{v}</b></div>)}</article><article className="core-panel"><div className="core-panel-head"><div><small>DUPLICATE REVIEW</small><h2>Потенциальные дубли</h2><span className="core-tag">{duplicateGroups.length} ГРУПП</span></div></div>{duplicateGroups.length===0?<div className="core-empty">Точных совпадений fingerprint не найдено. Это не заменяет сверку с оригиналом.</div>:duplicateGroups.slice(0,duplicateLimit).map((group,index)=><div className="core-lane" key={group.key}><span><b>Группа {index+1} · {group.count} записей</b><small>{group.entries.map(entry=>{const t=entry.transaction;return [dateOf(t),t.counterparty||'без контрагента',money(amountOf(t),t.currency),t.reference||t.description||''].filter(Boolean).join(' / ')}).join(' · ')}</small></span><b>ПРОВЕРИТЬ</b></div>)}<p className="core-footnote">Показано {Math.min(duplicateLimit,duplicateGroups.length)} из {duplicateGroups.length} групп. Ничего не удаляется автоматически. Совпадение считается кандидатом на дубль и требует проверки исходных документов.</p>{duplicateGroups.length>duplicateLimit&&<button className="core-rule-action" onClick={()=>setDuplicateLimit(value=>value+100)}>ПОКАЗАТЬ ЕЩЁ 100 ГРУПП</button>}</article><article className="core-panel"><div className="core-panel-head"><div><small>ACCOUNTING POLICY</small><h2>Границы текущего контура</h2></div></div><ul className="core-policy"><li>Движения денег отражаются по банковской выписке, по кассовому методу.</li><li>Переводы между собственными счетами не являются доходом или расходом.</li><li>Получение займа не является выручкой; тело займа не является расходом.</li><li>Возвраты и комиссии выделяются отдельно.</li><li>Неподтверждённые операции исключаются из предварительного P&amp;L.</li><li>Двойная запись, проводки и баланс пока не формируются.</li></ul></article></section>}
  </>}
  <footer className="core-footer"><span>NIFINANCE · MANAGEMENT ACCOUNTING PREPARATION</span><span>{tx.length.toLocaleString('ru-RU')} RECORDS · {payload.rules.length} RULES · {payload.imports.length} IMPORTS</span></footer>
 </main></>;
}
