import { supabase, isConfigured } from '../config/supabase.js';
import { DEFAULT_LEDGER_ACCOUNTS, saveAppSettings } from '../modules/settings.js';
import { computeFinancialStatements } from '../modules/gst-accounts.js';
import {
  downloadTemplate,
  dryRunValidateImport,
  commitBulkImport,
  exportReorderEngineFiles
} from '../modules/import-export.js';

function getSupplierDisplayName(s) {
  return s?.name || s?.supplier_name || 'Unnamed Supplier';
}

export async function renderAccountsDayBookWorkspace(ws, { session, appSettings = {}, initialTab = 'DAYBOOK' }) {
  const canModify = ['ADMIN', 'ACCOUNTANT', 'DELEGATE_ACCOUNTANT'].includes(session?.role);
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
    { id: 'ACCOUNTS_MASTER', label: 'Accounts Master (+ Create / Edit)' },
    { id: 'RECEIPTS_PAYOUTS', label: 'Receipts, Suspense & Payouts' },
    { id: 'CONTRA_JOURNAL', label: 'Contra & Journal Vouchers' },
    { id: 'LEDGER_STATEMENTS', label: 'Ledgers, Trial Balance & P&L' },
    { id: 'EXCEL_IO', label: 'Excel Import / Export' }
  ];

  let activeTab = TABS.some((t) => t.id === initialTab) ? initialTab : 'DAYBOOK';
  let daybookDate = new Date().toISOString().slice(0, 10);
  let daybookTypeFilter = 'ALL';

  let customAccounts = Array.isArray(appSettings.custom_accounts) ? [...appSettings.custom_accounts] : [];
  let customers = [];
  let suppliers = [];
  let suspenseRows = [];
  let journalVouchers = [];
  let daybookEvents = [];

  // Accounts Master filters
  let masterSubTab = 'GL_HEADS'; // GL_HEADS | CUSTOMERS | SUPPLIERS
  let masterSearch = '';

  // Contra & Journal draft state
  let jvDate = new Date().toISOString().slice(0, 10);
  let jvNarration = '';
  let jvStatutory = true;
  let jvLines = [
    { account: 'Cash Drawer', group_name: 'ASSET', dr: 0, cr: 0 },
    { account: 'Owner Capital', group_name: 'EQUITY', dr: 0, cr: 0 }
  ];

  // Ledger Explorer state
  let ledgerCategory = 'GL'; // GL | CUSTOMER | SUPPLIER
  let selectedLedgerEntity = 'Cash Drawer';
  let ledgerRows = [];
  let isStatutoryView = false;

  // Excel Import state
  let importEntityType = 'PRODUCTS';
  let importStatutory = false;
  let dryRunResult = null;

  function getAllLedgerAccounts() {
    const merged = [...DEFAULT_LEDGER_ACCOUNTS];
    for (const c of customAccounts) {
      if (!merged.some((m) => m.name.toLowerCase() === String(c.name || '').toLowerCase())) {
        merged.push({ ...c, system: false });
      }
    }
    return merged;
  }

  async function loadCoreData() {
    if (!supabase || !isConfigured()) {
      customers = [{ id: 1, shop_name: 'Walk-in Customer', phone: '9999999999', customer_type: 'RETAIL', current_balance: 0 }];
      suppliers = [{ id: 1, name: 'General Market Supplier', phone: '9880000000', market_location: 'Local', current_payable: 0 }];
      return;
    }

    const [custRes, supRes, suspRes, jvRes] = await Promise.all([
      supabase.from('customers').select('*').order('shop_name').limit(2000),
      supabase.from('suppliers').select('*').order('name').limit(1000),
      supabase.from('bank_suspense').select('*').order('created_at', { ascending: false }).limit(60),
      supabase.from('journal_vouchers').select('*, journal_lines(*)').order('voucher_date', { ascending: false }).limit(100)
    ]);

    customers = custRes.data || [];
    suppliers = supRes.data || [];
    suspenseRows = suspRes.data || [];
    journalVouchers = jvRes.data || [];
  }

  async function loadDaybookForDate(dateStr) {
    if (!supabase || !isConfigured()) {
      daybookEvents = [];
      return;
    }
    const startIso = `${dateStr}T00:00:00.000Z`;
    const endIso = `${dateStr}T23:59:59.999Z`;

    const [invRes, purRes, cLedRes, vLedRes, jvRes] = await Promise.all([
      supabase
        .from('invoices')
        .select('id, invoice_no, net_payable, paid_amount, last_edit_reason, created_at, customers(shop_name)')
        .gte('created_at', startIso)
        .lte('created_at', endIso)
        .order('created_at', { ascending: false }),
      supabase
        .from('purchase_invoices')
        .select('id, supplier_invoice_no, total_amount, last_edit_reason, created_at, suppliers(name)')
        .eq('bill_date', dateStr)
        .order('created_at', { ascending: false }),
      supabase
        .from('customer_ledger')
        .select('id, txn_type, reference_no, debit_amount, credit_amount, payment_mode, notes, created_at, customers(shop_name)')
        .in('txn_type', ['RECEIPT', 'PAYMENT', 'SETTLEMENT_DISCOUNT'])
        .gte('created_at', startIso)
        .lte('created_at', endIso),
      supabase
        .from('vendor_ledger')
        .select('id, txn_type, reference_no, debit_amount, credit_amount, payment_mode, notes, created_at, suppliers(name)')
        .gte('created_at', startIso)
        .lte('created_at', endIso),
      supabase
        .from('journal_vouchers')
        .select('*, journal_lines(*)')
        .eq('voucher_date', dateStr)
        .order('created_at', { ascending: false })
    ]);

    const events = [];

    for (const inv of invRes.data || []) {
      const isVoid = String(inv.last_edit_reason || '').startsWith('VOIDED:');
      events.push({
        uid: `SAL-${inv.id}`,
        rawId: inv.id,
        table: 'invoices',
        type: 'SALES',
        ref: inv.invoice_no,
        party: inv.customers?.shop_name || 'Walk-in',
        details: isVoid ? inv.last_edit_reason : `Paid: ₹${Number(inv.paid_amount || 0).toFixed(2)}`,
        inflow: Number(inv.paid_amount || 0),
        outflow: 0,
        amount: Number(inv.net_payable || 0),
        isVoid,
        raw: inv
      });
    }

    for (const pur of purRes.data || []) {
      const isVoid = String(pur.last_edit_reason || '').startsWith('VOIDED:');
      events.push({
        uid: `PUR-${pur.id}`,
        rawId: pur.id,
        table: 'purchase_invoices',
        type: 'PURCHASE',
        ref: pur.supplier_invoice_no || `PUR-${pur.id}`,
        party: pur.suppliers?.name || 'Supplier',
        details: isVoid ? pur.last_edit_reason : 'Supplier Purchase Bill',
        inflow: 0,
        outflow: 0,
        amount: Number(pur.total_amount || 0),
        isVoid,
        raw: pur
      });
    }

    for (const cl of cLedRes.data || []) {
      events.push({
        uid: `RCP-${cl.id}`,
        rawId: cl.id,
        table: 'customer_ledger',
        type: 'RECEIPT',
        ref: cl.reference_no || `RCP-${cl.id}`,
        party: cl.customers?.shop_name || 'Customer',
        details: `${cl.payment_mode || 'CASH'} — ${cl.notes || ''}`,
        inflow: Number(cl.credit_amount || 0),
        outflow: 0,
        amount: Number(cl.credit_amount || 0),
        isVoid: String(cl.notes || '').startsWith('VOIDED:'),
        raw: cl
      });
    }

    for (const vl of vLedRes.data || []) {
      events.push({
        uid: `PAY-${vl.id}`,
        rawId: vl.id,
        table: 'vendor_ledger',
        type: 'PAYOUT',
        ref: vl.reference_no || `PAY-${vl.id}`,
        party: vl.suppliers?.name || 'Supplier',
        details: `${vl.payment_mode || 'UPI'} — ${vl.notes || ''}`,
        inflow: 0,
        outflow: Number(vl.debit_amount || 0),
        amount: Number(vl.debit_amount || 0),
        isVoid: String(vl.notes || '').startsWith('VOIDED:'),
        raw: vl
      });
    }

    for (const jv of jvRes.data || []) {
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
        amount: Number(jv.total_amount || 0),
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
        .order('created_at', { ascending: true })
        .limit(300);
      ledgerRows = (data || []).map((r) => ({
        id: r.id,
        table: 'customer_ledger',
        date: String(r.created_at || '').slice(0, 10),
        ref: r.reference_no || `TXN-${r.id}`,
        particulars: `${r.txn_type} ${r.notes ? `(${r.notes})` : ''}`,
        dr: Number(r.debit_amount || 0),
        cr: Number(r.credit_amount || 0),
        balance: Number(r.running_balance || 0),
        raw: r
      }));
    } else if (ledgerCategory === 'SUPPLIER' && selectedLedgerEntity) {
      const { data } = await supabase
        .from('vendor_ledger')
        .select('*')
        .eq('supplier_id', Number(selectedLedgerEntity))
        .order('created_at', { ascending: true })
        .limit(300);
      ledgerRows = (data || []).map((r) => ({
        id: r.id,
        table: 'vendor_ledger',
        date: String(r.created_at || '').slice(0, 10),
        ref: r.reference_no || `VND-${r.id}`,
        particulars: `${r.txn_type} ${r.notes ? `(${r.notes})` : ''}`,
        dr: Number(r.debit_amount || 0),
        cr: Number(r.credit_amount || 0),
        balance: Number(r.running_payable || 0),
        raw: r
      }));
    } else {
      const { data } = await supabase
        .from('journal_lines')
        .select('*, journal_vouchers(voucher_no, voucher_date, narration)')
        .eq('account_head', selectedLedgerEntity)
        .limit(300);
      let running = 0;
      ledgerRows = (data || []).map((r) => {
        const dr = Number(r.debit_amount || 0);
        const cr = Number(r.credit_amount || 0);
        running += dr - cr;
        return {
          id: r.id,
          table: 'journal_lines',
          date: r.journal_vouchers?.voucher_date || '',
          ref: r.journal_vouchers?.voucher_no || `JL-${r.id}`,
          particulars: r.journal_vouchers?.narration || r.account_head,
          dr,
          cr,
          balance: running,
          raw: r
        };
      });
    }
  }

  await loadCoreData();
  await loadDaybookForDate(daybookDate);

  // --- ACCOUNTS MASTER CREATE / VIEW / EDIT / DELETE MODALS ---
  function openGlAccountModal(existing = null, index = -1) {
    const isEdit = Boolean(existing);
    window.vtelOpenModal(
      isEdit ? `Edit Account Head: ${existing.name}` : 'Create New General Ledger Account Head',
      `
      <div class="space-y-3">
        <div>
          <label class="font-semibold">Account Head Name *</label>
          <input id="gl-name" value="${existing?.name || ''}" placeholder="e.g. HDFC Current A/c, PhonePe QR-2, Staff Salary, Shop Rent" class="w-full mt-1 p-2" />
        </div>
        <div>
          <label class="font-semibold">Account Group (Financial Statement Placement) *</label>
          <select id="gl-group" class="w-full mt-1 p-2">
            ${['ASSET', 'LIABILITY', 'INCOME', 'EXPENSE', 'EQUITY']
              .map((g) => `<option value="${g}" ${(existing?.group || 'ASSET') === g ? 'selected' : ''}>${g}</option>`)
              .join('')}
          </select>
        </div>
        <div>
          <label class="font-semibold">Opening Balance Note / Description (Optional)</label>
          <input id="gl-desc" value="${existing?.description || ''}" placeholder="e.g. Main counter QR linked to HDFC" class="w-full mt-1 p-2" />
        </div>
        <button id="gl-save-btn" type="button" class="w-full bg-indigo-600 hover:bg-indigo-700 text-white font-bold py-2 rounded-lg">
          ${isEdit ? 'Save Account Head' : 'Create Account Head'}
        </button>
      </div>`
    );

    document.getElementById('gl-save-btn')?.addEventListener('click', async () => {
      const name = document.getElementById('gl-name').value.trim();
      const group = document.getElementById('gl-group').value;
      const description = document.getElementById('gl-desc').value.trim();
      if (!name) return alert('Account Head Name is required.');

      const all = getAllLedgerAccounts();
      const duplicate = all.some((a, idx) => a.name.toLowerCase() === name.toLowerCase() && idx !== index);
      if (duplicate) return alert(`An account named "${name}" already exists.`);

      const entry = { name, group, description, system: false };
      if (isEdit && index >= 0) {
        customAccounts[index] = entry;
      } else {
        customAccounts.push(entry);
      }

      await saveAppSettings({ custom_accounts: customAccounts });
      window.vtelCloseModal();
      render();
    });
  }

  function openCustomerMasterModal(existing = null) {
    const isEdit = Boolean(existing);
    window.vtelOpenModal(
      isEdit ? `Edit Customer: ${existing.shop_name}` : 'Create New Customer Account',
      `
      <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div>
          <label class="font-semibold">Shop / Customer Name *</label>
          <input id="cm-name" value="${existing?.shop_name || ''}" class="w-full mt-1 p-2" />
        </div>
        <div>
          <label class="font-semibold">Phone Number *</label>
          <input id="cm-phone" value="${existing?.phone || ''}" class="w-full mt-1 p-2" />
        </div>
        <div>
          <label class="font-semibold">Price List Group</label>
          <select id="cm-tier" class="w-full mt-1 p-2">
            ${['DEFAULT', 'TRADE_A', 'TRADE_B', 'TRADE_C', 'TRADE_D', 'RETAIL']
              .map((t) => `<option value="${t}" ${(existing?.customer_type || 'DEFAULT') === t ? 'selected' : ''}>${priceLabels[t] || t}</option>`)
              .join('')}
          </select>
        </div>
        <div>
          <label class="font-semibold">GSTIN (Optional)</label>
          <input id="cm-gstin" value="${existing?.gstin || ''}" class="w-full mt-1 p-2 uppercase" />
        </div>
        <div>
          <label class="font-semibold">Credit Limit (₹)</label>
          <input id="cm-limit" type="number" value="${Number(existing?.credit_limit ?? 10000)}" class="w-full mt-1 p-2" />
        </div>
        <div>
          <label class="font-semibold">${isEdit ? 'Current Khata Balance (₹)' : 'Opening Balance (₹)'}</label>
          <input id="cm-bal" type="number" step="0.01" value="${Number(existing?.current_balance || 0)}" class="w-full mt-1 p-2" />
        </div>
        <div class="sm:col-span-2">
          <label class="font-semibold">Address / City</label>
          <input id="cm-addr" value="${existing?.address || ''}" class="w-full mt-1 p-2" />
        </div>
      </div>
      <div class="flex justify-end pt-3 border-t border-slate-200 dark:border-slate-700">
        <button id="cm-save-btn" type="button" class="bg-indigo-600 hover:bg-indigo-700 text-white font-bold px-4 py-2 rounded-lg">
          ${isEdit ? 'Save Customer' : 'Create Customer'}
        </button>
      </div>`
    );

    document.getElementById('cm-save-btn')?.addEventListener('click', async () => {
      const payload = {
        shop_name: document.getElementById('cm-name').value.trim(),
        phone: document.getElementById('cm-phone').value.trim(),
        customer_type: document.getElementById('cm-tier').value,
        gstin: document.getElementById('cm-gstin').value.trim().toUpperCase() || null,
        credit_limit: Number(document.getElementById('cm-limit').value || 10000),
        current_balance: Number(document.getElementById('cm-bal').value || 0),
        address: document.getElementById('cm-addr').value.trim()
      };
      if (!payload.shop_name || !payload.phone) return alert('Shop Name and Phone are required.');

      if (supabase && isConfigured()) {
        const res = isEdit
          ? await supabase.from('customers').update(payload).eq('id', existing.id)
          : await supabase.from('customers').insert(payload);
        if (res.error) return alert(res.error.message);
      }
      window.vtelCloseModal();
      await loadCoreData();
      render();
    });
  }

  function openSupplierMasterModal(existing = null) {
    const isEdit = Boolean(existing);
    window.vtelOpenModal(
      isEdit ? `Edit Supplier: ${getSupplierDisplayName(existing)}` : 'Create New Supplier Account',
      `
      <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div>
          <label class="font-semibold">Supplier / Distributor Name *</label>
          <input id="sm-name" value="${getSupplierDisplayName(existing) === 'Unnamed Supplier' ? '' : getSupplierDisplayName(existing)}" class="w-full mt-1 p-2" />
        </div>
        <div>
          <label class="font-semibold">Phone Number</label>
          <input id="sm-phone" value="${existing?.phone || ''}" class="w-full mt-1 p-2" />
        </div>
        <div>
          <label class="font-semibold">Market Location / City</label>
          <input id="sm-loc" value="${existing?.market_location || ''}" placeholder="e.g. SP Road Bengaluru / Mysuru" class="w-full mt-1 p-2" />
        </div>
        <div>
          <label class="font-semibold">Settlement Cycle</label>
          <select id="sm-cycle" class="w-full mt-1 p-2">
            ${['DAILY', 'WEEKLY', 'MONTHLY']
              .map((c) => `<option value="${c}" ${(existing?.settlement_cycle || 'WEEKLY') === c ? 'selected' : ''}>${c}</option>`)
              .join('')}
          </select>
        </div>
        <div>
          <label class="font-semibold">GSTIN (Optional)</label>
          <input id="sm-gstin" value="${existing?.gstin || ''}" class="w-full mt-1 p-2 uppercase" />
        </div>
        <div>
          <label class="font-semibold">${isEdit ? 'Current Payable (₹)' : 'Opening Payable (₹)'}</label>
          <input id="sm-pay" type="number" step="0.01" value="${Number(existing?.current_payable || 0)}" class="w-full mt-1 p-2" />
        </div>
        <div class="sm:col-span-2">
          <label class="font-semibold">Address / Notes</label>
          <input id="sm-addr" value="${existing?.address || ''}" class="w-full mt-1 p-2" />
        </div>
      </div>
      <div class="flex justify-end pt-3 border-t border-slate-200 dark:border-slate-700">
        <button id="sm-save-btn" type="button" class="bg-indigo-600 hover:bg-indigo-700 text-white font-bold px-4 py-2 rounded-lg">
          ${isEdit ? 'Save Supplier' : 'Create Supplier'}
        </button>
      </div>`
    );

    document.getElementById('sm-save-btn')?.addEventListener('click', async () => {
      const nameVal = document.getElementById('sm-name').value.trim();
      if (!nameVal) return alert('Supplier Name is required.');

      const payload = {
        name: nameVal,
        phone: document.getElementById('sm-phone').value.trim() || '',
        market_location: document.getElementById('sm-loc').value.trim(),
        settlement_cycle: document.getElementById('sm-cycle').value,
        gstin: document.getElementById('sm-gstin').value.trim().toUpperCase() || null,
        current_payable: Number(document.getElementById('sm-pay').value || 0),
        address: document.getElementById('sm-addr').value.trim()
      };

      if (supabase && isConfigured()) {
        const res = isEdit
          ? await supabase.from('suppliers').update(payload).eq('id', existing.id)
          : await supabase.from('suppliers').insert(payload);
        if (res.error) return alert(res.error.message);
      }
      window.vtelCloseModal();
      await loadCoreData();
      render();
    });
  }

  // --- DAYBOOK & LEDGER VIEW / EDIT / VOID HELPERS ---
  function openVoucherViewModal(ev) {
    const lines = ev.raw?.journal_lines || [];
    window.vtelOpenModal(
      `${ev.type} Entry: ${ev.ref}`,
      `
      <div class="grid grid-cols-2 gap-3 section-box">
        <div><span class="text-slate-500">Reference:</span> <strong>${ev.ref}</strong></div>
        <div><span class="text-slate-500">Type:</span> <strong>${ev.type}</strong></div>
        <div><span class="text-slate-500">Party / Head:</span> <strong>${ev.party}</strong></div>
        <div><span class="text-slate-500">Amount:</span> <strong class="text-indigo-600">₹${Number(ev.amount || 0).toFixed(2)}</strong></div>
        <div class="col-span-2"><span class="text-slate-500">Narration / Notes:</span> <strong>${ev.details || '-'}</strong></div>
      </div>
      ${
        lines.length > 0
          ? `<div class="table-shell">
              <table class="text-xs text-left tabular-nums">
                <thead><tr><th>Account Head</th><th>Group</th><th class="text-right">Debit (₹)</th><th class="text-right">Credit (₹)</th></tr></thead>
                <tbody>
                  ${lines
                    .map(
                      (l) => `<tr>
                        <td class="font-semibold">${l.account_head}</td>
                        <td>${l.account_group || '-'}</td>
                        <td class="text-right">${Number(l.debit_amount || 0) > 0 ? '₹' + Number(l.debit_amount).toFixed(2) : '—'}</td>
                        <td class="text-right">${Number(l.credit_amount || 0) > 0 ? '₹' + Number(l.credit_amount).toFixed(2) : '—'}</td>
                      </tr>`
                    )
                    .join('')}
                </tbody>
              </table>
            </div>`
          : ''
      }`
    );
  }

  async function editDaybookEvent(ev) {
    if (appSettings.gst_filing_lock_date && daybookDate <= appSettings.gst_filing_lock_date) {
      alert(`Period Locked: Entries on or before ${appSettings.gst_filing_lock_date} cannot be edited.`);
      return;
    }
    const nextNote = prompt(`Edit narration / note for ${ev.ref}:`, ev.details || '');
    if (nextNote === null || !nextNote.trim()) return;

    if (supabase && isConfigured()) {
      if (ev.table === 'journal_vouchers') {
        await supabase.from('journal_vouchers').update({ narration: nextNote.trim() }).eq('id', ev.rawId);
      } else if (ev.table === 'customer_ledger' || ev.table === 'vendor_ledger') {
        await supabase.from(ev.table).update({ notes: nextNote.trim() }).eq('id', ev.rawId);
      } else if (ev.table === 'invoices' || ev.table === 'purchase_invoices') {
        await supabase.from(ev.table).update({ last_edit_reason: nextNote.trim() }).eq('id', ev.rawId);
      }
    }
    await loadDaybookForDate(daybookDate);
    render();
  }

  async function voidDaybookEvent(ev) {
    if (appSettings.gst_filing_lock_date && daybookDate <= appSettings.gst_filing_lock_date) {
      alert(`Period Locked: Entries on or before ${appSettings.gst_filing_lock_date} cannot be deleted/voided.`);
      return;
    }
    const reason = prompt(`Delete / Reverse ${ev.type} entry ${ev.ref}? Enter mandatory audit reason:`);
    if (!reason || !reason.trim()) return;

    if (supabase && isConfigured()) {
      if (ev.table === 'journal_vouchers') {
        const origLines = ev.raw?.journal_lines || [];
        if (origLines.length > 0) {
          const revLines = origLines.map((l) => ({
            account: l.account_head,
            group_name: l.account_group || 'EXPENSE',
            dr: Number(l.credit_amount || 0),
            cr: Number(l.debit_amount || 0)
          }));
          await supabase.rpc('process_journal_voucher', {
            p_voucher_date: new Date().toISOString().slice(0, 10),
            p_narration: `REVERSAL OF ${ev.ref}: ${reason.trim()}`,
            p_is_statutory: true,
            p_lines: revLines
          });
        }
        await supabase.from('journal_vouchers').update({ narration: `VOIDED: ${reason.trim()} | ${ev.details}` }).eq('id', ev.rawId);
      } else if (ev.table === 'invoices') {
        await supabase.rpc('edit_saved_invoice', {
          p_invoice_id: ev.rawId,
          p_new_items: [],
          p_new_discount: 0,
          p_new_paid_amount: 0,
          p_edit_reason: `VOIDED: ${reason.trim()}`,
          p_edited_by_role: session.role
        });
      } else if (ev.table === 'customer_ledger' || ev.table === 'vendor_ledger') {
        await supabase.from(ev.table).update({ notes: `VOIDED: ${reason.trim()}` }).eq('id', ev.rawId);
      }
    }

    await loadDaybookForDate(daybookDate);
    render();
  }

  // --- MAIN RENDER ---
  function render() {
    ws.innerHTML = `
      <div class="surface-card rounded-xl p-5 space-y-4">
        <div class="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-slate-200 dark:border-slate-700">
          <div class="flex flex-wrap gap-1.5">
            ${TABS.map(
              (t) => `
              <button data-tab="${t.id}" type="button" class="acc-tab px-3 py-1.5 rounded-lg text-xs font-semibold border transition ${
                activeTab === t.id
                  ? 'bg-indigo-600 text-white border-indigo-600 shadow-2xs'
                  : 'surface-muted hover:border-indigo-400'
              }">${t.label}</button>`
            ).join('')}
          </div>
          <span class="text-[11px] font-semibold px-2.5 py-1 rounded surface-muted">
            Accounts: ${getAllLedgerAccounts().length} GL • ${customers.length} Customers • ${suppliers.length} Suppliers
          </span>
        </div>

        <div id="acc-tab-body" class="space-y-4 text-xs"></div>
      </div>`;

    ws.querySelectorAll('.acc-tab').forEach((btn) =>
      btn.addEventListener('click', async () => {
        activeTab = btn.dataset.tab;
        if (activeTab === 'LEDGER_STATEMENTS') await loadSelectedLedgerStatement();
        render();
      })
    );

    const body = document.getElementById('acc-tab-body');

    // TAB 1: DAILY DAY BOOK (WITH VIEW / EDIT / DELETE)
    if (activeTab === 'DAYBOOK') {
      const visible = daybookEvents.filter((e) => daybookTypeFilter === 'ALL' || e.type === daybookTypeFilter);
      const totalIn = visible.filter((e) => !e.isVoid).reduce((s, e) => s + e.inflow, 0);
      const totalOut = visible.filter((e) => !e.isVoid).reduce((s, e) => s + e.outflow, 0);

      body.innerHTML = `
        <div class="section-box flex flex-wrap items-center justify-between gap-2">
          <div class="flex flex-wrap items-center gap-2">
            <label class="font-semibold">Date:</label>
            <input id="db-date-inp" type="date" value="${daybookDate}" class="px-2.5 py-1.5 text-xs font-semibold" />
            <select id="db-type-sel" class="px-2.5 py-1.5 text-xs font-semibold">
              <option value="ALL" ${daybookTypeFilter === 'ALL' ? 'selected' : ''}>All Vouchers (${daybookEvents.length})</option>
              <option value="SALES" ${daybookTypeFilter === 'SALES' ? 'selected' : ''}>Sales Memos</option>
              <option value="PURCHASE" ${daybookTypeFilter === 'PURCHASE' ? 'selected' : ''}>Purchases</option>
              <option value="RECEIPT" ${daybookTypeFilter === 'RECEIPT' ? 'selected' : ''}>Customer Receipts</option>
              <option value="PAYOUT" ${daybookTypeFilter === 'PAYOUT' ? 'selected' : ''}>Vendor Payouts</option>
              <option value="CONTRA" ${daybookTypeFilter === 'CONTRA' ? 'selected' : ''}>Contra Transfers</option>
              <option value="JOURNAL" ${daybookTypeFilter === 'JOURNAL' ? 'selected' : ''}>Journal Vouchers</option>
            </select>
          </div>
          <div class="flex gap-2 tabular-nums">
            <span class="px-2.5 py-1 rounded bg-emerald-50 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300 border border-emerald-300 dark:border-emerald-800 font-bold">Cash/Bank In: ₹${totalIn.toFixed(2)}</span>
            <span class="px-2.5 py-1 rounded bg-rose-50 dark:bg-rose-950 text-rose-700 dark:text-rose-300 border border-rose-300 dark:border-rose-800 font-bold">Cash/Bank Out: ₹${totalOut.toFixed(2)}</span>
          </div>
        </div>

        <div class="table-shell overflow-x-auto">
          <table class="text-xs text-left tabular-nums">
            <thead>
              <tr>
                <th>Type</th>
                <th>Ref / Voucher No</th>
                <th>Party / Account</th>
                <th>Particulars / Narration</th>
                <th class="text-right">Amount (₹)</th>
                <th class="text-right">Actions</th>
              </tr>
            </thead>
            <tbody>
              ${
                visible.length === 0
                  ? `<tr><td colspan="6" class="py-8 text-center text-slate-500">No vouchers recorded on ${daybookDate}.</td></tr>`
                  : visible
                      .map(
                        (ev) => `
                        <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/50 ${ev.isVoid ? 'opacity-60' : ''}">
                          <td><span class="px-2 py-0.5 rounded surface-muted text-[10px] font-bold">${ev.type}</span></td>
                          <td class="font-semibold">${ev.ref}</td>
                          <td class="font-medium">${ev.party}</td>
                          <td class="text-slate-600 dark:text-slate-300">${ev.details || '-'}</td>
                          <td class="text-right font-bold">₹${ev.amount.toFixed(2)}</td>
                          <td class="text-right whitespace-nowrap space-x-1">
                            <button data-uid="${ev.uid}" type="button" class="db-view surface-muted px-2 py-1 rounded font-semibold hover:border-indigo-400">View</button>
                            ${
                              canModify && !ev.isVoid
                                ? `<button data-uid="${ev.uid}" type="button" class="db-edit surface-muted px-2 py-1 rounded font-semibold text-amber-700 dark:text-amber-300 hover:border-amber-400">Edit</button>
                                   <button data-uid="${ev.uid}" type="button" class="db-void surface-muted px-2 py-1 rounded font-semibold text-rose-700 dark:text-rose-300 hover:border-rose-400">Delete</button>`
                                : ''
                            }
                          </td>
                        </tr>`
                      )
                      .join('')
              }
            </tbody>
          </table>
        </div>`;

      document.getElementById('db-date-inp')?.addEventListener('change', async (e) => {
        daybookDate = e.target.value;
        await loadDaybookForDate(daybookDate);
        render();
      });
      document.getElementById('db-type-sel')?.addEventListener('change', (e) => {
        daybookTypeFilter = e.target.value;
        render();
      });
      body.querySelectorAll('.db-view').forEach((b) =>
        b.addEventListener('click', () => {
          const ev = visible.find((x) => x.uid === b.dataset.uid);
          if (ev) openVoucherViewModal(ev);
        })
      );
      body.querySelectorAll('.db-edit').forEach((b) =>
        b.addEventListener('click', () => {
          const ev = visible.find((x) => x.uid === b.dataset.uid);
          if (ev) editDaybookEvent(ev);
        })
      );
      body.querySelectorAll('.db-void').forEach((b) =>
        b.addEventListener('click', () => {
          const ev = visible.find((x) => x.uid === b.dataset.uid);
          if (ev) voidDaybookEvent(ev);
        })
      );
    }

    // TAB 2: ACCOUNTS MASTER (GL HEADS, CUSTOMERS & SUPPLIERS — CREATE / VIEW / EDIT / DELETE)
    else if (activeTab === 'ACCOUNTS_MASTER') {
      const q = masterSearch.trim().toLowerCase();

      body.innerHTML = `
        <div class="section-box flex flex-wrap items-center justify-between gap-2">
          <div class="flex flex-wrap gap-1.5">
            <button data-sub="GL_HEADS" type="button" class="am-sub px-3 py-1.5 rounded-lg font-semibold border ${
              masterSubTab === 'GL_HEADS' ? 'bg-indigo-600 text-white border-indigo-600' : 'surface-card'
            }">Chart of Accounts / GL Heads (${getAllLedgerAccounts().length})</button>
            <button data-sub="CUSTOMERS" type="button" class="am-sub px-3 py-1.5 rounded-lg font-semibold border ${
              masterSubTab === 'CUSTOMERS' ? 'bg-indigo-600 text-white border-indigo-600' : 'surface-card'
            }">Customer Accounts (${customers.length})</button>
            <button data-sub="SUPPLIERS" type="button" class="am-sub px-3 py-1.5 rounded-lg font-semibold border ${
              masterSubTab === 'SUPPLIERS' ? 'bg-indigo-600 text-white border-indigo-600' : 'surface-card'
            }">Supplier Accounts (${suppliers.length})</button>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <input id="am-search-inp" value="${masterSearch}" placeholder="Search account name, group, phone..." class="px-3 py-1.5 text-xs w-56" />
            ${
              canModify
                ? `<button id="btn-am-create" type="button" class="bg-indigo-600 hover:bg-indigo-700 text-white font-bold px-3.5 py-1.5 rounded-lg">
                    ${masterSubTab === 'GL_HEADS' ? '+ New Account Head' : masterSubTab === 'CUSTOMERS' ? '+ New Customer' : '+ New Supplier'}
                  </button>`
                : ''
            }
          </div>
        </div>

        <div id="am-list-mount"></div>`;

      body.querySelectorAll('.am-sub').forEach((b) =>
        b.addEventListener('click', () => {
          masterSubTab = b.dataset.sub;
          masterSearch = '';
          render();
        })
      );
      document.getElementById('am-search-inp')?.addEventListener('input', (e) => {
        masterSearch = e.target.value;
        render();
        const inp = document.getElementById('am-search-inp');
        inp?.focus();
        inp?.setSelectionRange(inp.value.length, inp.value.length);
      });
      document.getElementById('btn-am-create')?.addEventListener('click', () => {
        if (masterSubTab === 'GL_HEADS') openGlAccountModal(null, -1);
        else if (masterSubTab === 'CUSTOMERS') openCustomerMasterModal(null);
        else openSupplierMasterModal(null);
      });

      const mount = document.getElementById('am-list-mount');

      if (masterSubTab === 'GL_HEADS') {
        const all = getAllLedgerAccounts().filter((a) => !q || `${a.name} ${a.group} ${a.description || ''}`.toLowerCase().includes(q));
        mount.innerHTML = `
          <div class="table-shell overflow-x-auto">
            <table class="text-xs text-left">
              <thead>
                <tr>
                  <th>Account Head Name</th>
                  <th>Account Group</th>
                  <th>Origin</th>
                  <th>Notes</th>
                  <th class="text-right">Actions</th>
                </tr>
              </thead>
              <tbody>
                ${all
                  .map((a) => {
                    const customIdx = customAccounts.findIndex((c) => c.name.toLowerCase() === a.name.toLowerCase());
                    return `
                    <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/50">
                      <td class="font-bold">${a.name}</td>
                      <td><span class="px-2 py-0.5 rounded surface-muted text-[10px] font-bold">${a.group}</span></td>
                      <td>${a.system ? '<span class="text-slate-500">System Default</span>' : '<span class="text-indigo-600 dark:text-indigo-400 font-semibold">Custom Account</span>'}</td>
                      <td class="text-slate-500">${a.description || '—'}</td>
                      <td class="text-right whitespace-nowrap space-x-1">
                        <button data-name="${a.name}" type="button" class="gl-view surface-muted px-2 py-1 rounded font-semibold hover:border-indigo-400">View</button>
                        ${
                          !a.system && canModify
                            ? `<button data-cidx="${customIdx}" type="button" class="gl-edit surface-muted px-2 py-1 rounded font-semibold text-amber-700 dark:text-amber-300">Edit</button>
                               <button data-cidx="${customIdx}" type="button" class="gl-del surface-muted px-2 py-1 rounded font-semibold text-rose-700 dark:text-rose-300">Delete</button>`
                            : ''
                        }
                      </td>
                    </tr>`;
                  })
                  .join('')}
              </tbody>
            </table>
          </div>`;

        mount.querySelectorAll('.gl-view').forEach((b) =>
          b.addEventListener('click', async () => {
            activeTab = 'LEDGER_STATEMENTS';
            ledgerCategory = 'GL';
            selectedLedgerEntity = b.dataset.name;
            await loadSelectedLedgerStatement();
            render();
          })
        );
        mount.querySelectorAll('.gl-edit').forEach((b) =>
          b.addEventListener('click', () => {
            const idx = Number(b.dataset.cidx);
            if (idx >= 0) openGlAccountModal(customAccounts[idx], idx);
          })
        );
        mount.querySelectorAll('.gl-del').forEach((b) =>
          b.addEventListener('click', async () => {
            const idx = Number(b.dataset.cidx);
            if (idx < 0) return;
            if (!confirm(`Delete custom account head "${customAccounts[idx].name}"?`)) return;
            customAccounts.splice(idx, 1);
            await saveAppSettings({ custom_accounts: customAccounts });
            render();
          })
        );
      } else if (masterSubTab === 'CUSTOMERS') {
        const list = customers.filter((c) => !q || `${c.shop_name} ${c.phone} ${c.gstin || ''} ${c.address || ''}`.toLowerCase().includes(q));
        mount.innerHTML = `
          <div class="table-shell overflow-x-auto">
            <table class="text-xs text-left tabular-nums">
              <thead>
                <tr>
                  <th>Shop / Customer Name</th>
                  <th>Phone</th>
                  <th>Price Tier</th>
                  <th>GSTIN</th>
                  <th class="text-right">Khata Balance</th>
                  <th class="text-right">Actions</th>
                </tr>
              </thead>
              <tbody>
                ${list
                  .slice(0, 150)
                  .map((c) => {
                    const bal = Number(c.current_balance || 0);
                    return `
                    <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/50">
                      <td class="font-bold">${c.shop_name}</td>
                      <td>${c.phone}</td>
                      <td><span class="px-2 py-0.5 rounded surface-muted text-[10px] font-semibold">${priceLabels[c.customer_type] || c.customer_type}</span></td>
                      <td>${c.gstin || '—'}</td>
                      <td class="text-right font-bold ${bal > 0 ? 'text-rose-600' : bal < 0 ? 'text-emerald-600' : ''}">₹${bal.toFixed(2)}</td>
                      <td class="text-right whitespace-nowrap space-x-1">
                        <button data-id="${c.id}" type="button" class="cm-view surface-muted px-2 py-1 rounded font-semibold hover:border-indigo-400">View</button>
                        ${
                          canModify
                            ? `<button data-id="${c.id}" type="button" class="cm-edit surface-muted px-2 py-1 rounded font-semibold text-amber-700 dark:text-amber-300">Edit</button>
                               <button data-id="${c.id}" type="button" class="cm-del surface-muted px-2 py-1 rounded font-semibold text-rose-700 dark:text-rose-300">Delete</button>`
                            : ''
                        }
                      </td>
                    </tr>`;
                  })
                  .join('')}
              </tbody>
            </table>
          </div>`;

        mount.querySelectorAll('.cm-view').forEach((b) =>
          b.addEventListener('click', async () => {
            activeTab = 'LEDGER_STATEMENTS';
            ledgerCategory = 'CUSTOMER';
            selectedLedgerEntity = b.dataset.id;
            await loadSelectedLedgerStatement();
            render();
          })
        );
        mount.querySelectorAll('.cm-edit').forEach((b) =>
          b.addEventListener('click', () => {
            const c = customers.find((x) => String(x.id) === String(b.dataset.id));
            if (c) openCustomerMasterModal(c);
          })
        );
        mount.querySelectorAll('.cm-del').forEach((b) =>
          b.addEventListener('click', async () => {
            const c = customers.find((x) => String(x.id) === String(b.dataset.id));
            if (!c || !confirm(`Delete customer "${c.shop_name}"?`)) return;
            if (supabase && isConfigured()) {
              const { error } = await supabase.from('customers').delete().eq('id', c.id);
              if (error) return alert(`Cannot delete customer with existing invoices/ledger entries (${error.message}).`);
            }
            await loadCoreData();
            render();
          })
        );
      } else {
        const list = suppliers.filter((s) => !q || `${getSupplierDisplayName(s)} ${s.phone || ''} ${s.market_location || ''}`.toLowerCase().includes(q));
        mount.innerHTML = `
          <div class="table-shell overflow-x-auto">
            <table class="text-xs text-left tabular-nums">
              <thead>
                <tr>
                  <th>Supplier Name</th>
                  <th>Phone</th>
                  <th>Market Location</th>
                  <th>Cycle</th>
                  <th class="text-right">Payable Balance</th>
                  <th class="text-right">Actions</th>
                </tr>
              </thead>
              <tbody>
                ${list
                  .slice(0, 150)
                  .map((s) => {
                    const pay = Number(s.current_payable || 0);
                    return `
                    <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/50">
                      <td class="font-bold">${getSupplierDisplayName(s)}</td>
                      <td>${s.phone || '—'}</td>
                      <td>${s.market_location || '—'}</td>
                      <td><span class="px-2 py-0.5 rounded surface-muted text-[10px] font-semibold">${s.settlement_cycle || 'WEEKLY'}</span></td>
                      <td class="text-right font-bold ${pay > 0 ? 'text-amber-600' : ''}">₹${pay.toFixed(2)}</td>
                      <td class="text-right whitespace-nowrap space-x-1">
                        <button data-id="${s.id}" type="button" class="sm-view surface-muted px-2 py-1 rounded font-semibold hover:border-indigo-400">View</button>
                        ${
                          canModify
                            ? `<button data-id="${s.id}" type="button" class="sm-edit surface-muted px-2 py-1 rounded font-semibold text-amber-700 dark:text-amber-300">Edit</button>
                               <button data-id="${s.id}" type="button" class="sm-del surface-muted px-2 py-1 rounded font-semibold text-rose-700 dark:text-rose-300">Delete</button>`
                            : ''
                        }
                      </td>
                    </tr>`;
                  })
                  .join('')}
              </tbody>
            </table>
          </div>`;

        mount.querySelectorAll('.sm-view').forEach((b) =>
          b.addEventListener('click', async () => {
            activeTab = 'LEDGER_STATEMENTS';
            ledgerCategory = 'SUPPLIER';
            selectedLedgerEntity = b.dataset.id;
            await loadSelectedLedgerStatement();
            render();
          })
        );
        mount.querySelectorAll('.sm-edit').forEach((b) =>
          b.addEventListener('click', () => {
            const s = suppliers.find((x) => String(x.id) === String(b.dataset.id));
            if (s) openSupplierMasterModal(s);
          })
        );
        mount.querySelectorAll('.sm-del').forEach((b) =>
          b.addEventListener('click', async () => {
            const s = suppliers.find((x) => String(x.id) === String(b.dataset.id));
            if (!s || !confirm(`Delete supplier "${getSupplierDisplayName(s)}"?`)) return;
            if (supabase && isConfigured()) {
              const { error } = await supabase.from('suppliers').delete().eq('id', s.id);
              if (error) return alert(`Cannot delete supplier with existing purchase history (${error.message}).`);
            }
            await loadCoreData();
            render();
          })
        );
      }
    }

    // TAB 3: RECEIPTS, BANK SUSPENSE & VENDOR PAYOUTS
    else if (activeTab === 'RECEIPTS_PAYOUTS') {
      body.innerHTML = `
        <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <!-- CUSTOMER RECEIPT BOX -->
          <div class="section-box space-y-3">
            <h3 class="font-bold text-sm text-indigo-600 dark:text-indigo-400">Customer Khata Receipt</h3>
            <div>
              <label class="font-semibold">Customer *</label>
              <select id="rcp-cust-sel" class="w-full mt-1 p-2 font-semibold">
                ${customers
                  .map(
                    (c) =>
                      `<option value="${c.id}">${c.shop_name} (${c.phone}) — Bal: ₹${Number(c.current_balance || 0).toFixed(2)}</option>`
                  )
                  .join('')}
              </select>
            </div>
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

          <!-- VENDOR PAYOUT BOX -->
          <div class="section-box space-y-3">
            <h3 class="font-bold text-sm text-indigo-600 dark:text-indigo-400">Weekly Supplier Payout</h3>
            <div>
              <label class="font-semibold">Supplier *</label>
              <select id="pay-sup-sel" class="w-full mt-1 p-2 font-semibold">
                ${suppliers
                  .map(
                    (s) =>
                      `<option value="${s.id}">${getSupplierDisplayName(s)} (${s.market_location || 'Local'}) — Due: ₹${Number(s.current_payable || 0).toFixed(2)}</option>`
                  )
                  .join('')}
              </select>
            </div>
            <div class="grid grid-cols-3 gap-2">
              <div><label class="font-semibold">Amount Paid (₹)</label><input id="pay-amt" type="number" step="0.01" placeholder="0" class="w-full mt-1 p-2" /></div>
              <div><label class="font-semibold">Disc Received (₹)</label><input id="pay-disc" type="number" step="0.01" placeholder="0" class="w-full mt-1 p-2" /></div>
              <div>
                <label class="font-semibold">Mode</label>
                <select id="pay-mode" class="w-full mt-1 p-2">
                  <option value="UPI">UPI</option>
                  <option value="NEFT">NEFT / RTGS</option>
                  <option value="CASH">Cash Drawer</option>
                </select>
              </div>
            </div>
            <input id="pay-note" placeholder="Payment remark / UTR..." class="w-full p-2" />
            <button id="btn-post-payout" type="button" class="w-full bg-indigo-600 hover:bg-indigo-700 text-white font-bold py-2 rounded-lg">Post Vendor Payment</button>
          </div>
        </div>

        <!-- UNALLOCATED BANK SUSPENSE QUEUE (WITH VIEW / CLAIM / DELETE) -->
        <div class="section-box space-y-2.5">
          <div class="flex flex-wrap justify-between items-center gap-2">
            <div>
              <h3 class="font-bold text-sm text-slate-700 dark:text-slate-200">Unallocated Bank Suspense Queue (${suspenseRows.length})</h3>
              <p class="text-[11px] text-slate-500">Log incoming NEFT/IMPS credits whose sender is unknown and claim them to a customer later.</p>
            </div>
            <button id="btn-add-suspense" type="button" class="bg-indigo-600 hover:bg-indigo-700 text-white font-semibold px-3 py-1.5 rounded-lg">+ Log Unclaimed Transfer</button>
          </div>
          <div class="table-shell overflow-x-auto">
            <table class="text-xs text-left tabular-nums">
              <thead><tr><th>Date</th><th>Sender Info</th><th>UTR Ref</th><th class="text-right">Amount</th><th>Status</th><th class="text-right">Actions</th></tr></thead>
              <tbody>
                ${
                  suspenseRows.length === 0
                    ? `<tr><td colspan="6" class="py-6 text-center text-slate-500">No unallocated bank suspense entries.</td></tr>`
                    : suspenseRows
                        .map(
                          (sr) => `
                          <tr>
                            <td>${String(sr.received_date || sr.created_at || '').slice(0, 10)}</td>
                            <td class="font-semibold">${sr.sender_info || 'Unknown Sender'}</td>
                            <td>${sr.utr_ref || '—'}</td>
                            <td class="text-right font-bold">₹${Number(sr.amount || 0).toFixed(2)}</td>
                            <td><span class="px-2 py-0.5 rounded surface-muted text-[10px] font-bold">${sr.status || 'UNCLAIMED'}</span></td>
                            <td class="text-right space-x-1">
                              <button data-id="${sr.id}" type="button" class="sp-view surface-muted px-2 py-1 rounded font-semibold">View</button>
                              ${
                                sr.status !== 'CLAIMED'
                                  ? `<button data-id="${sr.id}" type="button" class="sp-claim bg-indigo-600 text-white px-2 py-1 rounded font-semibold">Claim</button>
                                     <button data-id="${sr.id}" type="button" class="sp-del surface-muted px-2 py-1 rounded font-semibold text-rose-700">Delete</button>`
                                  : ''
                              }
                            </td>
                          </tr>`
                        )
                        .join('')
                }
              </tbody>
            </table>
          </div>
        </div>`;

      document.getElementById('btn-post-receipt')?.addEventListener('click', async () => {
        const custId = Number(document.getElementById('rcp-cust-sel').value);
        const cash = Number(document.getElementById('rcp-cash').value || 0);
        const bank = Number(document.getElementById('rcp-bank').value || 0);
        const disc = Number(document.getElementById('rcp-disc').value || 0);
        const note = document.getElementById('rcp-note').value.trim();
        const total = cash + bank + disc;
        if (total <= 0) return alert('Enter a positive receipt or discount amount.');

        if (supabase && isConfigured()) {
          const cust = customers.find((c) => Number(c.id) === custId);
          const nextBal = Number(cust?.current_balance || 0) - total;
          await supabase.from('customers').update({ current_balance: nextBal }).eq('id', custId);
          await supabase.from('customer_ledger').insert({
            customer_id: custId,
            txn_type: 'RECEIPT',
            reference_no: `RCP-${Date.now().toString().slice(-6)}`,
            debit_amount: 0,
            credit_amount: total,
            running_balance: nextBal,
            payment_mode: bank > 0 ? 'UPI/NEFT' : 'CASH',
            notes: note || 'Khata Receipt'
          });
        }
        alert('Customer receipt posted!');
        await Promise.all([loadCoreData(), loadDaybookForDate(daybookDate)]);
        render();
      });

      document.getElementById('btn-post-payout')?.addEventListener('click', async () => {
        const supId = Number(document.getElementById('pay-sup-sel').value);
        const amt = Number(document.getElementById('pay-amt').value || 0);
        const disc = Number(document.getElementById('pay-disc').value || 0);
        const mode = document.getElementById('pay-mode').value;
        const note = document.getElementById('pay-note').value.trim();
        if (amt + disc <= 0) return alert('Enter a positive payout or discount amount.');

        if (supabase && isConfigured()) {
          const { error } = await supabase.rpc('process_vendor_payment', {
            p_supplier_id: supId,
            p_amount_paid: amt,
            p_discount_received: disc,
            p_payment_mode: mode,
            p_notes: note
          });
          if (error) return alert(error.message);
        }
        alert('Vendor payout recorded!');
        await Promise.all([loadCoreData(), loadDaybookForDate(daybookDate)]);
        render();
      });

      document.getElementById('btn-add-suspense')?.addEventListener('click', async () => {
        const amount = parseFloat(prompt('Unallocated Bank Credit Amount (₹):') || '0');
        if (amount <= 0) return;
        const sender = prompt('Sender Name / Bank Narration:') || 'Unknown NEFT Sender';
        const utr = prompt('UTR / Reference (Optional):') || null;
        if (supabase && isConfigured()) {
          await supabase.from('bank_suspense').insert({
            amount,
            sender_info: sender.trim(),
            utr_ref: utr,
            status: 'UNCLAIMED'
          });
        }
        await loadCoreData();
        render();
      });

      body.querySelectorAll('.sp-view').forEach((b) =>
        b.addEventListener('click', () => {
          const sr = suspenseRows.find((x) => String(x.id) === String(b.dataset.id));
          if (sr) alert(`Bank Suspense #${sr.id}\nSender: ${sr.sender_info}\nUTR: ${sr.utr_ref || 'None'}\nAmount: ₹${sr.amount}\nStatus: ${sr.status}`);
        })
      );
      body.querySelectorAll('.sp-claim').forEach((b) =>
        b.addEventListener('click', async () => {
          const sr = suspenseRows.find((x) => String(x.id) === String(b.dataset.id));
          if (!sr) return;
          const custId = Number(document.getElementById('rcp-cust-sel').value);
          const cust = customers.find((c) => Number(c.id) === custId);
          if (!cust || !confirm(`Claim ₹${sr.amount} from ${sr.sender_info} and credit "${cust.shop_name}"?`)) return;
          if (supabase && isConfigured()) {
            const nextBal = Number(cust.current_balance || 0) - Number(sr.amount || 0);
            await supabase.from('customers').update({ current_balance: nextBal }).eq('id', custId);
            await supabase.from('customer_ledger').insert({
              customer_id: custId,
              txn_type: 'RECEIPT',
              reference_no: sr.utr_ref || `SUSP-${sr.id}`,
              debit_amount: 0,
              credit_amount: Number(sr.amount || 0),
              running_balance: nextBal,
              payment_mode: 'NEFT',
              notes: `Claimed Bank Suspense: ${sr.sender_info}`
            });
            await supabase.from('bank_suspense').update({ status: 'CLAIMED', claimed_customer_id: custId }).eq('id', sr.id);
          }
          await loadCoreData();
          render();
        })
      );
      body.querySelectorAll('.sp-del').forEach((b) =>
        b.addEventListener('click', async () => {
          if (!confirm('Delete this unclaimed suspense entry?')) return;
          if (supabase && isConfigured()) {
            await supabase.from('bank_suspense').delete().eq('id', b.dataset.id);
          }
          await loadCoreData();
          render();
        })
      );
    }

    // TAB 4: CONTRA & DOUBLE-ENTRY JOURNAL VOUCHERS (POPULATED WITH CUSTOM ACCOUNTS)
    else if (activeTab === 'CONTRA_JOURNAL') {
      const allAccounts = getAllLedgerAccounts();
      const assetAccounts = allAccounts.filter((a) => a.group === 'ASSET');
      const sumDr = jvLines.reduce((s, l) => s + Number(l.dr || 0), 0);
      const sumCr = jvLines.reduce((s, l) => s + Number(l.cr || 0), 0);
      const isBalanced = sumDr > 0 && Math.abs(sumDr - sumCr) < 0.01;

      body.innerHTML = `
        <!-- INTER-ACCOUNT CONTRA TRANSFER -->
        <div class="section-box space-y-3">
          <div class="flex flex-wrap justify-between items-center gap-2">
            <div>
              <h3 class="font-bold text-sm text-indigo-600 dark:text-indigo-400">Inter-Account Contra Transfer</h3>
              <p class="text-[11px] text-slate-500">Cash Deposit to Bank, ATM Withdrawal, or QR Settlement between Asset accounts.</p>
            </div>
            <button id="btn-cj-add-acct" type="button" class="surface-card px-2.5 py-1 rounded-lg font-semibold text-indigo-600 dark:text-indigo-400 hover:border-indigo-400">+ New Bank / Cash Account</button>
          </div>
          <div class="grid grid-cols-1 sm:grid-cols-5 gap-2.5 items-end">
            <div>
              <label class="font-semibold">From Account (Cr)</label>
              <select id="ct-from" class="w-full mt-1 p-2">
                ${assetAccounts.map((a) => `<option value="${a.name}">${a.name}</option>`).join('')}
              </select>
            </div>
            <div>
              <label class="font-semibold">To Account (Dr)</label>
              <select id="ct-to" class="w-full mt-1 p-2">
                ${assetAccounts.map((a, idx) => `<option value="${a.name}" ${idx === 1 ? 'selected' : ''}>${a.name}</option>`).join('')}
              </select>
            </div>
            <div>
              <label class="font-semibold">Amount (₹)</label>
              <input id="ct-amt" type="number" step="0.01" placeholder="0.00" class="w-full mt-1 p-2 font-bold" />
            </div>
            <div>
              <label class="font-semibold">Narration</label>
              <input id="ct-narr" placeholder="e.g. Cash deposited to HDFC" class="w-full mt-1 p-2" />
            </div>
            <button id="btn-post-contra" type="button" class="bg-indigo-600 hover:bg-indigo-700 text-white font-bold py-2 px-3 rounded-lg">Post Contra</button>
          </div>
        </div>

        <!-- DOUBLE-ENTRY JOURNAL VOUCHER -->
        <div class="section-box space-y-3">
          <div class="flex flex-wrap justify-between items-center gap-2">
            <div>
              <h3 class="font-bold text-sm text-indigo-600 dark:text-indigo-400">Double-Entry Journal Voucher (Expenses, Capital, Depreciation, Adjustments)</h3>
              <p class="text-[11px] text-slate-500">Strict parity required: Total Debit must equal Total Credit.</p>
            </div>
            <div class="flex items-center gap-3">
              <label class="flex items-center gap-1.5 font-semibold cursor-pointer">
                <input id="jv-stat-chk" type="checkbox" ${jvStatutory ? 'checked' : ''} />
                <span>Include in Statutory GST/IT Books</span>
              </label>
              <input id="jv-date-inp" type="date" value="${jvDate}" class="px-2.5 py-1.5 text-xs" />
            </div>
          </div>

          <div class="table-shell overflow-x-auto">
            <table class="text-xs text-left tabular-nums">
              <thead><tr><th>Account Head</th><th>Group</th><th class="text-right w-32">Debit (₹)</th><th class="text-right w-32">Credit (₹)</th><th class="text-right">Action</th></tr></thead>
              <tbody>
                ${jvLines
                  .map(
                    (l, idx) => `
                    <tr>
                      <td>
                        <select data-idx="${idx}" class="jv-acct w-full p-1.5 font-semibold">
                          ${allAccounts
                            .map((a) => `<option value="${a.name}" data-grp="${a.group}" ${a.name === l.account ? 'selected' : ''}>${a.name} (${a.group})</option>`)
                            .join('')}
                        </select>
                      </td>
                      <td><span class="px-2 py-0.5 rounded surface-muted text-[10px] font-bold">${l.group_name}</span></td>
                      <td class="text-right"><input data-idx="${idx}" type="number" step="0.01" value="${l.dr || ''}" placeholder="0.00" class="jv-dr w-28 text-right p-1.5" /></td>
                      <td class="text-right"><input data-idx="${idx}" type="number" step="0.01" value="${l.cr || ''}" placeholder="0.00" class="jv-cr w-28 text-right p-1.5" /></td>
                      <td class="text-right">
                        ${jvLines.length > 2 ? `<button data-idx="${idx}" type="button" class="jv-del surface-muted px-2 py-1 rounded text-rose-700 font-semibold">Delete</button>` : ''}
                      </td>
                    </tr>`
                  )
                  .join('')}
              </tbody>
            </table>
          </div>

          <div class="flex flex-wrap items-center justify-between gap-2">
            <button id="btn-jv-add-line" type="button" class="surface-card px-3 py-1.5 rounded-lg font-semibold hover:border-indigo-400">+ Add Line</button>
            <div class="flex items-center gap-4 tabular-nums font-bold">
              <span>Total Dr: ₹${sumDr.toFixed(2)}</span>
              <span>Total Cr: ₹${sumCr.toFixed(2)}</span>
              <span class="${isBalanced ? 'text-emerald-600' : 'text-rose-600'}">${isBalanced ? 'BALANCED ✓' : `DIFF: ₹${Math.abs(sumDr - sumCr).toFixed(2)}`}</span>
            </div>
          </div>

          <div class="flex flex-wrap gap-2">
            <input id="jv-narr-inp" value="${jvNarration}" placeholder="Mandatory Voucher Narration (e.g. Monthly shop rent paid via UPI)..." class="flex-1 min-w-[240px] p-2" />
            <button id="btn-post-jv" type="button" ${!isBalanced ? 'disabled' : ''} class="bg-indigo-600 hover:bg-indigo-700 disabled:opacity-40 text-white font-bold px-5 py-2 rounded-lg">
              Post Journal Voucher
            </button>
          </div>
        </div>`;

      document.getElementById('btn-cj-add-acct')?.addEventListener('click', () => openGlAccountModal(null, -1));

      document.getElementById('btn-post-contra')?.addEventListener('click', async () => {
        const fromAcc = document.getElementById('ct-from').value;
        const toAcc = document.getElementById('ct-to').value;
        const amt = Number(document.getElementById('ct-amt').value || 0);
        const narr = document.getElementById('ct-narr').value.trim();
        if (amt <= 0) return alert('Enter a positive transfer amount.');
        if (fromAcc === toAcc) return alert('Source and destination accounts must be different.');

        if (supabase && isConfigured()) {
          const { error } = await supabase.rpc('process_contra_transfer', {
            p_from_account: fromAcc,
            p_to_account: toAcc,
            p_amount: amt,
            p_voucher_date: new Date().toISOString().slice(0, 10),
            p_narration: narr || 'Inter-account transfer',
            p_is_statutory: true
          });
          if (error) return alert(error.message);
        }
        alert(`Contra Transfer posted: ₹${amt.toFixed(2)} (${fromAcc} → ${toAcc})`);
        await Promise.all([loadCoreData(), loadDaybookForDate(daybookDate)]);
        render();
      });

      document.getElementById('jv-stat-chk')?.addEventListener('change', (e) => {
        jvStatutory = e.target.checked;
      });
      document.getElementById('jv-date-inp')?.addEventListener('change', (e) => {
        jvDate = e.target.value;
      });
      document.getElementById('jv-narr-inp')?.addEventListener('input', (e) => {
        jvNarration = e.target.value;
      });
      body.querySelectorAll('.jv-acct').forEach((sel) =>
        sel.addEventListener('change', () => {
          const idx = Number(sel.dataset.idx);
          const opt = sel.options[sel.selectedIndex];
          jvLines[idx].account = sel.value;
          jvLines[idx].group_name = opt?.dataset?.grp || 'EXPENSE';
          render();
        })
      );
      body.querySelectorAll('.jv-dr').forEach((inp) =>
        inp.addEventListener('change', () => {
          const idx = Number(inp.dataset.idx);
          jvLines[idx].dr = Math.max(0, parseFloat(inp.value) || 0);
          if (jvLines[idx].dr > 0) jvLines[idx].cr = 0;
          render();
        })
      );
      body.querySelectorAll('.jv-cr').forEach((inp) =>
        inp.addEventListener('change', () => {
          const idx = Number(inp.dataset.idx);
          jvLines[idx].cr = Math.max(0, parseFloat(inp.value) || 0);
          if (jvLines[idx].cr > 0) jvLines[idx].dr = 0;
          render();
        })
      );
      body.querySelectorAll('.jv-del').forEach((btn) =>
        btn.addEventListener('click', () => {
          jvLines.splice(Number(btn.dataset.idx), 1);
          render();
        })
      );
      document.getElementById('btn-jv-add-line')?.addEventListener('click', () => {
        const first = allAccounts[0] || { name: 'Cash Drawer', group: 'ASSET' };
        jvLines.push({ account: first.name, group_name: first.group, dr: 0, cr: 0 });
        render();
      });
      document.getElementById('btn-post-jv')?.addEventListener('click', async () => {
        if (!jvNarration.trim()) return alert('Please enter a narration for the journal voucher.');
        if (supabase && isConfigured()) {
          const { error } = await supabase.rpc('process_journal_voucher', {
            p_voucher_date: jvDate,
            p_narration: jvNarration.trim(),
            p_is_statutory: jvStatutory,
            p_lines: jvLines.filter((l) => l.dr > 0 || l.cr > 0)
          });
          if (error) return alert(error.message);
        }
        alert('Balanced Journal Voucher posted!');
        jvNarration = '';
        jvLines = [
          { account: 'Cash Drawer', group_name: 'ASSET', dr: 0, cr: 0 },
          { account: 'Owner Capital', group_name: 'EQUITY', dr: 0, cr: 0 }
        ];
        await Promise.all([loadCoreData(), loadDaybookForDate(daybookDate)]);
        render();
      });
    }

    // TAB 5: LEDGERS, TRIAL BALANCE & P&L
    else if (activeTab === 'LEDGER_STATEMENTS') {
      const allAccounts = getAllLedgerAccounts();
      const allJl = journalVouchers.flatMap((v) => v.journal_lines || []);
      const fin = computeFinancialStatements({
        journalLines: allJl,
        receivablesTotal: customers.reduce((s, c) => s + Math.max(0, Number(c.current_balance || 0)), 0),
        payablesTotal: suppliers.reduce((s, sp) => s + Math.max(0, Number(sp.current_payable || 0)), 0)
      });

      body.innerHTML = `
        <!-- LEDGER STATEMENT EXPLORER -->
        <div class="section-box space-y-3">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex flex-wrap items-center gap-2">
              <span class="font-bold text-indigo-600 dark:text-indigo-400">Account Ledger Explorer:</span>
              <select id="led-cat-sel" class="px-2.5 py-1.5 text-xs font-semibold">
                <option value="GL" ${ledgerCategory === 'GL' ? 'selected' : ''}>General Ledger Head</option>
                <option value="CUSTOMER" ${ledgerCategory === 'CUSTOMER' ? 'selected' : ''}>Customer Khata</option>
                <option value="SUPPLIER" ${ledgerCategory === 'SUPPLIER' ? 'selected' : ''}>Supplier Payable</option>
              </select>
              <select id="led-ent-sel" class="px-2.5 py-1.5 text-xs font-semibold min-w-[240px]">
                ${
                  ledgerCategory === 'GL'
                    ? allAccounts.map((a) => `<option value="${a.name}" ${String(selectedLedgerEntity) === a.name ? 'selected' : ''}>${a.name} (${a.group})</option>`).join('')
                    : ledgerCategory === 'CUSTOMER'
                    ? customers.map((c) => `<option value="${c.id}" ${String(selectedLedgerEntity) === String(c.id) ? 'selected' : ''}>${c.shop_name} (${c.phone})</option>`).join('')
                    : suppliers.map((s) => `<option value="${s.id}" ${String(selectedLedgerEntity) === String(s.id) ? 'selected' : ''}>${getSupplierDisplayName(s)}</option>`).join('')
                }
              </select>
            </div>
            <button id="btn-led-refresh" type="button" class="bg-indigo-600 hover:bg-indigo-700 text-white font-semibold px-3 py-1.5 rounded-lg">Load Statement</button>
          </div>

          <div class="table-shell overflow-x-auto max-h-[38vh] overflow-y-auto">
            <table class="text-xs text-left tabular-nums">
              <thead><tr><th>Date</th><th>Ref No</th><th>Particulars</th><th class="text-right">Debit (₹)</th><th class="text-right">Credit (₹)</th><th class="text-right">Running Bal</th><th class="text-right">Actions</th></tr></thead>
              <tbody>
                ${
                  ledgerRows.length === 0
                    ? `<tr><td colspan="7" class="py-6 text-center text-slate-500">Select an account above and click Load Statement.</td></tr>`
                    : ledgerRows
                        .map(
                          (r) => `
                          <tr>
                            <td>${r.date}</td>
                            <td class="font-semibold">${r.ref}</td>
                            <td>${r.particulars}</td>
                            <td class="text-right">${r.dr > 0 ? '₹' + r.dr.toFixed(2) : '—'}</td>
                            <td class="text-right">${r.cr > 0 ? '₹' + r.cr.toFixed(2) : '—'}</td>
                            <td class="text-right font-bold">₹${r.balance.toFixed(2)}</td>
                            <td class="text-right whitespace-nowrap space-x-1">
                              <button data-id="${r.id}" type="button" class="lr-view surface-muted px-2 py-1 rounded font-semibold">View</button>
                            </td>
                          </tr>`
                        )
                        .join('')
                }
              </tbody>
            </table>
          </div>
        </div>

        <!-- TRIAL BALANCE & P&L SNAPSHOT -->
        <div class="section-box space-y-3">
          <div class="flex flex-wrap justify-between items-center gap-2">
            <h3 class="font-bold text-sm text-indigo-600 dark:text-indigo-400">Live Trial Balance & Profit / Loss Summary</h3>
            <div class="flex gap-3 tabular-nums font-bold">
              <span>Trial Dr: ₹${fin.sumDr.toFixed(2)}</span>
              <span>Trial Cr: ₹${fin.sumCr.toFixed(2)}</span>
              <span class="${fin.netProfit >= 0 ? 'text-emerald-600' : 'text-rose-600'}">Net P&L: ₹${fin.netProfit.toFixed(2)}</span>
            </div>
          </div>
          <div class="table-shell overflow-x-auto">
            <table class="text-xs text-left tabular-nums">
              <thead><tr><th>Account Head</th><th>Group</th><th class="text-right">Total Debit (₹)</th><th class="text-right">Total Credit (₹)</th></tr></thead>
              <tbody>
                ${
                  fin.trialRows.length === 0
                    ? `<tr><td colspan="4" class="py-5 text-center text-slate-500">No ledger balances recorded yet.</td></tr>`
                    : fin.trialRows
                        .map(
                          (tr) => `
                          <tr>
                            <td class="font-semibold">${tr.account_head}</td>
                            <td>${tr.account_group}</td>
                            <td class="text-right">${tr.debit > 0 ? '₹' + tr.debit.toFixed(2) : '—'}</td>
                            <td class="text-right">${tr.credit > 0 ? '₹' + tr.credit.toFixed(2) : '—'}</td>
                          </tr>`
                        )
                        .join('')
                }
              </tbody>
            </table>
          </div>
        </div>`;

      document.getElementById('led-cat-sel')?.addEventListener('change', async (e) => {
        ledgerCategory = e.target.value;
        if (ledgerCategory === 'GL') selectedLedgerEntity = allAccounts[0]?.name || 'Cash Drawer';
        else if (ledgerCategory === 'CUSTOMER') selectedLedgerEntity = String(customers[0]?.id || '');
        else selectedLedgerEntity = String(suppliers[0]?.id || '');
        await loadSelectedLedgerStatement();
        render();
      });
      document.getElementById('led-ent-sel')?.addEventListener('change', async (e) => {
        selectedLedgerEntity = e.target.value;
        await loadSelectedLedgerStatement();
        render();
      });
      document.getElementById('btn-led-refresh')?.addEventListener('click', async () => {
        await loadSelectedLedgerStatement();
        render();
      });
      body.querySelectorAll('.lr-view').forEach((b) =>
        b.addEventListener('click', () => {
          const r = ledgerRows.find((x) => String(x.id) === String(b.dataset.id));
          if (r) alert(`Ref: ${r.ref}\nDate: ${r.date}\nParticulars: ${r.particulars}\nDebit: ₹${r.dr.toFixed(2)}\nCredit: ₹${r.cr.toFixed(2)}\nBalance: ₹${r.balance.toFixed(2)}`);
        })
      );
    }

    // TAB 6: EXCEL IMPORT / EXPORT & REORDER ENGINE EXPORTS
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
              <button id="btn-export-reorder" type="button" class="w-full bg-indigo-600 hover:bg-indigo-700 text-white font-bold py-2 rounded-lg">
                Download VTEL_STOCK_EXPORT.xlsx & VTEL_SALES_30D_EXPORT.xlsx
              </button>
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
                    ${dryRunResult.errors.length ? `<div class="text-rose-600 max-h-24 overflow-y-auto">${dryRunResult.errors.slice(0, 10).join('<br/>')}</div>` : ''}
                    ${
                      dryRunResult.validRows.length > 0
                        ? `<button id="btn-commit-import" type="button" class="w-full bg-emerald-600 hover:bg-emerald-700 text-white font-bold py-2 rounded-lg">
                            Commit Import (${dryRunResult.validRows.length} Rows)
                          </button>`
                        : ''
                    }
                  </div>`
                : ''
            }
          </div>
        </div>`;

      body.querySelectorAll('.tpl-dl').forEach((b) =>
        b.addEventListener('click', () => {
          try {
            downloadTemplate(b.dataset.tpl);
          } catch (err) {
            alert(err.message);
          }
        })
      );

      document.getElementById('btn-export-reorder')?.addEventListener('click', async () => {
        try {
          const res = await exportReorderEngineFiles();
          alert(`Exported ${res.stockCount} stock items & ${res.salesSkuCount} 30-day sales SKUs!`);
        } catch (err) {
          alert(err.message);
        }
      });

      document.getElementById('imp-type-sel')?.addEventListener('change', (e) => {
        importEntityType = e.target.value;
        dryRunResult = null;
        render();
      });

      document.getElementById('imp-file-inp')?.addEventListener('change', async (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        try {
          const buf = await file.arrayBuffer();
          const wb = globalThis.XLSX.read(buf, { type: 'array' });
          const sheet = wb.Sheets[wb.SheetNames[0]];
          const rows = globalThis.XLSX.utils.sheet_to_json(sheet, { defval: '' });
          dryRunResult = dryRunValidateImport(importEntityType, rows);
          render();
        } catch (err) {
          alert(`Could not read spreadsheet: ${err.message}`);
        }
      });

      document.getElementById('btn-commit-import')?.addEventListener('click', async () => {
        try {
          const res = await commitBulkImport(dryRunResult, { isStatutory: importStatutory });
          alert(`Imported ${res.importedCount} row(s) successfully!`);
          dryRunResult = null;
          await loadCoreData();
          render();
        } catch (err) {
          alert(`Import failed: ${err.message}`);
        }
      });
    }
  }

  render();
}