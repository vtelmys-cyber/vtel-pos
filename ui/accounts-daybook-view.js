import { supabase, isConfigured } from '../config/supabase.js';
import {
  TEMPLATE_SCHEMAS,
  downloadTemplate,
  dryRunValidateImport,
  commitBulkImport
} from '../modules/import-export.js';

const REGISTER_GROUPS = [
  { id: 'SALES', label: 'Sales Invoices' },
  { id: 'SALES_RETURNS', label: 'Sales Returns' },
  { id: 'PURCHASES', label: 'Purchase Invoices' },
  { id: 'PURCHASE_RETURNS', label: 'Purchase Returns' },
  { id: 'RECEIPTS', label: 'Receipts (Inward)' },
  { id: 'PAYMENTS', label: 'Payments (Outward)' },
  { id: 'JOURNAL', label: 'Journal & Contra' },
  { id: 'ACCOUNTS_LEDGERS', label: 'List of A/cs & Ledgers' },
  { id: 'GST_INVOICES', label: 'GST Tax Invoices' },
  { id: 'ESTIMATES', label: 'Estimates' },
  { id: 'EXCEL_IMPORT', label: 'Excel Import / Export' }
];

export async function renderAccountsDayBookWorkspace(container, { session, appSettings = {}, initialTab = 'SALES' }) {
  let activeGroup = REGISTER_GROUPS.some((g) => g.id === initialTab) ? initialTab : 'SALES';
  let rows = [];
  let selectedRowIndex = -1;
  let actionMode = 'VIEW'; // 'VIEW' | 'EDIT' | 'DELETE'
  let searchFilter = '';
  let importEntity = 'SUPPLIERS';
  let dryRunCache = null;

  async function fetchGroupData(groupId) {
    if (!supabase || !isConfigured() || groupId === 'EXCEL_IMPORT') {
      rows = [];
      return;
    }

    if (groupId === 'SALES') {
      const { data } = await supabase
        .from('invoices')
        .select('*, customers(shop_name, phone), invoice_items(*)')
        .gte('net_payable', 0)
        .order('created_at', { ascending: false })
        .limit(300);
      rows = data || [];
    } else if (groupId === 'SALES_RETURNS') {
      const { data } = await supabase
        .from('invoices')
        .select('*, customers(shop_name, phone), invoice_items(*)')
        .lt('net_payable', 0)
        .order('created_at', { ascending: false })
        .limit(300);
      rows = data || [];
    } else if (groupId === 'PURCHASES') {
      const { data } = await supabase
        .from('purchase_invoices')
        .select('*, suppliers(name), purchase_items(*)')
        .order('created_at', { ascending: false })
        .limit(300);
      rows = data || [];
    } else if (groupId === 'PURCHASE_RETURNS') {
      const { data } = await supabase
        .from('vendor_ledger')
        .select('*, suppliers(name)')
        .eq('txn_type', 'PURCHASE_RETURN')
        .order('created_at', { ascending: false })
        .limit(300);
      rows = data || [];
    } else if (groupId === 'RECEIPTS') {
      const { data } = await supabase
        .from('customer_ledger')
        .select('*, customers(shop_name, phone)')
        .gt('credit_amount', 0)
        .order('created_at', { ascending: false })
        .limit(300);
      rows = data || [];
    } else if (groupId === 'PAYMENTS') {
      const { data } = await supabase
        .from('vendor_ledger')
        .select('*, suppliers(name)')
        .gt('debit_amount', 0)
        .order('created_at', { ascending: false })
        .limit(300);
      rows = data || [];
    } else if (groupId === 'JOURNAL') {
      const { data } = await supabase
        .from('journal_vouchers')
        .select('*, journal_lines(*)')
        .order('voucher_date', { ascending: false })
        .limit(300);
      rows = data || [];
    } else if (groupId === 'ACCOUNTS_LEDGERS') {
      const [{ data: custs }, { data: sups }] = await Promise.all([
        supabase.from('customers').select('*').order('shop_name').limit(2000),
        supabase.from('suppliers').select('*').order('name').limit(500)
      ]);
      const cRows = (custs || []).map((c) => ({
        _kind: 'CUSTOMER',
        id: c.id,
        code: c.hdpos_customer_code || `C-${c.id}`,
        name: c.shop_name,
        group: `Sundry Debtor (${c.customer_type || 'DEFAULT'})`,
        phone: c.phone || '',
        gstin: c.gstin || '',
        balance: Number(c.current_balance || 0),
        raw: c
      }));
      const sRows = (sups || []).map((s) => ({
        _kind: 'SUPPLIER',
        id: s.id,
        code: `S-${s.id}`,
        name: s.name,
        group: 'Sundry Creditor',
        phone: s.phone || '',
        gstin: s.gstin || '',
        balance: -Number(s.current_payable || 0),
        raw: s
      }));
      rows = [...cRows, ...sRows];
    } else if (groupId === 'GST_INVOICES') {
      const { data } = await supabase
        .from('gst_invoices')
        .select('*, gst_invoice_items(*)')
        .order('created_at', { ascending: false })
        .limit(300);
      rows = data || [];
    } else if (groupId === 'ESTIMATES') {
      const { data } = await supabase
        .from('estimates')
        .select('*, estimate_items(*)')
        .order('created_at', { ascending: false })
        .limit(300);
      rows = data || [];
    }
  }

  async function renderWorkspace() {
    await fetchGroupData(activeGroup);
    selectedRowIndex = rows.length > 0 ? 0 : -1;

    container.innerHTML = `
      <div class="space-y-3 text-xs">
        <div class="surface-card rounded-xl p-2.5 flex flex-wrap gap-1.5 items-center">
          ${REGISTER_GROUPS.map((g) => `
            <label class="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg cursor-pointer font-semibold transition ${
              activeGroup === g.id
                ? 'bg-indigo-600 text-white shadow-2xs'
                : 'surface-muted hover:bg-indigo-50'
            }">
              <input type="radio" name="reg-group-radio" value="${g.id}" ${activeGroup === g.id ? 'checked' : ''} class="sr-only" />
              <span>${g.label}</span>
            </label>`).join('')}
        </div>

        <div id="register-main-area"></div>
      </div>
    `;

    container.querySelectorAll('input[name="reg-group-radio"]').forEach((rad) => {
      rad.addEventListener('change', async () => {
        activeGroup = rad.value;
        searchFilter = '';
        actionMode = 'VIEW';
        await renderWorkspace();
      });
    });

    const mainArea = document.getElementById('register-main-area');
    if (activeGroup === 'EXCEL_IMPORT') {
      renderExcelImportArea(mainArea);
    } else {
      renderExcelRegisterGrid(mainArea);
    }
  }

  function formatRowSummary(r) {
    if (activeGroup === 'SALES' || activeGroup === 'SALES_RETURNS') {
      return {
        date: String(r.created_at || '').slice(0, 10),
        ref: r.invoice_no || `INV-${r.id}`,
        party: r.customers?.shop_name || 'Walk-in',
        info: `${(r.invoice_items || []).length} item(s) • ${r.status || 'ACTIVE'}`,
        amount: `₹${Number(r.net_payable || 0).toFixed(2)}`
      };
    }
    if (activeGroup === 'PURCHASES') {
      return {
        date: String(r.created_at || '').slice(0, 10),
        ref: r.purchase_no || r.supplier_bill_no || `PUR-${r.id}`,
        party: r.suppliers?.name || 'Supplier',
        info: `${(r.purchase_items || []).length} item(s)`,
        amount: `₹${Number(r.net_amount || r.gross_amount || 0).toFixed(2)}`
      };
    }
    if (activeGroup === 'RECEIPTS') {
      return {
        date: String(r.created_at || '').slice(0, 10),
        ref: r.reference_no || `RCPT-${r.id}`,
        party: r.customers?.shop_name || 'Customer',
        info: r.notes || r.txn_type || 'Receipt',
        amount: `₹${Number(r.credit_amount || 0).toFixed(2)}`
      };
    }
    if (activeGroup === 'PAYMENTS' || activeGroup === 'PURCHASE_RETURNS') {
      return {
        date: String(r.created_at || '').slice(0, 10),
        ref: r.reference_no || `PAY-${r.id}`,
        party: r.suppliers?.name || 'Supplier',
        info: r.notes || r.txn_type || 'Payment',
        amount: `₹${Number(r.debit_amount || 0).toFixed(2)}`
      };
    }
    if (activeGroup === 'JOURNAL') {
      return {
        date: String(r.voucher_date || '').slice(0, 10),
        ref: r.voucher_no || `JV-${r.id}`,
        party: r.narration || 'Journal Entry',
        info: `${(r.journal_lines || []).length} lines`,
        amount: `₹${Number(r.total_amount || 0).toFixed(2)}`
      };
    }
    if (activeGroup === 'ACCOUNTS_LEDGERS') {
      const bal = Number(r.balance || 0);
      return {
        date: r.code,
        ref: r.name,
        party: r.group,
        info: r.phone || r.gstin || '—',
        amount: bal > 0 ? `₹${bal.toFixed(2)} Dr` : bal < 0 ? `₹${Math.abs(bal).toFixed(2)} Cr` : '₹0.00'
      };
    }
    if (activeGroup === 'GST_INVOICES') {
      return {
        date: String(r.created_at || '').slice(0, 10),
        ref: r.gst_invoice_no || `GST-${r.id}`,
        party: r.customer_name || 'B2C',
        info: r.customer_gstin || 'Unregistered',
        amount: `₹${Number(r.gst_grand_total || 0).toFixed(2)}`
      };
    }
    return {
      date: String(r.created_at || '').slice(0, 10),
      ref: r.estimate_no || `EST-${r.id}`,
      party: r.customer_name || 'Walk-in',
      info: `${(r.estimate_items || []).length} item(s)`,
      amount: `₹${Number(r.net_amount || 0).toFixed(2)}`
    };
  }

  function renderExcelRegisterGrid(targetEl) {
    const q = searchFilter.trim().toLowerCase();
    const filtered = rows.filter((r) => {
      if (!q) return true;
      const s = formatRowSummary(r);
      return `${s.date} ${s.ref} ${s.party} ${s.info} ${s.amount}`.toLowerCase().includes(q);
    });

    if (selectedRowIndex >= filtered.length) selectedRowIndex = filtered.length - 1;

    targetEl.innerHTML = `
      <div class="grid grid-cols-1 lg:grid-cols-12 gap-3 items-start">
        <div class="lg:col-span-7 surface-card rounded-xl p-3.5 space-y-3">
          <div class="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 pb-2.5">
            <div class="flex items-center gap-4">
              <label class="inline-flex items-center gap-1.5 cursor-pointer font-bold">
                <input type="radio" name="reg-action-mode" value="VIEW" ${actionMode === 'VIEW' ? 'checked' : ''} />
                <span>View Contents</span>
              </label>
              <label class="inline-flex items-center gap-1.5 cursor-pointer font-bold">
                <input type="radio" name="reg-action-mode" value="EDIT" ${actionMode === 'EDIT' ? 'checked' : ''} />
                <span>Edit</span>
              </label>
              <label class="inline-flex items-center gap-1.5 cursor-pointer font-bold text-rose-700">
                <input type="radio" name="reg-action-mode" value="DELETE" ${actionMode === 'DELETE' ? 'checked' : ''} />
                <span>Delete / Void</span>
              </label>
            </div>

            ${activeGroup === 'ACCOUNTS_LEDGERS' ? `
              <button id="btn-reconcile-bals" type="button" class="bg-emerald-600 hover:bg-emerald-700 text-white font-semibold px-3 py-1 rounded-lg">
                Sync & Reconcile All Balances
              </button>` : ''}
          </div>

          <div class="flex items-center justify-between gap-2">
            <input id="reg-search-input" type="text" value="${searchFilter}" placeholder="Filter chronological register..."
              class="w-full surface-muted rounded-lg px-3 py-1.5" />
            <span class="text-[11px] font-semibold whitespace-nowrap">${filtered.length} rows</span>
          </div>

          <div class="overflow-x-auto max-h-[540px] overflow-y-auto border border-slate-200 rounded-lg">
            <table class="w-full text-xs text-left tabular-nums border-collapse">
              <thead class="bg-slate-100 sticky top-0 border-b border-slate-300 text-[11px] uppercase">
                <tr>
                  <th class="py-2 px-2 w-8 text-center">Sel</th>
                  <th class="py-2 px-2">Date / Code</th>
                  <th class="py-2 px-2">Ref / Account</th>
                  <th class="py-2 px-2">Party / Group</th>
                  <th class="py-2 px-2 text-right">Amount / Bal</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-slate-200">
                ${filtered.length === 0
                  ? `<tr><td colspan="5" class="py-8 text-center text-slate-500">No records found in this register.</td></tr>`
                  : filtered.map((r, idx) => {
                      const s = formatRowSummary(r);
                      const isSel = idx === selectedRowIndex;
                      return `
                        <tr data-ridx="${idx}" class="cursor-pointer ${isSel ? 'bg-indigo-100/80 font-semibold' : 'odd:bg-white even:bg-slate-50/70 hover:bg-indigo-50/50'}">
                          <td class="py-2 px-2 text-center">
                            <input type="radio" name="reg-row-pick" ${isSel ? 'checked' : ''} />
                          </td>
                          <td class="py-2 px-2 whitespace-nowrap">${s.date}</td>
                          <td class="py-2 px-2">${s.ref}</td>
                          <td class="py-2 px-2">${s.party}</td>
                          <td class="py-2 px-2 text-right font-bold">${s.amount}</td>
                        </tr>`;
                    }).join('')}
              </tbody>
            </table>
          </div>
        </div>

        <div id="reg-detail-pane" class="lg:col-span-5 surface-card rounded-xl p-4 space-y-3"></div>
      </div>
    `;

    targetEl.querySelectorAll('input[name="reg-action-mode"]').forEach((rad) => {
      rad.addEventListener('change', () => {
        actionMode = rad.value;
        renderDetailPane(document.getElementById('reg-detail-pane'), filtered[selectedRowIndex]);
      });
    });

    targetEl.querySelectorAll('tr[data-ridx]').forEach((tr) => {
      tr.addEventListener('click', () => {
        selectedRowIndex = Number(tr.dataset.ridx);
        renderExcelRegisterGrid(targetEl);
      });
    });

    document.getElementById('reg-search-input').addEventListener('input', (e) => {
      searchFilter = e.target.value;
      selectedRowIndex = 0;
      renderExcelRegisterGrid(targetEl);
      const inp = document.getElementById('reg-search-input');
      inp.focus();
      inp.setSelectionRange(inp.value.length, inp.value.length);
    });

    document.getElementById('btn-reconcile-bals')?.addEventListener('click', async () => {
      try {
        const { data, error } = await supabase.rpc('reconcile_customer_balances');
        if (error) throw error;
        alert(`Reconciled! Opening entries created: ${data.opening_entries_created}, Balances synced: ${data.balances_corrected}`);
        await renderWorkspace();
      } catch (err) {
        alert(err.message);
      }
    });

    renderDetailPane(document.getElementById('reg-detail-pane'), filtered[selectedRowIndex]);
  }

  async function renderDetailPane(paneEl, record) {
    if (!paneEl) return;
    if (!record) {
      paneEl.innerHTML = `<div class="py-12 text-center text-slate-500">Select a row on the left using its radio button to inspect contents.</div>`;
      return;
    }

    const s = formatRowSummary(record);

    if (actionMode === 'VIEW') {
      if (activeGroup === 'SALES' || activeGroup === 'SALES_RETURNS') {
        const items = record.invoice_items || [];
        const unpaid = Math.max(0, Number(record.net_payable || 0) - Number(record.paid_amount || 0));
        paneEl.innerHTML = `
          <div class="border-b border-slate-200 pb-2 flex justify-between items-center">
            <div>
              <div class="font-bold text-sm text-indigo-700">${s.ref}</div>
              <div class="text-slate-600">${s.party} • ${s.date}</div>
            </div>
            <span class="font-extrabold text-base text-emerald-700">${s.amount}</span>
          </div>
          <table class="w-full text-xs text-left tabular-nums">
            <thead class="bg-slate-100 border-b"><tr><th class="p-1.5">Item</th><th class="p-1.5 text-center">Qty</th><th class="p-1.5 text-right">Rate</th><th class="p-1.5 text-right">Total</th></tr></thead>
            <tbody class="divide-y">
              ${items.map((it) => `<tr><td class="p-1.5 font-medium">${it.product_name || it.name || ''}</td><td class="p-1.5 text-center">${it.qty}</td><td class="p-1.5 text-right">₹${Number(it.unit_price || it.actual_price || 0).toFixed(2)}</td><td class="p-1.5 text-right font-bold">₹${Number(it.subtotal || 0).toFixed(2)}</td></tr>`).join('')}
            </tbody>
          </table>
          <div class="surface-muted rounded-lg p-2.5 space-y-1">
            <div class="flex justify-between"><span>Gross Amount:</span><strong>₹${Number(record.gross_amount || 0).toFixed(2)}</strong></div>
            <div class="flex justify-between"><span>Discount:</span><strong>₹${Number(record.discount || 0).toFixed(2)}</strong></div>
            <div class="flex justify-between"><span>Paid Upfront:</span><strong>₹${Number(record.paid_amount || 0).toFixed(2)}</strong></div>
            <div class="flex justify-between"><span>Balance Added to Khata:</span><strong>₹${unpaid.toFixed(2)}</strong></div>
          </div>
        `;
        return;
      }

      if (activeGroup === 'ACCOUNTS_LEDGERS') {
        let ledgerLines = [];
        if (supabase && isConfigured()) {
          if (record._kind === 'CUSTOMER') {
            const { data } = await supabase
              .from('customer_ledger')
              .select('*')
              .eq('customer_id', record.id)
              .eq('is_statutory', false)
              .order('created_at', { ascending: true });
            ledgerLines = data || [];
          } else {
            const { data } = await supabase
              .from('vendor_ledger')
              .select('*')
              .eq('supplier_id', record.id)
              .order('created_at', { ascending: true });
            ledgerLines = data || [];
          }
        }
        let running = 0;
        paneEl.innerHTML = `
          <div class="border-b border-slate-200 pb-2 flex justify-between items-center">
            <div>
              <div class="font-bold text-sm text-indigo-700">${record.name}</div>
              <div class="text-slate-600">${record.group} • ${record.phone}</div>
            </div>
            <span class="font-extrabold text-sm">${s.amount}</span>
          </div>
          <div class="max-h-96 overflow-y-auto border border-slate-200 rounded-lg">
            <table class="w-full text-xs text-left tabular-nums">
              <thead class="bg-slate-100 border-b"><tr><th class="p-1.5">Date</th><th class="p-1.5">Ref / Type</th><th class="p-1.5 text-right">Dr (+)</th><th class="p-1.5 text-right">Cr (-)</th><th class="p-1.5 text-right">Bal</th></tr></thead>
              <tbody class="divide-y">
                ${ledgerLines.length === 0
                  ? `<tr><td colspan="5" class="p-4 text-center text-slate-500">No ledger entries yet. Switch radio to <strong>Edit</strong> to set Opening Balance.</td></tr>`
                  : ledgerLines.map((l) => {
                      const dr = Number(l.debit_amount || 0);
                      const cr = Number(l.credit_amount || 0);
                      running += dr - cr;
                      return `<tr><td class="p-1.5">${String(l.created_at || '').slice(0, 10)}</td><td class="p-1.5">${l.reference_no || l.txn_type}</td><td class="p-1.5 text-right">${dr ? dr.toFixed(2) : ''}</td><td class="p-1.5 text-right">${cr ? cr.toFixed(2) : ''}</td><td class="p-1.5 text-right font-bold">${running.toFixed(2)}</td></tr>`;
                    }).join('')}
              </tbody>
            </table>
          </div>
        `;
        return;
      }

      if (activeGroup === 'GST_INVOICES') {
        const items = record.gst_invoice_items || [];
        paneEl.innerHTML = `
          <div class="border-b border-slate-200 pb-2 flex justify-between items-center">
            <div>
              <div class="font-bold text-sm text-indigo-700">${record.gst_invoice_no}</div>
              <div class="text-slate-600">${record.customer_name} (${record.customer_gstin || 'B2C'})</div>
            </div>
            <span class="font-extrabold text-sm">₹${Number(record.gst_grand_total || 0).toFixed(2)}</span>
          </div>
          <table class="w-full text-xs text-left tabular-nums">
            <thead class="bg-slate-100 border-b"><tr><th class="p-1.5">Item</th><th class="p-1.5">HSN</th><th class="p-1.5 text-right">Taxable</th><th class="p-1.5 text-right">Total</th></tr></thead>
            <tbody class="divide-y">
              ${items.map((it) => `<tr><td class="p-1.5">${it.item_description || ''}</td><td class="p-1.5">${it.hsn_code}</td><td class="p-1.5 text-right">₹${Number(it.taxable_value || 0).toFixed(2)}</td><td class="p-1.5 text-right font-bold">₹${Number(it.line_total || 0).toFixed(2)}</td></tr>`).join('')}
            </tbody>
          </table>
        `;
        return;
      }

      paneEl.innerHTML = `
        <div class="border-b border-slate-200 pb-2 flex justify-between items-center">
          <div>
            <div class="font-bold text-sm text-indigo-700">${s.ref}</div>
            <div class="text-slate-600">${s.party} • ${s.date}</div>
          </div>
          <span class="font-extrabold text-sm">${s.amount}</span>
        </div>
        <pre class="surface-muted p-3 rounded-lg text-[11px] overflow-x-auto whitespace-pre-wrap">${JSON.stringify(record, null, 2)}</pre>
      `;
      return;
    }

    if (actionMode === 'EDIT') {
      if (activeGroup === 'ACCOUNTS_LEDGERS' && record._kind === 'CUSTOMER') {
        paneEl.innerHTML = `
          <div class="font-bold text-sm text-indigo-700">Edit Customer Balance & Profile: ${record.name}</div>
          <p class="text-[11px] text-slate-600">Enter <strong>+positive</strong> amount if customer owes you money (Receivable Due), or <strong>-negative</strong> amount for customer advance / store credit.</p>
          <div class="space-y-2">
            <div>
              <label class="font-semibold">Opening / Corrected Khata Balance (₹)</label>
              <input id="edit-cust-bal" type="number" step="0.01" value="${Number(record.balance || 0)}" class="w-full mt-1 surface-muted rounded-lg p-2 font-bold" />
            </div>
            <div>
              <label class="font-semibold">Customer Price Group</label>
              <select id="edit-cust-tier" class="w-full mt-1 surface-muted rounded-lg p-2">
                ${['DEFAULT', 'TRADE_A', 'TRADE_B', 'TRADE_C', 'TRADE_D', 'RETAIL'].map((t) => `<option value="${t}" ${record.raw?.customer_type === t ? 'selected' : ''}>${t}</option>`).join('')}
              </select>
            </div>
            <button id="btn-save-cust-edit" type="button" class="w-full bg-indigo-600 text-white font-semibold py-2 rounded-lg">
              Save & Reconcile Customer Ledger
            </button>
          </div>
        `;
        document.getElementById('btn-save-cust-edit').addEventListener('click', async () => {
          try {
            const newBal = Number(document.getElementById('edit-cust-bal').value || 0);
            const newTier = document.getElementById('edit-cust-tier').value;
            await supabase.from('customers').update({ customer_type: newTier }).eq('id', record.id);
            const { error } = await supabase.rpc('set_customer_opening_balance', {
              p_customer_id: record.id,
              p_opening_balance: newBal,
              p_notes: 'Manual Balance Reconciliation'
            });
            if (error) throw error;
            alert('Customer balance & ledger updated!');
            await renderWorkspace();
          } catch (err) {
            alert(err.message);
          }
        });
        return;
      }

      paneEl.innerHTML = `
        <div class="font-bold text-sm text-indigo-700">Edit Record: ${s.ref}</div>
        <p class="text-slate-600">To adjust stock or party balances while preserving GST and inventory audit trails, use <strong>Purchase & Edits</strong> or post an adjustment entry in <strong>Journal & Contra</strong>.</p>
      `;
      return;
    }

    if (actionMode === 'DELETE') {
      paneEl.innerHTML = `
        <div class="border border-rose-300 bg-rose-50 rounded-xl p-4 space-y-3">
          <div class="font-bold text-sm text-rose-700">Delete / Void Record: ${s.ref}</div>
          <p class="text-rose-800">Party: <strong>${s.party}</strong> • Amount: <strong>${s.amount}</strong></p>
          <p class="text-[11px] text-rose-700">Voiding reverses stock and party balance impacts safely while retaining an audit trail.</p>
          <button id="btn-confirm-void" type="button" class="bg-rose-600 hover:bg-rose-700 text-white font-bold px-4 py-2 rounded-lg">
            Confirm Void / Delete
          </button>
        </div>
      `;
      document.getElementById('btn-confirm-void').addEventListener('click', async () => {
        if (!confirm(`Are you sure you want to void/delete ${s.ref}?`)) return;
        try {
          if (activeGroup === 'SALES' || activeGroup === 'SALES_RETURNS') {
            await supabase.from('invoices').update({ status: 'VOID' }).eq('id', record.id);
          } else if (activeGroup === 'ESTIMATES') {
            await supabase.from('estimates').delete().eq('id', record.id);
          } else if (activeGroup === 'ACCOUNTS_LEDGERS' && record._kind === 'CUSTOMER') {
            await supabase.from('customers').delete().eq('id', record.id);
          } else if (activeGroup === 'ACCOUNTS_LEDGERS' && record._kind === 'SUPPLIER') {
            await supabase.from('suppliers').delete().eq('id', record.id);
          }
          alert(`${s.ref} voided/deleted.`);
          await renderWorkspace();
        } catch (err) {
          alert(err.message);
        }
      });
    }
  }

  function renderExcelImportArea(targetEl) {
    targetEl.innerHTML = `
      <div class="surface-card rounded-xl p-5 max-w-3xl space-y-4">
        <h3 class="font-bold text-sm text-indigo-700">Bulk Excel Import & Template Download</h3>
        <div class="flex flex-wrap gap-2">
          ${Object.keys(TEMPLATE_SCHEMAS).map((k) => `
            <button data-dl-tpl="${k}" type="button" class="surface-muted px-3 py-1.5 rounded-lg font-semibold hover:bg-indigo-50">
              Download ${k} Template
            </button>`).join('')}
        </div>
        <div class="grid grid-cols-1 md:grid-cols-2 gap-3 pt-2 border-t border-slate-200">
          <div>
            <label class="font-semibold">1. Select Import Type</label>
            <select id="imp-entity-sel" class="w-full mt-1 surface-muted rounded-lg p-2 font-semibold">
              <option value="SUPPLIERS">Suppliers</option>
              <option value="CUSTOMERS">Customers</option>
              <option value="PRODUCTS">Products</option>
              <option value="OPENING_BALANCES">Opening Balances</option>
            </select>
          </div>
          <div>
            <label class="font-semibold">2. Choose .xlsx File</label>
            <input id="imp-file-input" type="file" accept=".xlsx,.xls,.csv" class="w-full mt-1 surface-muted rounded-lg p-1.5" />
          </div>
        </div>
        <div id="imp-preview-box" class="space-y-2"></div>
      </div>
    `;

    targetEl.querySelectorAll('[data-dl-tpl]').forEach((btn) => {
      btn.addEventListener('click', () => downloadTemplate(btn.dataset.dlTpl));
    });
    document.getElementById('imp-entity-sel').addEventListener('change', (e) => {
      importEntity = e.target.value;
    });
    document.getElementById('imp-file-input').addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const buf = await file.arrayBuffer();
      const wb = globalThis.XLSX.read(buf, { type: 'array' });
      const sheet = wb.Sheets[wb.SheetNames[0]];
      const rawRows = globalThis.XLSX.utils.sheet_to_json(sheet, { defval: '' });
      dryRunCache = dryRunValidateImport(importEntity, rawRows);

      const box = document.getElementById('imp-preview-box');
      box.innerHTML = `
        <div class="surface-muted p-3 rounded-lg space-y-2">
          <div>Valid Rows: <strong class="text-emerald-700">${dryRunCache.validRows.length}</strong> | Errors: <strong class="text-rose-700">${dryRunCache.errors.length}</strong></div>
          ${dryRunCache.errors.length ? `<div class="text-rose-700 max-h-28 overflow-y-auto">${dryRunCache.errors.slice(0, 15).join('<br/>')}</div>` : ''}
          ${dryRunCache.validRows.length ? `<button id="btn-commit-imp" type="button" class="bg-indigo-600 text-white font-bold px-4 py-2 rounded-lg">Commit Import (${dryRunCache.validRows.length} Rows)</button>` : ''}
        </div>
      `;
      document.getElementById('btn-commit-imp')?.addEventListener('click', async () => {
        try {
          const res = await commitBulkImport(dryRunCache);
          alert(`Successfully imported ${res.importedCount} rows!`);
          box.innerHTML = '';
        } catch (err) {
          alert(err.message);
        }
      });
    });
  }

  await renderWorkspace();
}
