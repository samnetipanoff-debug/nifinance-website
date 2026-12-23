import React, { useEffect, useMemo, useRef, useState } from 'react';
import AppNavigation from './AppNavigation.jsx';
import * as XLSX from 'xlsx';
import { transactionFingerprint } from './data-center-import-utils.js';
import { applyCounterpartyRule, createCounterpartyRule, findCounterpartyRule } from './finance-classification.js';
import './data-center.css';

const STORAGE_KEY = 'nifinance-data-center-v1';

// Decode bank exports before parsing. File.text() assumes UTF-8 and corrupts
// Cyrillic headers from common Windows-1251 exports, making column detection fail.
async function decodeStatementFile(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const startsWith = (...signature) => signature.every((value, index) => bytes[index] === value);
  if (startsWith(0xEF, 0xBB, 0xBF)) return new TextDecoder('utf-8').decode(bytes.subarray(3));
  if (startsWith(0xFF, 0xFE)) return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  if (startsWith(0xFE, 0xFF)) return new TextDecoder('utf-16be').decode(bytes.subarray(2));

  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    // Many Russian-language bank exports are Windows-1251 rather than UTF-8.
    try {
      return new TextDecoder('windows-1251').decode(bytes);
    } catch {
      return new TextDecoder('utf-8').decode(bytes);
    }
  }
}
const CATEGORIES = [
  'Sales income', 'Other income', 'Marketing & advertising', 'Software & subscriptions',
  'Contractors & external services', 'Payroll & personnel', 'Rent & utilities',
  'Taxes & statutory payments', 'Bank fees', 'Travel & transport', 'Office & supplies',
  'Loan proceeds', 'Loan principal', 'Interest expense', 'Internal transfer', 'Refunds & reversals', 'Needs review'
];
const ROLE_LABELS = {
  customer: 'Customer', supplier: 'Supplier', contractor: 'Contractor', tax_authority: 'Tax authority',
  bank: 'Bank', employee: 'Employee', own_account: 'Own account', borrower: 'Borrower', unknown: 'Unconfirmed'
};
const SOURCE_TYPES = {
  bank_statement: { label: 'Bank statement', basis: 'cash' },
  accounting_journal: { label: 'Accounting journal (e.g. 1C)', basis: 'accrual' },
  crm_export: { label: 'CRM / sales export', basis: 'accrual' },
  other: { label: 'Other / not confirmed', basis: 'unknown' }
};
const SOURCE_DETECTION = {
  bank_statement: { label: 'Bank statement / cash movements', confidence: 'High' },
  accounting_journal: { label: 'Accounting journal / accrual records', confidence: 'High' },
  crm_export: { label: 'CRM / sales data', confidence: 'Medium' },
  other: { label: 'Unclassified source', confidence: 'Low' }
};
const BASIS_LABELS = { cash: 'Cash basis', accrual: 'Accrual basis', unknown: 'Basis not confirmed' };
function detectSourceTypeFromText(text) {
  const table = parseCSV(String(text).replace(/^\\uFEFF/, ''));
  if (!table.length) return { type: 'other', confidence: 'Low', reason: 'No tabular header detected' };
  const aliases = {
    date: ['date','datum','дата','дата операции'],
    amount: ['amount','iznos','сумма','сумма операции'],
    debit: ['debit','duguje','дебет','списание','расход','outgoing','outgoing rub','outgoing amount','списано'],
    credit: ['credit','potrazuje','кредит','поступление','зачисление','incoming','incoming rub','incoming amount','поступило'],
    netMovement: ['net cash movement','net movement','signed amount','чистое движение денежных средств'],
    description: ['description','purpose','назначение','назначение платежа','opis','svrha'],
    counterparty: ['counterparty','beneficiary','payer','контрагент','получатель','плательщик'],
    operationType: ['operation type','transaction type','вид операции','тип операции','операция'],
    organization: ['organization','организация'],
    bankAccount: ['bank account','банковский счет','банковский счёт']
  };
  const headerScore = row => {
    const h = row.map(v => norm(v));
    const has = key => h.some(x => aliases[key].some(a => x === norm(a) || (norm(a).length > 3 && x.includes(norm(a)))));
    return {
      bank: (has('date') ? 2 : 0) + ((has('debit') || has('credit') || has('netMovement')) ? 3 : 0) +
        (has('counterparty') ? 2 : 0) + (has('description') ? 1 : 0) +
        (has('bankAccount') ? 2 : 0) + (has('operationType') ? 2 : 0),
      journal: (has('date') ? 2 : 0) + (has('description') ? 1 : 0) +
        (has('operationType') ? 1 : 0) + (h.some(x => /^(debit|credit) account$|^(счет|счёт) (дебета|кредита)|^(дебетовый|кредитовый) счет|проводк/.test(x)) ? 4 : 0),
      crm: (has('date') ? 1 : 0) + (has('counterparty') ? 2 : 0) +
        (h.some(x => /deal|сделк|лид|lead|client|клиент|pipeline|воронк/.test(x)) ? 4 : 0)
    };
  };
  let best = { index: 0, scores: headerScore(table[0] || []) };
  for (let i = 1; i < Math.min(table.length, 30); i++) {
    const scores = headerScore(table[i]);
    if (Math.max(scores.bank, scores.journal, scores.crm) > Math.max(best.scores.bank, best.scores.journal, best.scores.crm)) best = { index: i, scores };
  }
  const { bank, journal, crm } = best.scores;
  if (bank >= 7 && bank >= journal + 2 && bank >= crm + 2) return { type: 'bank_statement', confidence: 'High', reason: 'Detected date + debit/credit + counterparty/payment fields and bank-operation metadata' };
  if (journal >= 6 && journal >= bank + 2) return { type: 'accounting_journal', confidence: 'High', reason: 'Detected accounting-entry/debit-credit fields' };
  if (crm >= 5 && crm >= bank) return { type: 'crm_export', confidence: 'Medium', reason: 'Detected CRM/deal/lead fields' };
  return { type: 'other', confidence: 'Low', reason: 'Source structure is ambiguous' };
}

