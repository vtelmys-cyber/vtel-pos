// ============================================================================
// VTEL POS — GST & Statutory Accounts Hub (ui/gst-workspace.js)
// Covers: GST Invoices, GST Purchases (ITC), GST Suppliers, GST Debtors,
//         Bank/Cash & Duties/Taxes, Other Statutory Accounts & ITR P&L / BS
// Prints GST Tax Invoices using dedicated settings.gst_print_profile
// ============================================================================
import { supabase, isConfigured } from '../config/supabase.js';
import * as gstAccMod from '../modules/gst-accounts.js';
import { loadLocalSavedGstInvoices } from '../modules/pos.js';
import {
  GROUP_NATURE_TO_TALLY,
  getMergedAccountGroups,
  getMergedLedgerAccounts,
  hasFeatureAccess,
  saveAppSettings
} from '../modules/settings.js';
import { buildGstTaxInvoiceHtml, triggerPrintHtml } from '../prints/thermal-80mm.js';

const LOCAL_GST_KEY = 'vtel_local_gst_invoices_v1';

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

function money(val) {
  return round2(val).toFixed(2);
}

function supName(s) {
  return String(s?.name || s?.supplier_name || 'Unnamed Supplier').trim();
}

function isValidGstin(raw) {
  const clean = String(raw || '').trim().toUpperCase();
  return /^\d{2}[A-Z0-9]{13}$/.test(clean);
}

function cleanGstin(raw) {
  const s = String(raw || '').trim().toUpperCase();
  return isValidGstin(s) ? s : '';
}

