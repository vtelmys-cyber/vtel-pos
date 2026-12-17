// ============================================================================
// VTEL POS — Day Book, Tally Accounts Master (Cascade Rename), 3-Way Scope,
// Ledgers, Editable FY Opening Balances & Annual Carry-Forward Rollover
// ============================================================================
import { supabase, isConfigured } from '../config/supabase.js';
import {
  DEFAULT_LEDGER_ACCOUNTS,
  GROUP_NATURE_TO_TALLY,
  getMergedAccountGroups,
  getMergedLedgerAccounts,
  getEffectiveBookScope,
  matchesBookScope,
  hasFeatureAccess,
  saveAppSettings
} from '../modules/settings.js';
import { computeFinancialStatements } from '../modules/gst-accounts.js';
import {
  downloadTemplate,
  dryRunValidateImport,
  commitBulkImport,
  exportReorderEngineFiles
} from '../modules/import-export.js';

function esc(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function num(val, fallback = 0) {
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function round2(val) {
  return Math.round(num(val, 0) * 100) / 100;
}

function supName(s) {
  return String(s?.name || s?.supplier_name || 'Unnamed Supplier').trim();
}

function getFyBounds(fy = '2026-27') {
  const m = String(fy || '').match(/^(\d{4})-(\d{2})$/);
  const startYr = m ? parseInt(m[1], 10) : new Date().getMonth() >= 3 ? new Date().getFullYear() : new Date().getFullYear() - 1;
  return {
    fy: `${startYr}-${String((startYr + 1) % 100).padStart(2, '0')}`,
    start: `${startYr}-04-01`,
    end: `${startYr + 1}-03-31`,
    nextFy: `${startYr + 1}-${String((startYr + 2) % 100).padStart(2, '0')}`
  };
}

function extractMissingCol(errMsg = '') {
  const msg = String(errMsg || '');
  let m = msg.match(/Could not find the '([^']+)' column/i);
  if (m) return m[1];
  m = msg.match(/column\s+(?:"?\w+"?\.)?"?([a-zA-Z0-9_]+)"?\s+does not exist/i);
  if (m) return m[1];
  return null;
}

async function safeInsert(tableName, payload) {
  const body = { ...payload };
  let tries = 0;
  while (tries < 10) {
    tries += 1;
    const { data, error } = await supabase.from(tableName).insert(body).select().single();
    if (!error) return { data, error: null };
    const missing = extractMissingCol(error.message);
    if (missing && Object.prototype.hasOwnProperty.call(body, missing)) {
      if (tableName === 'suppliers' && missing === 'name' && body.supplier_name === undefined) {
        body.supplier_name = body.name;
      }
      delete body[missing];
      continue;
    }
    return { data: null, error };
  }
  return { data: null, error: new Error(`Insert failed on ${tableName}`) };
}

async function safeUpdate(tableName, id, payload) {
  const body = { ...payload };
  let tries = 0;
  while (tries < 10) {
    tries += 1;
    if (!Object.keys(body).length) return { data: null, error: null };
    const { data, error } = await supabase.from(tableName).update(body).eq('id', id).select();
    if (!error) return { data: data?.[0] || null, error: null };
    const missing = extractMissingCol(error.message);
    if (missing && Object.prototype.hasOwnProperty.call(body, missing)) {
      if (tableName === 'suppliers' && missing === 'name' && body.supplier_name === undefined) {
        body.supplier_name = body.name;
      }
      delete body[missing];
      continue;
    }
    return { data: null, error };
  }
  return { data: null, error: new Error(`Update failed on ${tableName}`) };
}

function scopeLabel(scope) {
  if (scope === 'GST_STATUTORY') return 'GST Statutory Accounts (All)';
  if (scope === 'NON_GST') return 'Non-GST Accounts (Full)';
  return 'Combined Accounts (Full)';
}

function buildStatementsFallback({ journalLines = [], openingRows = [], receivablesTotal = 0, payablesTotal = 0, stockValue = 0 }) {
  const map = new Map();
  const touch = (head, group = 'EXPENSE') => {
    const k = String(head || 'Unmapped').trim();
    if (!map.has(k)) map.set(k, { account_head: k, account_group: String(group || 'EXPENSE').toUpperCase(), debit: 0, credit: 0 });
    return map.get(k);
  };

  for (const op of openingRows) {
    const amt = Math.max(0, num(op.amount, 0));
    if (amt <= 0) continue;
    const row = touch(op.account_head, op.group);
    if (op.type === 'CR') row.credit += amt;
    else row.debit += amt;
  }

  for (const jl of journalLines) {
    const row = touch(jl.account_head, jl.account_group);
    row.debit += num(jl.debit_amount, 0);
    row.credit += num(jl.credit_amount, 0);
  }

  if (receivablesTotal > 0 && !map.has('Sundry Debtors')) {
    touch('Sundry Debtors', 'ASSET').debit += receivablesTotal;
  }
  if (payablesTotal > 0 && !map.has('Sundry Creditors')) {
    touch('Sundry Creditors', 'LIABILITY').credit += payablesTotal;
  }
  if (stockValue > 0 && !map.has('Stock-in-Hand')) {
    touch('Stock-in-Hand', 'ASSET').debit += stockValue;
  }

  const trialRows = Array.from(map.values()).map((r) => ({
    ...r,
    debit: round2(r.debit),
    credit: round2(r.credit)
  }));
  const sumDr = round2(trialRows.reduce((s, r) => s + r.debit, 0));
  const sumCr = round2(trialRows.reduce((s, r) => s + r.credit, 0));

  const income = trialRows.filter((r) => r.account_group === 'INCOME').reduce((s, r) => s + (r.credit - r.debit), 0);
  const expense = trialRows.filter((r) => r.account_group === 'EXPENSE').reduce((s, r) => s + (r.debit - r.credit), 0);
  const netProfit = round2(income - expense);

  return { trialRows, sumDr, sumCr, totalIncome: round2(income), totalExpense: round2(expense), netProfit };
}

export async function renderAccountsDayBookWorkspace(
  ws,
  { session, appSettings = {}, catalog = [], bookScope = null, activeFy = null, refreshCatalog, onSettingsUpdated, initialTab = 'DAYBOOK' }
) {
  const effectiveScope = bookScope || getEffectiveBookScope(session, appSettings);
  const fyInfo = getFyBounds(activeFy || appSettings.active_fy || '2026-27');

  const canDaybookEdit = hasFeatureAccess(session, 'accounts.daybook_edit_void', appSettings);
  const canGroupsCrud = hasFeatureAccess(session, 'accounts.master_groups_crud', appSettings);
  const canGlCrud = hasFeatureAccess(session, 'accounts.master_gl_crud', appSettings);
  const canCustCrud = hasFeatureAccess(session, 'accounts.master_customer_crud', appSettings);
  const canSupCrud = hasFeatureAccess(session, 'accounts.master_supplier_crud', appSettings);
  const canReceipts = hasFeatureAccess(session, 'accounts.receipts_payouts', appSettings);
  const canSuspense = hasFeatureAccess(session, 'accounts.bank_suspense', appSettings);
  const canContraJv = hasFeatureAccess(session, 'accounts.contra_journal', appSettings);
  const canLedgers = hasFeatureAccess(session, 'accounts.ledgers_statements', appSettings);
  const canOpeningEdit = hasFeatureAccess(session, 'accounts.opening_balance_edit', appSettings) || hasFeatureAccess(session, 'reports.fy_rollover_edit', appSettings);
  const canRolloverExec = hasFeatureAccess(session, 'reports.fy_rollover_execute', appSettings);
  const canExcel = hasFeatureAccess(session, 'accounts.excel_import_export', appSettings);
  const canRenameCategories = session?.role === 'ADMIN' || canGlCrud;

  const priceLabels = appSettings?.price_list_names || {
    DEFAULT: 'Default Price',
    TRADE_A: 'Super Distributors',
    TRADE_B: 'Micro Distributors',
    TRADE_C: 'Gold Customers',
    TRADE_D: 'Silver Customers',
    RETAIL: 'Retail Customers'
  };

  const TABS = [
    { id: 'DAYBOOK', label: 'Daily Day Book' },
    { id: 'ACCOUNTS_MASTER', label: 'Accounts Master (+ Rename)' },
    ...(canReceipts || canSuspense ? [{ id: 'RECEIPTS_PAYOUTS', label: 'Receipts, Suspense & Payouts' }] : []),
    ...(canContraJv ? [{ id: 'CONTRA_JOURNAL', label: 'Contra & Journal Vouchers' }] : []),
    ...(canLedgers ? [{ id: 'LEDGER_STATEMENTS', label: 'Ledgers, Trial Balance & P&L' }] : []),
    ...(canOpeningEdit || canRolloverExec ? [{ id: 'OPENING_ROLLOVER', label: 'FY Opening & Carry-Forward' }] : []),
    ...(canExcel ? [{ id: 'EXCEL_IO', label: 'Excel Import / Export' }] : [])
  ];

  let activeTab = TABS.some((t) => t.id === initialTab) ? initialTab : TABS[0].id;
  let daybookDate = new Date().toISOString().slice(0, 10);
  let daybookTypeFilter = 'ALL';
  let daybookSearch = '';

  let customGroups = Array.isArray(appSettings.custom_account_groups) ? JSON.parse(JSON.stringify(appSettings.custom_account_groups)) : [];
  let customAccounts = Array.isArray(appSettings.custom_accounts) ? JSON.parse(JSON.stringify(appSettings.custom_accounts)) : [];
  let fyOpeningOverrides = appSettings.fy_opening_overrides && typeof appSettings.fy_opening_overrides === 'object'
    ? JSON.parse(JSON.stringify(appSettings.fy_opening_overrides))
    : {};
  let fyClosedYears = Array.isArray(appSettings.fy_closed_years) ? [...appSettings.fy_closed_years] : [];

  let customers = [];
  let suppliers = [];
  let suspenseRows = [];
  let journalVouchers = [];
  let daybookEvents = [];
  let productsList = Array.isArray(catalog) ? [...catalog] : [];

  // Accounts Master state
  let masterSubTab = 'GROUPS'; // GROUPS | GL_HEADS | CATEGORIES | CUSTOMERS | SUPPLIERS
  let masterSearch = '';
  let custTierFilter = 'ALL';
  let custBalFilter = 'ALL';
  let supHubFilter = 'ALL';
  let supBalFilter = 'ALL';

  // Contra & Journal draft state
  let jvDate = new Date().toISOString().slice(0, 10);
  let jvNarration = '';
  let jvStatutory = effectiveScope !== 'NON_GST';
  let jvLines = [
    { account: 'Cash Drawer', group_name: 'ASSET', dr: 0, cr: 0 },
    { account: 'Owner Capital', group_name: 'EQUITY', dr: 0, cr: 0 }
  ];

  // Ledger Explorer state
  let ledgerCategory = 'GL'; // GL | CUSTOMER | SUPPLIER
  let selectedLedgerEntity = 'Cash Drawer';
  let ledgerFromDate = fyInfo.start;
  let ledgerToDate = fyInfo.end;
  let ledgerRows = [];

  // Opening / Pre-Rollover draft state
  let routeDiffToCapital = false;
  let openingDraft = [];
  let closingDraft = [];

  // Excel Import state
  let importEntityType = 'PRODUCTS';
  let dryRunResult = null;

  function syncLocalSettingsRef(updates) {
    appSettings = { ...appSettings, ...updates };
    if (typeof onSettingsUpdated === 'function') onSettingsUpdated(updates);
  }

  function getAllGroups() {
    return getMergedAccountGroups({ ...appSettings, custom_account_groups: customGroups });
  }

  function getAllLedgers() {
    return getMergedLedgerAccounts({ ...appSettings, custom_accounts: customAccounts });
  }

  function getFyOpeningRows(fyKey) {
    const saved = fyOpeningOverrides[fyKey];
    if (Array.isArray(saved) && saved.length > 0) return JSON.parse(JSON.stringify(saved));
    return getAllLedgers()
      .filter((a) => effectiveScope !== 'GST_STATUTORY' || a.statutory !== false)
      .filter((a) => effectiveScope !== 'NON_GST' || a.statutory === false)
      .map((a) => ({
        account_head: a.name,
        group: a.group,
        tallyGroup: a.tallyGroup || GROUP_NATURE_TO_TALLY[a.group] || 'Current Assets',
        amount: round2(num(a.openingBalance, 0)),
        type: a.openingType === 'CR' ? 'CR' : 'DR'
      }));
  }

  async function loadCoreData() {
    if (!supabase || !isConfigured()) {
      customers = [{ id: 1, shop_name: 'Walk-in Customer', phone: '0000000000', customer_type: 'DEFAULT', current_balance: 0 }];
      suppliers = [{ id: 1, name: 'General Market Supplier', phone: '9880000000', market_location: 'Local', current_payable: 0 }];
      return;
    }

    const [custRes, supRes, suspRes, jvRes] = await Promise.all([
      supabase.from('customers').select('*').order('shop_name').limit(3000),
      supabase.from('suppliers').select('*').order('name').limit(1500),
      supabase.from('bank_suspense').select('*').order('created_at', { ascending: false }).limit(80),
      supabase.from('journal_vouchers').select('*, journal_lines(*)').order('voucher_date', { ascending: false }).limit(250)
    ]);

    customers = custRes.data || [];
    if (supRes.error) {
      const fb = await supabase.from('suppliers').select('*').order('supplier_name').limit(1500);
      suppliers = fb.data || [];
    } else {
      suppliers = supRes.data || [];
    }
    suspenseRows = suspRes.data || [];
    journalVouchers = jvRes.data || [];

    if (!productsList.length) {
      try {
        const { data: pData } = await supabase.from('products').select('*').limit(10000);
        productsList = pData || [];
      } catch {}
    }
  }

  async function loadDaybookForDate(dateStr) {
    if (!supabase || !isConfigured()) {
      daybookEvents = [];
      return;
    }
    const startIso = `${dateStr}T00:00:00.000Z`;
    const endIso = `${dateStr}T23:59:59.999Z`;

    const [invRes, gstRes, purRes, cLedRes, vLedRes, jvRes] = await Promise.all([
      supabase.from('invoices').select('id, invoice_no, customer_id, net_payable, paid_amount, last_edit_reason, created_at, customers(shop_name)').gte('created_at', startIso).lte('created_at', endIso).order('created_at', { ascending: false }),
      supabase.from('gst_invoices').select('id, gst_invoice_no, internal_invoice_id, customer_name, customer_gstin, gst_grand_total, status, invoice_date, created_at').eq('invoice_date', dateStr),
      supabase.from('purchase_invoices').select('id, supplier_invoice_no, total_amount, additional_charges, last_edit_reason, status, created_at, suppliers(name)').eq('bill_date', dateStr).order('created_at', { ascending: false }),
      supabase.from('customer_ledger').select('id, txn_type, reference_no, debit_amount, credit_amount, payment_mode, notes, created_at, customers(shop_name)').in('txn_type', ['RECEIPT', 'PAYMENT', 'SETTLEMENT_DISCOUNT']).gte('created_at', startIso).lte('created_at', endIso),
      supabase.from('vendor_ledger').select('id, txn_type, reference_no, debit_amount, credit_amount, payment_mode, notes, created_at, suppliers(name)').gte('created_at', startIso).lte('created_at', endIso),
      supabase.from('journal_vouchers').select('*, journal_lines(*)').eq('voucher_date', dateStr).order('created_at', { ascending: false })
    ]);

    const gstLinkedIds = new Set((gstRes.data || []).map((g) => String(g.internal_invoice_id || '')).filter(Boolean));
    const events = [];

    // Statutory GST Tax Invoices (shown in GST_STATUTORY scope)
    if (effectiveScope === 'GST_STATUTORY') {
      for (const g of gstRes.data || []) {
        const isVoid = g.status === 'VOID';
        events.push({
          uid: `GST-${g.id}`,
          rawId: g.id,
          table: 'gst_invoices',
          type: 'SALES',
          ref: g.gst_invoice_no,
          party: g.customer_name || 'B2C Customer',
          details: isVoid ? 'VOIDED GST Tax Invoice' : `Tax Invoice (${g.customer_gstin || 'B2C'})`,
          inflow: 0,
          outflow: 0,
          amount: num(g.gst_grand_total, 0),
          isStatutory: true,
          isVoid,
          raw: g
        });
      }
    } else {
      for (const inv of invRes.data || []) {
        const hasGst = gstLinkedIds.has(String(inv.id));
        if (effectiveScope === 'NON_GST' && hasGst) continue;
        const isVoid = String(inv.last_edit_reason || '').startsWith('VOIDED:');
        events.push({
          uid: `SAL-${inv.id}`,
          rawId: inv.id,
          table: 'invoices',
          type: 'SALES',
          ref: inv.invoice_no,
          party: inv.customers?.shop_name || 'Walk-in',
          details: isVoid ? inv.last_edit_reason : `Paid: ₹${num(inv.paid_amount, 0).toFixed(2)}`,
          inflow: num(inv.paid_amount, 0),
          outflow: 0,
          amount: num(inv.net_payable, 0),
          isStatutory: hasGst,
          isVoid,
          raw: inv
        });
      }
    }

    for (const pur of purRes.data || []) {
      const pTax = pur.invoice_tax_type || pur.additional_charges?.invoice_tax_type || 'NON_GST';
      const isStat = pTax !== 'NON_GST';
      if (!matchesBookScope(isStat, effectiveScope)) continue;
      const isVoid = pur.status === 'VOID' || String(pur.last_edit_reason || '').startsWith('VOIDED:');
      events.push({
        uid: `PUR-${pur.id}`,
        rawId: pur.id,
        table: 'purchase_invoices',
        type: 'PURCHASE',
        ref: pur.supplier_invoice_no || `PUR-${pur.id}`,
        party: supName(pur.suppliers),
        details: isVoid ? pur.last_edit_reason : 'Supplier Purchase Bill',
        inflow: 0,
        outflow: 0,
        amount: num(pur.total_amount, 0),
        isStatutory: isStat,
        isVoid,
        raw: pur
      });
    }

    for (const cl of cLedRes.data || []) {
      const mode = String(cl.payment_mode || 'CASH').toUpperCase();
      const isStat = mode !== 'CASH' || String(cl.notes || '').toLowerCase().includes('gst');
      if (!matchesBookScope(isStat, effectiveScope)) continue;
      events.push({
        uid: `RCP-${cl.id}`,
        rawId: cl.id,
        table: 'customer_ledger',
        type: 'RECEIPT',
        ref: cl.reference_no || `RCP-${cl.id}`,
        party: cl.customers?.shop_name || 'Customer',
        details: `${mode} — ${cl.notes || ''}`,
        inflow: num(cl.credit_amount, 0),
        outflow: 0,
        amount: num(cl.credit_amount, 0),
        isStatutory: isStat,
        isVoid: String(cl.notes || '').startsWith('VOIDED:'),
        raw: cl
      });
    }

    for (const vl of vLedRes.data || []) {
      const mode = String(vl.payment_mode || 'UPI').toUpperCase();
      const isStat = mode !== 'CASH';
      if (!matchesBookScope(isStat, effectiveScope)) continue;
      events.push({
        uid: `PAY-${vl.id}`,
        rawId: vl.id,
        table: 'vendor_ledger',
        type: 'PAYOUT',
        ref: vl.reference_no || `PAY-${vl.id}`,
        party: supName(vl.suppliers),
        details: `${mode} — ${vl.notes || ''}`,
        inflow: 0,
        outflow: num(vl.debit_amount, 0),
        amount: num(vl.debit_amount, 0),
        isStatutory: isStat,
        isVoid: String(vl.notes || '').startsWith('VOIDED:'),
        raw: vl
      });
    }

    for (const jv of jvRes.data || []) {
      const isStat = jv.is_statutory !== false;
      if (!matchesBookScope(isStat, effectiveScope)) continue;
      const isContra = String(jv.narration || '').startsWith('CONTRA:');
      events.push({
        uid: `JV-${jv.id}`,
        rawId: jv.id,
        table: 'journal_vouchers',
        type: isContra ? 'CONTRA' : 'JOURNAL',
        ref: jv.voucher_no,
        party: isContra ? 'Contra Transfer' : 'Journal Voucher',
        details: jv.narration,
        inflow: 0,
        outflow: 0,
        amount: num(jv.total_amount, 0),
        isStatutory: isStat,
        isVoid: String(jv.narration || '').startsWith('VOIDED:'),
        raw: jv
      });
    }

    daybookEvents = events;
  }

  async function loadSelectedLedgerStatement() {
    if (!supabase || !isConfigured()) {
      ledgerRows = [];
      return;
    }

    if (ledgerCategory === 'CUSTOMER' && selectedLedgerEntity) {
      const { data } = await supabase
        .from('customer_ledger')
        .select('*')
        .eq('customer_id', Number(selectedLedgerEntity))
        .gte('created_at', `${ledgerFromDate}T00:00:00.000Z`)
        .lte('created_at', `${ledgerToDate}T23:59:59.999Z`)
        .order('created_at', { ascending: true })
        .limit(400);
      ledgerRows = (data || []).map((r) => ({
        id: r.id,
        table: 'customer_ledger',
        date: String(r.created_at || '').slice(0, 10),
        ref: r.reference_no || `TXN-${r.id}`,
        particulars: `${r.txn_type}${r.notes ? ` (${r.notes})` : ''}`,
        dr: num(r.debit_amount, 0),
        cr: num(r.credit_amount, 0),
        balance: num(r.running_balance, 0),
        raw: r
      }));
    } else if (ledgerCategory === 'SUPPLIER' && selectedLedgerEntity) {
      const { data } = await supabase
        .from('vendor_ledger')
        .select('*')
        .eq('supplier_id', Number(selectedLedgerEntity))
        .gte('created_at', `${ledgerFromDate}T00:00:00.000Z`)
        .lte('created_at', `${ledgerToDate}T23:59:59.999Z`)
        .order('created_at', { ascending: true })
        .limit(400);
      ledgerRows = (data || []).map((r) => ({
        id: r.id,
        table: 'vendor_ledger',
        date: String(r.created_at || '').slice(0, 10),
        ref: r.reference_no || `VND-${r.id}`,
        particulars: `${r.txn_type}${r.notes ? ` (${r.notes})` : ''}`,
        dr: num(r.debit_amount, 0),
        cr: num(r.credit_amount, 0),
        balance: num(r.running_payable, 0),
        raw: r
      }));
    } else {
      const { data } = await supabase
        .from('journal_lines')
        .select('*, journal_vouchers(voucher_no, voucher_date, narration, is_statutory)')
        .eq('account_head', selectedLedgerEntity)
        .limit(400);
      let running = 0;
      const filtered = (data || []).filter((r) => {
        const vDate = r.journal_vouchers?.voucher_date || '';
        const isStat = r.journal_vouchers?.is_statutory !== false;
        if (!matchesBookScope(isStat, effectiveScope)) return false;
        if (ledgerFromDate && vDate && vDate < ledgerFromDate) return false;
        if (ledgerToDate && vDate && vDate > ledgerToDate) return false;
        return true;
      });
      filtered.sort((a, b) => String(a.journal_vouchers?.voucher_date || '').localeCompare(String(b.journal_vouchers?.voucher_date || '')));
      ledgerRows = filtered.map((r) => {
        const dr = num(r.debit_amount, 0);
        const cr = num(r.credit_amount, 0);
        running += dr - cr;
        return {
          id: r.id,
          table: 'journal_lines',
          date: r.journal_vouchers?.voucher_date || '',
          ref: r.journal_vouchers?.voucher_no || `JL-${r.id}`,
          particulars: r.journal_vouchers?.narration || r.account_head,
          dr,
          cr,
          balance: round2(running),
          raw: r
        };
      });
    }
  }

  function buildPreRolloverDraft() {
    const scopeJvLines = journalVouchers
      .filter((v) => v.is_statutory !== false)
      .filter((v) => !v.voucher_date || (v.voucher_date >= fyInfo.start && v.voucher_date <= fyInfo.end))
      .flatMap((v) => v.journal_lines || []);

    const openingList = getFyOpeningRows(fyInfo.fy);
    const stockVal = round2(
      productsList.reduce(
        (s, p) => s + Math.max(0, num(p.statutory_stock_qty ?? p.actual_stock_qty, 0)) * num(p.cost_price, 0),
        0
      )
    );
    const debtorsVal = round2(customers.reduce((s, c) => s + Math.max(0, num(c.current_balance, 0)), 0));
    const creditorsVal = round2(suppliers.reduce((s, sp) => s + Math.max(0, num(sp.current_payable, 0)), 0));

    const stmt = buildStatementsFallback({
      journalLines: scopeJvLines,
      openingRows: openingList,
      receivablesTotal: debtorsVal,
      payablesTotal: creditorsVal,
      stockValue: stockVal
    });

    // Fold Statutory Net Profit/Loss into Owner Capital on Carry-Forward Balance Sheet
    const bsMap = new Map();
    const put = (head, group, tallyGroup, netDr) => {
      if (!bsMap.has(head)) {
        bsMap.set(head, { account_head: head, group, tallyGroup, amount: 0, type: 'DR' });
      }
      const cur = bsMap.get(head);
      const signed = (cur.type === 'DR' ? cur.amount : -cur.amount) + netDr;
      cur.amount = round2(Math.abs(signed));
      cur.type = signed >= 0 ? 'DR' : 'CR';
    };

    for (const r of stmt.trialRows) {
      if (r.account_group === 'INCOME' || r.account_group === 'EXPENSE') continue;
      const meta = getAllLedgers().find((a) => a.name.toLowerCase() === r.account_head.toLowerCase());
      put(r.account_head, r.account_group, meta?.tallyGroup || GROUP_NATURE_TO_TALLY[r.account_group] || 'Current Assets', r.debit - r.credit);
    }

    // Ensure core Balance Sheet rows always appear for editing
    if (!bsMap.has('Owner Capital')) put('Owner Capital', 'EQUITY', 'Capital Account', 0);
    if (Math.abs(stmt.netProfit) > 0.009) {
      put('Owner Capital', 'EQUITY', 'Capital Account', -stmt.netProfit); // Profit is Credit to Capital
    }
    if (!bsMap.has('Stock-in-Hand')) put('Stock-in-Hand', 'ASSET', 'Stock-in-Hand', stockVal);
    if (!bsMap.has('Cash Drawer')) put('Cash Drawer', 'ASSET', 'Cash-in-Hand', 0);
    if (!bsMap.has('Bank / UPI QR Account')) put('Bank / UPI QR Account', 'ASSET', 'Bank Accounts', 0);
    if (!bsMap.has('Sundry Debtors')) put('Sundry Debtors', 'ASSET', 'Sundry Debtors', debtorsVal);
    if (!bsMap.has('Sundry Creditors')) put('Sundry Creditors', 'LIABILITY', 'Sundry Creditors', -creditorsVal);

    return { rows: Array.from(bsMap.values()), netProfit: stmt.netProfit };
  }

  await loadCoreData();
  await loadDaybookForDate(daybookDate);
  openingDraft = getFyOpeningRows(fyInfo.fy);

  // ===========================================================================
  // MODALS WITH CASCADE RENAME (GROUPS, GL/BANK HEADS, CATEGORIES, PARTIES)
  // ===========================================================================
  function openGroupModal(existing = null, customIdx = -1) {
    if (!canGroupsCrud) return alert('Permission denied.');
    const isEdit = Boolean(existing);
    const allGroups = getAllGroups();

    window.vtelOpenModal(
      isEdit ? `Edit / Rename Group: ${existing.name}` : 'Create New Account Group / Sub-Group (Tally Hierarchy)',
      `
      <div class="space-y-3">
        <div>
          <label class="font-semibold">Group / Sub-Group Name *</label>
          <input id="tg-name" value="${esc(existing?.name || '')}" placeholder="e.g. Active QR Wallets, Staff Advances, Vehicle Loan" class="w-full mt-1 p-2 font-semibold" />
        </div>
        <div>
          <label class="font-semibold">Under Parent Group (Optional — Blank for Primary)</label>
          <select id="tg-parent" class="w-full mt-1 p-2">
            <option value="">Primary Group (Top Level)</option>
            ${allGroups
              .filter((g) => !existing || g.name.toLowerCase() !== existing.name.toLowerCase())
              .map(
                (g) => `<option value="${esc(g.name)}" data-nature="${g.nature}" ${existing?.parent === g.name ? 'selected' : ''}>${esc(g.name)} (${g.nature})</option>`
              )
              .join('')}
          </select>
        </div>
        <div>
          <label class="font-semibold">Accounting Nature *</label>
          <select id="tg-nature" class="w-full mt-1 p-2">
            ${['ASSET', 'LIABILITY', 'EQUITY', 'INCOME', 'EXPENSE']
              .map((n) => `<option value="${n}" ${(existing?.nature || 'ASSET') === n ? 'selected' : ''}>${n}</option>`)
              .join('')}
          </select>
        </div>
        ${isEdit ? `<div class="section-box text-[11px] text-amber-700 dark:text-amber-300"><strong>Cascade Rename:</strong> Renaming this group automatically updates all child sub-groups and sub-ledgers assigned under it.</div>` : ''}
        <button id="tg-save-btn" type="button" class="w-full bg-indigo-600 hover:bg-indigo-700 text-white font-bold py-2 rounded-lg">
          ${isEdit ? 'Save & Cascade Rename Group' : 'Create Group / Sub-Group'}
        </button>
      </div>`
    );

    document.getElementById('tg-parent')?.addEventListener('change', (e) => {
      const opt = e.target.options[e.target.selectedIndex];
      if (opt?.dataset?.nature) {
        document.getElementById('tg-nature').value = opt.dataset.nature;
      }
    });

    document.getElementById('tg-save-btn')?.addEventListener('click', async () => {
      const name = document.getElementById('tg-name').value.trim();
      const parent = document.getElementById('tg-parent').value || null;
      const nature = document.getElementById('tg-nature').value;
      if (!name) return alert('Group Name is required.');

      const dup = allGroups.some((g, idx) => {
        if (isEdit && existing.name.toLowerCase() === g.name.toLowerCase()) return false;
        return g.name.toLowerCase() === name.toLowerCase();
      });
      if (dup) return alert(`Group "${name}" already exists.`);

      const oldName = existing?.name;
      const entry = { name, parent, nature, isPrimary: !parent, system: false };
      if (isEdit && customIdx >= 0) {
        customGroups[customIdx] = entry;
        // Cascade rename to child sub-groups & ledgers
        if (oldName && oldName !== name) {
          customGroups = customGroups.map((g) => (g.parent === oldName ? { ...g, parent: name } : g));
          customAccounts = customAccounts.map((a) => (a.tallyGroup === oldName ? { ...a, tallyGroup: name, group: nature } : a));
          await saveAppSettings({ custom_account_groups: customGroups, custom_accounts: customAccounts });
          syncLocalSettingsRef({ custom_account_groups: customGroups, custom_accounts: customAccounts });
        } else {
          await saveAppSettings({ custom_account_groups: customGroups });
          syncLocalSettingsRef({ custom_account_groups: customGroups });
        }
      } else {
        customGroups.push(entry);
        await saveAppSettings({ custom_account_groups: customGroups });
        syncLocalSettingsRef({ custom_account_groups: customGroups });
      }

      window.vtelCloseModal();
      render();
    });
  }

  function openGlAccountModal(existing = null, customIdx = -1, presetTallyGroup = '') {
    if (!canGlCrud) return alert('Permission denied.');
    const isEdit = Boolean(existing);
    const allGroups = getAllGroups();
    const defaultTallyGroup = existing?.tallyGroup || presetTallyGroup || 'Bank Accounts';

    window.vtelOpenModal(
      isEdit ? `Edit / Cascade Rename Account: ${existing.name}` : 'Create New GL Account / Bank / Sub-Ledger',
      `
      <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div class="sm:col-span-2">
          <label class="font-semibold">Account Head / Ledger Name *</label>
          <input id="gl-name" value="${esc(existing?.name || '')}" placeholder="e.g. HDFC Current A/c, PhonePe QR-1, Shop Rent, Staff Salary" class="w-full mt-1 p-2 font-semibold" />
        </div>
        <div>
          <label class="font-semibold">Under Tally Group / Sub-Group *</label>
          <select id="gl-tally-grp" class="w-full mt-1 p-2">
            ${allGroups.map((g) => `<option value="${esc(g.name)}" data-nature="${g.nature}" ${defaultTallyGroup === g.name ? 'selected' : ''}>${esc(g.name)}${g.parent ? ` ← ${esc(g.parent)}` : ''} (${g.nature})</option>`).join('')}
          </select>
        </div>
        <div>
          <label class="font-semibold">Book Classification</label>
          <select id="gl-stat" class="w-full mt-1 p-2">
            <option value="true" ${existing?.isStatutory !== false && existing?.statutory !== false ? 'selected' : ''}>Statutory GST / ITR Books</option>
            <option value="false" ${existing?.isStatutory === false || existing?.statutory === false ? 'selected' : ''}>Internal / Non-GST Only</option>
          </select>
        </div>
        <div>
          <label class="font-semibold">Opening Balance (₹)</label>
          <input id="gl-op-amt" type="number" step="0.01" value="${num(existing?.openingBalance, 0)}" class="w-full mt-1 p-2" />
        </div>
        <div>
          <label class="font-semibold">Dr / Cr</label>
          <select id="gl-op-type" class="w-full mt-1 p-2">
            <option value="DR" ${(existing?.openingType || 'DR') === 'DR' ? 'selected' : ''}>Debit (Dr)</option>
            <option value="CR" ${existing?.openingType === 'CR' ? 'selected' : ''}>Credit (Cr)</option>
          </select>
        </div>
        <div class="sm:col-span-2">
          <label class="font-semibold">Notes / Bank A/c &amp; IFSC (Optional)</label>
          <input id="gl-desc" value="${esc(existing?.description || '')}" placeholder="e.g. A/c 502000... IFSC HDFC000..." class="w-full mt-1 p-2" />
        </div>
        ${
          isEdit
            ? `<div class="sm:col-span-2 section-box text-[11px] text-amber-700 dark:text-amber-300">
                <strong>Cascade Rename Enabled:</strong> If you rename <strong>${esc(existing.name)}</strong>, all matching rows in <code>journal_lines.account_head</code> and <code>fy_opening_overrides</code> will be updated automatically while online so your ledger balance stays continuous.
              </div>`
            : ''
        }
      </div>
      <div class="flex justify-end pt-3 border-t border-slate-200 dark:border-slate-700">
        <button id="gl-save-btn" type="button" class="bg-indigo-600 hover:bg-indigo-700 text-white font-bold px-4 py-2 rounded-lg">
          ${isEdit ? 'Save & Cascade Rename' : 'Create Account Head'}
        </button>
      </div>`
    );

    document.getElementById('gl-save-btn')?.addEventListener('click', async () => {
      const name = document.getElementById('gl-name').value.trim();
      const grpSel = document.getElementById('gl-tally-grp');
      const tallyGroup = grpSel.value;
      const group = grpSel.options[grpSel.selectedIndex]?.dataset?.nature || 'ASSET';
      const isStatutory = document.getElementById('gl-stat').value === 'true';
      const openingBalance = num(document.getElementById('gl-op-amt').value, 0);
      const openingType = document.getElementById('gl-op-type').value;
      const description = document.getElementById('gl-desc').value.trim();
      if (!name) return alert('Account Head Name is required.');

      const dup = getAllLedgers().some((a) => {
        if (isEdit && existing.name.toLowerCase() === a.name.toLowerCase()) return false;
        return a.name.toLowerCase() === name.toLowerCase();
      });
      if (dup) return alert(`An account named "${name}" already exists.`);

      const oldName = existing?.name;
      const isRename = isEdit && oldName && oldName !== name;

      if (isRename && !confirm(`Cascade-rename "${oldName}" → "${name}" across all saved journal vouchers and opening balances? Run this only while online.`)) {
        return;
      }

      const entry = { name, group, tallyGroup, isStatutory, statutory: isStatutory, openingBalance, openingType, description, system: false };
      if (isEdit && customIdx >= 0) {
        customAccounts[customIdx] = entry;
      } else {
        customAccounts.push(entry);
      }

      if (isRename) {
        // 1. Cascade update journal_lines.account_head in Supabase
        if (supabase && isConfigured()) {
          const { error } = await supabase
            .from('journal_lines')
            .update({ account_head: name, account_group: group })
            .eq('account_head', oldName);
          if (error) {
            alert(`Warning: Account master updated, but updating historical journal_lines failed: ${error.message}`);
          }
        }
        // 2. Cascade update fy_opening_overrides across all years
        for (const fyKey of Object.keys(fyOpeningOverrides)) {
          if (Array.isArray(fyOpeningOverrides[fyKey])) {
            fyOpeningOverrides[fyKey] = fyOpeningOverrides[fyKey].map((r) =>
              String(r.account_head || '').toLowerCase() === oldName.toLowerCase()
                ? { ...r, account_head: name, group, tallyGroup }
                : r
            );
          }
        }
        if (selectedLedgerEntity === oldName) selectedLedgerEntity = name;
      }

      await saveAppSettings({ custom_accounts: customAccounts, fy_opening_overrides: fyOpeningOverrides });
      syncLocalSettingsRef({ custom_accounts: customAccounts, fy_opening_overrides: fyOpeningOverrides });
      window.vtelCloseModal();
      await loadCoreData();
      render();
    });
  }

  async function runCategoryCascadeRename(oldCat) {
    if (!canRenameCategories) return alert('Permission denied.');
    const rawNew = prompt(`Cascade-rename Product Category "${oldCat}" to:`, oldCat);
    if (rawNew === null) return;
    const newCat = rawNew.trim().toUpperCase();
    if (!newCat || newCat === oldCat) return;

    if (!confirm(`Rename category "${oldCat}" → "${newCat}" across ALL Products, Customer-Category Price Matrix, Markup % Rules & Reorder Days?`)) return;

    try {
      if (supabase && isConfigured()) {
        const { error: pErr } = await supabase
          .from('products')
          .update({ category: newCat })
          .ilike('category', oldCat);
        if (pErr) throw new Error(`products update failed: ${pErr.message}`);

        try {
          await supabase
            .from('customer_category_prices')
            .update({ item_category: newCat })
            .ilike('item_category', oldCat);
        } catch {}
      }

      // Move tier_markup_rules.category_overrides[oldCat] -> [newCat]
      const nextMarkup = JSON.parse(JSON.stringify(appSettings.tier_markup_rules || {}));
      if (nextMarkup.category_overrides && nextMarkup.category_overrides[oldCat] !== undefined) {
        if (!nextMarkup.category_overrides[newCat]) {
          nextMarkup.category_overrides[newCat] = nextMarkup.category_overrides[oldCat];
        }
        delete nextMarkup.category_overrides[oldCat];
      }

      // Move category_reorder_days[oldCat] -> [newCat]
      const nextReorder = JSON.parse(JSON.stringify(appSettings.category_reorder_days || {}));
      if (nextReorder[oldCat] !== undefined) {
        if (nextReorder[newCat] === undefined) nextReorder[newCat] = nextReorder[oldCat];
        delete nextReorder[oldCat];
      }

      await saveAppSettings({ tier_markup_rules: nextMarkup, category_reorder_days: nextReorder });
      syncLocalSettingsRef({ tier_markup_rules: nextMarkup, category_reorder_days: nextReorder });

      productsList = productsList.map((p) =>
        String(p.category || '').toUpperCase() === oldCat ? { ...p, category: newCat } : p
      );
      if (typeof refreshCatalog === 'function') await refreshCatalog();
      alert(`Category "${oldCat}" renamed to "${newCat}" across catalog & rules!`);
      render();
    } catch (err) {
      alert(`Category rename stopped: ${err.message}`);
    }
  }

  function openCustomerMasterModal(existing = null) {
    if (!canCustCrud) return alert('Permission denied.');
    const isEdit = Boolean(existing);
    window.vtelOpenModal(
      isEdit ? `Edit Customer: ${existing.shop_name}` : 'Create New Customer Account',
      `
      <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div><label class="font-semibold">Shop / Customer Name *</label><input id="cm-name" value="${esc(existing?.shop_name || '')}" class="w-full mt-1 p-2" /></div>
        <div><label class="font-semibold">Phone Number *</label><input id="cm-phone" value="${esc(existing?.phone || '')}" class="w-full mt-1 p-2" /></div>
        <div>
          <label class="font-semibold">Price List Group</label>
          <select id="cm-tier" class="w-full mt-1 p-2">
            ${['DEFAULT', 'TRADE_A', 'TRADE_B', 'TRADE_C', 'TRADE_D', 'RETAIL']
              .map((t) => `<option value="${t}" ${(existing?.customer_type || 'DEFAULT') === t ? 'selected' : ''}>${esc(priceLabels[t] || t)}</option>`)
              .join('')}
          </select>
        </div>
        <div><label class="font-semibold">GSTIN (Optional)</label><input id="cm-gstin" value="${esc(existing?.gstin || '')}" class="w-full mt-1 p-2 uppercase font-mono" /></div>
        <div><label class="font-semibold">Credit Limit (₹)</label><input id="cm-limit" type="number" value="${num(existing?.credit_limit, 10000)}" class="w-full mt-1 p-2" /></div>
        <div><label class="font-semibold">${isEdit ? 'Current Khata Balance (₹)' : 'Opening Balance (₹)'}</label><input id="cm-bal" type="number" step="0.01" value="${num(existing?.current_balance, 0)}" class="w-full mt-1 p-2" /></div>
        <div class="sm:col-span-2"><label class="font-semibold">Address / City</label><input id="cm-addr" value="${esc(existing?.address || '')}" class="w-full mt-1 p-2" /></div>
      </div>
      <div class="flex justify-end pt-3 border-t border-slate-200 dark:border-slate-700">
        <button id="cm-save-btn" type="button" class="bg-indigo-600 hover:bg-indigo-700 text-white font-bold px-4 py-2 rounded-lg">${isEdit ? 'Save Customer' : 'Create Customer'}</button>
      </div>`
    );
    document.getElementById('cm-save-btn')?.addEventListener('click', async () => {
      const payload = {
        shop_name: document.getElementById('cm-name').value.trim(),
        phone: document.getElementById('cm-phone').value.trim(),
        customer_type: document.getElementById('cm-tier').value,
        gstin: document.getElementById('cm-gstin').value.trim().toUpperCase() || null,
        credit_limit: num(document.getElementById('cm-limit').value, 10000),
        current_balance: num(document.getElementById('cm-bal').value, 0),
        address: document.getElementById('cm-addr').value.trim()
      };
      if (!payload.shop_name || !payload.phone) return alert('Shop Name and Phone are required.');
      if (supabase && isConfigured()) {
        const res = isEdit ? await safeUpdate('customers', existing.id, payload) : await safeInsert('customers', payload);
        if (res.error) return alert(res.error.message);
      }
      window.vtelCloseModal();
      await loadCoreData();
      render();
    });
  }

  function openSupplierMasterModal(existing = null) {
    if (!canSupCrud) return alert('Permission denied.');
    const isEdit = Boolean(existing);
    window.vtelOpenModal(
      isEdit ? `Edit Supplier: ${supName(existing)}` : 'Create New Supplier Account',
      `
      <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div><label class="font-semibold">Supplier / Distributor Name *</label><input id="sm-name" value="${esc(supName(existing) === 'Unnamed Supplier' ? '' : supName(existing))}" class="w-full mt-1 p-2" /></div>
        <div><label class="font-semibold">Phone Number</label><input id="sm-phone" value="${esc(existing?.phone || '')}" class="w-full mt-1 p-2" /></div>
        <div><label class="font-semibold">Market Location / City</label><input id="sm-loc" value="${esc(existing?.market_location || existing?.city || '')}" placeholder="e.g. SP Road Bengaluru / Mysuru" class="w-full mt-1 p-2" /></div>
        <div>
          <label class="font-semibold">Settlement Cycle</label>
          <select id="sm-cycle" class="w-full mt-1 p-2">
            ${['DAILY', 'WEEKLY', 'MONTHLY'].map((c) => `<option value="${c}" ${(existing?.settlement_cycle || 'WEEKLY') === c ? 'selected' : ''}>${c}</option>`).join('')}
          </select>
        </div>
        <div><label class="font-semibold">GSTIN (Optional)</label><input id="sm-gstin" value="${esc(existing?.gstin || '')}" class="w-full mt-1 p-2 uppercase font-mono" /></div>
        <div><label class="font-semibold">${isEdit ? 'Current Payable (₹)' : 'Opening Payable (₹)'}</label><input id="sm-pay" type="number" step="0.01" value="${num(existing?.current_payable, 0)}" class="w-full mt-1 p-2" /></div>
        <div class="sm:col-span-2"><label class="font-semibold">Address / Notes</label><input id="sm-addr" value="${esc(existing?.address || '')}" class="w-full mt-1 p-2" /></div>
      </div>
      <div class="flex justify-end pt-3 border-t border-slate-200 dark:border-slate-700">
        <button id="sm-save-btn" type="button" class="bg-indigo-600 hover:bg-indigo-700 text-white font-bold px-4 py-2 rounded-lg">${isEdit ? 'Save Supplier' : 'Create Supplier'}</button>
      </div>`
    );
    document.getElementById('sm-save-btn')?.addEventListener('click', async () => {
      const nameVal = document.getElementById('sm-name').value.trim();
      if (!nameVal) return alert('Supplier Name is required.');
      const payload = {
        name: nameVal,
        phone: document.getElementById('sm-phone').value.trim(),
        market_location: document.getElementById('sm-loc').value.trim(),
        settlement_cycle: document.getElementById('sm-cycle').value,
        gstin: document.getElementById('sm-gstin').value.trim().toUpperCase() || null,
        current_payable: num(document.getElementById('sm-pay').value, 0),
        address: document.getElementById('sm-addr').value.trim()
      };
      if (supabase && isConfigured()) {
        const res = isEdit ? await safeUpdate('suppliers', existing.id, payload) : await safeInsert('suppliers', payload);
        if (res.error) return alert(res.error.message);
      }
      window.vtelCloseModal();
      await loadCoreData();
      render();
    });
  }

  function openVoucherViewModal(ev) {
    const lines = ev.raw?.journal_lines || [];
    window.vtelOpenModal(
      `${ev.type} Entry: ${ev.ref}`,
      `
      <div class="grid grid-cols-2 gap-3 section-box">
        <div><span class="text-slate-500">Reference:</span> <strong>${esc(ev.ref)}</strong></div>
        <div><span class="text-slate-500">Type:</span> <strong>${esc(ev.type)}</strong></div>
        <div><span class="text-slate-500">Party / Head:</span> <strong>${esc(ev.party)}</strong></div>
        <div><span class="text-slate-500">Amount:</span> <strong class="text-indigo-600">₹${num(ev.amount, 0).toFixed(2)}</strong></div>
        <div class="col-span-2"><span class="text-slate-500">Narration / Notes:</span> <strong>${esc(ev.details || '-')}</strong></div>
      </div>
      ${
        lines.length
          ? `<div class="table-shell">
              <table class="text-xs text-left tabular-nums">
                <thead><tr><th>Account Head</th><th>Group</th><th class="text-right">Debit (₹)</th><th class="text-right">Credit (₹)</th></tr></thead>
                <tbody>${lines.map((l) => `<tr><td class="font-semibold">${esc(l.account_head)}</td><td>${esc(l.account_group || '-')}</td><td class="text-right">${num(l.debit_amount) > 0 ? '₹' + num(l.debit_amount).toFixed(2) : '—'}</td><td class="text-right">${num(l.credit_amount) > 0 ? '₹' + num(l.credit_amount).toFixed(2) : '—'}</td></tr>`).join('')}</tbody>
              </table>
            </div>`
          : ''
      }`
    );
  }

  async function editDaybookEvent(ev) {
    if (!canDaybookEdit) return alert('Permission denied.');
    if (appSettings.gst_filing_lock_date && daybookDate <= appSettings.gst_filing_lock_date) {
      return alert(`Period Locked: Entries on or before ${appSettings.gst_filing_lock_date} cannot be edited.`);
    }
    const nextNote = prompt(`Edit narration / note for ${ev.ref}:`, ev.details || '');
    if (nextNote === null || !nextNote.trim()) return;
    if (supabase && isConfigured()) {
      if (ev.table === 'journal_vouchers') await safeUpdate('journal_vouchers', ev.rawId, { narration: nextNote.trim() });
      else if (ev.table === 'customer_ledger' || ev.table === 'vendor_ledger') await safeUpdate(ev.table, ev.rawId, { notes: nextNote.trim() });
      else if (ev.table === 'invoices' || ev.table === 'purchase_invoices') await safeUpdate(ev.table, ev.rawId, { last_edit_reason: nextNote.trim() });
    }
    await loadDaybookForDate(daybookDate);
    render();
  }

  async function voidDaybookEvent(ev) {
    if (!canDaybookEdit) return alert('Permission denied.');
    if (appSettings.gst_filing_lock_date && daybookDate <= appSettings.gst_filing_lock_date) {
      return alert(`Period Locked: Entries on or before ${appSettings.gst_filing_lock_date} cannot be voided.`);
    }
    const reason = prompt(`Void / Reverse ${ev.type} entry ${ev.ref}? Enter mandatory audit reason:`);
    if (!reason || !reason.trim()) return;
    if (supabase && isConfigured()) {
      if (ev.table === 'journal_vouchers') {
        const origLines = ev.raw?.journal_lines || [];
        if (origLines.length) {
          await supabase.rpc('process_journal_voucher', {
            p_voucher_date: new Date().toISOString().slice(0, 10),
            p_narration: `REVERSAL OF ${ev.ref}: ${reason.trim()}`,
            p_is_statutory: ev.isStatutory,
            p_lines: origLines.map((l) => ({ account: l.account_head, group_name: l.account_group || 'EXPENSE', dr: num(l.credit_amount), cr: num(l.debit_amount) }))
          });
        }
        await safeUpdate('journal_vouchers', ev.rawId, { narration: `VOIDED: ${reason.trim()} | ${ev.details}` });
      } else if (ev.table === 'invoices') {
        await supabase.rpc('edit_saved_invoice', {
          p_invoice_id: ev.rawId,
          p_new_items: [],
          p_new_discount: 0,
          p_new_paid_amount: 0,
          p_edit_reason: `VOIDED: ${reason.trim()}`,
          p_edited_by_role: session.role
        });
      } else if (ev.table === 'gst_invoices') {
        await safeUpdate('gst_invoices', ev.rawId, { status: 'VOID' });
      } else if (ev.table === 'customer_ledger' || ev.table === 'vendor_ledger') {
        await safeUpdate(ev.table, ev.rawId, { notes: `VOIDED: ${reason.trim()}` });
      }
    }
    await loadDaybookForDate(daybookDate);
    render();
  }

  // ===========================================================================
  // MAIN RENDER
  // ===========================================================================
  function render() {
    const scopeBadgeCls =
      effectiveScope === 'GST_STATUTORY'
        ? 'bg-emerald-50 text-emerald-700 border-emerald-300 dark:bg-emerald-950 dark:text-emerald-300 dark:border-emerald-800'
        : effectiveScope === 'NON_GST'
        ? 'bg-amber-50 text-amber-800 border-amber-300 dark:bg-amber-950 dark:text-amber-300 dark:border-amber-800'
        : 'bg-indigo-50 text-indigo-700 border-indigo-300 dark:bg-indigo-950 dark:text-indigo-300 dark:border-indigo-800';

    ws.innerHTML = `
      <div class="surface-card rounded-xl p-5 space-y-4">
        <div class="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-slate-200 dark:border-slate-700">
          <div class="flex flex-wrap gap-1.5">
            ${TABS.map(
              (t) => `
              <button data-tab="${t.id}" type="button" class="acc-tab px-3 py-1.5 rounded-lg text-xs font-semibold border transition ${
                activeTab === t.id ? 'bg-indigo-600 text-white border-indigo-600 shadow-2xs' : 'surface-muted hover:border-indigo-400'
              }">${esc(t.label)}</button>`
            ).join('')}
          </div>
          <div class="flex flex-wrap items-center gap-1.5 text-[11px]">
            <span class="px-2.5 py-1 rounded border font-bold ${scopeBadgeCls}">${esc(scopeLabel(effectiveScope))}</span>
            <span class="px-2.5 py-1 rounded surface-muted font-bold">FY ${esc(fyInfo.fy)}${fyClosedYears.includes(fyInfo.fy) ? ' (LOCKED)' : ''}</span>
          </div>
        </div>

        <div id="acc-tab-body" class="space-y-4 text-xs"></div>
      </div>`;

    ws.querySelectorAll('.acc-tab').forEach((btn) =>
      btn.addEventListener('click', async () => {
        activeTab = btn.dataset.tab;
        if (activeTab === 'LEDGER_STATEMENTS') await loadSelectedLedgerStatement();
        if (activeTab === 'OPENING_ROLLOVER') {
          openingDraft = getFyOpeningRows(fyInfo.fy);
          closingDraft = buildPreRolloverDraft().rows;
        }
        render();
      })
    );

    const body = document.getElementById('acc-tab-body');

    // =========================================================================
    // TAB 1: DAILY DAY BOOK (NO GST-nature filter dropdown — uses global toggle)
    // =========================================================================
    if (activeTab === 'DAYBOOK') {
      const q = daybookSearch.trim().toLowerCase();
      const visible = daybookEvents
        .filter((e) => daybookTypeFilter === 'ALL' || e.type === daybookTypeFilter)
        .filter((e) => !q || `${e.ref} ${e.party} ${e.details || ''}`.toLowerCase().includes(q));
      const totalIn = visible.filter((e) => !e.isVoid).reduce((s, e) => s + e.inflow, 0);
      const totalOut = visible.filter((e) => !e.isVoid).reduce((s, e) => s + e.outflow, 0);
      const totalSales = visible.filter((e) => e.type === 'SALES' && !e.isVoid).reduce((s, e) => s + e.amount, 0);
      const creditSales = Math.max(0, round2(totalSales - visible.filter((e) => e.type === 'SALES' && !e.isVoid).reduce((s, e) => s + e.inflow, 0)));

      body.innerHTML = `
        <div class="section-box flex flex-wrap items-center justify-between gap-2">
          <div class="flex flex-wrap items-center gap-2">
            <input id="db-date-inp" type="date" value="${esc(daybookDate)}" class="px-2.5 py-1.5 text-xs font-semibold" />
            <select id="db-type-sel" class="px-2.5 py-1.5 text-xs font-semibold">
              <option value="ALL" ${daybookTypeFilter === 'ALL' ? 'selected' : ''}>All Vouchers (${daybookEvents.length})</option>
              <option value="SALES" ${daybookTypeFilter === 'SALES' ? 'selected' : ''}>Sales</option>
              <option value="PURCHASE" ${daybookTypeFilter === 'PURCHASE' ? 'selected' : ''}>Purchases</option>
              <option value="RECEIPT" ${daybookTypeFilter === 'RECEIPT' ? 'selected' : ''}>Customer Receipts</option>
              <option value="PAYOUT" ${daybookTypeFilter === 'PAYOUT' ? 'selected' : ''}>Vendor Payouts</option>
              <option value="CONTRA" ${daybookTypeFilter === 'CONTRA' ? 'selected' : ''}>Contra Transfers</option>
              <option value="JOURNAL" ${daybookTypeFilter === 'JOURNAL' ? 'selected' : ''}>Journal Vouchers</option>
            </select>
            <input id="db-search-inp" value="${esc(daybookSearch)}" placeholder="Search voucher / party / note..." class="px-3 py-1.5 text-xs w-52" />
          </div>
          ${canContraJv ? `<button id="db-quick-add" type="button" class="bg-indigo-600 hover:bg-indigo-700 text-white font-semibold px-3 py-1.5 rounded-lg">+ Add Voucher</button>` : ''}
        </div>

        <div class="grid grid-cols-2 lg:grid-cols-4 gap-3 tabular-nums">
          <div class="kpi-box"><div class="text-[10px] font-bold uppercase text-slate-500">Total Sales (${esc(daybookDate)})</div><div class="text-sm font-bold mt-0.5">₹${totalSales.toFixed(2)}</div></div>
          <div class="kpi-box border-l-amber-500"><div class="text-[10px] font-bold uppercase text-slate-500">Credit Sales</div><div class="text-sm font-bold text-amber-600 mt-0.5">₹${creditSales.toFixed(2)}</div></div>
          <div class="kpi-box border-l-emerald-500"><div class="text-[10px] font-bold uppercase text-slate-500">Cash / Bank In</div><div class="text-sm font-bold text-emerald-600 mt-0.5">₹${totalIn.toFixed(2)}</div></div>
          <div class="kpi-box border-l-rose-500"><div class="text-[10px] font-bold uppercase text-slate-500">Cash / Bank Out</div><div class="text-sm font-bold text-rose-600 mt-0.5">₹${totalOut.toFixed(2)}</div></div>
        </div>

        <div class="table-shell overflow-x-auto">
          <table class="text-xs text-left tabular-nums">
            <thead>
              <tr><th>Type</th><th>Ref / Voucher No</th><th>Party / Account</th><th>Particulars / Narration</th><th class="text-right">Amount (₹)</th><th class="text-right">Actions</th></tr>
            </thead>
            <tbody>
              ${
                visible.length === 0
                  ? `<tr><td colspan="6" class="py-8 text-center text-slate-500">No vouchers found for ${esc(daybookDate)} under ${esc(scopeLabel(effectiveScope))}.</td></tr>`
                  : visible
                      .map(
                        (ev) => `
                        <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/50 ${ev.isVoid ? 'opacity-60' : ''}">
                          <td><span class="px-2 py-0.5 rounded surface-muted text-[10px] font-bold">${esc(ev.type)}</span></td>
                          <td class="font-semibold">${esc(ev.ref)}</td>
                          <td class="font-medium">${esc(ev.party)}</td>
                          <td class="text-slate-600 dark:text-slate-300">${esc(ev.details || '-')}</td>
                          <td class="text-right font-bold">₹${num(ev.amount, 0).toFixed(2)}</td>
                          <td class="text-right whitespace-nowrap space-x-1">
                            <button data-uid="${esc(ev.uid)}" type="button" class="db-view surface-muted px-2 py-1 rounded font-semibold hover:border-indigo-400">View</button>
                            ${canDaybookEdit && !ev.isVoid ? `<button data-uid="${esc(ev.uid)}" type="button" class="db-edit surface-muted px-2 py-1 rounded font-semibold text-amber-700 dark:text-amber-300">Edit</button><button data-uid="${esc(ev.uid)}" type="button" class="db-void surface-muted px-2 py-1 rounded font-semibold text-rose-700 dark:text-rose-300">Delete</button>` : ''}
                          </td>
                        </tr>`
                      )
                      .join('')
              }
            </tbody>
          </table>
        </div>`;

      document.getElementById('db-date-inp')?.addEventListener('change', async (e) => { daybookDate = e.target.value; await loadDaybookForDate(daybookDate); render(); });
      document.getElementById('db-type-sel')?.addEventListener('change', (e) => { daybookTypeFilter = e.target.value; render(); });
      document.getElementById('db-search-inp')?.addEventListener('input', (e) => {
        daybookSearch = e.target.value;
        render();
        const inp = document.getElementById('db-search-inp'); inp?.focus(); inp?.setSelectionRange(inp.value.length, inp.value.length);
      });
      document.getElementById('db-quick-add')?.addEventListener('click', () => { activeTab = 'CONTRA_JOURNAL'; render(); });
      body.querySelectorAll('.db-view').forEach((b) => b.addEventListener('click', () => { const ev = visible.find((x) => x.uid === b.dataset.uid); if (ev) openVoucherViewModal(ev); }));
      body.querySelectorAll('.db-edit').forEach((b) => b.addEventListener('click', () => { const ev = visible.find((x) => x.uid === b.dataset.uid); if (ev) editDaybookEvent(ev); }));
      body.querySelectorAll('.db-void').forEach((b) => b.addEventListener('click', () => { const ev = visible.find((x) => x.uid === b.dataset.uid); if (ev) voidDaybookEvent(ev); }));
    }

    // =========================================================================
    // TAB 2: ACCOUNTS MASTER (Tally Groups, GL/Bank Heads, Categories, Parties)
    // =========================================================================
    else if (activeTab === 'ACCOUNTS_MASTER') {
      const q = masterSearch.trim().toLowerCase();
      const allGroups = getAllGroups();
      const allLedgers = getAllLedgers().filter((a) => matchesBookScope(a.statutory !== false, effectiveScope));
      const catCounts = new Map();
      for (const p of productsList) {
        const c = String(p.category || 'UNCATEGORIZED').trim().toUpperCase() || 'UNCATEGORIZED';
        const cur = catCounts.get(c) || { category: c, count: 0, stock: 0 };
        cur.count += 1;
        cur.stock += num(p.actual_stock_qty ?? p.stock_qty, 0);
        catCounts.set(c, cur);
      }

      body.innerHTML = `
        <div class="section-box flex flex-wrap items-center justify-between gap-2">
          <div class="flex flex-wrap gap-1.5">
            <button data-sub="GROUPS" type="button" class="am-sub px-2.5 py-1.5 rounded-lg font-semibold border ${masterSubTab === 'GROUPS' ? 'bg-indigo-600 text-white border-indigo-600' : 'surface-card'}">Tally Groups (${allGroups.length})</button>
            <button data-sub="GL_HEADS" type="button" class="am-sub px-2.5 py-1.5 rounded-lg font-semibold border ${masterSubTab === 'GL_HEADS' ? 'bg-indigo-600 text-white border-indigo-600' : 'surface-card'}">GL &amp; Bank Accounts (${allLedgers.length})</button>
            <button data-sub="CATEGORIES" type="button" class="am-sub px-2.5 py-1.5 rounded-lg font-semibold border ${masterSubTab === 'CATEGORIES' ? 'bg-indigo-600 text-white border-indigo-600' : 'surface-card'}">Item Categories (${catCounts.size})</button>
            <button data-sub="CUSTOMERS" type="button" class="am-sub px-2.5 py-1.5 rounded-lg font-semibold border ${masterSubTab === 'CUSTOMERS' ? 'bg-indigo-600 text-white border-indigo-600' : 'surface-card'}">Customers (${customers.length})</button>
            <button data-sub="SUPPLIERS" type="button" class="am-sub px-2.5 py-1.5 rounded-lg font-semibold border ${masterSubTab === 'SUPPLIERS' ? 'bg-indigo-600 text-white border-indigo-600' : 'surface-card'}">Suppliers (${suppliers.length})</button>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <input id="am-search-inp" value="${esc(masterSearch)}" placeholder="Search..." class="px-3 py-1.5 text-xs w-48" />
            ${
              masterSubTab === 'GROUPS' && canGroupsCrud
                ? `<button id="btn-am-create" type="button" class="bg-indigo-600 hover:bg-indigo-700 text-white font-bold px-3 py-1.5 rounded-lg">+ Add Group</button>`
                : masterSubTab === 'GL_HEADS' && canGlCrud
                ? `<button id="btn-am-create" type="button" class="bg-indigo-600 hover:bg-indigo-700 text-white font-bold px-3 py-1.5 rounded-lg">+ Add Account / Bank</button>`
                : masterSubTab === 'CUSTOMERS' && canCustCrud
                ? `<button id="btn-am-create" type="button" class="bg-indigo-600 hover:bg-indigo-700 text-white font-bold px-3 py-1.5 rounded-lg">+ Add Customer</button>`
                : masterSubTab === 'SUPPLIERS' && canSupCrud
                ? `<button id="btn-am-create" type="button" class="bg-indigo-600 hover:bg-indigo-700 text-white font-bold px-3 py-1.5 rounded-lg">+ Add Supplier</button>`
                : ''
            }
          </div>
        </div>
        <div id="am-list-mount"></div>`;

      body.querySelectorAll('.am-sub').forEach((b) =>
        b.addEventListener('click', () => { masterSubTab = b.dataset.sub; masterSearch = ''; render(); })
      );
      document.getElementById('am-search-inp')?.addEventListener('input', (e) => {
        masterSearch = e.target.value; render();
        const inp = document.getElementById('am-search-inp'); inp?.focus(); inp?.setSelectionRange(inp.value.length, inp.value.length);
      });
      document.getElementById('btn-am-create')?.addEventListener('click', () => {
        if (masterSubTab === 'GROUPS') openGroupModal(null, -1);
        else if (masterSubTab === 'GL_HEADS') openGlAccountModal(null, -1);
        else if (masterSubTab === 'CUSTOMERS') openCustomerMasterModal(null);
        else if (masterSubTab === 'SUPPLIERS') openSupplierMasterModal(null);
      });

      const mount = document.getElementById('am-list-mount');

      if (masterSubTab === 'GROUPS') {
        const list = allGroups.filter((g) => !q || `${g.name} ${g.parent || ''} ${g.nature}`.toLowerCase().includes(q));
        mount.innerHTML = `
          <div class="table-shell overflow-x-auto">
            <table class="text-xs text-left">
              <thead><tr><th>Group / Sub-Group Name</th><th>Under Parent Group</th><th>Nature</th><th>Origin</th><th class="text-right">Actions</th></tr></thead>
              <tbody>
                ${list.map((g) => {
                  const cIdx = customGroups.findIndex((c) => c.name.toLowerCase() === g.name.toLowerCase());
                  return `
                  <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/50">
                    <td class="${g.isPrimary ? 'font-extrabold' : 'pl-6 font-semibold'}">${g.isPrimary ? '' : '↳ '}${esc(g.name)}</td>
                    <td>${esc(g.parent || 'Primary (Top Level)')}</td>
                    <td><span class="px-2 py-0.5 rounded surface-muted text-[10px] font-bold">${g.nature}</span></td>
                    <td>${g.system ? '<span class="text-slate-500">Tally Default</span>' : '<span class="text-indigo-600 dark:text-indigo-400 font-semibold">Custom</span>'}</td>
                    <td class="text-right whitespace-nowrap space-x-1">
                      ${canGlCrud ? `<button data-grp="${esc(g.name)}" type="button" class="grp-add-led surface-muted px-2 py-1 rounded font-semibold text-emerald-700 dark:text-emerald-300">+ Add Ledger</button>` : ''}
                      ${!g.system && canGroupsCrud ? `<button data-cidx="${cIdx}" type="button" class="grp-edit surface-muted px-2 py-1 rounded font-semibold text-amber-700 dark:text-amber-300">Edit</button><button data-cidx="${cIdx}" type="button" class="grp-del surface-muted px-2 py-1 rounded font-semibold text-rose-700 dark:text-rose-300">Delete</button>` : ''}
                    </td>
                  </tr>`;
                }).join('')}
              </tbody>
            </table>
          </div>`;

        mount.querySelectorAll('.grp-add-led').forEach((b) => b.addEventListener('click', () => openGlAccountModal(null, -1, b.dataset.grp)));
        mount.querySelectorAll('.grp-edit').forEach((b) => b.addEventListener('click', () => { const i = Number(b.dataset.cidx); if (i >= 0) openGroupModal(customGroups[i], i); }));
        mount.querySelectorAll('.grp-del').forEach((b) => b.addEventListener('click', async () => {
          const i = Number(b.dataset.cidx);
          const g = customGroups[i];
          if (!g) return;
          if (allGroups.some((x) => x.parent === g.name)) return alert(`Cannot delete "${g.name}" — move or delete its child sub-groups first.`);
          if (getAllLedgers().some((a) => a.tallyGroup === g.name)) return alert(`Cannot delete "${g.name}" — move or delete ledgers assigned under it first.`);
          if (!confirm(`Delete custom group "${g.name}"?`)) return;
          customGroups.splice(i, 1);
          await saveAppSettings({ custom_account_groups: customGroups });
          syncLocalSettingsRef({ custom_account_groups: customGroups });
          render();
        }));
      } else if (masterSubTab === 'GL_HEADS') {
        const list = allLedgers.filter((a) => !q || `${a.name} ${a.tallyGroup || ''} ${a.group} ${a.description || ''}`.toLowerCase().includes(q));
        mount.innerHTML = `
          <div class="table-shell overflow-x-auto">
            <table class="text-xs text-left">
              <thead><tr><th>Account / Bank / Sub-Ledger</th><th>Under Tally Group</th><th>Nature</th><th>Origin</th><th class="text-right">Actions</th></tr></thead>
              <tbody>
                ${list.map((a) => {
                  const cIdx = customAccounts.findIndex((c) => c.name.toLowerCase() === a.name.toLowerCase());
                  return `
                  <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/50">
                    <td class="font-bold">${esc(a.name)}${a.description ? `<div class="text-[10px] font-normal text-slate-500">${esc(a.description)}</div>` : ''}</td>
                    <td>${esc(a.tallyGroup || GROUP_NATURE_TO_TALLY[a.group] || '-')}</td>
                    <td><span class="px-2 py-0.5 rounded surface-muted text-[10px] font-bold">${a.group}</span></td>
                    <td>${a.system ? '<span class="text-slate-500">System Default</span>' : '<span class="text-indigo-600 dark:text-indigo-400 font-semibold">Custom</span>'}</td>
                    <td class="text-right whitespace-nowrap space-x-1">
                      <button data-name="${esc(a.name)}" type="button" class="gl-view surface-muted px-2 py-1 rounded font-semibold hover:border-indigo-400">View</button>
                      ${!a.system && canGlCrud ? `<button data-cidx="${cIdx}" type="button" class="gl-edit surface-muted px-2 py-1 rounded font-semibold text-amber-700 dark:text-amber-300">Edit / Rename</button><button data-cidx="${cIdx}" type="button" class="gl-del surface-muted px-2 py-1 rounded font-semibold text-rose-700 dark:text-rose-300">Delete</button>` : ''}
                    </td>
                  </tr>`;
                }).join('')}
              </tbody>
            </table>
          </div>`;

        mount.querySelectorAll('.gl-view').forEach((b) => b.addEventListener('click', async () => {
          activeTab = 'LEDGER_STATEMENTS'; ledgerCategory = 'GL'; selectedLedgerEntity = b.dataset.name;
          await loadSelectedLedgerStatement(); render();
        }));
        mount.querySelectorAll('.gl-edit').forEach((b) => b.addEventListener('click', () => { const i = Number(b.dataset.cidx); if (i >= 0) openGlAccountModal(customAccounts[i], i); }));
        mount.querySelectorAll('.gl-del').forEach((b) => b.addEventListener('click', async () => {
          const i = Number(b.dataset.cidx);
          const a = customAccounts[i];
          if (!a || !confirm(`Delete custom account "${a.name}"?`)) return;
          customAccounts.splice(i, 1);
          await saveAppSettings({ custom_accounts: customAccounts });
          syncLocalSettingsRef({ custom_accounts: customAccounts });
          render();
        }));
      } else if (masterSubTab === 'CATEGORIES') {
        const list = Array.from(catCounts.values())
          .filter((c) => !q || c.category.toLowerCase().includes(q))
          .sort((a, b) => a.category.localeCompare(b.category));
        mount.innerHTML = `
          <div class="section-box text-[11px] text-slate-600 dark:text-slate-300">
            <strong>Cascade Category Rename:</strong> Renaming a category here updates all matching SKUs in <code>products</code>, overrides in <code>customer_category_prices</code>, <code>tier_markup_rules</code>, and <code>category_reorder_days</code> in one step. Run while online.
          </div>
          <div class="table-shell overflow-x-auto">
            <table class="text-xs text-left tabular-nums">
              <thead><tr><th>Product Category</th><th class="text-center">SKUs</th><th class="text-center">Total Shelf Units</th><th class="text-center">Margin % Override</th><th class="text-right">Actions</th></tr></thead>
              <tbody>
                ${list.map((c) => `
                  <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/50">
                    <td class="font-bold">${esc(c.category)}</td>
                    <td class="text-center">${c.count}</td>
                    <td class="text-center">${c.stock}</td>
                    <td class="text-center">${appSettings.tier_markup_rules?.category_overrides?.[c.category] ? 'Custom %' : 'Default %'}</td>
                    <td class="text-right whitespace-nowrap space-x-1">
                      ${canRenameCategories ? `<button data-cat="${esc(c.category)}" type="button" class="cat-rename surface-muted px-2.5 py-1 rounded font-semibold text-amber-700 dark:text-amber-300 hover:border-amber-400">Rename</button>` : ''}
                    </td>
                  </tr>`).join('')}
              </tbody>
            </table>
          </div>`;

        mount.querySelectorAll('.cat-rename').forEach((b) =>
          b.addEventListener('click', () => runCategoryCascadeRename(b.dataset.cat))
        );
      } else if (masterSubTab === 'CUSTOMERS') {
        const list = customers.filter((c) => {
          if (q && !`${c.shop_name} ${c.phone} ${c.gstin || ''} ${c.address || ''}`.toLowerCase().includes(q)) return false;
          if (custTierFilter !== 'ALL' && (c.customer_type || 'DEFAULT') !== custTierFilter) return false;
          const b = num(c.current_balance, 0);
          if (custBalFilter === 'DUE' && b <= 0.009) return false;
          if (custBalFilter === 'ADV' && b >= -0.009) return false;
          return true;
        });
        mount.innerHTML = `
          <div class="flex flex-wrap gap-2 mb-2">
            <select id="cm-f-tier" class="px-2 py-1 text-xs font-semibold">
              <option value="ALL">All Tiers</option>
              ${['DEFAULT', 'TRADE_A', 'TRADE_B', 'TRADE_C', 'TRADE_D', 'RETAIL'].map((t) => `<option value="${t}" ${custTierFilter === t ? 'selected' : ''}>${esc(priceLabels[t] || t)}</option>`).join('')}
            </select>
            <select id="cm-f-bal" class="px-2 py-1 text-xs font-semibold">
              <option value="ALL" ${custBalFilter === 'ALL' ? 'selected' : ''}>All Balances</option>
              <option value="DUE" ${custBalFilter === 'DUE' ? 'selected' : ''}>Due &gt; ₹0</option>
              <option value="ADV" ${custBalFilter === 'ADV' ? 'selected' : ''}>Advance &lt; ₹0</option>
            </select>
          </div>
          <div class="table-shell overflow-x-auto">
            <table class="text-xs text-left tabular-nums">
              <thead><tr><th>Shop / Customer Name</th><th>Phone</th><th>Price Tier</th><th>GSTIN</th><th class="text-right">Khata Balance</th><th class="text-right">Actions</th></tr></thead>
              <tbody>
                ${list.slice(0, 150).map((c) => {
                  const bal = num(c.current_balance, 0);
                  return `
                  <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/50">
                    <td class="font-bold">${esc(c.shop_name)}</td><td>${esc(c.phone)}</td>
                    <td><span class="px-2 py-0.5 rounded surface-muted text-[10px] font-semibold">${esc(priceLabels[c.customer_type] || c.customer_type || 'DEFAULT')}</span></td>
                    <td>${esc(c.gstin || '—')}</td>
                    <td class="text-right font-bold ${bal > 0 ? 'text-rose-600' : bal < 0 ? 'text-emerald-600' : ''}">₹${bal.toFixed(2)}</td>
                    <td class="text-right whitespace-nowrap space-x-1">
                      <button data-id="${c.id}" type="button" class="cm-view surface-muted px-2 py-1 rounded font-semibold">View</button>
                      ${canCustCrud ? `<button data-id="${c.id}" type="button" class="cm-edit surface-muted px-2 py-1 rounded font-semibold text-amber-700 dark:text-amber-300">Edit</button><button data-id="${c.id}" type="button" class="cm-del surface-muted px-2 py-1 rounded font-semibold text-rose-700 dark:text-rose-300">Delete</button>` : ''}
                    </td>
                  </tr>`;
                }).join('')}
              </tbody>
            </table>
          </div>`;

        document.getElementById('cm-f-tier')?.addEventListener('change', (e) => { custTierFilter = e.target.value; render(); });
        document.getElementById('cm-f-bal')?.addEventListener('change', (e) => { custBalFilter = e.target.value; render(); });
        mount.querySelectorAll('.cm-view').forEach((b) => b.addEventListener('click', async () => { activeTab = 'LEDGER_STATEMENTS'; ledgerCategory = 'CUSTOMER'; selectedLedgerEntity = b.dataset.id; await loadSelectedLedgerStatement(); render(); }));
        mount.querySelectorAll('.cm-edit').forEach((b) => b.addEventListener('click', () => { const c = customers.find((x) => String(x.id) === String(b.dataset.id)); if (c) openCustomerMasterModal(c); }));
        mount.querySelectorAll('.cm-del').forEach((b) => b.addEventListener('click', async () => {
          const c = customers.find((x) => String(x.id) === String(b.dataset.id));
          if (!c || !confirm(`Delete customer "${c.shop_name}"?`)) return;
          if (supabase && isConfigured()) {
            const { error } = await supabase.from('customers').delete().eq('id', c.id);
            if (error) return alert(`Cannot delete customer with past history (${error.message}).`);
          }
          await loadCoreData(); render();
        }));
      } else {
        const hubs = Array.from(new Set(suppliers.map((s) => String(s.market_location || s.city || 'LOCAL').trim()).filter(Boolean))).sort();
        const list = suppliers.filter((s) => {
          const hub = String(s.market_location || s.city || 'LOCAL').trim();
          if (q && !`${supName(s)} ${s.phone || ''} ${hub}`.toLowerCase().includes(q)) return false;
          if (supHubFilter !== 'ALL' && hub !== supHubFilter) return false;
          const pay = num(s.current_payable, 0);
          if (supBalFilter === 'DUE' && pay <= 0.009) return false;
          return true;
        });
        mount.innerHTML = `
          <div class="flex flex-wrap gap-2 mb-2">
            <select id="sm-f-hub" class="px-2 py-1 text-xs font-semibold">
              <option value="ALL">All Hubs</option>
              ${hubs.map((h) => `<option value="${esc(h)}" ${supHubFilter === h ? 'selected' : ''}>${esc(h)}</option>`).join('')}
            </select>
            <select id="sm-f-bal" class="px-2 py-1 text-xs font-semibold">
              <option value="ALL" ${supBalFilter === 'ALL' ? 'selected' : ''}>All Balances</option>
              <option value="DUE" ${supBalFilter === 'DUE' ? 'selected' : ''}>Payable Due &gt; ₹0</option>
            </select>
          </div>
          <div class="table-shell overflow-x-auto">
            <table class="text-xs text-left tabular-nums">
              <thead><tr><th>Supplier Name</th><th>Phone</th><th>Market Hub</th><th>Cycle</th><th class="text-right">Payable Balance</th><th class="text-right">Actions</th></tr></thead>
              <tbody>
                ${list.slice(0, 150).map((s) => {
                  const pay = num(s.current_payable, 0);
                  return `
                  <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/50">
                    <td class="font-bold">${esc(supName(s))}</td><td>${esc(s.phone || '—')}</td>
                    <td>${esc(s.market_location || s.city || '—')}</td>
                    <td><span class="px-2 py-0.5 rounded surface-muted text-[10px] font-semibold">${esc(s.settlement_cycle || 'WEEKLY')}</span></td>
                    <td class="text-right font-bold ${pay > 0 ? 'text-amber-600' : ''}">₹${pay.toFixed(2)}</td>
                    <td class="text-right whitespace-nowrap space-x-1">
                      <button data-id="${s.id}" type="button" class="sm-view surface-muted px-2 py-1 rounded font-semibold">View</button>
                      ${canSupCrud ? `<button data-id="${s.id}" type="button" class="sm-edit surface-muted px-2 py-1 rounded font-semibold text-amber-700 dark:text-amber-300">Edit</button><button data-id="${s.id}" type="button" class="sm-del surface-muted px-2 py-1 rounded font-semibold text-rose-700 dark:text-rose-300">Delete</button>` : ''}
                    </td>
                  </tr>`;
                }).join('')}
              </tbody>
            </table>
          </div>`;

        document.getElementById('sm-f-hub')?.addEventListener('change', (e) => { supHubFilter = e.target.value; render(); });
        document.getElementById('sm-f-bal')?.addEventListener('change', (e) => { supBalFilter = e.target.value; render(); });
        mount.querySelectorAll('.sm-view').forEach((b) => b.addEventListener('click', async () => { activeTab = 'LEDGER_STATEMENTS'; ledgerCategory = 'SUPPLIER'; selectedLedgerEntity = b.dataset.id; await loadSelectedLedgerStatement(); render(); }));
        mount.querySelectorAll('.sm-edit').forEach((b) => b.addEventListener('click', () => { const s = suppliers.find((x) => String(x.id) === String(b.dataset.id)); if (s) openSupplierMasterModal(s); }));
        mount.querySelectorAll('.sm-del').forEach((b) => b.addEventListener('click', async () => {
          const s = suppliers.find((x) => String(x.id) === String(b.dataset.id));
          if (!s || !confirm(`Delete supplier "${supName(s)}"?`)) return;
          if (supabase && isConfigured()) {
            const { error } = await supabase.from('suppliers').delete().eq('id', s.id);
            if (error) return alert(`Cannot delete supplier with purchase history (${error.message}).`);
          }
          await loadCoreData(); render();
        }));
      }
    }

    // =========================================================================
    // TAB 3: RECEIPTS, SUSPENSE & PAYOUTS
    // =========================================================================
    else if (activeTab === 'RECEIPTS_PAYOUTS') {
      body.innerHTML = `
        <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <div class="section-box space-y-3">
            <div class="flex justify-between items-center">
              <h3 class="font-bold text-sm text-indigo-600 dark:text-indigo-400">Customer Khata Receipt</h3>
              ${canCustCrud ? `<button id="rcp-add-cust" type="button" class="surface-card px-2 py-1 rounded text-[11px] font-semibold">+ Add Customer</button>` : ''}
            </div>
            <select id="rcp-cust-sel" class="w-full p-2 font-semibold">
              ${customers.map((c) => `<option value="${c.id}">${esc(c.shop_name)} (${esc(c.phone)}) — Bal: ₹${num(c.current_balance, 0).toFixed(2)}</option>`).join('')}
            </select>
            <div class="grid grid-cols-3 gap-2">
              <div><label class="font-semibold">Cash (₹)</label><input id="rcp-cash" type="number" step="0.01" placeholder="0" class="w-full mt-1 p-2" /></div>
              <div><label class="font-semibold">UPI / NEFT (₹)</label><input id="rcp-bank" type="number" step="0.01" placeholder="0" class="w-full mt-1 p-2" /></div>
              <div><label class="font-semibold">Waiver / Disc (₹)</label><input id="rcp-disc" type="number" step="0.01" placeholder="0" class="w-full mt-1 p-2" /></div>
            </div>
            <div class="grid grid-cols-2 gap-2">
              <input id="rcp-utr" placeholder="UTR / Ref (Optional)" class="p-2" />
              <input id="rcp-note" placeholder="Narration / Note" class="p-2" />
            </div>
            <button id="btn-post-receipt" type="button" class="w-full bg-indigo-600 hover:bg-indigo-700 text-white font-bold py-2 rounded-lg">Post Customer Receipt</button>
          </div>

          <div class="section-box space-y-3">
            <div class="flex justify-between items-center">
              <h3 class="font-bold text-sm text-indigo-600 dark:text-indigo-400">Supplier Payout</h3>
              ${canSupCrud ? `<button id="pay-add-sup" type="button" class="surface-card px-2 py-1 rounded text-[11px] font-semibold">+ Add Supplier</button>` : ''}
            </div>
            <select id="pay-sup-sel" class="w-full p-2 font-semibold">
              ${suppliers.map((s) => `<option value="${s.id}">${esc(supName(s))} (${esc(s.market_location || 'Local')}) — Due: ₹${num(s.current_payable, 0).toFixed(2)}</option>`).join('')}
            </select>
            <div class="grid grid-cols-3 gap-2">
              <div><label class="font-semibold">Amount Paid (₹)</label><input id="pay-amt" type="number" step="0.01" placeholder="0" class="w-full mt-1 p-2" /></div>
              <div><label class="font-semibold">Disc Received (₹)</label><input id="pay-disc" type="number" step="0.01" placeholder="0" class="w-full mt-1 p-2" /></div>
              <div><label class="font-semibold">Mode</label><select id="pay-mode" class="w-full mt-1 p-2"><option value="UPI">UPI</option><option value="NEFT">NEFT / RTGS</option><option value="CASH">Cash Drawer</option></select></div>
            </div>
            <input id="pay-note" placeholder="Payment remark / UTR (Optional)..." class="w-full p-2" />
            <button id="btn-post-payout" type="button" class="w-full bg-indigo-600 hover:bg-indigo-700 text-white font-bold py-2 rounded-lg">Post Vendor Payment</button>
          </div>
        </div>

        <div class="section-box space-y-2.5">
          <div class="flex flex-wrap justify-between items-center gap-2">
            <div><h3 class="font-bold text-sm text-slate-700 dark:text-slate-200">Unallocated Bank Suspense Queue (${suspenseRows.length})</h3><p class="text-[11px] text-slate-500">Log incoming NEFT/IMPS credits whose sender is unknown and claim them to a customer later.</p></div>
            <button id="btn-add-suspense" type="button" class="bg-indigo-600 hover:bg-indigo-700 text-white font-semibold px-3 py-1.5 rounded-lg">+ Add Unclaimed Transfer</button>
          </div>
          <div class="table-shell overflow-x-auto">
            <table class="text-xs text-left tabular-nums">
              <thead><tr><th>Date</th><th>Sender Info</th><th>UTR Ref</th><th class="text-right">Amount</th><th>Status</th><th class="text-right">Actions</th></tr></thead>
              <tbody>
                ${suspenseRows.length === 0 ? `<tr><td colspan="6" class="py-5 text-center text-slate-500">No unallocated bank suspense entries.</td></tr>` : suspenseRows.map((sr) => `
                  <tr>
                    <td>${esc(String(sr.received_date || sr.created_at || '').slice(0, 10))}</td>
                    <td class="font-semibold">${esc(sr.sender_info || 'Unknown Sender')}</td>
                    <td>${esc(sr.utr_ref || '—')}</td>
                    <td class="text-right font-bold">₹${num(sr.amount, 0).toFixed(2)}</td>
                    <td><span class="px-2 py-0.5 rounded surface-muted text-[10px] font-bold">${esc(sr.status || 'UNCLAIMED')}</span></td>
                    <td class="text-right space-x-1">
                      <button data-id="${sr.id}" type="button" class="sp-view surface-muted px-2 py-1 rounded font-semibold">View</button>
                      ${sr.status !== 'CLAIMED' ? `<button data-id="${sr.id}" type="button" class="sp-edit surface-muted px-2 py-1 rounded font-semibold text-amber-700">Edit</button><button data-id="${sr.id}" type="button" class="sp-claim bg-indigo-600 text-white px-2 py-1 rounded font-semibold">Claim</button><button data-id="${sr.id}" type="button" class="sp-del surface-muted px-2 py-1 rounded font-semibold text-rose-700">Delete</button>` : ''}
                    </td>
                  </tr>`).join('')}
              </tbody>
            </table>
          </div>
        </div>`;

      document.getElementById('rcp-add-cust')?.addEventListener('click', () => openCustomerMasterModal(null));
      document.getElementById('pay-add-sup')?.addEventListener('click', () => openSupplierMasterModal(null));
      document.getElementById('btn-post-receipt')?.addEventListener('click', async () => {
        const custId = Number(document.getElementById('rcp-cust-sel').value);
        const total = num(document.getElementById('rcp-cash').value) + num(document.getElementById('rcp-bank').value) + num(document.getElementById('rcp-disc').value);
        if (total <= 0) return alert('Enter a positive receipt or discount amount.');
        if (supabase && isConfigured()) {
          const cust = customers.find((c) => Number(c.id) === custId);
          const nextBal = round2(num(cust?.current_balance) - total);
          await safeUpdate('customers', custId, { current_balance: nextBal });
          await safeInsert('customer_ledger', {
            customer_id: custId, txn_type: 'RECEIPT',
            reference_no: document.getElementById('rcp-utr').value.trim() || `RCP-${Date.now().toString().slice(-6)}`,
            debit_amount: 0, credit_amount: total, running_balance: nextBal,
            payment_mode: num(document.getElementById('rcp-bank').value) > 0 ? 'UPI' : 'CASH',
            notes: document.getElementById('rcp-note').value.trim() || 'Khata Receipt'
          });
        }
        alert('Customer receipt posted!');
        await Promise.all([loadCoreData(), loadDaybookForDate(daybookDate)]); render();
      });
      document.getElementById('btn-post-payout')?.addEventListener('click', async () => {
        const supId = Number(document.getElementById('pay-sup-sel').value);
        const amt = num(document.getElementById('pay-amt').value);
        const disc = num(document.getElementById('pay-disc').value);
        if (amt + disc <= 0) return alert('Enter a positive payout or discount amount.');
        if (supabase && isConfigured()) {
          const { error } = await supabase.rpc('process_vendor_payment', {
            p_supplier_id: supId, p_amount_paid: amt, p_discount_received: disc,
            p_payment_mode: document.getElementById('pay-mode').value,
            p_notes: document.getElementById('pay-note').value.trim()
          });
          if (error) return alert(error.message);
        }
        alert('Vendor payout recorded!');
        await Promise.all([loadCoreData(), loadDaybookForDate(daybookDate)]); render();
      });
      document.getElementById('btn-add-suspense')?.addEventListener('click', async () => {
        const amount = num(prompt('Unallocated Bank Credit Amount (₹):'));
        if (amount <= 0) return;
        const sender = prompt('Sender Name / Bank Narration:') || 'Unknown NEFT Sender';
        const utr = prompt('UTR / Reference (Optional):') || null;
        if (supabase && isConfigured()) await safeInsert('bank_suspense', { amount, sender_info: sender.trim(), utr_ref: utr, status: 'UNCLAIMED' });
        await loadCoreData(); render();
      });
      body.querySelectorAll('.sp-view').forEach((b) => b.addEventListener('click', () => {
        const sr = suspenseRows.find((x) => String(x.id) === String(b.dataset.id));
        if (sr) alert(`Bank Suspense #${sr.id}\nSender: ${sr.sender_info}\nUTR: ${sr.utr_ref || 'None'}\nAmount: ₹${sr.amount}\nStatus: ${sr.status}`);
      }));
      body.querySelectorAll('.sp-edit').forEach((b) => b.addEventListener('click', async () => {
        const sr = suspenseRows.find((x) => String(x.id) === String(b.dataset.id));
        if (!sr) return;
        const nextSender = prompt('Update Sender Info:', sr.sender_info || '');
        if (nextSender === null) return;
        if (supabase && isConfigured()) await safeUpdate('bank_suspense', sr.id, { sender_info: nextSender.trim() });
        await loadCoreData(); render();
      }));
      body.querySelectorAll('.sp-claim').forEach((b) => b.addEventListener('click', async () => {
        const sr = suspenseRows.find((x) => String(x.id) === String(b.dataset.id));
        const custId = Number(document.getElementById('rcp-cust-sel').value);
        const cust = customers.find((c) => Number(c.id) === custId);
        if (!sr || !cust || !confirm(`Claim ₹${sr.amount} from ${sr.sender_info} and credit "${cust.shop_name}"?`)) return;
        if (supabase && isConfigured()) {
          const nextBal = round2(num(cust.current_balance) - num(sr.amount));
          await safeUpdate('customers', custId, { current_balance: nextBal });
          await safeInsert('customer_ledger', { customer_id: custId, txn_type: 'RECEIPT', reference_no: sr.utr_ref || `SUSP-${sr.id}`, debit_amount: 0, credit_amount: num(sr.amount), running_balance: nextBal, payment_mode: 'NEFT', notes: `Claimed Bank Suspense: ${sr.sender_info}` });
          await safeUpdate('bank_suspense', sr.id, { status: 'CLAIMED', claimed_customer_id: custId });
        }
        await loadCoreData(); render();
      }));
      body.querySelectorAll('.sp-del').forEach((b) => b.addEventListener('click', async () => {
        if (!confirm('Delete this unclaimed suspense entry?')) return;
        if (supabase && isConfigured()) await supabase.from('bank_suspense').delete().eq('id', b.dataset.id);
        await loadCoreData(); render();
      }));
    }

    // =========================================================================
    // TAB 4: CONTRA & DOUBLE-ENTRY JOURNAL VOUCHERS
    // =========================================================================
    else if (activeTab === 'CONTRA_JOURNAL') {
      const allAccounts = getAllLedgers();
      const assetAccounts = allAccounts.filter((a) => a.group === 'ASSET');
      const sumDr = round2(jvLines.reduce((s, l) => s + num(l.dr), 0));
      const sumCr = round2(jvLines.reduce((s, l) => s + num(l.cr), 0));
      const isBalanced = sumDr > 0 && Math.abs(sumDr - sumCr) < 0.01;

      body.innerHTML = `
        <div class="section-box space-y-3">
          <div class="flex flex-wrap justify-between items-center gap-2">
            <div><h3 class="font-bold text-sm text-indigo-600 dark:text-indigo-400">Inter-Account Contra Transfer</h3><p class="text-[11px] text-slate-500">Cash Deposit to Bank, ATM Withdrawal, or QR Settlement between Asset accounts.</p></div>
            ${canGlCrud ? `<button id="btn-cj-add-acct" type="button" class="surface-card px-2.5 py-1 rounded-lg font-semibold text-indigo-600 dark:text-indigo-400">+ Add Bank / Cash Account</button>` : ''}
          </div>
          <div class="grid grid-cols-1 sm:grid-cols-5 gap-2.5 items-end">
            <div><label class="font-semibold">From Account (Cr)</label><select id="ct-from" class="w-full mt-1 p-2">${assetAccounts.map((a) => `<option value="${esc(a.name)}">${esc(a.name)}</option>`).join('')}</select></div>
            <div><label class="font-semibold">To Account (Dr)</label><select id="ct-to" class="w-full mt-1 p-2">${assetAccounts.map((a, i) => `<option value="${esc(a.name)}" ${i === 1 ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}</select></div>
            <div><label class="font-semibold">Amount (₹)</label><input id="ct-amt" type="number" step="0.01" placeholder="0.00" class="w-full mt-1 p-2 font-bold" /></div>
            <div><label class="font-semibold">Narration</label><input id="ct-narr" placeholder="e.g. Cash deposited to HDFC" class="w-full mt-1 p-2" /></div>
            <button id="btn-post-contra" type="button" class="bg-indigo-600 hover:bg-indigo-700 text-white font-bold py-2 px-3 rounded-lg">Post Contra</button>
          </div>
        </div>

        <div class="section-box space-y-3">
          <div class="flex flex-wrap justify-between items-center gap-2">
            <div><h3 class="font-bold text-sm text-indigo-600 dark:text-indigo-400">Double-Entry Journal Voucher</h3><p class="text-[11px] text-slate-500">Strict parity required: Total Debit must equal Total Credit.</p></div>
            <div class="flex items-center gap-3">
              <label class="flex items-center gap-1.5 font-semibold cursor-pointer"><input id="jv-stat-chk" type="checkbox" ${jvStatutory ? 'checked' : ''} /><span>Include in Statutory GST/ITR Books</span></label>
              <input id="jv-date-inp" type="date" value="${esc(jvDate)}" class="px-2.5 py-1.5 text-xs" />
            </div>
          </div>

          <div class="table-shell overflow-x-auto">
            <table class="text-xs text-left tabular-nums">
              <thead><tr><th>Account Head</th><th>Group</th><th class="text-right w-32">Debit (₹)</th><th class="text-right w-32">Credit (₹)</th><th class="text-right">Action</th></tr></thead>
              <tbody>
                ${jvLines.map((l, idx) => `
                  <tr>
                    <td><select data-idx="${idx}" class="jv-acct w-full p-1.5 font-semibold">${allAccounts.map((a) => `<option value="${esc(a.name)}" data-grp="${a.group}" ${a.name === l.account ? 'selected' : ''}>${esc(a.name)} (${esc(a.tallyGroup || a.group)})</option>`).join('')}</select></td>
                    <td><span class="px-2 py-0.5 rounded surface-muted text-[10px] font-bold">${l.group_name}</span></td>
                    <td class="text-right"><input data-idx="${idx}" type="number" step="0.01" value="${l.dr || ''}" placeholder="0.00" class="jv-dr w-28 text-right p-1.5" /></td>
                    <td class="text-right"><input data-idx="${idx}" type="number" step="0.01" value="${l.cr || ''}" placeholder="0.00" class="jv-cr w-28 text-right p-1.5" /></td>
                    <td class="text-right">${jvLines.length > 2 ? `<button data-idx="${idx}" type="button" class="jv-del surface-muted px-2 py-1 rounded text-rose-700 font-semibold">Delete</button>` : ''}</td>
                  </tr>`).join('')}
              </tbody>
            </table>
          </div>
          <div class="flex flex-wrap justify-between items-center gap-2">
            <button id="btn-jv-add-line" type="button" class="surface-card px-3 py-1.5 rounded-lg font-semibold">+ Add Line</button>
            <div class="flex items-center gap-4 tabular-nums font-bold">
              <span>Total Dr: ₹${sumDr.toFixed(2)}</span><span>Total Cr: ₹${sumCr.toFixed(2)}</span>
              <span class="${isBalanced ? 'text-emerald-600' : 'text-rose-600'}">${isBalanced ? 'BALANCED ✓' : `DIFF: ₹${Math.abs(sumDr - sumCr).toFixed(2)}`}</span>
            </div>
          </div>
          <div class="flex flex-wrap gap-2">
            <input id="jv-narr-inp" value="${esc(jvNarration)}" placeholder="Mandatory Voucher Narration..." class="flex-1 min-w-[240px] p-2" />
            <button id="btn-post-jv" type="button" ${!isBalanced ? 'disabled' : ''} class="bg-indigo-600 hover:bg-indigo-700 disabled:opacity-40 text-white font-bold px-5 py-2 rounded-lg">Post Journal Voucher</button>
          </div>
        </div>`;

      document.getElementById('btn-cj-add-acct')?.addEventListener('click', () => openGlAccountModal(null, -1, 'Bank Accounts'));
      document.getElementById('btn-post-contra')?.addEventListener('click', async () => {
        const fromAcc = document.getElementById('ct-from').value;
        const toAcc = document.getElementById('ct-to').value;
        const amt = num(document.getElementById('ct-amt').value);
        if (amt <= 0) return alert('Enter a positive transfer amount.');
        if (fromAcc === toAcc) return alert('Source and destination accounts must differ.');
        if (supabase && isConfigured()) {
          const { error } = await supabase.rpc('process_contra_transfer', {
            p_from_account: fromAcc, p_to_account: toAcc, p_amount: amt,
            p_voucher_date: new Date().toISOString().slice(0, 10),
            p_narration: document.getElementById('ct-narr').value.trim() || 'Inter-account transfer',
            p_is_statutory: effectiveScope !== 'NON_GST'
          });
          if (error) return alert(error.message);
        }
        alert(`Contra Transfer posted: ₹${amt.toFixed(2)} (${fromAcc} → ${toAcc})`);
        await Promise.all([loadCoreData(), loadDaybookForDate(daybookDate)]); render();
      });
      document.getElementById('jv-stat-chk')?.addEventListener('change', (e) => { jvStatutory = e.target.checked; });
      document.getElementById('jv-date-inp')?.addEventListener('change', (e) => { jvDate = e.target.value; });
      document.getElementById('jv-narr-inp')?.addEventListener('input', (e) => { jvNarration = e.target.value; });
      body.querySelectorAll('.jv-acct').forEach((sel) => sel.addEventListener('change', () => {
        const i = Number(sel.dataset.idx); jvLines[i].account = sel.value; jvLines[i].group_name = sel.options[sel.selectedIndex]?.dataset?.grp || 'EXPENSE'; render();
      }));
      body.querySelectorAll('.jv-dr').forEach((inp) => inp.addEventListener('change', () => {
        const i = Number(inp.dataset.idx); jvLines[i].dr = Math.max(0, num(inp.value)); if (jvLines[i].dr > 0) jvLines[i].cr = 0; render();
      }));
      body.querySelectorAll('.jv-cr').forEach((inp) => inp.addEventListener('change', () => {
        const i = Number(inp.dataset.idx); jvLines[i].cr = Math.max(0, num(inp.value)); if (jvLines[i].cr > 0) jvLines[i].dr = 0; render();
      }));
      body.querySelectorAll('.jv-del').forEach((b) => b.addEventListener('click', () => { jvLines.splice(Number(b.dataset.idx), 1); render(); }));
      document.getElementById('btn-jv-add-line')?.addEventListener('click', () => {
        const first = allAccounts[0] || { name: 'Cash Drawer', group: 'ASSET' };
        jvLines.push({ account: first.name, group_name: first.group, dr: 0, cr: 0 }); render();
      });
      document.getElementById('btn-post-jv')?.addEventListener('click', async () => {
        if (!jvNarration.trim()) return alert('Enter a narration for the journal voucher.');
        if (supabase && isConfigured()) {
          const { error } = await supabase.rpc('process_journal_voucher', {
            p_voucher_date: jvDate, p_narration: jvNarration.trim(), p_is_statutory: jvStatutory,
            p_lines: jvLines.filter((l) => l.dr > 0 || l.cr > 0)
          });
          if (error) return alert(error.message);
        }
        alert('Balanced Journal Voucher posted!');
        jvNarration = '';
        jvLines = [{ account: 'Cash Drawer', group_name: 'ASSET', dr: 0, cr: 0 }, { account: 'Owner Capital', group_name: 'EQUITY', dr: 0, cr: 0 }];
        await Promise.all([loadCoreData(), loadDaybookForDate(daybookDate)]); render();
      });
    }

    // =========================================================================
    // TAB 5: LEDGERS, TRIAL BALANCE & P&L (3-Way Scope + FY Filtered)
    // =========================================================================
    else if (activeTab === 'LEDGER_STATEMENTS') {
      const allAccounts = getAllLedgers().filter((a) => matchesBookScope(a.statutory !== false, effectiveScope));
      const scopeJl = journalVouchers
        .filter((v) => matchesBookScope(v.is_statutory !== false, effectiveScope))
        .filter((v) => !v.voucher_date || (v.voucher_date >= fyInfo.start && v.voucher_date <= fyInfo.end))
        .flatMap((v) => v.journal_lines || []);

      const stockVal = productsList.reduce((s, p) => {
        const qty = effectiveScope === 'GST_STATUTORY'
          ? Math.max(0, num(p.statutory_stock_qty ?? 0))
          : effectiveScope === 'NON_GST'
          ? Math.max(0, num(p.actual_stock_qty ?? 0) - num(p.statutory_stock_qty ?? 0))
          : Math.max(0, num(p.actual_stock_qty ?? 0));
        return s + qty * num(p.cost_price, 0);
      }, 0);

      const openingRows = effectiveScope === 'NON_GST' ? [] : getFyOpeningRows(fyInfo.fy);
      const fin = buildStatementsFallback({
        journalLines: scopeJl,
        openingRows,
        receivablesTotal: effectiveScope === 'NON_GST' ? 0 : customers.reduce((s, c) => s + Math.max(0, num(c.current_balance)), 0),
        payablesTotal: effectiveScope === 'NON_GST' ? 0 : suppliers.reduce((s, sp) => s + Math.max(0, num(sp.current_payable)), 0),
        stockValue: stockVal
      });

      body.innerHTML = `
        <div class="section-box space-y-3">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex flex-wrap items-center gap-2">
              <select id="led-cat-sel" class="px-2.5 py-1.5 text-xs font-semibold">
                <option value="GL" ${ledgerCategory === 'GL' ? 'selected' : ''}>GL / Bank Head</option>
                <option value="CUSTOMER" ${ledgerCategory === 'CUSTOMER' ? 'selected' : ''}>Customer Khata</option>
                <option value="SUPPLIER" ${ledgerCategory === 'SUPPLIER' ? 'selected' : ''}>Supplier Payable</option>
              </select>
              <select id="led-ent-sel" class="px-2.5 py-1.5 text-xs font-semibold min-w-[220px]">
                ${ledgerCategory === 'GL'
                  ? allAccounts.map((a) => `<option value="${esc(a.name)}" ${String(selectedLedgerEntity) === a.name ? 'selected' : ''}>${esc(a.name)} (${esc(a.tallyGroup || a.group)})</option>`).join('')
                  : ledgerCategory === 'CUSTOMER'
                  ? customers.map((c) => `<option value="${c.id}" ${String(selectedLedgerEntity) === String(c.id) ? 'selected' : ''}>${esc(c.shop_name)} (${esc(c.phone)})</option>`).join('')
                  : suppliers.map((s) => `<option value="${s.id}" ${String(selectedLedgerEntity) === String(s.id) ? 'selected' : ''}>${esc(supName(s))}</option>`).join('')}
              </select>
              <input id="led-from" type="date" value="${esc(ledgerFromDate)}" class="px-2 py-1.5 text-xs" />
              <input id="led-to" type="date" value="${esc(ledgerToDate)}" class="px-2 py-1.5 text-xs" />
            </div>
            <div class="flex gap-1.5">
              <button id="btn-led-refresh" type="button" class="bg-indigo-600 text-white font-semibold px-3 py-1.5 rounded-lg">Load</button>
              <button id="btn-led-csv" type="button" class="surface-card font-semibold px-3 py-1.5 rounded-lg">Export CSV</button>
            </div>
          </div>

          <div class="table-shell overflow-x-auto max-h-[38vh] overflow-y-auto">
            <table class="text-xs text-left tabular-nums">
              <thead><tr><th>Date</th><th>Ref No</th><th>Particulars</th><th class="text-right">Debit (₹)</th><th class="text-right">Credit (₹)</th><th class="text-right">Running Bal</th><th class="text-right">Action</th></tr></thead>
              <tbody>
                ${ledgerRows.length === 0 ? `<tr><td colspan="7" class="py-6 text-center text-slate-500">No entries in this date range / book scope.</td></tr>` : ledgerRows.map((r) => `
                  <tr>
                    <td>${esc(r.date)}</td><td class="font-semibold">${esc(r.ref)}</td><td>${esc(r.particulars)}</td>
                    <td class="text-right">${r.dr > 0 ? '₹' + r.dr.toFixed(2) : '—'}</td>
                    <td class="text-right">${r.cr > 0 ? '₹' + r.cr.toFixed(2) : '—'}</td>
                    <td class="text-right font-bold">₹${r.balance.toFixed(2)}</td>
                    <td class="text-right"><button data-id="${r.id}" type="button" class="lr-view surface-muted px-2 py-1 rounded font-semibold">View</button></td>
                  </tr>`).join('')}
              </tbody>
            </table>
          </div>
        </div>

        <div class="section-box space-y-3">
          <div class="flex flex-wrap justify-between items-center gap-2">
            <div><h3 class="font-bold text-sm text-indigo-600 dark:text-indigo-400">Trial Balance &amp; P&amp;L (${esc(scopeLabel(effectiveScope))} • FY ${esc(fyInfo.fy)})</h3></div>
            <div class="flex flex-wrap gap-3 tabular-nums font-bold">
              <span>Trial Dr: ₹${fin.sumDr.toFixed(2)}</span><span>Trial Cr: ₹${fin.sumCr.toFixed(2)}</span>
              <span class="${fin.netProfit >= 0 ? 'text-emerald-600' : 'text-rose-600'}">Net P&amp;L: ₹${fin.netProfit.toFixed(2)}</span>
            </div>
          </div>
          <div class="table-shell overflow-x-auto">
            <table class="text-xs text-left tabular-nums">
              <thead><tr><th>Account Head</th><th>Nature</th><th class="text-right">Total Debit (₹)</th><th class="text-right">Total Credit (₹)</th></tr></thead>
              <tbody>
                ${fin.trialRows.length === 0 ? `<tr><td colspan="4" class="py-5 text-center text-slate-500">No ledger balances recorded yet for this scope.</td></tr>` : fin.trialRows.map((tr) => `
                  <tr><td class="font-semibold">${esc(tr.account_head)}</td><td>${esc(tr.account_group)}</td><td class="text-right">${tr.debit > 0 ? '₹' + tr.debit.toFixed(2) : '—'}</td><td class="text-right">${tr.credit > 0 ? '₹' + tr.credit.toFixed(2) : '—'}</td></tr>`).join('')}
              </tbody>
            </table>
          </div>
        </div>`;

      document.getElementById('led-cat-sel')?.addEventListener('change', async (e) => {
        ledgerCategory = e.target.value;
        selectedLedgerEntity = ledgerCategory === 'GL' ? (allAccounts[0]?.name || 'Cash Drawer') : ledgerCategory === 'CUSTOMER' ? String(customers[0]?.id || '') : String(suppliers[0]?.id || '');
        await loadSelectedLedgerStatement(); render();
      });
      document.getElementById('led-ent-sel')?.addEventListener('change', async (e) => { selectedLedgerEntity = e.target.value; await loadSelectedLedgerStatement(); render(); });
      document.getElementById('led-from')?.addEventListener('change', (e) => { ledgerFromDate = e.target.value; });
      document.getElementById('led-to')?.addEventListener('change', (e) => { ledgerToDate = e.target.value; });
      document.getElementById('btn-led-refresh')?.addEventListener('click', async () => { await loadSelectedLedgerStatement(); render(); });
      document.getElementById('btn-led-csv')?.addEventListener('click', () => {
        const csv = ['Date,Ref,Particulars,Debit,Credit,Balance', ...ledgerRows.map((r) => `"${r.date}","${r.ref}","${String(r.particulars).replace(/"/g, '""')}",${r.dr},${r.cr},${r.balance}`)].join('\n');
        const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' })); a.download = `VTEL_LEDGER_${fyInfo.fy}.csv`; a.click();
      });
      body.querySelectorAll('.lr-view').forEach((b) => b.addEventListener('click', () => {
        const r = ledgerRows.find((x) => String(x.id) === String(b.dataset.id));
        if (r) alert(`Ref: ${r.ref}\nDate: ${r.date}\nParticulars: ${r.particulars}\nDebit: ₹${r.dr.toFixed(2)}\nCredit: ₹${r.cr.toFixed(2)}\nBalance: ₹${r.balance.toFixed(2)}`);
      }));
    }

    // =========================================================================
    // TAB 6: EDITABLE FY OPENING BALANCES & PRE-ROLLOVER CARRY-FORWARD
    // =========================================================================
    else if (activeTab === 'OPENING_ROLLOVER') {
      if (!closingDraft.length) closingDraft = buildPreRolloverDraft().rows;
      const calcTotals = (rows) => {
        const dr = round2(rows.filter((r) => r.type === 'DR').reduce((s, r) => s + num(r.amount), 0));
        const cr = round2(rows.filter((r) => r.type === 'CR').reduce((s, r) => s + num(r.amount), 0));
        return { dr, cr, diff: round2(dr - cr) };
      };
      const opT = calcTotals(openingDraft);
      const clT = calcTotals(closingDraft);
      const allAccounts = getAllLedgers();

      body.innerHTML = `
        <div class="section-box flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 class="font-bold text-sm text-indigo-600 dark:text-indigo-400">FY Opening Balance Editor &amp; Statutory Carry-Forward (${esc(fyInfo.fy)} → ${esc(fyInfo.nextFy)})</h3>
            <p class="text-[11px] text-slate-500">Edit April 1 Opening Balances or adjust March 31 Statutory Closing Balances before rolling over. Any Dr/Cr variance auto-balances cleanly.</p>
          </div>
          <label class="flex items-center gap-2 surface-card px-3 py-1.5 rounded-lg font-semibold cursor-pointer">
            <input id="chk-diff-capital" type="checkbox" ${routeDiffToCapital ? 'checked' : ''} />
            <span>Route difference to Owner Capital (unchecked = Opening Balance Suspense)</span>
          </label>
        </div>

        <!-- SECTION A: ACTIVE FY OPENING BALANCES -->
        <div class="section-box space-y-2.5">
          <div class="flex flex-wrap justify-between items-center gap-2">
            <div class="font-bold">1. Opening Balances at Start of FY ${esc(fyInfo.fy)} (${esc(fyInfo.start)})</div>
            <div class="flex flex-wrap items-center gap-3 tabular-nums font-bold">
              <span>Dr: ₹${opT.dr.toFixed(2)}</span><span>Cr: ₹${opT.cr.toFixed(2)}</span>
              <span class="${Math.abs(opT.diff) < 0.01 ? 'text-emerald-600' : 'text-amber-600'}">Diff: ₹${Math.abs(opT.diff).toFixed(2)} ${opT.diff > 0 ? 'Cr' : opT.diff < 0 ? 'Dr' : '✓'}</span>
              <button id="btn-op-add-row" type="button" class="surface-card px-2.5 py-1 rounded font-semibold">+ Add Row</button>
              ${canOpeningEdit ? `<button id="btn-op-save" type="button" class="bg-indigo-600 text-white px-3 py-1 rounded font-semibold">Save FY ${esc(fyInfo.fy)} Openings</button>` : ''}
            </div>
          </div>
          <div class="table-shell overflow-x-auto max-h-[34vh] overflow-y-auto">
            <table class="text-xs text-left tabular-nums">
              <thead><tr><th>Account Head</th><th>Tally Group</th><th class="text-right w-32">Amount (₹)</th><th class="text-center w-24">Dr / Cr</th><th class="text-right w-20">Action</th></tr></thead>
              <tbody>
                ${openingDraft.map((r, i) => `
                  <tr>
                    <td class="font-semibold">${esc(r.account_head)}</td>
                    <td>${esc(r.tallyGroup || r.group)}</td>
                    <td class="text-right"><input data-i="${i}" type="number" step="0.01" value="${r.amount}" class="op-amt w-28 text-right p-1 font-bold" /></td>
                    <td class="text-center"><select data-i="${i}" class="op-type p-1 font-bold"><option value="DR" ${r.type === 'DR' ? 'selected' : ''}>DR</option><option value="CR" ${r.type === 'CR' ? 'selected' : ''}>CR</option></select></td>
                    <td class="text-right"><button data-i="${i}" type="button" class="op-del surface-muted px-2 py-1 rounded text-rose-700 font-semibold">Delete</button></td>
                  </tr>`).join('')}
              </tbody>
            </table>
          </div>
        </div>

        <!-- SECTION B: PRE-ROLLOVER STATUTORY CLOSING REVIEW -->
        <div class="section-box space-y-2.5 border-2 border-indigo-300 dark:border-indigo-800">
          <div class="flex flex-wrap justify-between items-center gap-2">
            <div class="font-bold text-indigo-600 dark:text-indigo-400">2. Editable Statutory Closing Balances → Carry Forward to FY ${esc(fyInfo.nextFy)} (${esc(getFyBounds(fyInfo.nextFy).start)})</div>
            <div class="flex flex-wrap items-center gap-3 tabular-nums font-bold">
              <span>Dr: ₹${clT.dr.toFixed(2)}</span><span>Cr: ₹${clT.cr.toFixed(2)}</span>
              <span class="${Math.abs(clT.diff) < 0.01 ? 'text-emerald-600' : 'text-amber-600'}">Diff: ₹${Math.abs(clT.diff).toFixed(2)} ${clT.diff > 0 ? 'Cr' : clT.diff < 0 ? 'Dr' : '✓'}</span>
              <button id="btn-cl-refresh" type="button" class="surface-card px-2.5 py-1 rounded font-semibold">Recalc Live</button>
              <button id="btn-cl-xlsx" type="button" class="surface-card px-2.5 py-1 rounded font-semibold">Backup .xlsx</button>
            </div>
          </div>
          <div class="table-shell overflow-x-auto max-h-[34vh] overflow-y-auto">
            <table class="text-xs text-left tabular-nums">
              <thead><tr><th>Account Head</th><th>Tally Group</th><th class="text-right w-32">Closing Amt (₹)</th><th class="text-center w-24">Dr / Cr</th><th class="text-right w-20">Action</th></tr></thead>
              <tbody>
                ${closingDraft.map((r, i) => `
                  <tr>
                    <td class="font-semibold">${esc(r.account_head)}</td>
                    <td>${esc(r.tallyGroup || r.group)}</td>
                    <td class="text-right"><input data-i="${i}" type="number" step="0.01" value="${r.amount}" class="cl-amt w-28 text-right p-1 font-bold" /></td>
                    <td class="text-center"><select data-i="${i}" class="cl-type p-1 font-bold"><option value="DR" ${r.type === 'DR' ? 'selected' : ''}>DR</option><option value="CR" ${r.type === 'CR' ? 'selected' : ''}>CR</option></select></td>
                    <td class="text-right"><button data-i="${i}" type="button" class="cl-del surface-muted px-2 py-1 rounded text-rose-700 font-semibold">Delete</button></td>
                  </tr>`).join('')}
              </tbody>
            </table>
          </div>
          <div class="flex justify-end gap-2 pt-2">
            ${canRolloverExec ? `<button id="btn-exec-rollover" type="button" class="bg-emerald-600 hover:bg-emerald-700 text-white font-bold px-5 py-2.5 rounded-lg">Carry Forward to FY ${esc(fyInfo.nextFy)} &amp; Lock ${esc(fyInfo.fy)}</button>` : `<span class="text-[11px] text-slate-500">Rollover execution requires Super Admin (1234) or enabled <code>reports.fy_rollover_execute</code> right.</span>`}
          </div>
        </div>`;

      const applyAutoBalanceLine = (rows) => {
        const clean = rows.filter((r) => num(r.amount) > 0 && !r._autoBalanced);
        const t = calcTotals(clean);
        if (Math.abs(t.diff) >= 0.01) {
          const target = routeDiffToCapital
            ? { account_head: 'Owner Capital', group: 'EQUITY', tallyGroup: 'Capital Account' }
            : { account_head: 'Opening Balance Suspense', group: 'EQUITY', tallyGroup: 'Suspense A/c' };
          const existingIdx = clean.findIndex((r) => r.account_head === target.account_head);
          if (existingIdx >= 0 && routeDiffToCapital) {
            const curSigned = clean[existingIdx].type === 'DR' ? clean[existingIdx].amount : -clean[existingIdx].amount;
            const nextSigned = round2(curSigned - t.diff);
            clean[existingIdx].amount = Math.abs(nextSigned);
            clean[existingIdx].type = nextSigned >= 0 ? 'DR' : 'CR';
          } else {
            clean.push({ ...target, amount: Math.abs(t.diff), type: t.diff > 0 ? 'CR' : 'DR', _autoBalanced: true });
          }
        }
        return clean;
      };

      document.getElementById('chk-diff-capital')?.addEventListener('change', (e) => { routeDiffToCapital = e.target.checked; });
      body.querySelectorAll('.op-amt').forEach((inp) => inp.addEventListener('change', () => { openingDraft[Number(inp.dataset.i)].amount = Math.max(0, num(inp.value)); render(); }));
      body.querySelectorAll('.op-type').forEach((sel) => sel.addEventListener('change', () => { openingDraft[Number(sel.dataset.i)].type = sel.value; render(); }));
      body.querySelectorAll('.op-del').forEach((b) => b.addEventListener('click', () => { openingDraft.splice(Number(b.dataset.i), 1); render(); }));
      document.getElementById('btn-op-add-row')?.addEventListener('click', () => {
        const pick = prompt('Account Head name to add to FY Opening Balances:', allAccounts[0]?.name || 'Bank / UPI QR Account');
        if (!pick || !pick.trim()) return;
        const meta = allAccounts.find((a) => a.name.toLowerCase() === pick.trim().toLowerCase());
        openingDraft.push({ account_head: meta?.name || pick.trim(), group: meta?.group || 'ASSET', tallyGroup: meta?.tallyGroup || 'Current Assets', amount: 0, type: 'DR' });
        render();
      });
      document.getElementById('btn-op-save')?.addEventListener('click', async () => {
        const balanced = applyAutoBalanceLine(openingDraft);
        fyOpeningOverrides[fyInfo.fy] = balanced;
        await saveAppSettings({ fy_opening_overrides: fyOpeningOverrides });
        syncLocalSettingsRef({ fy_opening_overrides: fyOpeningOverrides });
        openingDraft = JSON.parse(JSON.stringify(balanced));
        alert(`Saved Opening Balances for FY ${fyInfo.fy}!`);
        render();
      });

      body.querySelectorAll('.cl-amt').forEach((inp) => inp.addEventListener('change', () => { closingDraft[Number(inp.dataset.i)].amount = Math.max(0, num(inp.value)); render(); }));
      body.querySelectorAll('.cl-type').forEach((sel) => sel.addEventListener('change', () => { closingDraft[Number(sel.dataset.i)].type = sel.value; render(); }));
      body.querySelectorAll('.cl-del').forEach((b) => b.addEventListener('click', () => { closingDraft.splice(Number(b.dataset.i), 1); render(); }));
      document.getElementById('btn-cl-refresh')?.addEventListener('click', () => { closingDraft = buildPreRolloverDraft().rows; render(); });
      document.getElementById('btn-cl-xlsx')?.addEventListener('click', () => {
        if (!globalThis.XLSX) return alert('SheetJS library not loaded.');
        const wb = globalThis.XLSX.utils.book_new();
        globalThis.XLSX.utils.book_append_sheet(wb, globalThis.XLSX.utils.json_to_sheet(closingDraft), `Closing_${fyInfo.fy}`);
        globalThis.XLSX.writeFile(wb, `VTEL_STATUTORY_CARRY_FORWARD_${fyInfo.fy}_TO_${fyInfo.nextFy}.xlsx`);
      });
      document.getElementById('btn-exec-rollover')?.addEventListener('click', async () => {
        if (!confirm(`Carry forward these finalized statutory balances into FY ${fyInfo.nextFy} and lock FY ${fyInfo.fy} (through ${fyInfo.end})?`)) return;
        const balanced = applyAutoBalanceLine(closingDraft);
        fyOpeningOverrides[fyInfo.nextFy] = balanced;
        if (!fyClosedYears.includes(fyInfo.fy)) fyClosedYears.push(fyInfo.fy);
        await saveAppSettings({
          fy_opening_overrides: fyOpeningOverrides,
          fy_closed_years: fyClosedYears,
          gst_filing_lock_date: fyInfo.end,
          active_fy: fyInfo.nextFy
        });
        syncLocalSettingsRef({
          fy_opening_overrides: fyOpeningOverrides,
          fy_closed_years: fyClosedYears,
          gst_filing_lock_date: fyInfo.end,
          active_fy: fyInfo.nextFy
        });
        alert(`Rollover complete! FY ${fyInfo.fy} is locked through ${fyInfo.end} and FY ${fyInfo.nextFy} opening balances are seeded.`);
        render();
      });
    }

    // =========================================================================
    // TAB 7: EXCEL IMPORT / EXPORT & REORDER ENGINE EXPORTS
    // =========================================================================
    else if (activeTab === 'EXCEL_IO') {
      body.innerHTML = `
        <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <div class="section-box space-y-3">
            <h3 class="font-bold text-sm text-indigo-600 dark:text-indigo-400">1. Download Clean .XLSX Templates</h3>
            <div class="grid grid-cols-2 gap-2">
              <button data-tpl="PRODUCTS" type="button" class="tpl-dl surface-card p-2.5 rounded-lg font-semibold hover:border-indigo-400">Products Template (.xlsx)</button>
              <button data-tpl="CUSTOMERS" type="button" class="tpl-dl surface-card p-2.5 rounded-lg font-semibold hover:border-indigo-400">Customers Template (.xlsx)</button>
              <button data-tpl="SUPPLIERS" type="button" class="tpl-dl surface-card p-2.5 rounded-lg font-semibold hover:border-indigo-400">Suppliers Template (.xlsx)</button>
              <button data-tpl="OPENING_BALANCES" type="button" class="tpl-dl surface-card p-2.5 rounded-lg font-semibold hover:border-indigo-400">Opening Balances (.xlsx)</button>
            </div>
            <div class="pt-3 border-t border-slate-200 dark:border-slate-700 space-y-2">
              <h4 class="font-bold text-slate-700 dark:text-slate-200">2. Export Live Files for Master Reorder Engine (V5)</h4>
              <button id="btn-export-reorder" type="button" class="w-full bg-indigo-600 hover:bg-indigo-700 text-white font-bold py-2 rounded-lg">Download VTEL_STOCK_EXPORT.xlsx &amp; VTEL_SALES_30D_EXPORT.xlsx</button>
            </div>
          </div>

          <div class="section-box space-y-3">
            <h3 class="font-bold text-sm text-indigo-600 dark:text-indigo-400">3. Bulk Import with Dry-Run Validation</h3>
            <div class="grid grid-cols-2 gap-2">
              <div>
                <label class="font-semibold">Import Entity Type</label>
                <select id="imp-type-sel" class="w-full mt-1 p-2 font-semibold">
                  <option value="PRODUCTS" ${importEntityType === 'PRODUCTS' ? 'selected' : ''}>Products</option>
                  <option value="CUSTOMERS" ${importEntityType === 'CUSTOMERS' ? 'selected' : ''}>Customers</option>
                  <option value="SUPPLIERS" ${importEntityType === 'SUPPLIERS' ? 'selected' : ''}>Suppliers</option>
                  <option value="OPENING_BALANCES" ${importEntityType === 'OPENING_BALANCES' ? 'selected' : ''}>Opening Balances</option>
                </select>
              </div>
              <div>
                <label class="font-semibold">Select .XLSX / .CSV File</label>
                <input id="imp-file-inp" type="file" accept=".xlsx,.xls,.csv" class="w-full mt-1 p-1.5 text-xs surface-card rounded-lg" />
              </div>
            </div>
            ${
              dryRunResult
                ? `<div class="surface-card p-3 rounded-lg space-y-2">
                    <div class="font-bold">Dry-Run Summary: ${dryRunResult.validRows.length} Valid Row(s) • ${dryRunResult.errors.length} Error(s)</div>
                    ${dryRunResult.errors.length ? `<div class="text-rose-600 max-h-24 overflow-y-auto">${dryRunResult.errors.slice(0, 10).map(esc).join('<br/>')}</div>` : ''}
                    ${dryRunResult.validRows.length > 0 ? `<button id="btn-commit-import" type="button" class="w-full bg-emerald-600 hover:bg-emerald-700 text-white font-bold py-2 rounded-lg">Commit Import (${dryRunResult.validRows.length} Rows)</button>` : ''}
                  </div>`
                : ''
            }
          </div>
        </div>`;

      body.querySelectorAll('.tpl-dl').forEach((b) => b.addEventListener('click', () => { try { downloadTemplate(b.dataset.tpl); } catch (err) { alert(err.message); } }));
      document.getElementById('btn-export-reorder')?.addEventListener('click', async () => {
        try { const res = await exportReorderEngineFiles(); alert(`Exported ${res.stockCount} stock items & ${res.salesSkuCount} 30-day sales SKUs!`); } catch (err) { alert(err.message); }
      });
      document.getElementById('imp-type-sel')?.addEventListener('change', (e) => { importEntityType = e.target.value; dryRunResult = null; render(); });
      document.getElementById('imp-file-inp')?.addEventListener('change', async (e) => {
        const file = e.target.files?.[0]; if (!file) return;
        try {
          const wb = globalThis.XLSX.read(await file.arrayBuffer(), { type: 'array' });
          const rows = globalThis.XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { defval: '' });
          dryRunResult = dryRunValidateImport(importEntityType, rows); render();
        } catch (err) { alert(`Could not read spreadsheet: ${err.message}`); }
      });
      document.getElementById('btn-commit-import')?.addEventListener('click', async () => {
        try {
          const res = await commitBulkImport(dryRunResult, { isStatutory: effectiveScope === 'GST_STATUTORY' });
          alert(`Imported ${res.importedCount} row(s) successfully!`);
          dryRunResult = null;
          if (typeof refreshCatalog === 'function') await refreshCatalog();
          await loadCoreData(); render();
        } catch (err) { alert(`Import failed: ${err.message}`); }
      });
    }
  }

  render();
}