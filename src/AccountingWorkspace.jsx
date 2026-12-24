import React,{useCallback,useEffect,useMemo,useState} from 'react';
import './accounting-workspace.css';

const STANDARD_LABELS={IFRS:'IFRS',US_GAAP:'US GAAP',RASBU:'РСБУ',MANAGEMENT:'Management'};
const money=value=>new Intl.NumberFormat('en-US',{minimumFractionDigits:2,maximumFractionDigits:2}).format(Number(value)||0);
const isoToday=()=>new Date().toISOString().slice(0,10);
const initialPeriod=()=>({from:isoToday().slice(0,4)+'-01-01',to:isoToday().slice(0,4)+'-12-31'});

export default function AccountingWorkspace({credentials}){
 const [entities,setEntities]=useState([]),[books,setBooks]=useState([]),[periods,setPeriods]=useState([]);
 const [charts,setCharts]=useState([]),[templates,setTemplates]=useState([]);
 const [workbooks,setWorkbooks]=useState([]),[sourceOrganizations,setSourceOrganizations]=useState([]),[sourceAliases,setSourceAliases]=useState([]);
 const [selectedWorkbook,setSelectedWorkbook]=useState(''),[selectedSourceOrganization,setSelectedSourceOrganization]=useState(''),[selectedAliasId,setSelectedAliasId]=useState('');
 const [reconciliation,setReconciliation]=useState(null);
 const [selectedEntity,setSelectedEntity]=useState(''),[selectedBook,setSelectedBook]=useState('');
 const [selectedChart,setSelectedChart]=useState(''),[selectedTemplate,setSelectedTemplate]=useState('');
 const [dateRange,setDateRange]=useState(initialPeriod),[report,setReport]=useState(null),[trialBalance,setTrialBalance]=useState(null);
 const [entityForm,setEntityForm]=useState({entityKey:'',legalName:'',functionalCurrency:'RUB',countryCode:''});
 const [bookForm,setBookForm]=useState({standardCode:'IFRS',bookCode:'IFRS_MAIN',bookName:'IFRS statutory book',presentationCurrency:'RUB',effectiveDate:isoToday()});
 const [periodForm,setPeriodForm]=useState({periodCode:new Date().getFullYear().toString(),periodType:'year',...initialPeriod()});
 const [loading,setLoading]=useState(true),[busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');

 const request=useCallback(async(body)=>{
  if(!credentials?.workspaceId||!credentials?.token)throw new Error('Workspace credentials are missing. Open Data Center and connect the workspace.');
  const response=await fetch('/api/accounting',{method:'POST',headers:{'Content-Type':'application/json','X-Workspace-Id':credentials.workspaceId,'X-Workspace-Token':credentials.token},body:JSON.stringify(body)});
  const raw=await response.text();let result={};try{result=raw?JSON.parse(raw):{}}catch{throw new Error('Accounting API returned an invalid response: '+raw.slice(0,160))}
  if(!response.ok)throw new Error(result.error||'Accounting request failed');
  return result;
 },[credentials]);

 const refresh=useCallback(async()=>{
  const [workspace,setup,workbookData,organizationData,aliasData]=await Promise.all([
   request({action:'list-books'}),request({action:'list-chart-templates'}),request({action:'list-management-workbooks'}),
   request({action:'list-source-organizations'}),request({action:'list-source-aliases'})
  ]);
  setEntities(workspace.entities||[]);setBooks(workspace.books||[]);setPeriods(workspace.periods||[]);
  setCharts(setup.charts||[]);setTemplates(setup.statements||[]);
  setWorkbooks(workbookData.workbooks||[]);setSourceOrganizations(organizationData.organizations||[]);setSourceAliases(aliasData.aliases||[]);
  setSelectedWorkbook(current=>current||workbookData.workbooks?.[0]?.workbook_key||'');
  setSelectedSourceOrganization(current=>current||organizationData.organizations?.[0]?.normalized_value||'');
  setSelectedEntity(current=>current||workspace.entities?.[0]?.id||'');
  setSelectedBook(current=>current||workspace.books?.[0]?.id||'');
 },[request]);

 useEffect(()=>{let live=true;setLoading(true);setError('');refresh().catch(e=>live&&setError(e.message)).finally(()=>live&&setLoading(false));return()=>{live=false}},[refresh]);

 const activeBook=books.find(b=>b.id===selectedBook);
 const selectedWorkbookRecord=workbooks.find(w=>w.workbook_key===selectedWorkbook);
 const selectedOrganization=sourceOrganizations.find(o=>o.normalized_value===selectedSourceOrganization);
 const selectedAlias=sourceAliases.find(a=>a.id===selectedAliasId)||sourceAliases.find(a=>a.entity_id===selectedEntity&&a.source_system==='data_center'&&a.normalized_value===selectedSourceOrganization);
 const workbookLink=selectedWorkbookRecord?.link_id?selectedWorkbookRecord:null;
 const applicableCharts=useMemo(()=>charts.filter(c=>c.standard_code===activeBook?.standard_code),[charts,activeBook]);
 const applicableTemplates=useMemo(()=>templates.filter(t=>t.standard_code===activeBook?.standard_code&&t.status==='active'),[templates,activeBook]);
 useEffect(()=>{setSelectedChart(applicableCharts[0]?.id||'')},[activeBook?.standard_code,charts]);
 useEffect(()=>{setSelectedTemplate(applicableTemplates.find(t=>t.statement_code==='income_statement')?.id||applicableTemplates[0]?.id||'')},[activeBook?.standard_code,templates]);
 useEffect(()=>{const alias=sourceAliases.find(a=>a.entity_id===selectedEntity&&a.source_system==='data_center'&&a.normalized_value===selectedSourceOrganization);setSelectedAliasId(alias?.id||'')},[selectedEntity,selectedSourceOrganization,sourceAliases]);
 useEffect(()=>{if(selectedWorkbookRecord?.entity_id){setSelectedEntity(selectedWorkbookRecord.entity_id);setSelectedAliasId(selectedWorkbookRecord.source_alias_id||'');const linkedAlias=sourceAliases.find(a=>a.id===selectedWorkbookRecord.source_alias_id);if(linkedAlias)setSelectedSourceOrganization(linkedAlias.normalized_value)}},[selectedWorkbookRecord?.entity_id,selectedWorkbookRecord?.source_alias_id,sourceAliases]);

 const run=async(fn,success)=>{
  setBusy(true);setError('');setNotice('');
  try{await fn();setNotice(success);await refresh();}
  catch(e){setError(e.message)}
  finally{setBusy(false)}
 };

 const createEntity=()=>run(async()=>{
  const result=await request({action:'create-entity',...entityForm});
  setSelectedEntity(result.entity.id);
  setEntityForm({entityKey:'',legalName:'',functionalCurrency:'RUB',countryCode:''});
 },'Legal entity created.');
 const createBook=()=>run(async()=>{
  if(!selectedEntity)throw new Error('Create or select a legal entity first.');
  const result=await request({action:'create-book',entityId:selectedEntity,...bookForm});
  setSelectedBook(result.book.id);
 },'Accounting book created.');
 const createPeriod=()=>run(async()=>{
  if(!selectedBook)throw new Error('Create or select an accounting book first.');
  await request({action:'create-period',bookId:selectedBook,periodCode:periodForm.periodCode,periodType:periodForm.periodType,dateFrom:periodForm.from,dateTo:periodForm.to});
 },'Accounting period created.');
 const applyChart=()=>run(async()=>{
  if(!selectedBook||!selectedChart)throw new Error('Select an accounting book and chart template.');
  const result=await request({action:'apply-chart-template',bookId:selectedBook,chartTemplateId:selectedChart,effectiveDate:activeBook.standard_effective_from||dateRange.from});
  setNotice('Chart applied: '+result.accountCount+' accounts, '+result.approvedMappingCount+' approved statement mappings.');
 },'Chart template applied.');

 const createSourceAlias=()=>run(async()=>{
  if(!selectedEntity||!selectedOrganization)throw new Error('Select a legal entity and source organization.');
  const result=await request({action:'create-source-alias',entityId:selectedEntity,sourceSystem:'data_center',sourceValue:selectedOrganization.source_value,actor:'workspace-user',metadata:{workbookKey:selectedWorkbook}});
  setSelectedAliasId(result.alias.id);
 },'Source organization alias created as draft.');
 const approveSourceAlias=()=>run(async()=>{
  if(!selectedAlias?.id)throw new Error('Create or select a source alias first.');
  await request({action:'approve-source-alias',aliasId:selectedAlias.id,actor:'workspace-user'});
 },'Source organization alias approved.');
 const createWorkbookLink=()=>run(async()=>{
  if(!selectedWorkbook||!selectedEntity||!selectedAlias?.id||selectedAlias.status!=='approved')throw new Error('Approve the exact source organization alias before linking the workbook.');
  await request({action:'create-management-workbook-link',workbookKey:selectedWorkbook,entityId:selectedEntity,sourceAliasId:selectedAlias.id,actor:'workspace-user',sourceNote:'Explicitly reviewed workbook-to-entity source link.'});
 },'Workbook link created as draft.');
 const approveWorkbookLink=()=>run(async()=>{
  if(!workbookLink?.link_id)throw new Error('Create a workbook link first.');
  await request({action:'approve-management-workbook-link',linkId:workbookLink.link_id,actor:'workspace-user'});
 },'Workbook-to-entity link approved.');
 const loadReconciliation=async()=>{
  setBusy(true);setError('');setNotice('');
  try{const result=await request({action:'management-reconciliation',workbookKey:selectedWorkbook});setReconciliation(result);}
  catch(e){setError(e.message)}finally{setBusy(false)}
 };

 const runStatement=async()=>{
  setBusy(true);setError('');setNotice('');setTrialBalance(null);
  try{
   if(!selectedBook||!selectedTemplate)throw new Error('Select a book and statement template.');
   const template=templates.find(t=>t.id===selectedTemplate);
   if(!template)throw new Error('Statement template is unavailable.');
   const body={bookId:selectedBook,templateId:selectedTemplate,dateFrom:dateRange.from,dateTo:dateRange.to};
   const result=await request({action:template.statement_code==='cash_flow'?'cash-flow-statement':'financial-statement',...body});
   setReport({title:template.template_name,rows:result.rows||[],statementCode:template.statement_code});
  }catch(e){setError(e.message)}finally{setBusy(false)}
 };
 const runTrialBalance=async()=>{
  setBusy(true);setError('');setNotice('');setReport(null);
  try{const result=await request({action:'trial-balance',bookId:selectedBook,dateFrom:dateRange.from,dateTo:dateRange.to});setTrialBalance(result.rows||[]);}
  catch(e){setError(e.message)}finally{setBusy(false)}
 };

 if(loading)return <section className="core-panel acct-panel"><div className="core-empty">Loading accounting books and templates from PostgreSQL…</div></section>;
 return <section className="acct-workspace">
  <div className="acct-intro"><div><small>ACCOUNTING ENGINE / MULTI-STANDARD</small><h2>Statutory accounting books</h2><p>Separate ledgers for IFRS, US GAAP and РСБУ. Templates are starting points; recognition policies and disclosures still require review.</p></div><span className="acct-tag">POSTGRESQL</span></div>
  {error&&<div className="core-alert">{error}</div>}{notice&&<div className="core-notice">{notice}</div>}
  <article className="core-panel acct-reconciliation">
   <div className="core-panel-head"><div><small>DATA RECONCILIATION / SOURCE LINKING</small><h2>Management workbook ↔ bank ledger</h2><p>Explicitly link a management workbook to one legal entity and one approved source-organization alias. The reconciliation is read-only.</p></div><span className="acct-tag">{workbooks.length} WORKBOOKS</span></div>
   <div className="acct-report-controls">
    <label className="acct-field">Management workbook<select value={selectedWorkbook} onChange={e=>{setSelectedWorkbook(e.target.value);setReconciliation(null)}}><option value="">Select workbook…</option>{workbooks.map(w=><option key={w.workbook_key} value={w.workbook_key}>{w.file_name} · {w.link_status||'not linked'}</option>)}</select></label>
    <label className="acct-field">Legal entity<select value={selectedEntity} disabled={!!workbookLink} onChange={e=>{setSelectedEntity(e.target.value);setSelectedAliasId('')}}><option value="">Select entity…</option>{entities.map(e=><option key={e.id} value={e.id}>{e.legal_name}</option>)}</select></label>
    <label className="acct-field">Source organization in Data Center<select value={selectedSourceOrganization} disabled={!!workbookLink} onChange={e=>{setSelectedSourceOrganization(e.target.value);setSelectedAliasId('')}}><option value="">Select source…</option>{sourceOrganizations.map(o=><option key={o.normalized_value} value={o.normalized_value}>{o.source_value} · {o.transaction_count.toLocaleString()} rows</option>)}</select></label>
    <label className="acct-field">Selected alias<input readOnly value={selectedAlias?selectedAlias.status+' · '+selectedAlias.source_value:'No alias for this entity/source pair'}/></label>
   </div>
   <div className="acct-actions">
    <button className="acct-secondary" disabled={busy||!selectedEntity||!selectedOrganization||!!selectedAlias} onClick={createSourceAlias}>1. CREATE SOURCE ALIAS</button>
    <button className="acct-secondary" disabled={busy||!selectedAlias||selectedAlias.status!=='draft'} onClick={approveSourceAlias}>2. APPROVE ALIAS</button>
    <button className="acct-secondary" disabled={busy||!selectedAlias||selectedAlias.status!=='approved'||!!workbookLink} onClick={createWorkbookLink}>3. CREATE WORKBOOK LINK</button>
    <button className="acct-secondary" disabled={busy||!workbookLink||workbookLink.link_status!=='draft'||selectedAlias?.status!=='approved'} onClick={approveWorkbookLink}>4. APPROVE LINK</button>
    <button className="acct-primary" disabled={busy||!workbookLink||workbookLink.link_status!=='approved'} onClick={loadReconciliation}>RUN RECONCILIATION</button>
   </div>
   {selectedWorkbookRecord?.link_status&&<p className="acct-hint">Workbook link: <b>{selectedWorkbookRecord.link_status}</b> · {selectedWorkbookRecord.entity_name||'—'} · exact source alias {selectedWorkbookRecord.source_alias_id?'selected':'not selected'}.</p>}
   {reconciliation&&<div className="acct-results">
    <h3>Management workbook reconciliation</h3>
    {reconciliation.balance?.[0]&&<div className="acct-recon-summary">
     <div><small>BALANCE DATE</small><b>{reconciliation.balance[0].balance_date}</b></div>
     <div><small>TOTAL ASSETS</small><b>{money(reconciliation.balance[0].total_assets)}</b></div>
     <div><small>LIABILITIES + EQUITY</small><b>{money(reconciliation.balance[0].total_liabilities_equity)}</b></div>
     <div><small>UNBALANCED DIFFERENCE</small><b className={Math.abs(Number(reconciliation.balance[0].calculated_balance_difference||0))>0.01?'acct-warning-text':''}>{money(reconciliation.balance[0].calculated_balance_difference)}</b></div>
    </div>}
    <div className="core-table-wrap"><table className="core-table acct-recon-table"><thead><tr><th>Period</th><th>Management P&L revenue</th><th>Management CF revenue</th><th>P&L vs CF</th><th>Workbook bank + transit</th><th>Bank receipts</th><th>Difference</th><th>Status</th></tr></thead><tbody>{(reconciliation.monthly||[]).map(row=><tr key={row.period_start}><td>{row.period_start.slice(0,7)}</td><td className="acct-number">{money(row.management_pnl_revenue)}</td><td className="acct-number">{money(row.management_cashflow_revenue)}</td><td className="acct-number">{money(row.pnl_vs_cashflow_variance)}</td><td className="acct-number">{money(row.management_bank_plus_transit)}</td><td className="acct-number">{money(row.bank_sales_receipts)}</td><td className="acct-number">{money(row.bank_vs_management_variance)}</td><td><span className={'acct-status '+(row.bank_reconciliation_status==='within_0_5_percent'?'is-good':row.bank_reconciliation_status==='not_comparable'?'is-muted':'is-warning')}>{row.management_cashflow_status==='cashflow_data_missing'?'CF MISSING':row.bank_reconciliation_status.replaceAll('_',' ')}</span></td></tr>)}</tbody></table></div>
    <p className="acct-hint">Bank receipts include card settlements and customer payments. Cash collection is shown separately and excluded from sales to avoid double-counting internal movement of cash. Categories in the imported bank ledger are not used as the source of revenue classification.</p>
   </div>}
  </article>
  <div className="acct-grid">
   <article className="core-panel"><div className="core-panel-head"><div><small>01 / LEGAL ENTITY</small><h2>Legal entities</h2></div></div>
    <label className="acct-field">Existing entity<select value={selectedEntity} onChange={e=>setSelectedEntity(e.target.value)}><option value="">Select entity…</option>{entities.map(e=><option key={e.id} value={e.id}>{e.legal_name} · {e.functional_currency}</option>)}</select></label>
    <div className="acct-separator">Create new entity</div>
    <label className="acct-field">Entity key<input value={entityForm.entityKey} onChange={e=>setEntityForm({...entityForm,entityKey:e.target.value})} placeholder="COMPANY_01"/></label>
    <label className="acct-field">Legal name<input value={entityForm.legalName} onChange={e=>setEntityForm({...entityForm,legalName:e.target.value})} placeholder="Full legal name"/></label>
    <div className="acct-two"><label className="acct-field">Functional currency<select value={entityForm.functionalCurrency} onChange={e=>setEntityForm({...entityForm,functionalCurrency:e.target.value})}>{['RUB','EUR','USD','RSD','GBP','CHF'].map(c=><option key={c}>{c}</option>)}</select></label><label className="acct-field">Country<input maxLength="2" value={entityForm.countryCode} onChange={e=>setEntityForm({...entityForm,countryCode:e.target.value.toUpperCase()})} placeholder="RU"/></label></div>
    <button className="acct-primary" disabled={busy||!entityForm.entityKey.trim()||!entityForm.legalName.trim()} onClick={createEntity}>{busy?'SAVING…':'CREATE ENTITY'}</button>
   </article>
   <article className="core-panel"><div className="core-panel-head"><div><small>02 / ACCOUNTING BOOK</small><h2>Separate standard ledger</h2></div></div>
    <label className="acct-field">Legal entity<select value={selectedEntity} onChange={e=>setSelectedEntity(e.target.value)}><option value="">Select entity…</option>{entities.map(e=><option key={e.id} value={e.id}>{e.legal_name}</option>)}</select></label>
    <div className="acct-two"><label className="acct-field">Standard<select value={bookForm.standardCode} onChange={e=>setBookForm({...bookForm,standardCode:e.target.value,bookCode:e.target.value+'_MAIN',bookName:(STANDARD_LABELS[e.target.value]||e.target.value)+' statutory book'})}>{Object.entries(STANDARD_LABELS).map(([k,v])=><option key={k} value={k}>{v}</option>)}</select></label><label className="acct-field">Presentation currency<select value={bookForm.presentationCurrency} onChange={e=>setBookForm({...bookForm,presentationCurrency:e.target.value})}>{['RUB','EUR','USD','RSD','GBP','CHF'].map(c=><option key={c}>{c}</option>)}</select></label></div>
    <label className="acct-field">Book code<input value={bookForm.bookCode} onChange={e=>setBookForm({...bookForm,bookCode:e.target.value})}/></label>
    <label className="acct-field">Book name<input value={bookForm.bookName} onChange={e=>setBookForm({...bookForm,bookName:e.target.value})}/></label>
    <label className="acct-field">Standard effective date<input type="date" value={bookForm.effectiveDate} onChange={e=>setBookForm({...bookForm,effectiveDate:e.target.value})}/></label>
    <button className="acct-primary" disabled={busy||!selectedEntity||!bookForm.bookCode.trim()||!bookForm.bookName.trim()} onClick={createBook}>CREATE ACCOUNTING BOOK</button>
   </article>
   <article className="core-panel"><div className="core-panel-head"><div><small>03 / CHART OF ACCOUNTS</small><h2>Load starter chart</h2></div></div>
    <label className="acct-field">Accounting book<select value={selectedBook} onChange={e=>setSelectedBook(e.target.value)}><option value="">Select book…</option>{books.map(b=><option key={b.id} value={b.id}>{b.book_name} · {b.standard_code}</option>)}</select></label>
    <label className="acct-field">Chart template<select value={selectedChart} onChange={e=>setSelectedChart(e.target.value)}><option value="">Select template…</option>{applicableCharts.map(c=><option key={c.id} value={c.id}>{c.template_name} · {c.account_count} accounts · {c.version_label}</option>)}</select></label>
    <label className="acct-field">Effective date<input type="date" value={dateRange.from} onChange={e=>setDateRange({...dateRange,from:e.target.value})}/></label>
    <p className="acct-hint">{activeBook?.account_count?activeBook.account_count+' accounts already exist. Applying a template will not overwrite them.':'Applying a chart creates accounts and approved presentation mappings in this book.'}</p>
    <button className="acct-primary" disabled={busy||!selectedBook||!selectedChart||!!activeBook?.account_count} onClick={applyChart}>APPLY CHART TEMPLATE</button>
   </article>
   <article className="core-panel"><div className="core-panel-head"><div><small>04 / ACCOUNTING PERIOD</small><h2>Open reporting period</h2></div></div>
    <label className="acct-field">Accounting book<select value={selectedBook} onChange={e=>setSelectedBook(e.target.value)}><option value="">Select book…</option>{books.map(b=><option key={b.id} value={b.id}>{b.book_name}</option>)}</select></label>
    <label className="acct-field">Period code<input value={periodForm.periodCode} onChange={e=>setPeriodForm({...periodForm,periodCode:e.target.value})}/></label>
    <div className="acct-two"><label className="acct-field">From<input type="date" value={periodForm.from} onChange={e=>setPeriodForm({...periodForm,from:e.target.value})}/></label><label className="acct-field">To<input type="date" value={periodForm.to} onChange={e=>setPeriodForm({...periodForm,to:e.target.value})}/></label></div>
    <label className="acct-field">Period type<select value={periodForm.periodType} onChange={e=>setPeriodForm({...periodForm,periodType:e.target.value})}>{['month','quarter','year','custom'].map(v=><option key={v}>{v}</option>)}</select></label>
    <button className="acct-primary" disabled={busy||!selectedBook||!periodForm.periodCode.trim()||periodForm.from>periodForm.to} onClick={createPeriod}>CREATE PERIOD</button>
   </article>
  </div>
  <article className="core-panel acct-report-panel"><div className="core-panel-head"><div><small>05 / SQL REPORTING</small><h2>Trial Balance and financial statements</h2><p>Reports are generated in PostgreSQL from posted journal entries only.</p></div></div>
   <div className="acct-report-controls">
    <label className="acct-field">Book<select value={selectedBook} onChange={e=>setSelectedBook(e.target.value)}><option value="">Select book…</option>{books.map(b=><option key={b.id} value={b.id}>{b.book_name} · {b.standard_code}</option>)}</select></label>
    <label className="acct-field">Statement template<select value={selectedTemplate} onChange={e=>setSelectedTemplate(e.target.value)}><option value="">Select template…</option>{applicableTemplates.map(t=><option key={t.id} value={t.id}>{t.statement_code.replaceAll('_',' ').toUpperCase()} · {t.template_name} · {t.version_label}</option>)}</select></label>
    <label className="acct-field">From<input type="date" value={dateRange.from} onChange={e=>setDateRange({...dateRange,from:e.target.value})}/></label>
    <label className="acct-field">To<input type="date" value={dateRange.to} onChange={e=>setDateRange({...dateRange,to:e.target.value})}/></label>
   </div>
   <div className="acct-actions"><button className="acct-primary" disabled={busy||!selectedBook||!selectedTemplate||dateRange.from>dateRange.to} onClick={runStatement}>GENERATE STATEMENT</button><button className="acct-secondary" disabled={busy||!selectedBook||dateRange.from>dateRange.to} onClick={runTrialBalance}>GENERATE TRIAL BALANCE</button></div>
   {report&&<div className="acct-results"><h3>{report.title}</h3><table className="core-table"><thead><tr><th>Line</th><th>Code</th><th>Amount</th></tr></thead><tbody>{report.rows.map(row=><tr key={row.line_id}><td>{row.line_label}</td><td>{row.line_code}</td><td className="acct-number">{money(row.amount)}</td></tr>)}</tbody></table></div>}
   {trialBalance&&<div className="acct-results"><h3>Trial Balance</h3><table className="core-table"><thead><tr><th>Account</th><th>Opening Dr</th><th>Opening Cr</th><th>Period Dr</th><th>Period Cr</th><th>Closing Dr</th><th>Closing Cr</th></tr></thead><tbody>{trialBalance.map(row=><tr key={row.account_id}><td><b>{row.account_code}</b><small>{row.account_name}</small></td>{['opening_debit','opening_credit','period_debit','period_credit','closing_debit','closing_credit'].map(k=><td className="acct-number" key={k}>{money(row[k])}</td>)}</tr>)}</tbody></table></div>}
   <p className="acct-hint">Cash flow uses the dedicated direct cash-movement allocation function. Changes in equity remains a draft template until opening/closing equity roll-forward and disclosure logic are completed. A starter chart or statement template is not evidence of GAAP compliance.</p>
  </article>
  <article className="core-panel acct-existing"><div className="core-panel-head"><div><small>WORKSPACE BOOKS</small><h2>Configured ledgers</h2></div><span className="acct-tag">{books.length} BOOKS</span></div>
   {books.length===0?<div className="core-empty">No statutory accounting books have been configured yet.</div>:<div className="core-table-wrap"><table className="core-table"><thead><tr><th>Entity</th><th>Standard</th><th>Book</th><th>Accounts</th><th>Status</th></tr></thead><tbody>{books.map(b=><tr key={b.id}><td>{entities.find(e=>e.id===b.entity_id)?.legal_name||'—'}</td><td>{STANDARD_LABELS[b.standard_code]||b.standard_code}</td><td>{b.book_name}<small>{b.book_code}</small></td><td>{b.account_count}</td><td>{b.status}</td></tr>)}</tbody></table></div>}
  </article>
 </section>;
}