function getFyBounds(fy = '2026-27') {
  const m = String(fy || '').match(/^(\d{4})-(\d{2})$/);
  const startYr = m
    ? parseInt(m[1], 10)
    : new Date().getMonth() >= 3
    ? new Date().getFullYear()
    : new Date().getFullYear() - 1;
  return {
    fy: `${startYr}-${String((startYr + 1) % 100).padStart(2, '0')}`,
    fyShort: `${String(startYr % 100).padStart(2, '0')}-${String((startYr + 1) % 100).padStart(2, '0')}`,
    start: `${startYr}-04-01`,
    end: `${startYr + 1}-03-31`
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

function mirrorLocalGst(record) {
  try {
    const list = JSON.parse(localStorage.getItem(LOCAL_GST_KEY) || '[]');
    const next = list.filter((x) => String(x?.gst_invoice_no || '') !== String(record?.gst_invoice_no || ''));
    next.unshift(record);
    localStorage.setItem(LOCAL_GST_KEY, JSON.stringify(next.slice(0, 250)));
  } catch {}
}

function buildGstr1CsvFallback(invoices) {
  if (typeof gstAccMod.generateGstr1Csv === 'function') {
    try {
      const res = gstAccMod.generateGstr1Csv(invoices);
      if (typeof res === 'string' && res.trim()) return res;
    } catch {}
  }
  const header = 'GST_Invoice_No,Date,Customer_Name,GSTIN,Supply_Type,Place_Of_Supply,Taxable_Value,CGST,SGST,IGST,Grand_Total,Status';
  const rows = (invoices || []).map((inv) => {
    const g = cleanGstin(inv.customer_gstin);
    return [
      `"${String(inv.gst_invoice_no || '').replace(/"/g, '""')}"`,
      `"${String(inv.invoice_date || inv.created_at || '').slice(0, 10)}"`,
      `"${String(inv.customer_name || 'B2C').replace(/"/g, '""')}"`,
      `"${g || 'URP'}"`,
      g ? 'B2B' : 'B2C',
      `"${String(inv.place_of_supply || 'Karnataka (29)').replace(/"/g, '""')}"`,
      money(inv.taxable_total),
      money(inv.cgst_total),
      money(inv.sgst_total),
      money(inv.igst_total),
      money(inv.gst_grand_total),
      `"${String(inv.status || 'ACTIVE')}"`
    ].join(',');
  });
  return [header, ...rows].join('\n');
}

function computePurchaseGstBreakdown(bill) {
  const total = num(bill?.total_amount, 0);
  const expTaxable = num(bill?.taxable_total, 0);
  const expCgst = num(bill?.cgst_total, 0);
  const expSgst = num(bill?.sgst_total, 0);
  const expIgst = num(bill?.igst_total, 0);
  const expSum = expCgst + expSgst + expIgst;

  if (expSum > 0.009 || expTaxable > 0.009) {
    return {
      taxable: round2(expTaxable || total - expSum),
      cgst: round2(expCgst),
      sgst: round2(expSgst),
      igst: round2(expIgst),
      totalItc: round2(expSum),
      estimated: false
    };
  }

  // Fallback estimate at 18% inclusive when purchase bill stores only grand total
  const taxable = round2(total / 1.18);
  const gstAmt = round2(total - taxable);
  const cgst = round2(gstAmt / 2);
  const sgst = round2(gstAmt - cgst);
  return { taxable, cgst, sgst, igst: 0, totalItc: gstAmt, estimated: total > 0 };
}

function inFy(dateStr, fyInfo) {
  const d = String(dateStr || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return true;
  return d >= fyInfo.start && d <= fyInfo.end;
}

export async function renderGstWorkspace(
  ws,
  { session, appSettings = {}, catalog = [], activeFy = null, onSettingsUpdated, onNavigate }
) {
  const isCounter = session?.role === 'COUNTER';
  const fyInfo = getFyBounds(activeFy || appSettings.active_fy || '2026-27');

  const canInvView = hasFeatureAccess(session, 'gst.invoices_view', appSettings) || session?.role === 'ADMIN';
  const canInvPrint = hasFeatureAccess(session, 'gst.invoices_print', appSettings) || session?.role === 'ADMIN';
  const canInvEditVoid = !isCounter && (hasFeatureAccess(session, 'gst.invoices_edit_void', appSettings) || session?.role === 'ADMIN');
  const canPurItc = !isCounter && (hasFeatureAccess(session, 'gst.purchases_itc', appSettings) || session?.role === 'ADMIN');
  const canSupView = !isCounter && (hasFeatureAccess(session, 'gst.suppliers_view', appSettings) || session?.role === 'ADMIN');
  const canDebView = !isCounter && (hasFeatureAccess(session, 'gst.debtors_view', appSettings) || session?.role === 'ADMIN');
  const canBankDuties = !isCounter && (hasFeatureAccess(session, 'gst.bank_duties_view', appSettings) || session?.role === 'ADMIN');
  const canStatPnlBs = !isCounter && (hasFeatureAccess(session, 'gst.statutory_pnl_bs', appSettings) || session?.role === 'ADMIN');
  const canGstr1 = !isCounter && (hasFeatureAccess(session, 'gst.gstr1_export', appSettings) || session?.role === 'ADMIN');

  const canPurCreate = hasFeatureAccess(session, 'purchase.create', appSettings);
  const canPurEdit = hasFeatureAccess(session, 'purchase.edit', appSettings);
  const canPurVoid = hasFeatureAccess(session, 'purchase.void', appSettings);
  const canGlCrud = hasFeatureAccess(session, 'accounts.master_gl_crud', appSettings);
  const canCustCrud = hasFeatureAccess(session, 'accounts.master_customer_crud', appSettings);
  const canSupCrud = hasFeatureAccess(session, 'accounts.master_supplier_crud', appSettings);
  const canOpeningEdit =
    hasFeatureAccess(session, 'accounts.opening_balance_edit', appSettings) ||
    hasFeatureAccess(session, 'reports.fy_rollover_edit', appSettings);

  const TABS = [
    ...(canInvView ? [{ id: 'INVOICES', label: 'GST Invoices (Sales)' }] : []),
    ...(canPurItc ? [{ id: 'PURCHASES', label: 'GST Purchases (ITC)' }] : []),
    ...(canSupView ? [{ id: 'SUPPLIERS', label: 'GST Suppliers' }] : []),
    ...(canDebView ? [{ id: 'DEBTORS', label: 'GST Debtors (B2B / B2C)' }] : []),
    ...(canBankDuties ? [{ id: 'BANK_DUTIES', label: 'Bank, Cash & Duties' }] : []),
    ...(canBankDuties ? [{ id: 'OTHER_ACCOUNTS', label: 'Other Statutory Accounts' }] : []),
    ...(canStatPnlBs ? [{ id: 'ITR_STATEMENTS', label: 'ITR P&L & Balance Sheet' }] : [])
  ];

  if (!TABS.length) {
    ws.innerHTML = `
      <div class="surface-card rounded-xl p-6 text-xs border-2 border-amber-300">
        <div class="font-bold text-amber-700 dark:text-amber-300 text-sm">Access Restricted</div>
        <p class="text-slate-600 dark:text-slate-300 mt-1">Your role (${esc(session?.role || 'GUEST')}) does not have access to the GST &amp; Statutory Hub.</p>
      </div>`;
    return;
  }

  let activeTab = TABS[0].id;

  // Data stores
  let gstInvoices = [];
  let gstPurchases = [];
  let allSuppliers = [];
  let allCustomers = [];
  let journalVouchers = [];
  let productsList = Array.isArray(catalog) ? [...catalog] : [];
  let customAccounts = Array.isArray(appSettings.custom_accounts)
    ? JSON.parse(JSON.stringify(appSettings.custom_accounts))
    : [];
  let fyOpeningOverrides =
    appSettings.fy_opening_overrides && typeof appSettings.fy_opening_overrides === 'object'
      ? JSON.parse(JSON.stringify(appSettings.fy_opening_overrides))
      : {};

  // Per-tab filters (NO GST-nature dropdown anywhere)
  let invQ = '';
  let invMonth = 'ALL';
  let invFrom = '';
  let invTo = '';
  let invSupply = 'ALL'; // ALL | B2B | B2C
  let invStatus = 'ALL'; // ALL | ACTIVE | VOID

  let purQ = '';
  let purFrom = '';
  let purTo = '';
  let purStatus = 'ALL';

  let supQ = '';
  let supShowAll = false;
  let supBalFilter = 'ALL';

  let debQ = '';
  let debTypeFilter = 'ALL'; // ALL | B2B | B2C
  let debBalFilter = 'ALL';

  let acctQ = '';
  let otherAcctNature = 'ALL';

  function syncSettingsRef(updates) {
    appSettings = { ...appSettings, ...updates };
    if (typeof onSettingsUpdated === 'function') onSettingsUpdated(updates);
  }

  function getStatutoryLedgers() {
    return getMergedLedgerAccounts({ ...appSettings, custom_accounts: customAccounts }).filter(
      (a) => a.statutory !== false
    );
  }

  function getAllGroups() {
    return getMergedAccountGroups(appSettings);
  }

  function getFyOpeningRows() {
    const saved = fyOpeningOverrides[fyInfo.fy];
    if (Array.isArray(saved) && saved.length > 0) return saved;
    return getStatutoryLedgers().map((a) => ({
      account_head: a.name,
      group: a.group,
      tallyGroup: a.tallyGroup || GROUP_NATURE_TO_TALLY[a.group] || 'Current Assets',
      amount: round2(num(a.openingBalance, 0)),
      type: a.openingType === 'CR' ? 'CR' : 'DR'
    }));
  }

  async function loadGstInvoicesAll() {
    let remote = [];
    if (supabase && isConfigured()) {
      try {
        if (typeof gstAccMod.loadSavedGstInvoices === 'function') {
          const fromMod = await gstAccMod.loadSavedGstInvoices();
          if (Array.isArray(fromMod)) remote = fromMod;
        }
      } catch {}

      if (!remote.length) {
        const res = await supabase
          .from('gst_invoices')
          .select('*, gst_invoice_items(*)')
          .order('invoice_date', { ascending: false })
          .limit(500);
        if (!res.error && Array.isArray(res.data)) {
          remote = res.data;
        } else {
          const plain = await supabase
            .from('gst_invoices')
            .select('*')
            .order('created_at', { ascending: false })
            .limit(500);
          remote = plain.data || [];
        }
      }
    }

    const local = loadLocalSavedGstInvoices();
    const map = new Map();
    for (const inv of [...remote, ...local]) {
      const k = String(inv.gst_invoice_no || inv.id);
      if (!map.has(k)) map.set(k, inv);
    }
    gstInvoices = Array.from(map.values()).sort((a, b) => {
      const da = String(a.invoice_date || a.created_at || '');
      const db = String(b.invoice_date || b.created_at || '');
      return db.localeCompare(da);
    });
  }

  async function loadAllStatutoryData() {
    await loadGstInvoicesAll();
    if (isCounter || !supabase || !isConfigured()) return;

    const tasks = [];

    if (canSupView || canPurItc || canStatPnlBs) {
      tasks.push(
        (async () => {
          let res = await supabase.from('suppliers').select('*').order('name').limit(1500);
          if (res.error) res = await supabase.from('suppliers').select('*').order('supplier_name').limit(1500);
          allSuppliers = res.data || [];
        })()
      );
    }

    if (canDebView || canStatPnlBs) {
      tasks.push(
        (async () => {
          const { data } = await supabase.from('customers').select('*').order('shop_name').limit(3000);
          allCustomers = data || [];
        })()
      );
    }

    if (canPurItc || canBankDuties || canStatPnlBs) {
      tasks.push(
        (async () => {
          let res = await supabase
            .from('purchase_invoices')
            .select('*, suppliers(name, market_location, gstin), purchase_items(*)')
            .order('created_at', { ascending: false })
            .limit(400);
          if (res.error) {
            res = await supabase.from('purchase_invoices').select('*').order('created_at', { ascending: false }).limit(400);
          }
          const rawBills = res.data || [];
          gstPurchases = rawBills.filter((b) => {
            const taxType = String(b.invoice_tax_type || b.additional_charges?.invoice_tax_type || '').toUpperCase();
            return taxType === 'GST_FULL' || taxType === 'GST_PARTIAL' || taxType === 'GST';
          });
        })()
      );
    }

    if (canBankDuties || canStatPnlBs) {
      tasks.push(
        (async () => {
          const { data } = await supabase
            .from('journal_vouchers')
            .select('*, journal_lines(*)')
            .order('voucher_date', { ascending: false })
            .limit(400);
          journalVouchers = (data || []).filter((v) => v.is_statutory !== false);
        })()
      );
    }

    if (canStatPnlBs && !productsList.length) {
      tasks.push(
        (async () => {
          const { data } = await supabase.from('products').select('*').limit(10000);
          productsList = data || [];
        })()
      );
    }

    await Promise.all(tasks);
  }

  await loadAllStatutoryData();

  // ---- HELPER: ENSURE GST INVOICE ITEMS ----
  async function ensureGstItems(inv) {
    if (Array.isArray(inv.gst_invoice_items) && inv.gst_invoice_items.length > 0) return inv.gst_invoice_items;
    if (supabase && isConfigured() && inv.id && /^\d+$/.test(String(inv.id))) {
      const { data } = await supabase.from('gst_invoice_items').select('*').eq('gst_invoice_id', inv.id);
      inv.gst_invoice_items = data || [];
      return inv.gst_invoice_items;
    }
    return [];
  }

  // ---- HELPER: JOURNAL NET BALANCES BY ACCOUNT HEAD (FY SCOPED) ----
  function computeGlBalancesForFy() {
    const map = new Map();
    const touch = (head, group = 'ASSET', tallyGroup = '') => {
      const k = String(head || '').trim();
      if (!map.has(k)) {
        map.set(k, {
          account_head: k,
          group: String(group || 'ASSET').toUpperCase(),
          tallyGroup: tallyGroup || GROUP_NATURE_TO_TALLY[String(group || 'ASSET').toUpperCase()] || 'Current Assets',
          dr: 0,
          cr: 0
        });
      }
      return map.get(k);
    };

    for (const op of getFyOpeningRows()) {
      const amt = Math.max(0, num(op.amount, 0));
      if (amt <= 0) continue;
      const row = touch(op.account_head, op.group, op.tallyGroup);
      if (op.type === 'CR') row.cr += amt;
      else row.dr += amt;
    }

    for (const v of journalVouchers) {
      if (!inFy(v.voucher_date || v.created_at, fyInfo)) continue;
      if (String(v.narration || '').startsWith('VOIDED:')) continue;
      for (const l of v.journal_lines || []) {
        const row = touch(l.account_head, l.account_group);
        row.dr += num(l.debit_amount, 0);
        row.cr += num(l.credit_amount, 0);
      }
    }

    return map;
  }

  function computeDutiesSummary() {
    const fySales = gstInvoices.filter((i) => i.status !== 'VOID' && inFy(i.invoice_date || i.created_at, fyInfo));
    const fyPur = gstPurchases.filter(
      (p) => p.status !== 'VOID' && !String(p.last_edit_reason || '').startsWith('VOIDED:') && inFy(p.bill_date || p.created_at, fyInfo)
    );

    const outCgst = round2(fySales.reduce((s, i) => s + num(i.cgst_total), 0));
    const outSgst = round2(fySales.reduce((s, i) => s + num(i.sgst_total), 0));
    const outIgst = round2(fySales.reduce((s, i) => s + num(i.igst_total), 0));
    const outTotal = round2(outCgst + outSgst + outIgst);

    let inCgst = 0;
    let inSgst = 0;
    let inIgst = 0;
    let hasEstimatedItc = false;
    for (const p of fyPur) {
      const br = computePurchaseGstBreakdown(p);
      inCgst += br.cgst;
      inSgst += br.sgst;
      inIgst += br.igst;
      if (br.estimated) hasEstimatedItc = true;
    }
    inCgst = round2(inCgst);
    inSgst = round2(inSgst);
    inIgst = round2(inIgst);
    const inTotal = round2(inCgst + inSgst + inIgst);
    const netPayable = round2(outTotal - inTotal);

    return {
      outCgst,
      outSgst,
      outIgst,
      outTotal,
      inCgst,
      inSgst,
      inIgst,
      inTotal,
      netPayable,
      hasEstimatedItc,
      salesTaxable: round2(fySales.reduce((s, i) => s + num(i.taxable_total), 0)),
      salesGross: round2(fySales.reduce((s, i) => s + num(i.gst_grand_total), 0)),
      purTaxable: round2(fyPur.reduce((s, p) => s + computePurchaseGstBreakdown(p).taxable, 0)),
      purGross: round2(fyPur.reduce((s, p) => s + num(p.total_amount), 0))
    };
  }

  // ===========================================================================
  // MODALS: MANUAL GST INVOICE, EDIT/VIEW, PARTIES, STATUTORY GL (CASCADE RENAME)
  // ===========================================================================
  function openManualGstInvoiceModal() {
    if (!canInvEditVoid) return alert('Permission denied.');
    const gp = appSettings.gst_print_profile || {};
    const sellerState = String(gp.state_code || appSettings.shop_state_code || '29').trim();
    const stateName = String(gp.state_name || 'Karnataka').trim();

    let draftLines = [{ desc: '', hsn: '8517', qty: 1, inclPrice: 0, gstRate: 18 }];

    const draw = () => {
      const custGstinVal = document.getElementById('mg-gstin')?.value ?? '';
      const custNameVal = document.getElementById('mg-cust')?.value ?? '';
      const invDateVal = document.getElementById('mg-date')?.value ?? new Date().toISOString().slice(0, 10);
      const validG = cleanGstin(custGstinVal);
      const interState = Boolean(validG && validG.slice(0, 2) !== sellerState);

      let sumTax = 0, sumC = 0, sumS = 0, sumI = 0, sumTot = 0;
      const computed = draftLines.map((l) => {
        const lineTot = round2(num(l.qty, 1) * num(l.inclPrice, 0));
        const rate = Math.max(0, num(l.gstRate, 18));
        const taxable = round2(lineTot / (1 + rate / 100));
        const gstAmt = round2(lineTot - taxable);
        const cgst = interState ? 0 : round2(gstAmt / 2);
        const sgst = interState ? 0 : round2(gstAmt - cgst);
        const igst = interState ? gstAmt : 0;
        sumTax += taxable; sumC += cgst; sumS += sgst; sumI += igst; sumTot += lineTot;
        return { ...l, lineTot, taxable, cgst, sgst, igst };
      });

      window.vtelOpenModal(
        'Create Manual GST Tax Invoice',
        `
        <div class="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
          <div><label class="font-semibold">Buyer / Customer Name *</label><input id="mg-cust" value="${esc(custNameVal)}" placeholder="e.g. Sri Balaji Mobiles" class="w-full mt-1 p-2" /></div>
          <div><label class="font-semibold">Buyer GSTIN (Optional = B2C)</label><input id="mg-gstin" value="${esc(custGstinVal)}" placeholder="29XXXXX..." class="w-full mt-1 p-2 uppercase font-mono" /></div>
          <div><label class="font-semibold">Invoice Date *</label><input id="mg-date" type="date" value="${esc(invDateVal)}" class="w-full mt-1 p-2" /></div>
        </div>
        <div class="text-[11px] font-semibold text-indigo-600 dark:text-indigo-400">
          Tax Mode: ${interState ? `Inter-State (IGST — Buyer State ${validG.slice(0, 2)})` : `Intra-State (CGST + SGST — ${esc(stateName)} ${esc(sellerState)})`}
        </div>
        <div class="table-shell overflow-x-auto">
          <table class="text-xs text-left tabular-nums">
            <thead><tr><th>Description</th><th class="w-20">HSN</th><th class="w-16 text-center">Qty</th><th class="w-24 text-right">Rate (Incl ₹)</th><th class="w-16 text-center">GST%</th><th class="text-right">Total</th><th class="w-10"></th></tr></thead>
            <tbody>
              ${computed.map((l, i) => `
                <tr>
                  <td><input data-i="${i}" value="${esc(l.desc)}" placeholder="Item / Spare part" class="mg-desc w-full p-1" /></td>
                  <td><input data-i="${i}" value="${esc(l.hsn)}" class="mg-hsn w-18 p-1 font-mono" /></td>
                  <td><input data-i="${i}" type="number" min="1" value="${l.qty}" class="mg-qty w-14 text-center p-1" /></td>
                  <td><input data-i="${i}" type="number" step="0.01" value="${l.inclPrice || ''}" placeholder="0.00" class="mg-rate w-20 text-right p-1 font-bold" /></td>
                  <td><input data-i="${i}" type="number" value="${l.gstRate}" class="mg-pct w-14 text-center p-1" /></td>
                  <td class="text-right font-bold">₹${money(l.lineTot)}</td>
                  <td class="text-right">${draftLines.length > 1 ? `<button data-i="${i}" type="button" class="mg-del text-rose-600 font-bold px-1">×</button>` : ''}</td>
                </tr>`).join('')}
            </tbody>
          </table>
        </div>
        <div class="flex flex-wrap justify-between items-center gap-2">
          <button id="mg-add-line" type="button" class="surface-muted px-3 py-1.5 rounded-lg font-semibold">+ Add Line</button>
          <div class="text-right tabular-nums font-bold">
            Taxable: ₹${money(sumTax)} | ${interState ? `IGST: ₹${money(sumI)}` : `CGST: ₹${money(sumC)} | SGST: ₹${money(sumS)}`} | <span class="text-indigo-600">Grand Total: ₹${money(sumTot)}</span>
          </div>
        </div>
        <button id="mg-save-btn" type="button" class="w-full bg-indigo-600 hover:bg-indigo-700 text-white font-bold py-2.5 rounded-lg">Save Official GST Tax Invoice</button>`
      );

      document.getElementById('mg-gstin')?.addEventListener('change', draw);
      document.querySelectorAll('.mg-desc').forEach((el) => el.addEventListener('input', () => { draftLines[Number(el.dataset.i)].desc = el.value; }));
      document.querySelectorAll('.mg-hsn').forEach((el) => el.addEventListener('input', () => { draftLines[Number(el.dataset.i)].hsn = el.value; }));
      document.querySelectorAll('.mg-qty').forEach((el) => el.addEventListener('change', () => { draftLines[Number(el.dataset.i)].qty = Math.max(1, parseInt(el.value, 10) || 1); draw(); }));
      document.querySelectorAll('.mg-rate').forEach((el) => el.addEventListener('change', () => { draftLines[Number(el.dataset.i)].inclPrice = Math.max(0, num(el.value)); draw(); }));
      document.querySelectorAll('.mg-pct').forEach((el) => el.addEventListener('change', () => { draftLines[Number(el.dataset.i)].gstRate = Math.max(0, num(el.value, 18)); draw(); }));
      document.querySelectorAll('.mg-del').forEach((el) => el.addEventListener('click', () => { draftLines.splice(Number(el.dataset.i), 1); draw(); }));
      document.getElementById('mg-add-line')?.addEventListener('click', () => { draftLines.push({ desc: '', hsn: '8517', qty: 1, inclPrice: 0, gstRate: 18 }); draw(); });

      document.getElementById('mg-save-btn')?.addEventListener('click', async () => {
        const custName = document.getElementById('mg-cust').value.trim();
        const invDate = document.getElementById('mg-date').value;
        const gCode = cleanGstin(document.getElementById('mg-gstin').value);
        if (!custName) return alert('Buyer Name is required.');
        if (appSettings.gst_filing_lock_date && invDate <= appSettings.gst_filing_lock_date) {
          return alert(`Period Locked: Cannot create GST invoices on or before ${appSettings.gst_filing_lock_date}.`);
        }
        const validRows = computed.filter((r) => r.desc.trim() && r.lineTot > 0);
        if (!validRows.length) return alert('Enter at least one item description with a positive rate.');

        let nextNum = 1;
        for (const ex of gstInvoices) {
          if (String(ex.gst_invoice_no || '').startsWith(`GST/${fyInfo.fyShort}/`)) {
            const mt = String(ex.gst_invoice_no).match(/(\d+)$/);
            if (mt) nextNum = Math.max(nextNum, parseInt(mt[1], 10) + 1);
          }
        }
        const gstInvNo = `GST/${fyInfo.fyShort}/${String(nextNum).padStart(4, '0')}`;
        const posLabel = interState ? `Inter-State (${gCode.slice(0, 2)})` : `${stateName} (${sellerState})`;

        const headerPayload = {
          gst_invoice_no: gstInvNo,
          invoice_date: invDate,
          customer_name: custName,
          customer_gstin: gCode || null,
          place_of_supply: posLabel,
          taxable_total: round2(sumTax),
          cgst_total: round2(sumC),
          sgst_total: round2(sumS),
          igst_total: round2(sumI),
          gst_grand_total: round2(sumTot),
          status: 'ACTIVE',
          created_at: new Date().toISOString()
        };

        const itemPayloads = validRows.map((r) => ({
          item_description: r.desc.trim(),
          hsn_code: r.hsn.trim() || '8517',
          qty: r.qty,
          gst_rate: r.gstRate,
          taxable_value: r.taxable,
          cgst_amount: r.cgst,
          sgst_amount: r.sgst,
          igst_amount: r.igst,
          line_total: r.lineTot
        }));

        if (supabase && isConfigured()) {
          const { data: savedHdr, error } = await safeInsert('gst_invoices', headerPayload);
          if (error) return alert(error.message);
          for (const it of itemPayloads) {
            await safeInsert('gst_invoice_items', { gst_invoice_id: savedHdr.id, ...it });
          }
          mirrorLocalGst({ ...savedHdr, gst_invoice_items: itemPayloads });
        } else {
          mirrorLocalGst({ id: `LOCAL-${Date.now()}`, ...headerPayload, gst_invoice_items: itemPayloads });
        }

        window.vtelCloseModal();
        await loadGstInvoicesAll();
        render();
      });
    };

    draw();
  }

  function openStatutoryAccountModal(existing = null, customIdx = -1, presetGroup = 'Bank Accounts') {
    if (!canGlCrud) return alert('Permission denied.');
    const isEdit = Boolean(existing);
    const allGroups = getAllGroups();
    const defaultTallyGroup = existing?.tallyGroup || presetGroup;

    window.vtelOpenModal(
      isEdit ? `Edit / Cascade Rename: ${existing.name}` : 'Create Statutory Bank / Tax / GL Account',
      `
      <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div class="sm:col-span-2">
          <label class="font-semibold">Account / Bank / Ledger Name *</label>
          <input id="sg-name" value="${esc(existing?.name || '')}" placeholder="e.g. HDFC Current A/c, ICICI OD, Staff Salary, Rent" class="w-full mt-1 p-2 font-semibold" />
        </div>
        <div>
          <label class="font-semibold">Under Tally Group *</label>
          <select id="sg-tgrp" class="w-full mt-1 p-2">
            ${allGroups.map((g) => `<option value="${esc(g.name)}" data-nature="${g.nature}" ${defaultTallyGroup === g.name ? 'selected' : ''}>${esc(g.name)} (${g.nature})</option>`).join('')}
          </select>
        </div>
        <div>
          <label class="font-semibold">Opening Balance (₹) &amp; Dr/Cr</label>
          <div class="flex gap-1 mt-1">
            <input id="sg-op" type="number" step="0.01" value="${num(existing?.openingBalance, 0)}" class="w-2/3 p-2" />
            <select id="sg-type" class="w-1/3 p-2 font-bold">
              <option value="DR" ${(existing?.openingType || 'DR') === 'DR' ? 'selected' : ''}>DR</option>
              <option value="CR" ${existing?.openingType === 'CR' ? 'selected' : ''}>CR</option>
            </select>
          </div>
        </div>
        <div class="sm:col-span-2">
          <label class="font-semibold">Bank A/c / IFSC / Notes</label>
          <input id="sg-desc" value="${esc(existing?.description || '')}" class="w-full mt-1 p-2" />
        </div>
      </div>
      <button id="sg-save-btn" type="button" class="w-full bg-indigo-600 hover:bg-indigo-700 text-white font-bold py-2 rounded-lg">
        ${isEdit ? 'Save & Cascade Rename' : 'Create Statutory Account'}
      </button>`
    );

    document.getElementById('sg-save-btn')?.addEventListener('click', async () => {
      const name = document.getElementById('sg-name').value.trim();
      const sel = document.getElementById('sg-tgrp');
      const tallyGroup = sel.value;
      const group = sel.options[sel.selectedIndex]?.dataset?.nature || 'ASSET';
      const openingBalance = num(document.getElementById('sg-op').value, 0);
      const openingType = document.getElementById('sg-type').value;
      const description = document.getElementById('sg-desc').value.trim();
      if (!name) return alert('Account Name is required.');

      const oldName = existing?.name;
      const isRename = isEdit && oldName && oldName !== name;
      if (isRename && !confirm(`Cascade-rename "${oldName}" → "${name}" across all saved journal vouchers and opening balances?`)) return;

      const entry = { name, group, tallyGroup, isStatutory: true, statutory: true, openingBalance, openingType, description, system: false };
      if (isEdit && customIdx >= 0) customAccounts[customIdx] = entry;
      else customAccounts.push(entry);

      if (isRename) {
        if (supabase && isConfigured()) {
          await supabase.from('journal_lines').update({ account_head: name, account_group: group }).eq('account_head', oldName);
        }
        for (const k of Object.keys(fyOpeningOverrides)) {
          if (Array.isArray(fyOpeningOverrides[k])) {
            fyOpeningOverrides[k] = fyOpeningOverrides[k].map((r) =>
              String(r.account_head || '').toLowerCase() === oldName.toLowerCase() ? { ...r, account_head: name, group, tallyGroup } : r
            );
          }
        }
      }

      await saveAppSettings({ custom_accounts: customAccounts, fy_opening_overrides: fyOpeningOverrides });
      syncSettingsRef({ custom_accounts: customAccounts, fy_opening_overrides: fyOpeningOverrides });
      window.vtelCloseModal();
      await loadAllStatutoryData();
      render();
    });
  }

  function openAccountLedgerModal(acctName) {
    const rows = [];
    let running = 0;
    for (const op of getFyOpeningRows()) {
      if (String(op.account_head || '').toLowerCase() === acctName.toLowerCase() && num(op.amount) > 0) {
        const dr = op.type === 'DR' ? num(op.amount) : 0;
        const cr = op.type === 'CR' ? num(op.amount) : 0;
        running += dr - cr;
        rows.push({ date: fyInfo.start, ref: 'OPENING', note: `FY ${fyInfo.fy} Opening`, dr, cr, bal: round2(running) });
      }
    }
    const matching = [];
    for (const v of journalVouchers) {
      if (!inFy(v.voucher_date || v.created_at, fyInfo)) continue;
      for (const l of v.journal_lines || []) {
        if (String(l.account_head || '').toLowerCase() === acctName.toLowerCase()) {
          matching.push({ date: v.voucher_date || '', ref: v.voucher_no || '', note: v.narration || '', dr: num(l.debit_amount), cr: num(l.credit_amount) });
        }
      }
    }
    matching.sort((a, b) => a.date.localeCompare(b.date));
    for (const m of matching) {
      running += m.dr - m.cr;
      rows.push({ ...m, bal: round2(running) });
    }

    window.vtelOpenModal(
      `Statutory Ledger: ${acctName} (FY ${fyInfo.fy})`,
      `
      <div class="table-shell max-h-[58vh] overflow-y-auto">
        <table class="text-xs text-left tabular-nums">
          <thead><tr><th>Date</th><th>Ref</th><th>Narration</th><th class="text-right">Debit</th><th class="text-right">Credit</th><th class="text-right">Balance</th></tr></thead>
          <tbody>
            ${rows.length === 0 ? `<tr><td colspan="6" class="py-6 text-center text-slate-500">No statutory entries posted in FY ${esc(fyInfo.fy)}.</td></tr>` : rows.map((r) => `
              <tr><td>${esc(r.date)}</td><td class="font-semibold">${esc(r.ref)}</td><td>${esc(r.note)}</td>
              <td class="text-right">${r.dr > 0 ? '₹' + money(r.dr) : '—'}</td><td class="text-right">${r.cr > 0 ? '₹' + money(r.cr) : '—'}</td>
              <td class="text-right font-bold">₹${money(Math.abs(r.bal))} ${r.bal >= 0 ? 'Dr' : 'Cr'}</td></tr>`).join('')}
          </tbody>
        </table>
      </div>`
    );
  }

  function openPartyFormModal(type, existing = null) {
    const isSup = type === 'SUPPLIER';
    const isEdit = Boolean(existing);
    if (isSup ? !canSupCrud : !canCustCrud) return alert('Permission denied.');

    window.vtelOpenModal(
      `${isEdit ? 'Edit' : 'Add'} GST ${isSup ? 'Supplier' : 'Debtor / Customer'}`,
      `
      <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div><label class="font-semibold">${isSup ? 'Supplier Firm Name' : 'Customer / Shop Name'} *</label><input id="pf-name" value="${esc(isSup ? (existing ? supName(existing) : '') : (existing?.shop_name || ''))}" class="w-full mt-1 p-2" /></div>
        <div><label class="font-semibold">Phone *</label><input id="pf-phone" value="${esc(existing?.phone || '')}" class="w-full mt-1 p-2" /></div>
        <div><label class="font-semibold">GSTIN (15-Char)</label><input id="pf-gstin" value="${esc(existing?.gstin || '')}" placeholder="29XXXXX..." class="w-full mt-1 p-2 uppercase font-mono" /></div>
        <div><label class="font-semibold">${isSup ? 'Market Location' : 'Address / City'}</label><input id="pf-loc" value="${esc(isSup ? (existing?.market_location || '') : (existing?.address || ''))}" class="w-full mt-1 p-2" /></div>
      </div>
      <button id="pf-save-btn" type="button" class="w-full bg-indigo-600 hover:bg-indigo-700 text-white font-bold py-2 rounded-lg">Save ${isSup ? 'Supplier' : 'Debtor'}</button>`
    );

    document.getElementById('pf-save-btn')?.addEventListener('click', async () => {
      const nameVal = document.getElementById('pf-name').value.trim();
      const phone = document.getElementById('pf-phone').value.trim();
      const gstin = cleanGstin(document.getElementById('pf-gstin').value) || null;
      const loc = document.getElementById('pf-loc').value.trim();
      if (!nameVal) return alert('Name is required.');

      if (supabase && isConfigured()) {
        const tbl = isSup ? 'suppliers' : 'customers';
        const payload = isSup
          ? { name: nameVal, phone, gstin, market_location: loc }
          : { shop_name: nameVal, phone: phone || '0000000000', gstin, address: loc };
        const res = isEdit ? await safeUpdate(tbl, existing.id, payload) : await safeInsert(tbl, payload);
        if (res.error) return alert(res.error.message);
      }
      window.vtelCloseModal();
      await loadAllStatutoryData();
      render();
    });
  }

  // ===========================================================================
  // MAIN RENDER
  // ===========================================================================
  function render() {
    const gp = appSettings.gst_print_profile || {};
    const firmLabel = gp.legal_name || appSettings.shop_name || 'VTEL';
    const firmGstin = gp.gstin || appSettings.shop_gstin || 'GSTIN Not Set';

    ws.innerHTML = `
      <div class="surface-card rounded-xl p-5 space-y-4">
        <div class="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-slate-200 dark:border-slate-700">
          <div>
            <h2 class="font-bold text-base text-indigo-600 dark:text-indigo-400">GST &amp; Statutory Accounts Hub</h2>
            <p class="text-[11px] text-slate-500">
              Print Profile: <strong>${esc(firmLabel)}</strong> (${esc(firmGstin)}) • FY <strong>${esc(fyInfo.fy)}</strong>
              ${session?.role === 'ADMIN' ? ` • <button id="gst-edit-profile-lnk" type="button" class="text-indigo-600 dark:text-indigo-400 underline font-semibold">Edit Print Profile</button>` : ''}
            </p>
          </div>
          <div class="flex flex-wrap gap-1.5">
            ${TABS.map(
              (t) => `<button data-tab="${t.id}" type="button" class="gw-tab px-3 py-1.5 rounded-lg text-xs font-semibold border transition ${
                activeTab === t.id ? 'bg-indigo-600 text-white border-indigo-600 shadow-2xs' : 'surface-muted hover:border-indigo-400'
              }">${esc(t.label)}</button>`
            ).join('')}
          </div>
        </div>
        <div id="gw-body" class="space-y-4 text-xs"></div>
      </div>`;

    document.getElementById('gst-edit-profile-lnk')?.addEventListener('click', () => {
      if (typeof onNavigate === 'function') onNavigate('settings');
    });
    ws.querySelectorAll('.gw-tab').forEach((b) =>
      b.addEventListener('click', () => { activeTab = b.dataset.tab; render(); })
    );

    const body = document.getElementById('gw-body');

    // =========================================================================
    // TAB 1: GST INVOICES (SALES)
    // =========================================================================
    if (activeTab === 'INVOICES') {
      const months = Array.from(
        new Set(gstInvoices.map((i) => String(i.invoice_date || i.created_at || '').slice(0, 7)).filter((m) => /^\d{4}-\d{2}$/.test(m)))
      ).sort().reverse();

      const filtered = gstInvoices.filter((inv) => {
        const d = String(inv.invoice_date || inv.created_at || '').slice(0, 10);
        const g = cleanGstin(inv.customer_gstin);
        const isVoid = inv.status === 'VOID';
        if (invQ && !`${inv.gst_invoice_no} ${inv.customer_name} ${inv.customer_gstin || ''}`.toLowerCase().includes(invQ.toLowerCase())) return false;
        if (invMonth !== 'ALL' && !d.startsWith(invMonth)) return false;
        if (invFrom && d < invFrom) return false;
        if (invTo && d > invTo) return false;
        if (invSupply === 'B2B' && !g) return false;
        if (invSupply === 'B2C' && g) return false;
        if (invStatus === 'ACTIVE' && isVoid) return false;
        if (invStatus === 'VOID' && !isVoid) return false;
        return true;
      });

      const activeRows = filtered.filter((i) => i.status !== 'VOID');
      const sumTax = round2(activeRows.reduce((s, i) => s + num(i.taxable_total), 0));
      const sumGst = round2(activeRows.reduce((s, i) => s + num(i.cgst_total) + num(i.sgst_total) + num(i.igst_total), 0));
      const sumGrand = round2(activeRows.reduce((s, i) => s + num(i.gst_grand_total), 0));

      body.innerHTML = `
        <div class="grid grid-cols-2 lg:grid-cols-4 gap-3 tabular-nums">
          <div class="kpi-box"><div class="text-[10px] font-bold uppercase text-slate-500">Active Invoices</div><div class="text-sm font-bold mt-0.5">${activeRows.length} bills</div></div>
          <div class="kpi-box"><div class="text-[10px] font-bold uppercase text-slate-500">Taxable Value</div><div class="text-sm font-bold mt-0.5">₹${money(sumTax)}</div></div>
          <div class="kpi-box border-l-amber-500"><div class="text-[10px] font-bold uppercase text-slate-500">Output GST (C+S+I)</div><div class="text-sm font-bold text-amber-600 mt-0.5">₹${money(sumGst)}</div></div>
          <div class="kpi-box border-l-emerald-500"><div class="text-[10px] font-bold uppercase text-slate-500">Grand Total</div><div class="text-sm font-extrabold text-emerald-600 mt-0.5">₹${money(sumGrand)}</div></div>
        </div>

        <div class="section-box grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-7 gap-2 items-center">
          <input id="gi-q" value="${esc(invQ)}" placeholder="Search GST No / Buyer / GSTIN..." class="lg:col-span-2 px-3 py-1.5 text-xs" />
          <select id="gi-month" class="px-2 py-1.5 text-xs font-semibold">
            <option value="ALL">All Months</option>
            ${months.map((m) => `<option value="${m}" ${invMonth === m ? 'selected' : ''}>${m}</option>`).join('')}
          </select>
          <input id="gi-from" type="date" value="${esc(invFrom)}" class="px-2 py-1.5 text-xs" />
          <input id="gi-to" type="date" value="${esc(invTo)}" class="px-2 py-1.5 text-xs" />
          <select id="gi-supply" class="px-2 py-1.5 text-xs font-semibold">
            <option value="ALL" ${invSupply === 'ALL' ? 'selected' : ''}>B2B + B2C</option>
            <option value="B2B" ${invSupply === 'B2B' ? 'selected' : ''}>B2B (GSTIN)</option>
            <option value="B2C" ${invSupply === 'B2C' ? 'selected' : ''}>B2C (Unreg.)</option>
          </select>
          <select id="gi-stat" class="px-2 py-1.5 text-xs font-semibold">
            <option value="ALL" ${invStatus === 'ALL' ? 'selected' : ''}>All Status</option>
            <option value="ACTIVE" ${invStatus === 'ACTIVE' ? 'selected' : ''}>Active</option>
            <option value="VOID" ${invStatus === 'VOID' ? 'selected' : ''}>Voided</option>
          </select>
        </div>

        <div class="flex flex-wrap justify-end gap-2">
          <button id="gi-refresh" type="button" class="surface-muted px-3 py-1.5 rounded-lg font-semibold hover:border-indigo-400">Refresh</button>
          ${canGstr1 ? `<button id="gi-gstr1" type="button" class="surface-muted px-3 py-1.5 rounded-lg font-semibold text-indigo-600 dark:text-indigo-400 hover:border-indigo-400">Export GSTR-1 CSV</button>` : ''}
          ${canInvEditVoid ? `<button id="gi-add" type="button" class="bg-indigo-600 hover:bg-indigo-700 text-white font-bold px-3.5 py-1.5 rounded-lg">+ Add GST Invoice</button>` : ''}
        </div>

        <div class="table-shell overflow-x-auto">
          <table class="text-xs text-left tabular-nums">
            <thead>
              <tr><th>GST Invoice No</th><th>Date</th><th>Buyer</th><th>GSTIN / Type</th><th class="text-right">Taxable</th><th class="text-right">GST</th><th class="text-right">Grand Total</th><th>Status</th><th class="text-right">Actions</th></tr>
            </thead>
            <tbody>
              ${filtered.length === 0 ? `<tr><td colspan="9" class="py-8 text-center text-slate-500">No GST invoices match your filters.</td></tr>` : filtered.map((inv) => {
                const isVoid = inv.status === 'VOID';
                const g = cleanGstin(inv.customer_gstin);
                const taxSum = num(inv.cgst_total) + num(inv.sgst_total) + num(inv.igst_total);
                return `
                <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/50 ${isVoid ? 'opacity-60' : ''}">
                  <td class="font-semibold">${esc(inv.gst_invoice_no)}${inv._localOnly ? ' <span class="text-[9px] text-amber-600">(Local)</span>' : ''}</td>
                  <td>${esc(String(inv.invoice_date || inv.created_at || '').slice(0, 10))}</td>
                  <td class="font-medium">${esc(inv.customer_name || 'B2C Customer')}</td>
                  <td class="font-mono text-[11px]">${g ? esc(g) : '<span class="surface-muted px-1.5 py-0.5 rounded font-sans">B2C</span>'}</td>
                  <td class="text-right">₹${money(inv.taxable_total)}</td>
                  <td class="text-right">₹${money(taxSum)}</td>
                  <td class="text-right font-bold">₹${money(inv.gst_grand_total)}</td>
                  <td><span class="px-2 py-0.5 rounded text-[10px] font-bold border ${isVoid ? 'bg-rose-50 text-rose-700 border-rose-300 dark:bg-rose-950 dark:text-rose-300' : 'bg-emerald-50 text-emerald-700 border-emerald-300 dark:bg-emerald-950 dark:text-emerald-300'}">${esc(inv.status || 'ACTIVE')}</span></td>
                  <td class="text-right whitespace-nowrap space-x-1">
                    <button data-no="${esc(inv.gst_invoice_no)}" type="button" class="gi-view surface-muted px-2 py-1 rounded font-semibold">View</button>
                    ${canInvEditVoid && !isVoid && !inv._localOnly ? `<button data-no="${esc(inv.gst_invoice_no)}" type="button" class="gi-edit surface-muted px-2 py-1 rounded font-semibold text-amber-700 dark:text-amber-300">Edit</button><button data-no="${esc(inv.gst_invoice_no)}" type="button" class="gi-void surface-muted px-2 py-1 rounded font-semibold text-rose-700 dark:text-rose-300">Delete</button>` : ''}
                    ${canInvPrint ? `<button data-no="${esc(inv.gst_invoice_no)}" type="button" class="gi-print bg-indigo-600 text-white px-2.5 py-1 rounded font-semibold">Print</button>` : ''}
                  </td>
                </tr>`;
              }).join('')}
            </tbody>
          </table>
        </div>`;

      document.getElementById('gi-q')?.addEventListener('input', (e) => {
        invQ = e.target.value; render();
        const inp = document.getElementById('gi-q'); inp?.focus(); inp?.setSelectionRange(inp.value.length, inp.value.length);
      });
      document.getElementById('gi-month')?.addEventListener('change', (e) => { invMonth = e.target.value; render(); });
      document.getElementById('gi-from')?.addEventListener('change', (e) => { invFrom = e.target.value; render(); });
      document.getElementById('gi-to')?.addEventListener('change', (e) => { invTo = e.target.value; render(); });
      document.getElementById('gi-supply')?.addEventListener('change', (e) => { invSupply = e.target.value; render(); });
      document.getElementById('gi-stat')?.addEventListener('change', (e) => { invStatus = e.target.value; render(); });
      document.getElementById('gi-refresh')?.addEventListener('click', async () => { await loadGstInvoicesAll(); render(); });
      document.getElementById('gi-add')?.addEventListener('click', openManualGstInvoiceModal);
      document.getElementById('gi-gstr1')?.addEventListener('click', () => {
        const csv = buildGstr1CsvFallback(filtered);
        const a = document.createElement('a');
        a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
        a.download = `GSTR1_${firmLabel.replace(/[^A-Za-z0-9]/g, '_')}_${fyInfo.fy}.csv`;
        a.click();
      });

      body.querySelectorAll('.gi-print').forEach((b) =>
        b.addEventListener('click', async () => {
          const inv = gstInvoices.find((x) => String(x.gst_invoice_no) === String(b.dataset.no));
          if (!inv) return;
          const items = await ensureGstItems(inv);
          triggerPrintHtml(buildGstTaxInvoiceHtml(inv, items, appSettings));
        })
      );
      body.querySelectorAll('.gi-view').forEach((b) =>
        b.addEventListener('click', async () => {
          const inv = gstInvoices.find((x) => String(x.gst_invoice_no) === String(b.dataset.no));
          if (!inv) return;
          const items = await ensureGstItems(inv);
          window.vtelOpenModal(`GST Tax Invoice: ${inv.gst_invoice_no}`, `
            <div class="grid grid-cols-2 gap-3 section-box">
              <div><span class="text-slate-500">Buyer:</span> <strong>${esc(inv.customer_name || 'B2C')}</strong></div>
              <div><span class="text-slate-500">GSTIN:</span> <strong class="font-mono">${esc(cleanGstin(inv.customer_gstin) || 'Unregistered (B2C)')}</strong></div>
              <div><span class="text-slate-500">Date:</span> <strong>${esc(String(inv.invoice_date || inv.created_at || '').slice(0, 10))}</strong></div>
              <div><span class="text-slate-500">Place of Supply:</span> <strong>${esc(inv.place_of_supply || 'Karnataka (29)')}</strong></div>
            </div>
            <div class="table-shell">
              <table class="text-xs text-left tabular-nums">
                <thead><tr><th>Item</th><th>HSN</th><th class="text-center">Qty</th><th class="text-right">Taxable</th><th class="text-right">GST</th><th class="text-right">Total</th></tr></thead>
                <tbody>${items.map((it) => `<tr><td>${esc(it.item_description || it.product_name)}</td><td>${esc(it.hsn_code || '8517')}</td><td class="text-center">${it.qty || 1}</td><td class="text-right">₹${money(it.taxable_value)}</td><td class="text-right">₹${money(num(it.cgst_amount) + num(it.sgst_amount) + num(it.igst_amount))}</td><td class="text-right font-bold">₹${money(it.line_total)}</td></tr>`).join('')}</tbody>
              </table>
            </div>
            <div class="flex justify-between items-center pt-2">
              <div class="font-bold text-sm">Grand Total: ₹${money(inv.gst_grand_total)}</div>
              ${canInvPrint ? `<button id="gw-m-print" type="button" class="bg-indigo-600 text-white font-semibold px-4 py-2 rounded-lg">Print Tax Invoice</button>` : ''}
            </div>`);
          document.getElementById('gw-m-print')?.addEventListener('click', () => triggerPrintHtml(buildGstTaxInvoiceHtml(inv, items, appSettings)));
        })
      );
      body.querySelectorAll('.gi-edit').forEach((b) =>
        b.addEventListener('click', () => {
          const inv = gstInvoices.find((x) => String(x.gst_invoice_no) === String(b.dataset.no));
          if (!inv) return;
          const d = String(inv.invoice_date || inv.created_at || '').slice(0, 10);
          if (appSettings.gst_filing_lock_date && d <= appSettings.gst_filing_lock_date) {
            return alert(`Period Locked: Cannot edit invoices on or before ${appSettings.gst_filing_lock_date}.`);
          }
          window.vtelOpenModal(`Edit GST Invoice Metadata: ${inv.gst_invoice_no}`, `
            <div class="space-y-3">
              <div><label class="font-semibold">Buyer Name</label><input id="ge-name" value="${esc(inv.customer_name || '')}" class="w-full mt-1 p-2" /></div>
              <div><label class="font-semibold">Buyer GSTIN</label><input id="ge-gstin" value="${esc(cleanGstin(inv.customer_gstin))}" class="w-full mt-1 p-2 uppercase font-mono" /></div>
              <div><label class="font-semibold">Place of Supply</label><input id="ge-pos" value="${esc(inv.place_of_supply || 'Karnataka (29)')}" class="w-full mt-1 p-2" /></div>
              <div><label class="font-semibold">Mandatory Edit Reason *</label><input id="ge-reason" placeholder="e.g., Corrected buyer GSTIN" class="w-full mt-1 p-2" /></div>
              <button id="ge-save" type="button" class="w-full bg-indigo-600 text-white font-bold py-2 rounded-lg">Save Changes</button>
            </div>`);
          document.getElementById('ge-save')?.addEventListener('click', async () => {
            if (!document.getElementById('ge-reason').value.trim()) return alert('Enter an audit reason.');
            const { error } = await safeUpdate('gst_invoices', inv.id, {
              customer_name: document.getElementById('ge-name').value.trim(),
              customer_gstin: cleanGstin(document.getElementById('ge-gstin').value) || null,
              place_of_supply: document.getElementById('ge-pos').value.trim()
            });
            if (error) return alert(error.message);
            window.vtelCloseModal();
            await loadGstInvoicesAll();
            render();
          });
        })
      );
      body.querySelectorAll('.gi-void').forEach((b) =>
        b.addEventListener('click', async () => {
          const inv = gstInvoices.find((x) => String(x.gst_invoice_no) === String(b.dataset.no));
          if (!inv) return;
          const d = String(inv.invoice_date || inv.created_at || '').slice(0, 10);
          if (appSettings.gst_filing_lock_date && d <= appSettings.gst_filing_lock_date) {
            return alert(`Period Locked: Cannot void invoices on or before ${appSettings.gst_filing_lock_date}.`);
          }
          const reason = prompt(`Void GST Invoice ${inv.gst_invoice_no}? Enter mandatory cancellation reason:`);
          if (!reason || !reason.trim()) return;
          const { error } = await safeUpdate('gst_invoices', inv.id, { status: 'VOID' });
          if (error) return alert(error.message);
          await loadGstInvoicesAll();
          render();
        })
      );
    }

    // =========================================================================
    // TAB 2: GST PURCHASES (ITC REGISTER)
    // =========================================================================
    else if (activeTab === 'PURCHASES') {
      const filtered = gstPurchases.filter((b) => {
        const d = String(b.bill_date || b.created_at || '').slice(0, 10);
        const isVoid = b.status === 'VOID' || String(b.last_edit_reason || '').startsWith('VOIDED:');
        if (purQ && !`${b.supplier_invoice_no || ''} ${supName(b.suppliers)}`.toLowerCase().includes(purQ.toLowerCase())) return false;
        if (purFrom && d < purFrom) return false;
        if (purTo && d > purTo) return false;
        if (purStatus === 'ACTIVE' && isVoid) return false;
        if (purStatus === 'VOID' && !isVoid) return false;
        return true;
      });
      const activeRows = filtered.filter((b) => b.status !== 'VOID' && !String(b.last_edit_reason || '').startsWith('VOIDED:'));
      let sumTaxable = 0, sumItc = 0, sumGross = 0, anyEst = false;
      activeRows.forEach((b) => {
        const br = computePurchaseGstBreakdown(b);
        sumTaxable += br.taxable; sumItc += br.totalItc; sumGross += num(b.total_amount); if (br.estimated) anyEst = true;
      });

      body.innerHTML = `
        <div class="grid grid-cols-2 lg:grid-cols-4 gap-3 tabular-nums">
          <div class="kpi-box"><div class="text-[10px] font-bold uppercase text-slate-500">GST Purchase Bills</div><div class="text-sm font-bold mt-0.5">${activeRows.length}</div></div>
          <div class="kpi-box"><div class="text-[10px] font-bold uppercase text-slate-500">Taxable Purchases</div><div class="text-sm font-bold mt-0.5">₹${money(sumTaxable)}</div></div>
          <div class="kpi-box border-l-emerald-500"><div class="text-[10px] font-bold uppercase text-slate-500">Input ITC ${anyEst ? '(Est.)' : ''}</div><div class="text-sm font-bold text-emerald-600 mt-0.5">₹${money(sumItc)}</div></div>
          <div class="kpi-box"><div class="text-[10px] font-bold uppercase text-slate-500">Gross Bill Total</div><div class="text-sm font-bold mt-0.5">₹${money(sumGross)}</div></div>
        </div>
        ${anyEst ? `<div class="text-[11px] text-amber-700 dark:text-amber-300 section-box">Note: Bills without saved CGST/SGST/IGST columns show an approximate 18%-inclusive ITC estimate. Verify against supplier tax invoices before filing GSTR-3B.</div>` : ''}

        <div class="section-box flex flex-wrap justify-between items-center gap-2">
          <div class="flex flex-wrap gap-2">
            <input id="gp-q" value="${esc(purQ)}" placeholder="Search bill no / supplier..." class="px-3 py-1.5 text-xs w-52" />
            <input id="gp-from" type="date" value="${esc(purFrom)}" class="px-2 py-1.5 text-xs" />
            <input id="gp-to" type="date" value="${esc(purTo)}" class="px-2 py-1.5 text-xs" />
            <select id="gp-stat" class="px-2 py-1.5 text-xs font-semibold">
              <option value="ALL" ${purStatus === 'ALL' ? 'selected' : ''}>All Status</option>
              <option value="ACTIVE" ${purStatus === 'ACTIVE' ? 'selected' : ''}>Active</option>
              <option value="VOID" ${purStatus === 'VOID' ? 'selected' : ''}>Voided</option>
            </select>
          </div>
          ${canPurCreate ? `<button id="gp-add" type="button" class="bg-indigo-600 hover:bg-indigo-700 text-white font-bold px-3.5 py-1.5 rounded-lg">+ Add GST Purchase</button>` : ''}
        </div>

        <div class="table-shell overflow-x-auto">
          <table class="text-xs text-left tabular-nums">
            <thead><tr><th>Bill No</th><th>Date</th><th>Supplier</th><th class="text-right">Taxable</th><th class="text-right">ITC GST</th><th class="text-right">Total</th><th>Status</th><th class="text-right">Actions</th></tr></thead>
            <tbody>
              ${filtered.length === 0 ? `<tr><td colspan="8" class="py-8 text-center text-slate-500">No statutory GST purchases found.</td></tr>` : filtered.map((b) => {
                const isVoid = b.status === 'VOID' || String(b.last_edit_reason || '').startsWith('VOIDED:');
                const br = computePurchaseGstBreakdown(b);
                return `
                <tr class="${isVoid ? 'opacity-60' : ''}">
                  <td class="font-semibold">${esc(b.supplier_invoice_no || `PUR-${b.id}`)}</td>
                  <td>${esc(String(b.bill_date || b.created_at || '').slice(0, 10))}</td>
                  <td class="font-medium">${esc(supName(b.suppliers))}</td>
                  <td class="text-right">₹${money(br.taxable)}</td>
                  <td class="text-right text-emerald-600 font-semibold">₹${money(br.totalItc)}${br.estimated ? '*' : ''}</td>
                  <td class="text-right font-bold">₹${money(b.total_amount)}</td>
                  <td><span class="px-2 py-0.5 rounded text-[10px] font-bold border ${isVoid ? 'bg-rose-50 text-rose-700 border-rose-300' : 'bg-emerald-50 text-emerald-700 border-emerald-300'}">${isVoid ? 'VOID' : 'ACTIVE'}</span></td>
                  <td class="text-right whitespace-nowrap space-x-1">
                    <button data-id="${b.id}" type="button" class="gp-view surface-muted px-2 py-1 rounded font-semibold">View</button>
                    ${canPurEdit && !isVoid ? `<button data-id="${b.id}" type="button" class="gp-edit surface-muted px-2 py-1 rounded font-semibold text-amber-700">Edit</button>` : ''}
                    ${canPurVoid && !isVoid ? `<button data-id="${b.id}" type="button" class="gp-void surface-muted px-2 py-1 rounded font-semibold text-rose-700">Delete</button>` : ''}
                  </td>
                </tr>`;
              }).join('')}
            </tbody>
          </table>
        </div>`;

      document.getElementById('gp-q')?.addEventListener('input', (e) => { purQ = e.target.value; render(); const inp = document.getElementById('gp-q'); inp?.focus(); inp?.setSelectionRange(inp.value.length, inp.value.length); });
      document.getElementById('gp-from')?.addEventListener('change', (e) => { purFrom = e.target.value; render(); });
      document.getElementById('gp-to')?.addEventListener('change', (e) => { purTo = e.target.value; render(); });
      document.getElementById('gp-stat')?.addEventListener('change', (e) => { purStatus = e.target.value; render(); });
      document.getElementById('gp-add')?.addEventListener('click', () => { if (typeof onNavigate === 'function') onNavigate('purchase', { initialTab: 'purchase' }); });
      body.querySelectorAll('.gp-view').forEach((b) => b.addEventListener('click', () => {
        const bill = gstPurchases.find((x) => String(x.id) === String(b.dataset.id));
        if (!bill) return;
        const br = computePurchaseGstBreakdown(bill);
        const lines = bill.purchase_items || [];
        window.vtelOpenModal(`GST Purchase: ${bill.supplier_invoice_no || bill.id}`, `
          <div class="grid grid-cols-2 gap-3 section-box">
            <div><span class="text-slate-500">Supplier:</span> <strong>${esc(supName(bill.suppliers))}</strong></div>
            <div><span class="text-slate-500">Date:</span> <strong>${esc(String(bill.bill_date || '').slice(0, 10))}</strong></div>
            <div><span class="text-slate-500">Taxable:</span> <strong>₹${money(br.taxable)}</strong></div>
            <div><span class="text-slate-500">ITC GST${br.estimated ? ' (Est.)' : ''}:</span> <strong>₹${money(br.totalItc)}</strong></div>
          </div>
          <div class="table-shell">
            <table class="text-xs text-left tabular-nums">
              <thead><tr><th>Item</th><th class="text-center">Qty</th><th class="text-right">Rate</th><th class="text-right">Subtotal</th></tr></thead>
              <tbody>${lines.length ? lines.map((l) => `<tr><td>${esc(l.product_name || l.product_id)}</td><td class="text-center">${l.qty}</td><td class="text-right">₹${money(l.purchase_rate)}</td><td class="text-right font-bold">₹${money(l.subtotal ?? num(l.qty) * num(l.purchase_rate))}</td></tr>`).join('') : `<tr><td colspan="4" class="py-4 text-center text-slate-500">No line details attached.</td></tr>`}</tbody>
            </table>
          </div>`);
      }));
      body.querySelectorAll('.gp-edit').forEach((b) => b.addEventListener('click', async () => {
        const bill = gstPurchases.find((x) => String(x.id) === String(b.dataset.id));
        if (!bill) return;
        const nextRef = prompt('Update Supplier Bill No:', bill.supplier_invoice_no || '');
        if (nextRef === null) return;
        const reason = prompt('Mandatory audit edit reason:');
        if (!reason || !reason.trim()) return;
        await safeUpdate('purchase_invoices', bill.id, { supplier_invoice_no: nextRef.trim(), last_edit_reason: reason.trim() });
        await loadAllStatutoryData(); render();
      }));
      body.querySelectorAll('.gp-void').forEach((b) => b.addEventListener('click', async () => {
        const bill = gstPurchases.find((x) => String(x.id) === String(b.dataset.id));
        if (!bill) return;
        const reason = prompt(`Void GST Purchase ${bill.supplier_invoice_no || bill.id}? Enter mandatory reason:`);
        if (!reason || !reason.trim()) return;
        await safeUpdate('purchase_invoices', bill.id, { status: 'VOID', total_amount: 0, last_edit_reason: `VOIDED: ${reason.trim()}` });
        await loadAllStatutoryData(); render();
      }));
    }

    // =========================================================================
    // TAB 3: GST SUPPLIERS (CREDITORS)
    // =========================================================================
    else if (activeTab === 'SUPPLIERS') {
      const gstSupIds = new Set(gstPurchases.map((p) => String(p.supplier_id)));
      const list = allSuppliers.filter((s) => {
        const isGstSup = isValidGstin(s.gstin) || gstSupIds.has(String(s.id));
        if (!supShowAll && !isGstSup) return false;
        if (supQ && !`${supName(s)} ${s.phone || ''} ${s.gstin || ''} ${s.market_location || ''}`.toLowerCase().includes(supQ.toLowerCase())) return false;
        if (supBalFilter === 'DUE' && num(s.current_payable) <= 0.009) return false;
        return true;
      });

      body.innerHTML = `
        <div class="section-box flex flex-wrap justify-between items-center gap-2">
          <div class="flex flex-wrap items-center gap-2">
            <input id="gs-q" value="${esc(supQ)}" placeholder="Search supplier / GSTIN / phone..." class="px-3 py-1.5 text-xs w-56" />
            <select id="gs-bal" class="px-2 py-1.5 text-xs font-semibold">
              <option value="ALL" ${supBalFilter === 'ALL' ? 'selected' : ''}>All Balances</option>
              <option value="DUE" ${supBalFilter === 'DUE' ? 'selected' : ''}>Payable Due &gt; ₹0</option>
            </select>
            <label class="flex items-center gap-1.5 font-semibold cursor-pointer">
              <input id="gs-all" type="checkbox" ${supShowAll ? 'checked' : ''} /><span>Show All Creditors</span>
            </label>
          </div>
          ${canSupCrud ? `<button id="gs-add" type="button" class="bg-indigo-600 text-white font-bold px-3.5 py-1.5 rounded-lg">+ Add GST Supplier</button>` : ''}
        </div>
        <div class="table-shell overflow-x-auto">
          <table class="text-xs text-left tabular-nums">
            <thead><tr><th>Supplier Name</th><th>Phone</th><th>GSTIN</th><th>Market Hub</th><th class="text-right">Payable</th><th class="text-right">Actions</th></tr></thead>
            <tbody>
              ${list.length === 0 ? `<tr><td colspan="6" class="py-8 text-center text-slate-500">No matching suppliers found. Tick "Show All Creditors" to view unregistered suppliers.</td></tr>` : list.map((s) => `
                <tr>
                  <td class="font-bold">${esc(supName(s))}</td><td>${esc(s.phone || '—')}</td>
                  <td class="font-mono text-[11px]">${esc(cleanGstin(s.gstin) || 'Unregistered')}</td>
                  <td>${esc(s.market_location || '—')}</td>
                  <td class="text-right font-bold">₹${money(s.current_payable)}</td>
                  <td class="text-right whitespace-nowrap space-x-1">
                    <button data-id="${s.id}" type="button" class="gs-view surface-muted px-2 py-1 rounded font-semibold">View</button>
                    ${canSupCrud ? `<button data-id="${s.id}" type="button" class="gs-edit surface-muted px-2 py-1 rounded font-semibold text-amber-700">Edit</button><button data-id="${s.id}" type="button" class="gs-del surface-muted px-2 py-1 rounded font-semibold text-rose-700">Delete</button>` : ''}
                  </td>
                </tr>`).join('')}
            </tbody>
          </table>
        </div>`;

      document.getElementById('gs-q')?.addEventListener('input', (e) => { supQ = e.target.value; render(); const inp = document.getElementById('gs-q'); inp?.focus(); inp?.setSelectionRange(inp.value.length, inp.value.length); });
      document.getElementById('gs-bal')?.addEventListener('change', (e) => { supBalFilter = e.target.value; render(); });
      document.getElementById('gs-all')?.addEventListener('change', (e) => { supShowAll = e.target.checked; render(); });
      document.getElementById('gs-add')?.addEventListener('click', () => openPartyFormModal('SUPPLIER', null));
      body.querySelectorAll('.gs-view').forEach((b) => b.addEventListener('click', () => {
        const s = allSuppliers.find((x) => String(x.id) === String(b.dataset.id));
        if (!s) return;
        const bills = gstPurchases.filter((p) => String(p.supplier_id) === String(s.id));
        window.vtelOpenModal(`GST Supplier: ${supName(s)}`, `
          <div class="section-box grid grid-cols-2 gap-2"><div><strong>GSTIN:</strong> ${esc(cleanGstin(s.gstin) || 'Unregistered')}</div><div><strong>Payable:</strong> ₹${money(s.current_payable)}</div></div>
          <div class="table-shell"><table class="text-xs text-left tabular-nums"><thead><tr><th>Bill No</th><th>Date</th><th class="text-right">Total</th></tr></thead><tbody>${bills.length ? bills.map((p) => `<tr><td>${esc(p.supplier_invoice_no || p.id)}</td><td>${esc(String(p.bill_date || '').slice(0, 10))}</td><td class="text-right font-bold">₹${money(p.total_amount)}</td></tr>`).join('') : `<tr><td colspan="3" class="py-4 text-center text-slate-500">No GST purchase bills linked yet.</td></tr>`}</tbody></table></div>`);
      }));
      body.querySelectorAll('.gs-edit').forEach((b) => b.addEventListener('click', () => { const s = allSuppliers.find((x) => String(x.id) === String(b.dataset.id)); if (s) openPartyFormModal('SUPPLIER', s); }));
      body.querySelectorAll('.gs-del').forEach((b) => b.addEventListener('click', async () => {
        const s = allSuppliers.find((x) => String(x.id) === String(b.dataset.id));
        if (!s || !confirm(`Delete supplier "${supName(s)}"?`)) return;
        const { error } = await supabase.from('suppliers').delete().eq('id', s.id);
        if (error) return alert(`Cannot delete supplier with history (${error.message}).`);
        await loadAllStatutoryData(); render();
      }));
    }

    // =========================================================================
    // TAB 4: GST DEBTORS (B2B / B2C)
    // =========================================================================
    else if (activeTab === 'DEBTORS') {
      const gstCustIds = new Set(gstInvoices.map((i) => String(i.customer_id || '')).filter(Boolean));
      const gstCustNames = new Set(gstInvoices.map((i) => String(i.customer_name || '').toLowerCase()).filter(Boolean));
      const list = allCustomers.filter((c) => {
        const hasGstin = isValidGstin(c.gstin);
        const onGstInv = gstCustIds.has(String(c.id)) || gstCustNames.has(String(c.shop_name || '').toLowerCase());
        if (!hasGstin && !onGstInv) return false;
        if (debTypeFilter === 'B2B' && !hasGstin) return false;
        if (debTypeFilter === 'B2C' && hasGstin) return false;
        if (debBalFilter === 'DUE' && num(c.current_balance) <= 0.009) return false;
        if (debQ && !`${c.shop_name} ${c.phone || ''} ${c.gstin || ''}`.toLowerCase().includes(debQ.toLowerCase())) return false;
        return true;
      });

      body.innerHTML = `
        <div class="section-box flex flex-wrap justify-between items-center gap-2">
          <div class="flex flex-wrap gap-2">
            <input id="gd-q" value="${esc(debQ)}" placeholder="Search debtor / phone / GSTIN..." class="px-3 py-1.5 text-xs w-56" />
            <select id="gd-type" class="px-2 py-1.5 text-xs font-semibold">
              <option value="ALL" ${debTypeFilter === 'ALL' ? 'selected' : ''}>B2B + B2C</option>
              <option value="B2B" ${debTypeFilter === 'B2B' ? 'selected' : ''}>B2B (With GSTIN)</option>
              <option value="B2C" ${debTypeFilter === 'B2C' ? 'selected' : ''}>B2C (Unregistered)</option>
            </select>
            <select id="gd-bal" class="px-2 py-1.5 text-xs font-semibold">
              <option value="ALL" ${debBalFilter === 'ALL' ? 'selected' : ''}>All Balances</option>
              <option value="DUE" ${debBalFilter === 'DUE' ? 'selected' : ''}>Due &gt; ₹0</option>
            </select>
          </div>
          ${canCustCrud ? `<button id="gd-add" type="button" class="bg-indigo-600 text-white font-bold px-3.5 py-1.5 rounded-lg">+ Add GST Debtor</button>` : ''}
        </div>
        <div class="table-shell overflow-x-auto">
          <table class="text-xs text-left tabular-nums">
            <thead><tr><th>Debtor / Customer</th><th>Phone</th><th>GSTIN</th><th class="text-right">GST Sales (FY)</th><th class="text-right">Balance</th><th class="text-right">Actions</th></tr></thead>
            <tbody>
              ${list.length === 0 ? `<tr><td colspan="6" class="py-8 text-center text-slate-500">No B2B or GST-billed debtors found yet.</td></tr>` : list.map((c) => {
                const sales = gstInvoices.filter((i) => i.status !== 'VOID' && inFy(i.invoice_date, fyInfo) && (String(i.customer_id) === String(c.id) || String(i.customer_name || '').toLowerCase() === String(c.shop_name || '').toLowerCase())).reduce((s, i) => s + num(i.gst_grand_total), 0);
                return `
                <tr>
                  <td class="font-bold">${esc(c.shop_name)}</td><td>${esc(c.phone)}</td>
                  <td class="font-mono text-[11px]">${esc(cleanGstin(c.gstin) || 'B2C')}</td>
                  <td class="text-right font-semibold">₹${money(sales)}</td>
                  <td class="text-right font-bold">₹${money(