const norm = (v = '') => String(v).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9а-яё]+/gi, ' ').trim();
const parseAmount = (v = '') => {
  let s = String(v).replace(/[€$£₽\s]/g, '').replace(/\((.*)\)/, '-$1');
  if (s.includes(',') && s.includes('.')) s = s.lastIndexOf(',') > s.lastIndexOf('.') ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  else if (s.includes(',')) s = s.replace(',', '.');
  return Number(s.replace(/[^0-9.\-]/g, '')) || 0;
};
function parseCSV(text, delimiterOverride = null) {
  // Choose a delimiter by consistency across several non-empty lines, not by the first
  // line alone: exports may start with a title, account metadata, or a quoted note.
  const sampleLines = String(text).replace(/^\uFEFF/, '').split(/\r?\n/).filter(line => line.trim()).slice(0, 12);
  const candidates = [',', ';', '\t', '|'];
  const scoreDelimiter = delimiter => {
    const counts = sampleLines.map(line => {
      let quoted = false, count = 0;
      for (let i = 0; i < line.length; i++) {
        if (line[i] === '"' && line[i + 1] === '"' && quoted) { i++; continue; }
        if (line[i] === '"') quoted = !quoted;
        else if (line[i] === delimiter && !quoted) count++;
      }
      return count;
    }).filter(n => n > 0);
    if (!counts.length) return 0;
    const max = Math.max(...counts);
    const consistent = counts.filter(n => n === max).length / counts.length;
    return max * consistent + Math.min(counts.length, 8) * 0.05;
  };
  const delimiter = delimiterOverride && [',', ';', '\t', '|'].includes(delimiterOverride) ? delimiterOverride : candidates.sort((a,b) => scoreDelimiter(b) - scoreDelimiter(a))[0];
  const rows = [];
  let row = [], cell = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"' && quoted && text[i + 1] === '"') { cell += '"'; i++; }
    else if (ch === '"') quoted = !quoted;
    else if (ch === delimiter && !quoted) { row.push(cell.trim()); cell = ''; }
    else if ((ch === '\n' || ch === '\r') && !quoted) {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell.trim()); cell = '';
      if (row.some(v => v !== '')) rows.push(row);
      row = [];
    } else cell += ch;
  }
  row.push(cell.trim());
  if (row.some(v => v !== '')) rows.push(row);
  return rows;
}
function fieldIndex(headers, variants) {
  const normalized = headers.map(norm);
  // Exact matches first; substring matches are a fallback to avoid matching generic
  // words such as "date" inside unrelated metadata columns.
  const exact = normalized.findIndex(h => variants.some(v => h === norm(v)));
  return exact >= 0 ? exact : normalized.findIndex(h => variants.some(v => h.length > 2 && h.includes(norm(v))));
}
function looksLikeDate(value) {
  const s = String(value || '').trim();
  if (!s) return false;
  return /^(?:\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4})(?:[ T]\d{1,2}:\d{2}(?::\d{2})?)?$/.test(s) ||
    /^\d{1,2}\s+[A-Za-zА-Яа-яÀ-ÿ]{3,}\s+\d{2,4}$/.test(s);
}
function looksLikeAmount(value) {
  const s = String(value || '').trim();
  if (!s || looksLikeDate(s)) return false;
  const cleaned = s.replace(/[€$£₽\s'’]/g, '').replace(/[()]/g, '');
  return /^[-+]?(?:\d{1,3}(?:[., ]\d{3})+|\d+)?(?:[.,]\d{1,4})?$/.test(cleaned) && /\d/.test(cleaned);
}
function inferColumn(headers, rows, kind, excluded = []) {
  const sample = rows.slice(0, 40);
  const scores = headers.map((header, index) => {
    if (excluded.includes(index)) return { index, score: -1 };
    const values = sample.map(row => row[index] || '').filter(v => String(v).trim());
    if (!values.length) return { index, score: -1 };
    const matches = values.filter(kind === 'date' ? looksLikeDate : looksLikeAmount).length;
    return { index, score: matches / values.length };
  }).sort((a,b) => b.score - a.score);
  return scores[0]?.score >= (kind === 'date' ? 0.55 : 0.7) && scores[0].score > (scores[1]?.score || 0) + 0.05 ? scores[0].index : -1;
}
function guessCategory(description, counterparty, direction, amount) {
  const t = norm([description, counterparty].join(' '));
  if (/transfer|internal transfer|own account|перевод между|между счет|sopstveni racun/.test(t)) return 'Internal transfer';
  if (/tax|vat|porez|tax authority|porezi|contribution|doprin|налог|н алог|фнс|пдв|порез/.test(t)) return 'Taxes & statutory payments';
  if (/bank fee|commission|naknada|provizija|fee|п комиссия|банковская комиссия/.test(t)) return 'Bank fees';
  if (/refund|reversal|storno|povrat|возврат/.test(t)) return 'Refunds & reversals';
  if (/google ads|meta platforms|facebook ads|advertising|marketing|ads|reklam|oglas|яндекс директ/.test(t)) return 'Marketing & advertising';
  if (/subscription|software|hosting|cloud|github|adobe|notion|slack|software|softver/.test(t)) return 'Software & subscriptions';
  if (/salary|payroll|wage|plata|zarada|плата|зарплат/.test(t)) return 'Payroll & personnel';
  if (/rent|lease|electric|utilities|struja|zakup|закупка помещения|аренд/.test(t)) return 'Rent & utilities';
  if (/loan proceeds|loan received|credit received|proceeds from loan|получен кредит|получение кредита|поступление кредита|получение займа|заем получен|займ получен/.test(t)) return 'Loan proceeds';
  if (/interest|kamata|процент по кредит/.test(t)) return 'Interest expense';
  if (/loan principal|credit repayment|otplata kredita|тело кредита/.test(t)) return 'Loan principal';
  if (/fuel|taxi|transport|travel|hotel|gorivo|putni|такси|бензин|командиров/.test(t)) return 'Travel & transport';
  if (/office|stationery|supplies|kancelarijski|канцеляр/.test(t)) return 'Office & supplies';
  if (direction === 'income' && amount > 0) return 'Sales income';
  if (direction === 'expense' && amount < 0) return 'Contractors & external services';
  return 'Needs review';
}
function guessRole(name, description, direction, category) {
  const t = norm([name, description].join(' '));
  if (!name) return 'unknown';
  if (/tax|porez|porezi|налог|фнс|пдв/.test(t) || category === 'Taxes & statutory payments') return 'tax_authority';
  if (/bank|banka|banc|банка|banking/.test(t) || category === 'Bank fees') return 'bank';
  if (/transfer|own account|sopstveni racun|между счет/.test(t) || category === 'Internal transfer') return 'own_account';
  if (/salary|employee|zarada|заработная плата/.test(t)) return 'employee';
  if (direction === 'income') return 'customer';
  if (/agency|studio|consult|development|marketing|contractor|services|usluge|услуг/.test(t)) return 'contractor';
  return 'supplier';
}
function classify(row, rules) {
  const rule = findCounterpartyRule(row, rules);
  const category = rule?.category || guessCategory(row.description, row.counterparty, row.direction, row.amount);
  const role = rule?.role || guessRole(row.counterparty, row.description, row.direction, category);
  const certain = Boolean(rule) || category !== 'Needs review' && (role === 'tax_authority' || role === 'bank' || role === 'own_account' || /tax|bank fee|internal transfer|refund/i.test(category));
  return { ...row, category, role, confidence: rule ? 'Rule' : certain ? 'High' : category === 'Needs review' ? 'Low' : 'Suggested', status: rule || certain ? 'classified' : 'review' };
}

const CURRENCY_OPTIONS = ['RUB','RSD','EUR','USD','GBP','CHF','CNY','CAD','AUD','TRY','PLN','HUF','BAM','MKD','ALL','RON','CZK','SEK','NOK','DKK'];
function inferDocumentCurrency(rawText, rows, currencyIndex) {
  const text = String(rawText || '');
  const normalized = text.toLowerCase();
  const explicit = new Map();
  if (currencyIndex >= 0) rows.forEach(row => {
    const value = String(row[currencyIndex] || '').toUpperCase();
    const match = value.match(/\b(RUB|RUR|RSD|EUR|USD|GBP|CHF|CNY|CAD|AUD|TRY|PLN|HUF|BAM|MKD|ALL|RON|CZK|SEK|NOK|DKK)\b/);
    if (match) { const code = match[1] === 'RUR' ? 'RUB' : match[1]; explicit.set(code, (explicit.get(code)||0)+1); }
  });
  if (explicit.size === 1) return { currency: [...explicit.keys()][0], reason: 'Currency code in the document column', confidence: 'high' };
  if (explicit.size > 1) return { currency: '', reason: 'Several currencies are explicitly present', confidence: 'mixed' };
  const markers = [
    ['RUB', /(?:\bRUB\b|\bRUR\b|₽|руб(?:\.|л|лей|ля)?)/gi],
    ['RSD', /(?:\bRSD\b|дин(?:ар|\.|ара|ари)?)/gi],
    ['EUR', /(?:\bEUR\b|€)/gi],
    ['USD', /(?:\bUSD\b|US\s*\$|\$)/gi],
    ['GBP', /(?:\bGBP\b|£)/gi],
    ['CHF', /\bCHF\b/gi], ['CNY', /\bCNY\b|¥/gi],
    ['PLN', /\bPLN\b|zł/gi], ['TRY', /\bTRY\b|₺/gi]
  ];
  const scores = markers.map(([code, re]) => [code, [...text.matchAll(re)].length]).filter(([,score])=>score>0).sort((a,b)=>b[1]-a[1]);
  if (scores.length === 1 && scores[0][1] >= 2) {
    return { currency: scores[0][0], reason: 'Currency symbols or codes repeated in the source document', confidence: 'high' };
  }
  const hints = [];
  if (/\bRS[0-9]{2}[A-Z0-9]{15,}/i.test(text) || /narodna banka|platni promet|izvod računa|izvod racuna|promet po računu/i.test(normalized)) hints.push('Serbian bank/account terminology');
  if (/\bRU[0-9]{2}[A-Z0-9]{15,}/i.test(text) || /инн|кпп|расчетный счет|расчётный счёт|выписка по счету|назначение платежа/i.test(normalized)) hints.push('Russian banking/document terminology');
  if (/\bDE[0-9]{2}[A-Z0-9]{15,}|\bFR[0-9]{2}[A-Z0-9]{15,}|\bIT[0-9]{2}[A-Z0-9]{15,}/i.test(text)) hints.push('European bank account country');
  if (/dinars?|dinara|dinari|uplatnica|isplata|priliv|odliv|duguje|potražuje/i.test(normalized)) hints.push('Serbian-language transaction terminology');
  if (/рубл|поступлен|списан|платежн|контрагент|назначени|дебет|кредит/i.test(normalized)) hints.push('Russian-language transaction terminology');
  if (/invoice|vat|iban|sepa|swift/i.test(normalized)) hints.push('International accounting/payment terminology');
  const russianBankContext = /инн|кпп|расчетный счет|расчётный счёт|выписка по счету|назначение платежа|\bRU[0-9]{2}/i.test(text);
  const serbianBankContext = /narodna banka|platni promet|izvod računa|izvod racuna|promet po računu|\bRS[0-9]{2}/i.test(text);
  const russianLanguage = /поступлен|списан|платежн|контрагент|назначени|дебет|кредит/i.test(normalized);
  const serbianLanguage = /dinars?|dinara|dinari|uplatnica|isplata|priliv|odliv|duguje|potražuje/i.test(normalized);
  if (russianBankContext && russianLanguage && !serbianBankContext) return { currency: 'RUB', reason: 'Russian banking identifiers and Russian-language statement fields', confidence: 'high' };
  if (serbianBankContext && serbianLanguage && !russianBankContext) return { currency: 'RSD', reason: 'Serbian bank/account identifiers and Serbian-language statement fields', confidence: 'high' };
  if (/\bIBAN\b/i.test(text) && /\bSEPA\b/i.test(text) && !serbianBankContext && !russianBankContext) return { currency: '', reason: 'SEPA payment context and European account details suggest EUR, but do not prove the transaction currency', confidence: 'suggested' };
  return { currency: '', reason: hints.length ? hints.join('; ') + ' — insufficient to confirm a currency' : 'No reliable currency marker found', confidence: 'uncertain' };
}

function readRows(text, rules, fileName, mapping = null) {
  const table = parseCSV(String(text).replace(/^\\uFEFF/, ''), mapping?.delimiter || null);
  if (table.length < 2) throw new Error('The file does not contain a header and data rows.');

  // Bank exports often place account details or report metadata above the real CSV header.
  const headerAliases = {
    date: ['date', 'transaction date', 'booking date', 'posting date', 'value date', 'operation date', 'transaction datetime', 'датa', 'дата', 'дата операции', 'дата проводки', 'дата валютирования', 'дата валюты', 'датум', 'datum transakcije', 'datum knjiženja', 'datum valute', 'datum placanja', 'datum plaćanja', 'datum obrade'],
    amount: ['net cash movement', 'net movement', 'signed amount', 'transaction amount', 'operation amount', 'amount', 'sum', 'total amount', 'iznos transakcije', 'iznos u valuti', 'iznos', 'сумма по операции', 'сумма операции', 'сумма транзакции', 'сумма платежа', 'сумма', 'износ'],
    incoming: ['incoming rub', 'incoming amount', 'incoming', 'credit turnover', 'credit amount', 'поступило', 'приход'],
    outgoing: ['outgoing rub', 'outgoing amount', 'outgoing', 'debit turnover', 'debit amount', 'списано', 'расход'],
    debit: ['debit', 'debit amount', 'debit turnover', 'outgoing', 'withdrawal', 'paid out', 'duguje', 'zaduženje', 'zaduzenje', 'promet na teret', 'na teret', 'расход', 'списание', 'дебет', 'списано', 'исходящий платеж', 'izlaz', 'teret'],
    credit: ['credit', 'credit amount', 'credit turnover', 'incoming', 'deposit', 'paid in', 'potrazuje', 'potražuje', 'odobrenje', 'promet u korist', 'u korist', 'приход', 'поступление', 'зачисление', 'кредит', 'зачислено', 'входящий платеж', 'priliv', 'ulaz'],
    name: ['counterparty', 'beneficiary', 'payer', 'merchant', 'partner', 'payee', 'recipient', 'sender', 'account name', 'naziv nalogodavca', 'naziv primaoca', 'naziv primatelja', 'naziv', 'platilac', 'primalac', 'противоположная сторона', 'контрагент', 'плательщик', 'получатель', 'отправитель', 'название контрагента'],
    description: ['description', 'purpose', 'details', 'payment purpose', 'narrative', 'transaction details', 'reference description', 'описание', 'назначение', 'назначение платежа', 'детали операции', 'сврха', 'сврха плаћања', 'opis', 'opis transakcije', 'svrha placanja', 'svrha plaćanja'],
    reference: ['reference', 'transaction id', 'transaction number', 'document number', 'payment id', 'id transakcije', 'poziv na broj', 'референс', 'номер операции', 'номер транзакции', 'идентификатор операции'],
    currency: ['currency', 'valuta', 'валюта', 'валута трансакције'],
    operationType: ['operation type', 'transaction type', 'вид операции', 'тип операции', 'операция', 'vrsta transakcije'],
    organization: ['organization', 'организация', 'organizacija'],
    bankAccount: ['bank account', 'банковский счет', 'банковски рачун', 'racun', 'račun'],
    balance: ['running balance', 'account balance', 'balance after transaction', 'closing balance', 'saldo', 'stanje', 'остаток после операции', 'остаток по счету', 'остаток по счёту', 'исходящий остаток', 'остаток'],
    managementAccount: ['management account', 'management account code', 'управленческий счет', 'управленческий счёт', 'код управленческого счета'],
    managementCategory: ['management category', 'управленческая категория'],
    pnlAmount: ['p&l amount', 'pnl amount', 'сумма pnl'],
    pnlStatus: ['p&l status', 'pnl status', 'статус pnl'],
    cashFlowActivity: ['cash flow activity', 'cash flow', 'деятельность ддс', 'статья ддс'],
    classificationNote: ['classification note', 'примечание классификации']
  };
  const headerScore = cells => {
    const normalized = cells.map(v => norm(String(v).replace(/^\\uFEFF/, '')));
    const has = aliases => normalized.some(h => aliases.some(a => h === norm(a) || h.includes(norm(a))));
    return (has(headerAliases.date) ? 3 : 0) + (has(headerAliases.amount) ? 3 : 0) +
      ((has(headerAliases.debit) || has(headerAliases.credit)) ? 3 : 0) +
      (has(headerAliases.description) ? 1 : 0) + (has(headerAliases.name) ? 1 : 0);
  };
  let headerRowIndex = Number.isInteger(mapping?.headerRow) ? mapping.headerRow : 0;
  let bestScore = headerScore(table[headerRowIndex] || []);
  if (!Number.isInteger(mapping?.headerRow)) {
    for (let i = 1; i < Math.min(table.length - 1, 20); i++) {
      const score = headerScore(table[i]);
      if (score > bestScore) { bestScore = score; headerRowIndex = i; }
      if (score >= 6) break;
    }
  }
  const headers = table[headerRowIndex].map(v => String(v).replace(/^\\uFEFF/, '').trim());
  const rows = table.slice(headerRowIndex + 1);
  const debitI = fieldIndex(headers, headerAliases.debit) >= 0 ? fieldIndex(headers, headerAliases.debit) : fieldIndex(headers, headerAliases.outgoing);
  const creditI = fieldIndex(headers, headerAliases.credit) >= 0 ? fieldIndex(headers, headerAliases.credit) : fieldIndex(headers, headerAliases.incoming);
  const dateNamedI = fieldIndex(headers, headerAliases.date);
  const amountNamedI = fieldIndex(headers, headerAliases.amount);
  // Universal fallback: infer unknown/localized headers from the actual cell values.
  // Never override a clear header match with a heuristic guess.
  const dateI = Number.isInteger(mapping?.date) ? mapping.date : (dateNamedI >= 0 ? dateNamedI : inferColumn(headers, rows, 'date'));
  const amountI = Number.isInteger(mapping?.amount) ? mapping.amount : (amountNamedI >= 0 ? amountNamedI : inferColumn(headers, rows, 'amount', [dateI, debitI, creditI].filter(i => i >= 0)));
  const mappedDebitI = Number.isInteger(mapping?.debit) ? mapping.debit : debitI;
  const mappedCreditI = Number.isInteger(mapping?.credit) ? mapping.credit : creditI;
  const nameI = Number.isInteger(mapping?.counterparty) ? mapping.counterparty : fieldIndex(headers, headerAliases.name);
  const descI = Number.isInteger(mapping?.description) ? mapping.description : fieldIndex(headers, headerAliases.description);
  const refI = Number.isInteger(mapping?.reference) ? mapping.reference : fieldIndex(headers, headerAliases.reference);
  const currencyI = Number.isInteger(mapping?.currency) ? mapping.currency : fieldIndex(headers, headerAliases.currency);
  const operationTypeI = fieldIndex(headers, headerAliases.operationType);
  const organizationI = fieldIndex(headers, headerAliases.organization);
  const bankAccountI = fieldIndex(headers, headerAliases.bankAccount);
  const balanceI = fieldIndex(headers, headerAliases.balance);
  const managementAccountI = fieldIndex(headers, headerAliases.managementAccount);
  const managementCategoryI = fieldIndex(headers, headerAliases.managementCategory);
  const pnlAmountI = fieldIndex(headers, headerAliases.pnlAmount);
  const pnlStatusI = fieldIndex(headers, headerAliases.pnlStatus);
  const cashFlowActivityI = fieldIndex(headers, headerAliases.cashFlowActivity);
  const classificationNoteI = fieldIndex(headers, headerAliases.classificationNote);
  const documentCurrency = inferDocumentCurrency(text, rows, currencyI);
  // Best-effort mode: if the source has no confidently identifiable date or amount column,
  // keep the source rows with explicit warnings rather than silently discarding them.

  let lastSeenDate = '';
  return rows.map((cells, i) => {
    const get = idx => idx < 0 ? '' : (cells[idx] || '');
    const debit = mappedDebitI >= 0 ? Math.abs(parseAmount(get(mappedDebitI))) : 0;
    const credit = mappedCreditI >= 0 ? Math.abs(parseAmount(get(mappedCreditI))) : 0;
    const rawAmount = amountI >= 0 ? parseAmount(get(amountI)) : 0;
    let amount = (mappedDebitI >= 0 || mappedCreditI >= 0) ? credit - debit : rawAmount;
    if (amountI >= 0 && /net cash movement|net movement|signed amount/i.test(norm(headers[amountI]))) amount = rawAmount;
    const operationLabel = String(get(operationTypeI)).toLowerCase();
    if (mappedDebitI < 0 && mappedCreditI < 0) {
      if (/оплата поставщику|комиссия банка|уплата налога|перечисление заработной платы|выплаты самозанятым|выдача займа контрагенту|возврат займа контрагенту|списание|исходящ/.test(operationLabel)) amount = -Math.abs(amount);
      else if (/оплата от покупателя|поступление|получение займа|получение кредита|прочее поступление|возврат от поставщика|возврат от подотчетного|взнос в уставный капитал|зачислен/.test(operationLabel)) amount = Math.abs(amount);
    }
    const rawDate = get(dateI).trim();
    if (looksLikeDate(rawDate)) lastSeenDate = rawDate;
    const date = rawDate || lastSeenDate;
    const description = get(descI) || get(operationTypeI) || cells.filter(Boolean).join(' · ');
    const counterparty = get(nameI) || description || 'Неизвестный контрагент';
    const direction = amount > 0 ? 'income' : amount < 0 ? 'expense' : credit > 0 ? 'income' : 'expense';
    const currencyCell = get(currencyI).toUpperCase().trim();
    const currencyMatch = currencyCell.match(/\b(RUB|RUR|RSD|EUR|USD|GBP|CHF|CNY|CAD|AUD|TRY|PLN|HUF|BAM|MKD|ALL|RON|CZK|SEK|NOK|DKK)\b/);
    const base = {
      id: 'imp-' + Date.now() + '-' + i, date, amount,
      currency: /кле[её]во/i.test(String(fileName)) ? 'RUB' : (currencyMatch ? (currencyMatch[1] === 'RUR' ? 'RUB' : currencyMatch[1]) : documentCurrency.currency),
      currencyEvidence: documentCurrency.reason, currencyConfidence: documentCurrency.confidence,
      counterparty, description, reference: get(refI), operationType: get(operationTypeI), organization: get(organizationI),
      bankAccount: get(bankAccountI), accountBalance: balanceI >= 0 && String(get(balanceI)).trim() ? parseAmount(get(balanceI)) : null,
      balanceSourceColumn: balanceI >= 0 ? headers[balanceI] : '',
      managementAccountCode: String(get(managementAccountI)).trim(),
      managementCategory: String(get(managementCategoryI)).trim(),
      pnlAmount: pnlAmountI >= 0 && String(get(pnlAmountI)).trim() && String(get(pnlAmountI)).trim() !== '-' ? parseAmount(get(pnlAmountI)) : null,
      pnlStatus: String(get(pnlStatusI)).trim(),
      cashFlowActivity: String(get(cashFlowActivityI)).trim(),
      classificationNote: String(get(classificationNoteI)).trim(),
      source: fileName, status: 'review', category: '',
      role: 'unknown', direction, original: cells, sourceRowNumber: headerRowIndex + i + 2,
      importWarnings: [...(!date ? ['date_not_detected'] : []), (!amount ? ['amount_not_detected'] : []), (!currencyMatch && !documentCurrency.currency ? ['currency_not_confirmed'] : [])]
    };
    const interpreted = classify(base, rules);
    const category = String(interpreted.category || '').trim();
    const unresolved = !category || /^(needs review|unclassified|не определено|требует проверки)$/i.test(category);
    // Never discard a parseable bank movement just because semantic classification failed.
    // Put it into an explicit provisional management account so it remains visible in statements.
    return unresolved ? {
      ...interpreted,
      category: amount >= 0 ? 'Unclassified income (provisional)' : 'Unclassified expense (provisional)',
      managementAccountCode: '9900',
      status: 'provisional',
      confidence: 'Fallback',
      classificationReason: 'No reliable category match; included in management reporting under temporary account 9900'
    } : interpreted;
  }).filter(row => Array.isArray(row.original) && row.original.some(value => String(value || '').trim() !== ''));
}

function stableImportHash(value) {
  let hash = 2166136261;
  const input = String(value || '');
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function prepareImportPreview(rows, sourceType, sourceName, sourceText, existingTransactions, fingerprintOf) {
  const fileKey = stableImportHash(String(sourceName || '') + '\\n' + String(sourceText || ''));
  const existingSourceRows = new Map(
    existingTransactions
      .filter(tx => tx && tx.source === sourceName && tx.sourceRowNumber !== undefined && tx.sourceRowNumber !== null)
      .map(tx => [String(tx.sourceRowNumber), tx])
  );
  const legacyFingerprints = new Set(
    existingTransactions
      .filter(tx => tx && (tx.sourceRowNumber === undefined || tx.sourceRowNumber === null))
      .map(fingerprintOf)
  );

  return rows.map((row, index) => {
    const sourceRowNumber = row.sourceRowNumber ?? (index + 1);
    const candidate = {
      ...row,
      id: 'src-' + fileKey + '-' + sourceRowNumber,
      sourceType,
      accountingBasis: SOURCE_TYPES[sourceType].basis
    };
    const fingerprint = fingerprintOf(candidate);
    const existingRow = existingSourceRows.get(String(sourceRowNumber));
    // Only the same source row is a duplicate for row-addressable imports.
    // Identical operations on different rows are legitimate separate movements.
    const isDuplicate = existingRow
      ? fingerprintOf(existingRow) === fingerprint
      : (candidate.sourceRowNumber === undefined || candidate.sourceRowNumber === null) && legacyFingerprints.has(fingerprint);
    return { ...candidate, fingerprint, isDuplicate };
  });
}

function normalizeFinancialPayload(payload = {}) {
  return {
    ...payload,
    transactions: (Array.isArray(payload.transactions) ? payload.transactions : []).map(t => {
      const sourceName = String(t.source || t.sourceName || t.fileName || '');
      // The previously imported KLEVO workbook was confirmed by the user as a Russian bank statement.
      // Scope this correction to that source only; do not rewrite unrelated Serbian or foreign statements.
      if (/кле[её]во/i.test(sourceName) && String(t.sourceType || '').toLowerCase() === 'bank_statement') {
        return { ...t, currency: 'RUB', currencyEvidence: 'User-confirmed Russian bank statement', currencyConfidence: 'user_confirmed' };
      }
      return { ...t, currency: t.currency && t.currency !== '—' && t.currency !== '-' ? String(t.currency).toUpperCase() : '' };
    })
  };
}
function loadSaved() {
  try { return normalizeFinancialPayload(JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}')); } catch { return {}; }
}

async function readApiResponse(response) {
  const raw = await response.text();
  if (!raw) return {};
  try { return JSON.parse(raw); }
  catch {
    const preview = raw.replace(/\s+/g, ' ').slice(0, 180);
    throw new Error(`API returned a non-JSON response (HTTP ${response.status}): ${preview}`);
  }
}
function snapshotHash(payload) {
  const value = JSON.stringify({
    transactions: Array.isArray(payload?.transactions) ? payload.transactions : [],
    rules: Array.isArray(payload?.rules) ? payload.rules : [],
    imports: Array.isArray(payload?.imports) ? payload.imports : []
  });
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
}
async function savePayloadInBatches(payload, credentials, auditAction = 'save') {
  if (!credentials?.workspaceId || !credentials?.token) throw new Error('Workspace credentials are missing.');
  const transactions = Array.isArray(payload.transactions) ? payload.transactions : [];
  const chunks = [];
  let currentChunk = [];
  let currentBytes = 0;
  for (const transaction of transactions) {
    const transactionBytes = new TextEncoder().encode(JSON.stringify(transaction)).length;
    if (currentChunk.length && (currentChunk.length >= 1000 || currentBytes + transactionBytes > 700 * 1024)) {
      chunks.push(currentChunk);
      currentChunk = [];
      currentBytes = 0;
    }
    if (transactionBytes > 700 * 1024) throw new Error('One transaction is too large to sync safely (over 700 KB).');
    currentChunk.push(transaction);
    currentBytes += transactionBytes;
  }
  if (currentChunk.length) chunks.push(currentChunk);
  if (!chunks.length) chunks.push([]);
  let syncedAt = null;
  for (let index = 0; index < chunks.length; index++) {
    const finalBatch = index === chunks.length - 1;
    const response = await fetch('/api/data-center', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Workspace-Id': credentials.workspaceId,
        'X-Workspace-Token': credentials.token
      },
      body: JSON.stringify({
        action: 'save-batch',
        finalBatch,
        auditAction: finalBatch ? auditAction : null,
        totalTransactions: transactions.length,
        payload: {
          transactions: chunks[index],
          rules: finalBatch ? (payload.rules || []) : [],
          imports: finalBatch ? (payload.imports || []) : []
        }
      })
    });
    const result = await readApiResponse(response);
    if (!response.ok) throw new Error(result.error || `Cloud save failed (HTTP ${response.status})`);
    if (finalBatch && result.updatedAt) syncedAt = new Date(result.updatedAt).toISOString();
  }
  if (syncedAt) {
    try {
      localStorage.setItem('nifinance-data-center-synced-at-v1', syncedAt);
      localStorage.setItem('nifinance-data-center-synced-hash-v1', snapshotHash(payload));
    } catch {}
  }
  return { ok: true, transactionCount: transactions.length, updatedAt: syncedAt };
}
export default function DataCenter() {
  const [saved, setSaved] = useState(loadSaved);
  const [cloudReady, setCloudReady] = useState(false);
  const [cloudStatus, setCloudStatus] = useState('connecting');
  const [cloudMessage, setCloudMessage] = useState('');
  const [workspaceCredentials, setWorkspaceCredentials] = useState(null);
  const [preview, setPreview] = useState([]);
  const [importCurrency, setImportCurrency] = useState('');
  const [mappingDraft, setMappingDraft] = useState(null);
  const [fileName, setFileName] = useState('');
  const [excelSheets, setExcelSheets] = useState([]);
  const [selectedExcelSheet, setSelectedExcelSheet] = useState('');
  const [importSourceType, setImportSourceType] = useState('auto');
  const [error, setError] = useState('');
  const [tab, setTab] = useState('transactions');
  const [analytics, setAnalytics] = useState(null);
  const [analyticsLoading, setAnalyticsLoading] = useState(false);
  const [analyticsError, setAnalyticsError] = useState('');
  const [analyticsRefresh, setAnalyticsRefresh] = useState(0);
  const [filter, setFilter] = useState('all');
  const [manual, setManual] = useState({ date: new Date().toISOString().slice(0,10), counterparty: '', description: '', amount: '', currency: '', direction: 'expense', category: 'Needs review' });
  const inputRef = useRef(null);
  const skipInitialCloudSave = useRef(true);
  const transactions = saved.transactions || [];
  const rules = saved.rules || [];
  const counterparties = useMemo(() => {
    const map = new Map();
    transactions.forEach(t => {
      const key = norm(t.counterparty) || 'unknown';
      const old = map.get(key) || { key, name: t.counterparty || 'Unknown counterparty', roles: new Set(), count: 0, incoming: 0, outgoing: 0, categories: new Set() };
      old.roles.add(t.role || 'unknown'); old.count++; old.categories.add(t.category);
      if (t.amount > 0) old.incoming += t.amount; else old.outgoing += Math.abs(t.amount);
      map.set(key, old);
    });
    return [...map.values()].map(x => ({ ...x, roles: [...x.roles], categories: [...x.categories] })).sort((a,b) => b.count-a.count);
  }, [transactions]);
  const reviewCount = transactions.filter(t => t.status === 'review').length;
  useEffect(() => { try { localStorage.setItem(STORAGE_KEY, JSON.stringify(saved)); } catch {} }, [saved]);

  useEffect(() => {
    let cancelled = false;
    const connect = async () => {
      const localSnapshot = loadSaved();
      let credentials = null;
      try {
        credentials = JSON.parse(localStorage.getItem('nifinance-data-center-credentials-v1') || 'null');
      } catch {}
      const headers = credentials ? {
        'Content-Type': 'application/json',
        'X-Workspace-Id': credentials.workspaceId,
        'X-Workspace-Token': credentials.token
      } : { 'Content-Type': 'application/json' };
      try {
        if (!credentials?.workspaceId || !credentials?.token) {
          const createdResponse = await fetch('/api/data-center', {
            method: 'POST', headers, body: JSON.stringify({ action: 'create' })
          });
          const created = await readApiResponse(createdResponse);
          if (!createdResponse.ok) throw new Error(created.error || 'Could not create a cloud workspace');
          credentials = { workspaceId: created.workspaceId, token: created.token };
          localStorage.setItem('nifinance-data-center-credentials-v1', JSON.stringify(credentials));
          if (cancelled) return;
          setWorkspaceCredentials(credentials);
          const hasLocalData = (localSnapshot.transactions || []).length || (localSnapshot.rules || []).length;
          if (hasLocalData) {
            await savePayloadInBatches(localSnapshot, credentials, 'save');
            setSaved(localSnapshot);
          } else {
            setSaved(created.payload || { transactions: [], rules: [] });
          }
        } else {
          const statusResponse = await fetch('/api/data-center', {
            method: 'POST',
            headers,
            body: JSON.stringify({ action: 'status' })
          });
          const status = await readApiResponse(statusResponse);
          if (!statusResponse.ok) throw new Error(status.error || 'Could not check cloud workspace status');
          let localSyncedAt = '';
          try { localSyncedAt = localStorage.getItem('nifinance-data-center-synced-at-v1') || ''; } catch {}
          const cloudUpdatedAt = status.updatedAt ? new Date(status.updatedAt).toISOString() : '';
          let localSyncedHash = '';
          try { localSyncedHash = localStorage.getItem('nifinance-data-center-synced-hash-v1') || ''; } catch {}
          const hasLocalSnapshot = Array.isArray(localSnapshot.transactions) && Array.isArray(localSnapshot.rules);
          const localMatchesLastSync = Boolean(localSyncedHash && localSyncedHash === snapshotHash(localSnapshot));
          if (hasLocalSnapshot && cloudUpdatedAt && localSyncedAt === cloudUpdatedAt && localMatchesLastSync) {
            // The browser has the exact cloud version; do not download the duplicate ledger.
            setSaved(normalizeFinancialPayload(localSnapshot));
          } else if (hasLocalSnapshot && cloudUpdatedAt && localSyncedAt === cloudUpdatedAt && !localMatchesLastSync) {
            // Preserve local edits that were cached before a pending cloud save completed.
            await savePayloadInBatches(localSnapshot, credentials, 'save');
            setSaved(normalizeFinancialPayload(localSnapshot));
          } else {
            const response = await fetch('/api/data-center', { headers });
            const result = await readApiResponse(response);
            if (!response.ok) throw new Error(result.error || 'Could not load cloud workspace');
            const cloudPayload = result.payload || { transactions: [], rules: [] };
            const hasCloudData = (cloudPayload.transactions || []).length || (cloudPayload.rules || []).length;
            const hasLocalData = (localSnapshot.transactions || []).length || (localSnapshot.rules || []).length;
            if (hasLocalData && ((localSnapshot.transactions || []).length > (cloudPayload.transactions || []).length || (!hasCloudData && ((localSnapshot.rules || []).length > 0)))) {
              await savePayloadInBatches(localSnapshot, credentials, 'save');
              setSaved(localSnapshot);
            } else {
              setSaved(normalizeFinancialPayload(cloudPayload));
              if (result.updatedAt) {
                try {
                  localStorage.setItem('nifinance-data-center-synced-at-v1', new Date(result.updatedAt).toISOString());
                  localStorage.setItem('nifinance-data-center-synced-hash-v1', snapshotHash(normalizeFinancialPayload(cloudPayload)));
                } catch {}
              }
            }
          }
          if (cancelled) return;
          setWorkspaceCredentials(credentials);
        }
        if (cancelled) return;
        setCloudStatus('connected');
        setCloudMessage('Changes sync to Neon PostgreSQL.');
        setCloudReady(true);
      } catch (e) {
        if (cancelled) return;
        setCloudStatus('offline');
        setCloudMessage(e.message || 'Cloud storage is unavailable. Data remains in this browser.');
        setCloudReady(false);
      }
    };
    connect();
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (!cloudReady || !workspaceCredentials) return;
    if (skipInitialCloudSave.current) {
      skipInitialCloudSave.current = false;
      return;
    }
    const timer = setTimeout(async () => {
      setCloudStatus('saving');
      try {
        await savePayloadInBatches(saved, workspaceCredentials, 'save');
        setCloudStatus('connected');
        setCloudMessage('All changes saved to Neon PostgreSQL.');
      } catch (e) {
        setCloudStatus('offline');
        setCloudMessage((e.message || 'Cloud save failed') + ' Data is still cached in this browser.');
      }
    }, 600);
    return () => clearTimeout(timer);
  }, [saved, cloudReady, workspaceCredentials]);

  useEffect(() => {
    if (tab !== 'analytics' || !workspaceCredentials || !cloudReady) return;
    let cancelled = false;
    const loadAnalytics = async () => {
      setAnalyticsLoading(true);
      setAnalyticsError('');
      try {
        const response = await fetch('/api/data-center-analytics', {
          method: 'GET',
          headers: {
            'X-Workspace-Id': workspaceCredentials.workspaceId,
            'X-Workspace-Token': workspaceCredentials.token
          }
        });
        const result = await readApiResponse(response);
        if (!response.ok) throw new Error(result.error || 'Could not load analytics');
        if (!cancelled) setAnalytics(result.analytics);
      } catch (error) {
        if (!cancelled) setAnalyticsError(error.message || 'Could not load analytics');
      } finally {
        if (!cancelled) setAnalyticsLoading(false);
      }
    };
    loadAnalytics();
    return () => { cancelled = true; };
  }, [tab, workspaceCredentials, cloudReady, transactions, analyticsRefresh]);

  const setTransactions = updater => setSaved(s => ({ ...s, transactions: typeof updater === 'function' ? updater(s.transactions || []) : updater }));
  const processImportText = async (text, sourceName) => {
    setError(''); setPreview([]); setImportCurrency(''); setMappingDraft(null);
    const detected = detectSourceTypeFromText(text);
    const resolvedSourceType = importSourceType && importSourceType !== 'auto' ? importSourceType : detected.type;
    setImportSourceType(resolvedSourceType);
    try {
      const rows = readRows(text, rules, sourceName);
      setPreview(prepareImportPreview(rows, resolvedSourceType, sourceName, text, transactions, fingerprintOf));
      if (!rows.length) setError('No transaction rows were detected on this sheet. Choose another worksheet or map the columns manually.');
    } catch (parseError) {
      // AI only identifies file structure. Transaction classification stays local and separate.
      let aiMapping = null;
      try {
        const response = await fetch('/api/data-center-recognize', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Workspace-Id': workspaceCredentials?.workspaceId || '',
            'X-Workspace-Token': workspaceCredentials?.token || ''
          },
          body: JSON.stringify({ fileName: sourceName, sample: text.slice(0, 14000) })
        });
        const result = await readApiResponse(response);
        if (response.ok && result.mapping && Number.isInteger(result.mapping.headerRow)) aiMapping = result.mapping;
        else if (!response.ok) console.warn('AI structure recognition unavailable:', result.error || response.status);
      } catch (aiError) {
        console.warn('AI structure recognition unavailable:', aiError);
      }
      if (aiMapping) {
        try {
          const rows = readRows(text, rules, sourceName, aiMapping);
          setPreview(prepareImportPreview(rows, resolvedSourceType, sourceName, text, transactions, fingerprintOf));
          setError('AI identified the file structure. Source type: ' + SOURCE_DETECTION[resolvedSourceType].label + '. Review the preview; operation classification remains separate.');
          return;
        } catch (aiParseError) {
          console.warn('AI mapping did not pass deterministic validation:', aiParseError);
        }
      }
      const table = parseCSV(text.replace(/^\uFEFF/, ''));
      const headerIndex = table.findIndex((row, index) => index < Math.min(table.length - 1, 30) &&
        row.filter(cell => /[A-Za-zА-Яа-яÀ-ÿ]/.test(String(cell))).length >= 2 &&
        row.some(cell => looksLikeDate(cell)) === false);
      if (headerIndex >= 0 && table.length > headerIndex + 1) {
        const headers = table[headerIndex].map((h, i) => String(h || '').trim() || ('Column ' + (i + 1)));
        const dataRows = table.slice(headerIndex + 1);
        const dateGuess = inferColumn(headers, dataRows, 'date');
        const amountGuess = inferColumn(headers, dataRows, 'amount', [dateGuess].filter(i => i >= 0));
        const findGuess = terms => headers.findIndex(h => terms.some(term => norm(h) === norm(term) || norm(h).includes(norm(term))));
        setMappingDraft({
          text, headers, headerIndex,
          mapping: {
            date: fieldIndex(headers, ['date','datum','дата','дата операции']) >= 0 ? fieldIndex(headers, ['date','datum','дата','дата операции']) : dateGuess,
            amount: fieldIndex(headers, ['amount','iznos','сумма','износ']) >= 0 ? fieldIndex(headers, ['amount','iznos','сумма','износ']) : amountGuess,
            debit: findGuess(['debit','duguje','дебет','списание']),
            credit: findGuess(['credit','potražuje','кредит','зачисление']),
            counterparty: findGuess(['counterparty','beneficiary','payer','naziv','контрагент','получатель','плательщик']),
            description: findGuess(['description','purpose','details','описание','назначение','svrha']),
            reference: findGuess(['reference','transaction id','номер операции','poziv na broj']),
            currency: findGuess(['currency','valuta','валюта'])
          }
        });
        setError('Automatic and AI recognition could not confirm the required fields. Map the columns below; nothing has been imported yet.');
      } else {
        setError(parseError.message || 'Could not read this worksheet.');
      }
    }
  };
  const onFile = async event => {
    const file = event.target.files?.[0]; if (!file) return;
    // Source type is auto-detected from the actual file structure. Manual selection remains an override.

    setError(''); setPreview([]); setImportCurrency(''); setMappingDraft(null); setFileName(file.name);
    setExcelSheets([]); setSelectedExcelSheet('');
    try {
      const lowerName = file.name.toLowerCase();
      if (/\.xlsx?$/.test(lowerName) || /\.xlsm$/.test(lowerName)) {
        const workbook = XLSX.read(await file.arrayBuffer(), { type: 'array', cellDates: true });
        const sheets = workbook.SheetNames.map(name => ({
          name,
          text: XLSX.utils.sheet_to_csv(workbook.Sheets[name], { FS: ';', dateNF: 'yyyy-mm-dd', blankrows: false })
        })).filter(sheet => sheet.text.trim());
        if (!sheets.length) throw new Error('No non-empty worksheets were found in this Excel file.');
        setExcelSheets(sheets);
        setSelectedExcelSheet(sheets[0].name);
        await processImportText(sheets[0].text, file.name + ' · ' + sheets[0].name);
      } else {
        const text = await decodeStatementFile(file);
        await processImportText(text, file.name);
      }
    } catch (e) {
      setError(e.message || 'Could not read this file.');
    }
    event.target.value = '';
  };
  const onExcelSheetChange = async name => {
    const sheet = excelSheets.find(item => item.name === name);
    if (!sheet) return;
    setSelectedExcelSheet(name);
    await processImportText(sheet.text, fileName + ' · ' + name);
  };
  const applyColumnMapping = () => {
    if (!mappingDraft) return;
    try {
      const rows = readRows(mappingDraft.text, rules, fileName, { ...mappingDraft.mapping, headerRow: mappingDraft.headerIndex });
      const mappedSourceName = excelSheets.length ? fileName + ' · ' + selectedExcelSheet : fileName;
      const resolvedSourceType = importSourceType && importSourceType !== 'auto' ? importSourceType : detectSourceTypeFromText(mappingDraft.text).type;
      setPreview(prepareImportPreview(rows, resolvedSourceType, mappedSourceName, mappingDraft.text, transactions, fingerprintOf));
      setMappingDraft(null);
      setError('');
    } catch (e) {
      setError((e.message || 'Column mapping is incomplete.') + ' Select a date and either amount or debit/credit columns.');
    }
  };
  const mappingFields = [
    ['date','Date *'], ['amount','Signed amount'], ['debit','Debit / outgoing'], ['credit','Credit / incoming'],
    ['counterparty','Counterparty'], ['description','Description / purpose'], ['reference','Reference / transaction ID'], ['currency','Currency']
  ];
  const fingerprintOf = transactionFingerprint;
  const duplicateCount = preview.filter(t => t.isDuplicate).length;
  const newPreviewCount = preview.length - duplicateCount;
  const commitImport = () => {
    const importId = 'import-' + Date.now();
    const accepted = preview.filter(t => !t.isDuplicate).map(t => ({ ...t, currency: t.currency || importCurrency, fingerprint: fingerprintOf(t), isDuplicate: undefined }));
    const importRecord = {
      id: importId, sourceName: fileName, sourceType: preview[0]?.sourceType || 'other', accountingBasis: preview[0]?.accountingBasis || 'unknown', importedAt: new Date().toISOString(),
      totalRows: preview.length, importedCount: accepted.length, skippedCount: duplicateCount,
      status: 'completed'
    };
    setSaved(s => {
      const existing = s.transactions || [];
      const unique = accepted;
      const record = { ...importRecord, importedCount: unique.length, skippedCount: preview.length - unique.length };
      return {
        ...s,
        transactions: [...existing, ...unique],
        imports: [record, ...(s.imports || []).filter(item => item.id !== record.id)].slice(0, 100)
      };
    });
    setPreview([]); setError('');
    setTab('transactions');
  };
  const persistTransactionChanges = async (nextPayload, action = 'save') => {
    if (!workspaceCredentials || !cloudReady) throw new Error('Neon is not connected for this workspace. The change cannot be confirmed as saved.');
    await savePayloadInBatches(nextPayload, workspaceCredentials, action);
    setSaved(nextPayload);
    setCloudStatus('connected');
    setCloudMessage('Changes saved to Neon PostgreSQL in verified batches.');
  };
  const updateTransaction = async (id, patch, learn = false) => {
    const current = transactions.find(t => t.id === id); if (!current) return;
    const next = { ...current, ...patch, status: 'classified', confidence: learn ? 'Rule' : 'Confirmed' };
    let nextRules = rules;
    let nextTransactions = transactions.map(t => t.id === id ? next : t);
    if (learn) {
      const rule = createCounterpartyRule(next, next.category, next.role);
      nextRules = [...rules.filter(r => r.key !== rule.key), rule];
      nextTransactions = applyCounterpartyRule(transactions, rule).transactions;
    }
    const nextPayload = { ...saved, transactions: nextTransactions, rules: nextRules };
    setCloudStatus('saving');
    try {
      await persistTransactionChanges(nextPayload, 'confirm-one');
      setError('');
    } catch (error) {
      setCloudStatus('offline');
      setCloudMessage(error.message);
      setError(error.message);
    }
  };
  const confirmAllTransactions = async () => {
    if (!transactions.length) return;
    const confirmedTransactions = transactions.map(t => ({
      ...t,
      status: 'classified',
      confidence: 'Confirmed'
    }));
    const nextPayload = { ...saved, transactions: confirmedTransactions };
    setCloudStatus('saving');
    setCloudMessage(`Saving confirmation of all ${transactions.length} operations to Neon PostgreSQL…`);
    try {
      await persistTransactionChanges(nextPayload, 'confirm-all');
      setError('');
      setCloudMessage(`All ${transactions.length} operations confirmed and saved to Neon PostgreSQL.`);
    } catch (error) {
      setCloudStatus('offline');
      setCloudMessage(error.message || 'Bulk confirmation failed. Nothing was reported as saved.');
      setError(error.message || 'Bulk confirmation failed.');
    }
  };
  const addManual = e => {
    e.preventDefault();
    const amount = Math.abs(parseAmount(manual.amount)) * (manual.direction === 'income' ? 1 : -1);
    if (!manual.currency) { setError('Select the transaction currency before adding it.'); return; }
    const row = classify({ ...manual, id: 'manual-' + Date.now(), amount, currency: manual.currency, source: 'Manual entry', sourceType: 'other', accountingBasis: 'unknown', reference: '', original: [], direction: manual.direction }, rules);
    setTransactions(old => [...old, { ...row, category: manual.category, status: manual.category === 'Needs review' ? 'review' : 'classified', confidence: 'Confirmed' }]);
    setManual(v => ({ ...v, counterparty: '', description: '', amount: '' }));
    setTab('transactions');
  };
  const filtered = transactions.filter(t => filter === 'all' || (filter === 'review' ? t.status === 'review' : filter === 'income' ? t.amount > 0 : t.amount < 0));
  const exportCSV = () => {
    const rows = [['Date','Counterparty','Role','Description','Amount','Currency','Category','Accounting basis','Source type','Status','Source'], ...transactions.map(t => [t.date,t.counterparty,ROLE_LABELS[t.role] || t.role,t.description,t.amount,t.currency,t.category,BASIS_LABELS[t.accountingBasis] || BASIS_LABELS.unknown,SOURCE_TYPES[t.sourceType]?.label || 'Manual / legacy',t.status,t.source])];
    const csv = rows.map(r => r.map(v => '"' + String(v ?? '').replace(/"/g,'""') + '"').join(',')).join('\r\n');
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    const a = document.createElement('a'); a.href = url; a.download = 'nifinance-classified-transactions.csv'; a.click(); URL.revokeObjectURL(url);
  };
  return <><AppNavigation /><main className="dc-page">
    <header className="dc-topbar"><a className="dc-brand" href="/"><span className="dc-mark">N</span><span>NIFINANCE <i>SOLUTION</i></span></a><div className={"dc-status " + cloudStatus}><span /> {cloudStatus === "connected" ? "NEON SYNC / SAVED" : cloudStatus === "saving" ? "NEON SYNC / SAVING" : cloudStatus === "connecting" ? "CONNECTING TO NEON" : "LOCAL CACHE / OFFLINE"}</div><a className="dc-back" href="/universe-3">BACK TO UNIVERSE ↗</a></header>
    <section className="dc-hero"><div><div className="dc-eyebrow">DATA INFRASTRUCTURE / 01</div><h1>From raw data<br/><em>to business meaning.</em></h1><p>Import financial transactions. Identify counterparties. Build a consistent management view — with uncertain decisions kept visible.</p></div><div className="dc-hero-orb"><span /><i /><b>DATA<br/>INTELLIGENCE</b></div></section>
    <section className="dc-stats"><div><span>IMPORTED OPERATIONS</span><strong>{transactions.length.toLocaleString()}</strong><small>{cloudStatus==='connected'?'Synced with Neon PostgreSQL':'Browser cache / cloud status above'}</small></div><div><span>COUNTERPARTIES</span><strong>{counterparties.length.toLocaleString()}</strong><small>Generated from transaction history</small></div><div><span>RULES LEARNED</span><strong>{rules.length.toLocaleString()}</strong><small>Confirmed classification patterns</small></div><div className={reviewCount ? 'dc-stat-alert' : ''}><span>NEEDS REVIEW</span><strong>{reviewCount.toLocaleString()}</strong><small>Unconfirmed classifications</small></div></section>
    {cloudStatus === "offline" && <div className="dc-cloud-warning"><b>CLOUD STORAGE UNAVAILABLE</b><span>{cloudMessage}{/database connection is not configured|DATABASE_NOT_CONFIGURED/i.test(cloudMessage) ? ' Check that DATABASE_URL is configured in Vercel.' : ''} Avoid importing sensitive financial data until cloud storage is connected.</span></div>}
    {cloudStatus === "connected" && <div className="dc-cloud-note"><span className="dc-pulse"/> {cloudMessage} This prototype uses a private workspace token stored in this browser.</div>}
    <section className="dc-workspace">
      <aside className="dc-sidebar"><div className="dc-section-tag">WORKSPACE</div>{[['transactions','01','Transactions'],['analytics','02','Universe Core'],['counterparties','03','Counterparties'],['rules','04','Classification rules'],['manual','05','Add operation']].map(([id,num,label])=><button key={id} className={tab===id?'active':''} onClick={()=>setTab(id)}><span>{num}</span>{label}{id==='transactions'&&reviewCount>0&&<b>{reviewCount}</b>}</button>)}<div className="dc-sidebar-note"><span className="dc-pulse"/> CLASSIFICATION ENGINE ONLINE<small>Rule-based prototype · no external AI calls</small></div></aside>
      <div className="dc-main">
        {tab === 'analytics' && <><div className="dc-panel-head"><div><div className="dc-section-tag">UNIVERSE CORE / ANALYTICS ENGINE</div><h2>Business pulse</h2><p>Source-aware analytics from saved operations. Cash movement and accrual records stay separate.</p></div><button className="dc-btn secondary" onClick={()=>setAnalyticsRefresh(value=>value+1)} disabled={analyticsLoading}>REFRESH ANALYSIS ↻</button></div>
          {analyticsLoading && <div className="dc-empty"><h3>Analyzing source data…</h3><p>Calculating totals, data quality and review signals from the saved ledger.</p></div>}
          {analyticsError && <div className="dc-error" role="alert">{analyticsError}</div>}
          {!analyticsLoading && analytics && <>
            <div className="dc-stats">
              <div><span>CASH INFLOWS</span><strong>{analytics.cash.inflows===null?'SEE BY CURRENCY':analytics.cash.inflows.toLocaleString(undefined,{maximumFractionDigits:2})}</strong><small>{analytics.cash.transactionCount} cash-basis records</small></div>
              <div><span>CASH OUTFLOWS</span><strong>{analytics.cash.outflows===null?'SEE BY CURRENCY':analytics.cash.outflows.toLocaleString(undefined,{maximumFractionDigits:2})}</strong><small>Transfers and loan principal excluded</small></div>
              <div><span>NET CASH MOVEMENT</span><strong className={analytics.cash.netCashMovement>=0?'positive':'negative'}>{analytics.cash.netCashMovement===null?'SEE BY CURRENCY':analytics.cash.netCashMovement.toLocaleString(undefined,{maximumFractionDigits:2})}</strong><small>Not the same as profit</small></div>
              <div className={analytics.dataScope.reviewCount||analytics.dataScope.unconfirmedBasisCount?'dc-stat-alert':''}><span>DATA NEEDS ATTENTION</span><strong>{analytics.dataScope.reviewCount + analytics.dataScope.unconfirmedBasisCount}</strong><small>{analytics.dataScope.reviewCount} review · {analytics.dataScope.unconfirmedBasisCount} basis unknown</small></div>
            </div>
            <div className="dc-preview"><div><b>DATA RELIABILITY / {analytics.dataScope.transactionCount} RECORDS</b><span>Period: {analytics.dataScope.dateRange.from||'—'} to {analytics.dataScope.dateRange.to||'—'} · Currencies: {analytics.dataScope.currencies.join(', ')||'not specified'} · {analytics.dataScope.missingDateCount||0} dates not recognized</span></div><div className="dc-actions"><button className="dc-btn secondary" onClick={()=>setTab('transactions')}>REVIEW SOURCE RECORDS ↗</button></div></div>
            <div className="dc-panel-head"><div><div className="dc-section-tag">MANAGEMENT P&L</div><h2>{analytics.managementPnl.status==='unavailable'?'Not enough accrual data':analytics.managementPnl.status==='multi_currency'?'Separate currencies before P&L':'Provisional accrual summary'}</h2><p>{analytics.managementPnl.note}</p></div><span className="dc-count">{analytics.managementPnl.status.toUpperCase()}</span></div>
            {analytics.managementPnl.status==='provisional' && <div className="dc-stats"><div><span>ACCRUAL INFLOWS</span><strong>{analytics.managementPnl.income.toLocaleString(undefined,{maximumFractionDigits:2})}</strong><small>Accrual basis only</small></div><div><span>ACCRUAL OUTFLOWS</span><strong>{analytics.managementPnl.expenses.toLocaleString(undefined,{maximumFractionDigits:2})}</strong><small>Needs chart-of-accounts validation</small></div><div><span>PROVISIONAL RESULT</span><strong>{analytics.managementPnl.netResultBeforeValidatedAdjustments.toLocaleString(undefined,{maximumFractionDigits:2})}</strong><small>Not final accounting profit</small></div><div><span>INTEREST EXPENSE</span><strong>{analytics.managementPnl.interestExpense.toLocaleString(undefined,{maximumFractionDigits:2})}</strong><small>Shown separately from loan principal</small></div></div>}
            <div className="dc-panel-head"><div><div className="dc-section-tag">SIGNALS / EXPLAINABLE FINDINGS</div><h2>What needs attention</h2><p>Signals describe the available records; they do not claim causality without evidence.</p></div><span className="dc-count">{analytics.alerts.length} SIGNALS</span></div>
            {!analytics.alerts.length?<div className="dc-empty"><h3>No data-quality signals detected</h3><p>This does not mean the data is complete; review the source coverage and accounting mappings.</p></div>:<div className="dc-counterparty-grid">{analytics.alerts.map((a,i)=><article className="dc-counterparty" key={a.code||i}><div className="dc-counterparty-top"><span className="dc-section-tag">{a.severity.toUpperCase()} / {a.code}</span>{a.count!==undefined&&<span className="dc-confidence suggested">{a.count}</span>}</div><h3>{a.title}</h3><p>{a.explanation}</p>{a.category&&<div className="dc-counterparty-stats"><div><small>CATEGORY</small><b>{a.category}</b></div><div><small>AMOUNT</small><b>{Number(a.amount).toLocaleString(undefined,{maximumFractionDigits:2})}</b></div></div>}</article>)}</div>}
            <div className="dc-panel-head"><div><div className="dc-section-tag">CASH BASIS / MONTHLY</div><h2>Cash movement by month</h2><p>Amounts are not converted between currencies. Confirm the currency scope before comparing totals.</p></div></div>
            {!analytics.cash.monthly.length?<div className="dc-empty"><h3>No dated cash-basis transactions</h3><p>Import a bank statement with source type “Bank statement · cash” to build this view.</p></div>:<div className="dc-table-wrap"><table className="dc-ledger"><thead><tr><th>CURRENCY</th><th>MONTH</th><th>INFLOWS</th><th>OUTFLOWS</th><th>NET MOVEMENT</th><th>RECORDS</th></tr></thead><tbody>{analytics.cash.monthly.map(m=><tr key={`${m.currency}-${m.month}`}><td>{m.currency}</td><td><b>{m.month}</b></td><td className="positive">{m.inflows.toLocaleString(undefined,{maximumFractionDigits:2})}</td><td className="negative">{m.outflows.toLocaleString(undefined,{maximumFractionDigits:2})}</td><td className={m.net>=0?'positive':'negative'}>{m.net.toLocaleString(undefined,{maximumFractionDigits:2})}</td><td>{m.count}</td></tr>)}</tbody></table></div>}
            <div className="dc-panel-head"><div><div className="dc-section-tag">CASH BASIS / CATEGORIES</div><h2>Largest classified outflows</h2><p>Internal transfers and loan principal are separated from operating category totals.</p></div></div>
            {!analytics.cash.categories.length?<div className="dc-empty"><h3>No classified cash categories</h3><p>Check the source basis and transaction classifications.</p></div>:<div className="dc-table-wrap"><table className="dc-ledger"><thead><tr><th>CURRENCY</th><th>CATEGORY</th><th>OUTFLOWS</th><th>INFLOWS</th><th>NET</th><th>RECORDS</th></tr></thead><tbody>{analytics.cash.categories.slice(0,20).map(c=><tr key={`${c.currency}-${c.category}`}><td>{c.currency}</td><td><b>{c.category}</b></td><td className="negative">{c.expense.toLocaleString(undefined,{maximumFractionDigits:2})}</td><td className="positive">{c.income.toLocaleString(undefined,{maximumFractionDigits:2})}</td><td className={c.net>=0?'positive':'negative'}>{c.net.toLocaleString(undefined,{maximumFractionDigits:2})}</td><td>{c.count}</td></tr>)}</tbody></table></div>}
            <div className="dc-panel-head"><div><div className="dc-section-tag">FINANCING / SEPARATE VIEW</div><h2>Loan principal</h2><p>Principal is financing, not operating revenue or expense.</p></div></div><div className="dc-stats"><div><span>LOAN PROCEEDS</span><strong>{analytics.cash.financing.loanProceeds===null?'SEE BY CURRENCY':analytics.cash.financing.loanProceeds.toLocaleString(undefined,{maximumFractionDigits:2})}</strong></div><div><span>PRINCIPAL REPAYMENTS</span><strong>{analytics.cash.financing.principalRepayments===null?'SEE BY CURRENCY':analytics.cash.financing.principalRepayments.toLocaleString(undefined,{maximumFractionDigits:2})}</strong></div><div><span>UNCONFIRMED BASIS</span><strong>{analytics.dataScope.unconfirmedBasisCount}</strong><small>Excluded from totals</small></div><div><span>ACCRUAL RECORDS</span><strong>{analytics.dataScope.accrualCount}</strong><small>Shown separately from cash</small></div></div>
          </>}
        </>}
        {tab === 'transactions' && <><div className="dc-panel-head"><div><div className="dc-section-tag">FINANCIAL DATA / LEDGER</div><h2>Transaction ledger</h2><p>Every category remains traceable to the imported source row.</p></div><div className="dc-actions"><button className="dc-btn secondary" onClick={confirmAllTransactions} disabled={!transactions.length || cloudStatus === 'saving'}>CONFIRM ALL ({transactions.length})</button><button className="dc-btn secondary" onClick={exportCSV} disabled={!transactions.length}>EXPORT CSV ↓</button><select aria-label="Import source type" value={importSourceType} onChange={e=>setImportSourceType(e.target.value)}><option value="auto">AUTO-DETECT SOURCE</option><option value="bank_statement">Bank statement · cash</option><option value="accounting_journal">1C / accounting journal · accrual</option><option value="other">Other / not confirmed</option></select><button className="dc-btn primary" onClick={()=>inputRef.current?.click()}>＋ IMPORT FILE</button><input ref={inputRef} type="file" accept=".csv,.txt,.xlsx,.xls,.xlsm,text/csv,text/plain,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel" hidden onChange={onFile}/></div></div>
          {excelSheets.length > 1 && <div className="dc-preview dc-excel-sheet-picker"><label><b>EXCEL WORKSHEET</b><select value={selectedExcelSheet} onChange={e=>onExcelSheetChange(e.target.value)}>{excelSheets.map(sheet=><option key={sheet.name} value={sheet.name}>{sheet.name}</option>)}</select></label><span>{excelSheets.length} non-empty worksheets found. Choose the sheet containing transaction rows; only the selected sheet will be previewed.</span></div>}
          <div className="dc-filterbar">{[['all','All operations'],['review','Needs review'],['income','Income'],['expense','Expenses']].map(([id,label])=><button key={id} className={filter===id?'active':''} onClick={()=>setFilter(id)}>{label}{id==='review'&&reviewCount>0?<b>{reviewCount}</b>:null}</button>)}</div>
          {error&&<div className="dc-error" role="alert">{error}</div>}
          {mappingDraft&&<div className="dc-preview dc-column-mapping">
            <div><b>MAP CSV COLUMNS / {fileName}</b><span>Automatic recognition was uncertain. Select the matching columns. Required: Date and either Signed amount or Debit/Credit. No data is imported until you confirm the preview.</span></div>
            <div className="dc-manual-form">{mappingFields.map(([key,label])=><label key={key}>{label}<select value={mappingDraft.mapping[key] ?? -1} onChange={e=>setMappingDraft(d=>({...d,mapping:{...d.mapping,[key]:Number(e.target.value)}}))}>
              <option value={-1}>— Not mapped —</option>{mappingDraft.headers.map((header,index)=><option key={index} value={index}>{header}</option>)}
            </select></label>)}</div>
            <div className="dc-actions"><button className="dc-btn secondary" onClick={()=>{setMappingDraft(null);setError('');}}>CANCEL</button><button className="dc-btn primary" onClick={applyColumnMapping}>APPLY MAPPING & PREVIEW</button></div>
          </div>}
                    {preview.length>0&&<div className="dc-preview"><div><b>IMPORT PREVIEW / {fileName}</b><span>{preview.length} rows detected · {newPreviewCount} new · {duplicateCount} duplicates will be skipped · {preview.filter(t=>t.status==='review'&&!t.isDuplicate).length} need review</span></div><div className="dc-actions"><button className="dc-btn secondary" onClick={()=>setPreview([])}>CANCEL</button><button className="dc-btn primary" onClick={commitImport} disabled={newPreviewCount===0||preview.some(t=>!t.currency)&&!importCurrency}>IMPORT {newPreviewCount} NEW ROWS</button></div><div className="dc-preview-table"><table><thead><tr><th>Date</th><th>Counterparty</th><th>Amount</th><th>Currency</th><th>Suggested category</th><th>Confidence</th><th>Import check</th></tr></thead><tbody>{preview.slice(0,8).map(t=><tr key={t.id}><td>{t.date}</td><td>{t.counterparty}</td><td className={t.amount>0?'positive':'negative'}>{t.amount.toLocaleString(undefined,{maximumFractionDigits:2})}</td><td>{t.currency || (importCurrency || 'NEEDS CONFIRMATION')}</td><td>{t.category}</td><td><span className={'dc-confidence '+t.confidence.toLowerCase()}>{t.confidence}</span></td><td><span className={'dc-confidence '+(t.isDuplicate?'low':'high')}>{t.isDuplicate?'DUPLICATE':'NEW'}</span></td></tr>)}</tbody></table>{preview.length>8&&<small>Showing 8 of {preview.length} rows</small>}</div>{preview.some(t=>!t.currency)&&<div className="dc-currency-confirm"><div><b>Currency could not be confirmed from the source</b><span>{preview.find(t=>!t.currency)?.currencyEvidence || 'No reliable currency marker found'}. The system will not guess. Confirm the currency to continue.</span></div><label>DOCUMENT CURRENCY<select value={importCurrency} onChange={e=>setImportCurrency(e.target.value)}><option value="">Select currency…</option>{CURRENCY_OPTIONS.map(code=><option key={code} value={code}>{code}</option>)}</select></label></div>}</div>}
          {(saved.imports||[]).length>0&&<div className="dc-import-history"><div className="dc-section-tag">IMPORT HISTORY / LAST 5</div>{(saved.imports||[]).slice(0,5).map(item=><div className="dc-import-row" key={item.id}><div><b>{item.sourceName||'Imported file'}</b><small>{item.importedAt?new Date(item.importedAt).toLocaleString():''}</small></div><span>{item.importedCount} added</span><span>{item.skippedCount} skipped</span></div>)}</div>}
          <div className="dc-table-wrap">{filtered.length===0?<div className="dc-empty"><div>↳</div><h3>{transactions.length?'No operations match this filter':'Your ledger starts with a file.'}</h3><p>Upload a bank statement or Excel workbook to preview detected columns, classify transactions and create counterparty records.</p><button className="dc-btn primary" onClick={()=>inputRef.current?.click()}>IMPORT FIRST FILE</button></div>:<table className="dc-ledger"><thead><tr><th>DATE / SOURCE</th><th>COUNTERPARTY</th><th>TYPE</th><th>AMOUNT</th><th>CATEGORY</th><th>CONFIDENCE</th><th>ACTION</th></tr></thead><tbody>{filtered.slice().reverse().map(t=><tr key={t.id}><td><b>{t.date||'—'}</b><small>{t.source}</small><small>{BASIS_LABELS[t.accountingBasis] || BASIS_LABELS.unknown}</small></td><td><b>{t.counterparty}</b><small>{t.description}</small></td><td><span className={'dc-direction '+(t.amount>0?'income':'expense')}>{t.amount>0?'INCOME':'OUTFLOW'}</span><small>{ROLE_LABELS[t.role]||'Unconfirmed'}</small></td><td className={'dc-amount '+(t.amount>0?'positive':'negative')}>{t.amount>0?'+':''}{t.amount.toLocaleString(undefined,{maximumFractionDigits:2})} <small>{t.currency}</small></td><td><select value={t.category} onChange={e=>updateTransaction(t.id,{category:e.target.value},false)}>{CATEGORIES.map(c=><option key={c}>{c}</option>)}</select><select value={t.role} onChange={e=>updateTransaction(t.id,{role:e.target.value},false)}>{Object.entries(ROLE_LABELS).map(([v,l])=><option key={v} value={v}>{l}</option>)}</select></td><td><span className={'dc-confidence '+String(t.confidence).toLowerCase()}>{t.confidence}</span>{t.status==='review'&&<small className="dc-review-label">Review needed</small>}</td><td><button className="dc-mini-action" title="Confirm this classification" onClick={()=>updateTransaction(t.id,{category:t.category,role:t.role},false)}>CONFIRM</button><button className="dc-mini-action learn" title="Save a direction-specific rule for this counterparty" disabled={t.role==='unknown'||!t.counterparty||!Number(t.amount)} onClick={()=>updateTransaction(t.id,{category:t.category,role:t.role},true)}>SAVE RULE</button></td></tr>)}</tbody></table>}</div>
        </>}
        {tab === 'counterparties' && <><div className="dc-panel-head"><div><div className="dc-section-tag">MASTER DATA / DIRECTORY</div><h2>Counterparty directory</h2><p>Built automatically from imported transactions. Roles can overlap.</p></div><span className="dc-count">{counterparties.length} RECORDS</span></div>{!counterparties.length?<div className="dc-empty"><h3>No counterparties yet</h3><p>Import a CSV statement. The system will create directory candidates from transaction names.</p></div>:<div className="dc-counterparty-grid">{counterparties.map(c=><article className="dc-counterparty" key={c.key}><div className="dc-counterparty-top"><span className="dc-avatar">{(c.name[0]||'?').toUpperCase()}</span><span className="dc-confidence suggested">{c.count} OPS</span></div><h3>{c.name}</h3><div className="dc-role-list">{c.roles.map(r=><span key={r}>{ROLE_LABELS[r]||r}</span>)}</div><div className="dc-counterparty-stats"><div><small>RECEIVED</small><b className="positive">{c.incoming.toLocaleString(undefined,{maximumFractionDigits:2})}</b></div><div><small>PAID</small><b className="negative">{c.outgoing.toLocaleString(undefined,{maximumFractionDigits:2})}</b></div></div><small className="dc-category-list">{c.categories.join(' · ')}</small></article>)}</div>}</>}
        {tab === 'rules' && <><div className="dc-panel-head"><div><div className="dc-section-tag">LEARNING / DECISION HISTORY</div><h2>Classification rules</h2><p>Rules saved from your confirmed decisions are applied to future imports.</p></div><span className="dc-count">{rules.length} RULES</span></div>{!rules.length?<div className="dc-empty"><h3>No saved rules yet</h3><p>In Transactions, adjust a category and role, then choose SAVE RULE. Matching future transactions will reuse that decision.</p><button className="dc-btn secondary" onClick={()=>setTab('transactions')}>OPEN TRANSACTIONS ↗</button></div>:<div className="dc-table-wrap"><table className="dc-ledger"><thead><tr><th>COUNTERPARTY MATCH</th><th>ROLE</th><th>CATEGORY</th><th>LAST UPDATED</th><th></th></tr></thead><tbody>{rules.map(r=><tr key={r.key}><td><b>{r.counterparty}</b><small>Exact normalized name match</small></td><td>{ROLE_LABELS[r.role]||r.role}</td><td>{r.category}</td><td>{new Date(r.updatedAt).toLocaleDateString()}</td><td><button className="dc-mini-action" onClick={()=>setSaved(s=>({...s,rules:s.rules.filter(x=>x.key!==r.key)}))}>DELETE RULE</button></td></tr>)}</tbody></table></div>}</>}
        {tab === 'manual' && <><div className="dc-panel-head"><div><div className="dc-section-tag">MANUAL ENTRY / LEDGER</div><h2>Add an operation</h2><p>Enter a transaction not present in a source file.</p></div></div><form className="dc-manual-form" onSubmit={addManual}><label>Operation date<input type="date" value={manual.date} onChange={e=>setManual(s=>({...s,date:e.target.value}))} required/></label><label>Direction<select value={manual.direction} onChange={e=>setManual(s=>({...s,direction:e.target.value}))}><option value="expense">Expense / outgoing</option><option value="income">Income / incoming</option></select></label><label>Counterparty<input value={manual.counterparty} onChange={e=>setManual(s=>({...s,counterparty:e.target.value}))} placeholder="Company or person" required/></label><label>Amount<input type="number" step="0.01" min="0.01" value={manual.amount} onChange={e=>setManual(s=>({...s,amount:e.target.value}))} placeholder="0.00" required/></label><label>Currency<select value={manual.currency} onChange={e=>setManual(s=>({...s,currency:e.target.value}))} required><option value="">Select currency…</option>{CURRENCY_OPTIONS.map(code=><option key={code} value={code}>{code}</option>)}</select></label><label className="wide">Description / payment purpose<input value={manual.description} onChange={e=>setManual(s=>({...s,description:e.target.value}))} placeholder="Invoice, tax, service, transfer…"/></label><label className="wide">Category<select value={manual.category} onChange={e=>setManual(s=>({...s,category:e.target.value}))}>{CATEGORIES.map(c=><option key={c}>{c}</option>)}</select></label><div className="dc-manual-foot"><p>Manual entries sync to your workspace when cloud storage is connected; a browser cache is also kept.</p><button className="dc-btn primary" type="submit">＋ ADD OPERATION</button></div></form></>}
      </div>
    </section>
    <footer className="dc-footer"><span>NIFINANCE SOLUTION / DATA CENTER</span><span>RAW SOURCE → NORMALIZED RECORD → VERIFIED DECISION</span><span>NEON WORKSPACE · NO BANK CONNECTION</span></footer>
  </main></>;
}
