import React, { useMemo, useState } from 'react';
import { buildPeriodReports } from './financial-reports.js';

const money = (value, currency = '') => new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 }).format(Number(value) || 0) + (currency ? ' ' + currency : '');

export default function FinancialReports({ transactions = [] }) {
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const report = useMemo(() => buildPeriodReports(transactions, { from, to }), [transactions, from, to]);
  const totals = report.cashFlowTotals.map(row => row.currency + ': ' + money(row.net, row.currency)).join(' · ');
  return <section className="reports-page">
    <div className="reports-hero">
      <div><small>UNIVERSE / FINANCIAL REPORTING</small><h2>Финансовая отчётность</h2><p>Три отчёта на основе банковской выписки. Валюты считаются раздельно; выбранный период применяется одновременно к P&amp;L, Cash Flow и балансу.</p></div>
      <div className="reports-status"><i/> BANK DATA · PRELIMINARY</div>
    </div>
    <div className="report-period-control">
      <div><small>REPORTING PERIOD</small><strong>{report.from || 'Дата начала не определена'} — {report.to || 'Дата окончания не определена'}</strong></div>
      <label>С <input type="date" value={from || report.from} onChange={event => setFrom(event.target.value)} /></label>
      <label>По <input type="date" value={to || report.to} onChange={event => setTo(event.target.value)} /></label>
      <button onClick={() => { setFrom(''); setTo(''); }}>Весь период</button>
      <span>{report.periodCount.toLocaleString('ru-RU')} операций</span>
    </div>
    <div className="reports-kpis">
      <article><small>CASH FLOW / RECORDS</small><strong>{report.periodCount.toLocaleString('ru-RU')}</strong><span>банковских движений в периоде</span></article>
      <article><small>P&amp;L / INCLUDED</small><strong>{report.pnlIncludedCount.toLocaleString('ru-RU')}</strong><span>операционных операций с категорией</span></article>
      <article><small>BALANCE / ACCOUNTS</small><strong>{report.balanceRows.length.toLocaleString('ru-RU')}</strong><span>счетов с остатком из выписки</span></article>
      <article className={report.unclassifiedCount ? 'attention' : ''}><small>NEEDS CLASSIFICATION</small><strong>{report.unclassifiedCount.toLocaleString('ru-RU')}</strong><span>операций без пригодной статьи</span></article>
    </div>
    <section className="report-section report-pnl">
      <div className="report-section-head"><div><small>01 / P&amp;L · CASH BASIS</small><h3>P&amp;L — доходы и расходы</h3><p>Управленческая оценка по банковским поступлениям и выплатам. Внутренние переводы, займы и капитал исключены; это не метод начисления.</p></div><b>{report.pnlIncludedCount} INCLUDED</b></div>
      {!report.pnlRows.length ? <div className="report-empty"><strong>Нет классифицированных операционных движений за выбранный период</strong><span>Проверьте статьи операций в разделе «Проверка». Неопределённые движения не записываются в прибыль автоматически.</span></div> : <>
        <div className="pnl-summary">{report.pnlTotals.map(row => <div key={row.currency}><small>{row.currency} · CASH P&amp;L</small><strong className={row.result >= 0 ? 'positive' : 'negative'}>{money(row.result, row.currency)}</strong><span>Доходы {money(row.income, row.currency)} · Расходы {money(row.expenses, row.currency)}</span></div>)}</div>
        <div className="pnl-list">{report.pnlRows.map(row => <article key={row.currency + '|' + row.category}><div><span>{row.currency}</span><strong>{row.category}</strong><small>{row.count} операций</small></div><div><b className="positive">{money(row.income, row.currency)}</b><b className="negative">{money(row.expenses, row.currency)}</b><strong>{money(row.net, row.currency)}</strong></div></article>)}</div>
      </>}
      <p className="report-note">Это P&amp;L по кассовым движениям, а не по дате признания дохода или расхода. Для accrual P&amp;L потребуются счета/акты, дебиторская и кредиторская задолженность, cut-off, амортизация и резервы. Исключено из P&amp;L: {report.pnlExcludedCount} операций без пригодной статьи или с финансовой природой движения.</p>
    </section>
    <section className="report-section report-cash">
      <div className="report-section-head"><div><small>02 / CASH FLOW</small><h3>Движение денежных средств</h3><p>Поступления, выплаты и чистое движение по месяцам, валютам и направлениям.</p></div><b>{report.periodCount} RECORDS</b></div>
      {!report.cashFlowRows.length ? <div className="report-empty"><strong>Нет банковских движений за выбранный период</strong><span>Измените период или проверьте загруженные операции.</span></div> : <div className="cash-grid">{report.cashFlowRows.map(row => <article className="cash-card" key={row.currency + '|' + row.month}>
        <header><b>{row.month}</b><span>{row.currency}</span></header>
        <div className="cash-main"><small>NET CASH MOVEMENT</small><strong className={row.net >= 0 ? 'positive' : 'negative'}>{money(row.net, row.currency)}</strong></div>
        <div className="cash-lines"><div><span>Поступления</span><b className="positive">{money(row.inflows, row.currency)}</b></div><div><span>Выплаты</span><b className="negative">{money(row.outflows, row.currency)}</b></div></div>
        <div className="cash-breakdown"><span>Операционная деятельность <b>{money(row.operating, row.currency)}</b></span><span>Финансирование <b>{money(row.financing, row.currency)}</b></span><span>Капитал / инвестиции <b>{money(row.investing, row.currency)}</b></span><span>Внутренние переводы <b>{money(row.transfers, row.currency)}</b></span></div>
        <footer>{row.count} операций · {row.currency}</footer>
      </article>)}</div>}
      <p className="report-note">Чистое движение за выбранный период: {totals || 'нет данных'}. Движение денег не равно прибыли.</p>
    </section>
    <section className="report-section report-balance">
      <div className="report-section-head"><div><small>03 / BALANCE SHEET · CASH ASSETS</small><h3>Баланс денежных средств</h3><p>Остатки на банковских счетах на конец выбранного периода — если остаток присутствует в исходной выписке.</p></div><b>AS OF {report.balanceAsOf || '—'}</b></div>
      {!report.balanceAvailable ? <div className="report-empty"><strong>В исходных операциях пока не найден столбец с остатком по счёту</strong><span>Cash Flow и P&amp;L рассчитываются по движениям. Для фактического баланса нужен входящий/исходящий остаток или running balance из банковской выписки. Чистое движение не подменяет остаток.</span></div> : <>
        <div className="pnl-summary">{report.balanceByCurrency.map(row => <div key={row.currency}><small>CASH ASSETS · {row.currency}</small><strong>{money(row.amount, row.currency)}</strong><span>денежные средства по счетам в источнике</span></div>)}</div>
        <div className="core-table-wrap"><table className="core-table"><thead><tr><th>БАНКОВСКИЙ СЧЁТ</th><th>ВАЛЮТА</th><th>ДАТА ОСТАТКА</th><th>ОСТАТОК</th></tr></thead><tbody>{report.balanceRows.map(row => <tr key={row.account + '|' + row.currency}><td><b>{row.account}</b></td><td>{row.currency}</td><td>{row.date}</td><td><b>{money(row.balance, row.currency)}</b></td></tr>)}</tbody></table></div>
      </>}
      <p className="report-note">Это доступная часть баланса — денежные средства. Полный бухгалтерский баланс также требует подтверждённых дебиторской задолженности, запасов, основных средств, обязательств, кредитов, капитала и сверки начальных остатков. Эти статьи не выдумываются из банковских движений.</p>
    </section>
    <section className="report-bottom">
      <article className="report-section"><div className="report-section-head"><div><small>REPORTING CONTROL</small><h3>Контроль состава</h3></div></div>
        <div className="gate-list">{[['Банковские операции в периоде', report.periodCount], ['Включено в cash P&amp;L', report.pnlIncludedCount], ['Без пригодной статьи', report.unclassifiedCount], ['Исключено как переводы / финансирование / капитал', report.excludedNonOperatingCount], ['Счетов с фактическим остатком', report.balanceRows.length]].map(([label, value]) => <div key={label}><span>{label}</span><b>{value.toLocaleString('ru-RU')}</b></div>)}</div>
      </article>
      <article className="report-section"><div className="report-section-head"><div><small>REPORTING POLICY</small><h3>Методология и ограничения</h3></div></div>
        <div className="principles"><span>✓ P&amp;L — предварительная оценка по кассовым движениям</span><span>✓ Cash Flow — фактические движения из выписки</span><span>✓ Валюты не смешиваются и не конвертируются</span><span>✓ Внутренние переводы исключены из P&amp;L</span><span>✕ Полный баланс без остатков и других активов/обязательств</span><span>✕ Accrual P&amp;L без документов начисления</span></div>
      </article>
    </section>
  </section>;
}
