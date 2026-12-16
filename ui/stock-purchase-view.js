import { supabase, isConfigured } from '../config/supabase.js';
import { computeStockAuditPreview } from '../modules/stock.js';
import { calculatePurchaseLandedSummary } from '../modules/purchase.js';
import { buildCounterMemoHtml, triggerPrintHtml } from '../prints/thermal-80mm.js';

function groupByCategory(items) {
  const map = new Map();
  for (const it of items) {
    const cat = String(it.category || 'UNCATEGORIZED').trim().toUpperCase() || 'UNCATEGORIZED';
    if (!map.has(cat)) map.set(cat, []);
    map.get(cat).push(it);
  }
  return Array.from(map.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([category, rows]) => ({ category, rows }));
}

export async function renderStockPurchaseWorkspace(
  ws,
  { session, appSettings = {}, catalog = [], refreshCatalog, initialTab = 'items', scope = null }
) {
  const isCounter = session?.role === 'COUNTER';
  const canModify = ['ADMIN', 'DELEGATE_ACCOUNTANT'].includes(session?.role);

  // Strictly isolate Stock tabs vs Purchase tabs so Purchase never appears twice
  const resolvedScope =
    scope || (['purchase', 'edit-inv'].includes(initialTab) ? 'purchase' : 'stock');

  const allowedTabs =
    resolvedScope === 'stock'
      ? [
          { id: 'items', label: 'Item & Price Master' },
          { id: 'audit', label: 'P&L Stock Audit' }
        ]
      : canModify
      ? [
          { id: 'purchase', label: 'Purchases (Register & New Entry)' },
          { id: 'edit-inv', label: 'Controlled Sales Invoice Edits' }
        ]
      : [];

  if (!allowedTabs.length) {
    ws.innerHTML = `
      <div class="surface-card rounded-xl p-6 text-xs border-2 border-amber-300">
        <div class="font-bold text-amber-700 dark:text-amber-300 text-sm">Access Restricted</div>
        <p class="text-slate-600 dark:text-slate-300 mt-1">Your role (${session?.role || 'GUEST'}) does not have permission to access Purchases or Bill Edits.</p>
      </div>`;
    return;
  }

  let activeTab = allowedTabs.some((t) => t.id === initialTab) ? initialTab : allowedTabs[0].id;

  // Shared state across tabs
  let itemQuery = '';
  let itemCatFilter = 'ALL';
  let auditEntries = []; // { product_id, model_name, sku_barcode, category, actual_stock_qty, physical_qty, cost_price }
  let auditNotes = 'Physical Shelf Verification';

  let suppliers = [];
  let purchaseBills = [];
  let purchaseSearch = '';
  let purHeader = {
    supplier_id: '',
    supplier_invoice_no: '',
    bill_date: new Date().toISOString().slice(0, 10),
    freight: 0,
    packing: 0,
    hamali: 0,
    round_off: 0,
    charge_mode: 'APPORTION_TO_COST',
    notes: ''
  };
  let purLines = [];

  let salesInvoices = [];
  let invSearch = '';

  async function reloadSuppliers() {
    if (supabase && isConfigured()) {
      const { data } = await supabase.from('suppliers').select('*').order('supplier_name').limit(1000);
      suppliers = data || [];
    }
    if (!suppliers.length) {
      suppliers = [{ id: 1, supplier_name: 'General Market Supplier', market_location: 'Local', current_payable: 0 }];
    }
    if (!purHeader.supplier_id && suppliers[0]) {
      purHeader.supplier_id = String(suppliers[0].id);
    }
  }

  async function reloadPurchases() {
    if (supabase && isConfigured()) {
      const { data } = await supabase
        .from('purchase_invoices')
        .select('*, suppliers(supplier_name, market_location), purchase_items(*)')
        .order('created_at', { ascending: false })
        .limit(80);
      purchaseBills = data || [];
    }
  }

  async function reloadSalesInvoices() {
    if (supabase && isConfigured()) {
      const { data } = await supabase
        .from('invoices')
        .select('*, customers(shop_name, phone), invoice_items(*)')
        .order('created_at', { ascending: false })
        .limit(80);
      salesInvoices = data || [];
    }
  }

  if (resolvedScope === 'purchase') {
    await Promise.all([reloadSuppliers(), reloadPurchases(), reloadSalesInvoices()]);
  }

  // --- INLINE + NEW SUPPLIER MODAL ---
  function openNewSupplierModal(onCreated) {
    window.vtelOpenModal(
      'Create New Supplier Account',
      `
      <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div>
          <label class="font-semibold">Supplier / Distributor Name *</label>
          <input id="ns-name" placeholder="e.g. Arihant Telecom" class="w-full mt-1 p-2" />
        </div>
        <div>
          <label class="font-semibold">Phone Number</label>
          <input id="ns-phone" placeholder="10-digit mobile" class="w-full mt-1 p-2" />
        </div>
        <div>
          <label class="font-semibold">Market Hub / City</label>
          <input id="ns-loc" placeholder="e.g. Nagrathpet Bangalore / Mysuru" class="w-full mt-1 p-2" />
        </div>
        <div>
          <label class="font-semibold">GSTIN (Optional)</label>
          <input id="ns-gstin" placeholder="29XXXXX..." class="w-full mt-1 p-2 uppercase" />
        </div>
        <div class="sm:col-span-2">
          <label class="font-semibold">Opening Payable Balance (₹)</label>
          <input id="ns-open" type="number" step="0.01" value="0" class="w-full mt-1 p-2" />
        </div>
      </div>
      <div class="flex justify-end gap-2 pt-3 border-t border-slate-200 dark:border-slate-700">
        <button id="ns-save-btn" type="button" class="bg-indigo-600 hover:bg-indigo-700 text-white font-semibold px-4 py-2 rounded-lg">Create Supplier</button>
      </div>`
    );

    document.getElementById('ns-save-btn')?.addEventListener('click', async () => {
      const supplier_name = document.getElementById('ns-name').value.trim();
      const phone = document.getElementById('ns-phone').value.trim() || null;
      const market_location = document.getElementById('ns-loc').value.trim() || 'Local Market';
      const gstin = document.getElementById('ns-gstin').value.trim().toUpperCase() || null;
      const opening = parseFloat(document.getElementById('ns-open').value) || 0;

      if (!supplier_name) return alert('Supplier Name is required.');

      let created = { id: Date.now(), supplier_name, phone, market_location, gstin, current_payable: opening };
      if (supabase && isConfigured()) {
        const { data, error } = await supabase
          .from('suppliers')
          .insert({
            supplier_name,
            phone,
            market_location,
            gstin,
            opening_payable: opening,
            current_payable: opening
          })
          .select()
          .single();
        if (error) return alert(error.message);
        created = data;
        await reloadSuppliers();
      } else {
        suppliers.unshift(created);
      }

      window.vtelCloseModal();
      if (typeof onCreated === 'function') onCreated(created);
    });
  }

  // --- ITEM VIEW / EDIT / DELETE MODALS ---
  function openItemDetailsModal(p) {
    const stk = Number(p.actual_stock_qty ?? p.stock_qty ?? 0);
    window.vtelOpenModal(
      `SKU Details: ${p.model_name}`,
      `
      <div class="grid grid-cols-2 gap-3 section-box">
        <div><span class="text-slate-500">Barcode / SKU:</span> <strong>${p.sku_barcode || '-'}</strong></div>
        <div><span class="text-slate-500">Category:</span> <strong>${p.category || 'COMBO'}</strong></div>
        <div><span class="text-slate-500">Brand / Company:</span> <strong>${p.company || '-'}</strong></div>
        <div><span class="text-slate-500">Grade / Colour:</span> <strong>${[p.variant_grade, p.colour].filter(Boolean).join(' / ') || '-'}</strong></div>
        <div><span class="text-slate-500">Shelf Stock:</span> <strong class="${stk <= 0 ? 'text-rose-600' : 'text-emerald-600'}">${stk} pcs</strong></div>
        <div><span class="text-slate-500">Defective / RTV:</span> <strong>${Number(p.defective_stock_qty || 0)} pcs</strong></div>
        ${
          !isCounter
            ? `<div><span class="text-slate-500">Tax Classification:</span> <strong>${p.tax_category || 'NON_GST'} (${p.gst_rate ?? 18}%)</strong></div>
               <div><span class="text-slate-500">Purchase Cost:</span> <strong class="text-amber-600">₹${Number(p.cost_price || 0).toFixed(2)}</strong></div>`
            : ''
        }
      </div>
      <div class="table-shell">
        <table class="text-xs text-left tabular-nums">
          <thead><tr><th>Price List Tier</th><th class="text-right">Selling Rate (₹)</th></tr></thead>
          <tbody>
            <tr><td>Default Price</td><td class="text-right font-bold">₹${Number(p.price_default ?? p.price_trade_b ?? 0).toFixed(2)}</td></tr>
            <tr><td>Super Distributors (Trade A)</td><td class="text-right">₹${Number(p.price_trade_a || 0).toFixed(2)}</td></tr>
            <tr><td>Micro Distributors (Trade B)</td><td class="text-right">₹${Number(p.price_trade_b || 0).toFixed(2)}</td></tr>
            <tr><td>Gold Customers (Trade C)</td><td class="text-right">₹${Number(p.price_trade_c || 0).toFixed(2)}</td></tr>
            <tr><td>Silver Customers (Trade D)</td><td class="text-right">₹${Number(p.price_trade_d ?? p.price_trade_b ?? 0).toFixed(2)}</td></tr>
            <tr><td>Retail Customers</td><td class="text-right">₹${Number(p.price_retail || 0).toFixed(2)}</td></tr>
            ${!isCounter ? `<tr><td>Declared GST Price</td><td class="text-right font-semibold">₹${Number(p.gst_official_price || 0).toFixed(2)}</td></tr>` : ''}
          </tbody>
        </table>
      </div>
      ${
        canModify
          ? `<div class="flex justify-end"><button id="iv-open-edit" type="button" class="bg-indigo-600 hover:bg-indigo-700 text-white font-semibold px-4 py-2 rounded-lg">Edit Item</button></div>`
          : ''
      }`
    );
    document.getElementById('iv-open-edit')?.addEventListener('click', () => openItemFormModal(p));
  }

  function openItemFormModal(existing = null) {
    if (!canModify) return;
    const isEdit = Boolean(existing);
    window.vtelOpenModal(
      isEdit ? `Edit Item: ${existing.model_name}` : 'Add New Catalog Item',
      `
      <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <div class="sm:col-span-2">
          <label class="font-semibold">Unique Model / Item Name *</label>
          <input id="fi-name" value="${existing?.model_name || ''}" placeholder="e.g. SAMSUNG A15 OLED COMBO (B)" class="w-full mt-1 p-2" />
        </div>
        <div>
          <label class="font-semibold">Barcode / SKU *</label>
          <input id="fi-barcode" value="${existing?.sku_barcode || ''}" placeholder="e.g. T09912" class="w-full mt-1 p-2" />
        </div>
        <div>
          <label class="font-semibold">Category *</label>
          <input id="fi-cat" value="${existing?.category || 'COMBO'}" placeholder="COMBO / BATTERY / FRAME" class="w-full mt-1 p-2 uppercase" />
        </div>
        <div>
          <label class="font-semibold">Brand / Company</label>
          <input id="fi-comp" value="${existing?.company || ''}" placeholder="SAM / MI / VIVO / OP" class="w-full mt-1 p-2" />
        </div>
        <div>
          <label class="font-semibold">Grade & Colour</label>
          <div class="flex gap-1 mt-1">
            <input id="fi-grade" value="${existing?.variant_grade || ''}" placeholder="OG / OLED" class="w-1/2 p-2" />
            <input id="fi-colour" value="${existing?.colour || ''}" placeholder="(B)/(W)" class="w-1/2 p-2" />
          </div>
        </div>
        <div>
          <label class="font-semibold">Tax Classification</label>
          <select id="fi-tax" class="w-full mt-1 p-2">
            <option value="NON_GST" ${(existing?.tax_category || 'NON_GST') === 'NON_GST' ? 'selected' : ''}>NON_GST</option>
            <option value="GST_PARTIAL" ${existing?.tax_category === 'GST_PARTIAL' ? 'selected' : ''}>GST_PARTIAL</option>
            <option value="GST_FULL" ${existing?.tax_category === 'GST_FULL' ? 'selected' : ''}>GST_FULL</option>
          </select>
        </div>
        <div>
          <label class="font-semibold">Purchase Cost (₹)</label>
          <input id="fi-cost" type="number" step="0.01" value="${Number(existing?.cost_price || 0)}" class="w-full mt-1 p-2" />
        </div>
        <div>
          <label class="font-semibold">Declared GST Price (₹)</label>
          <input id="fi-gst-price" type="number" step="0.01" value="${Number(existing?.gst_official_price || 0)}" class="w-full mt-1 p-2" />
        </div>
        <div>
          <label class="font-semibold">Default Selling Price (₹)</label>
          <input id="fi-pdef" type="number" step="0.01" value="${Number(existing?.price_default ?? existing?.price_trade_b ?? 0)}" class="w-full mt-1 p-2 font-bold" />
        </div>
        <div>
          <label class="font-semibold">Super Dist (Trade A)</label>
          <input id="fi-pa" type="number" step="0.01" value="${Number(existing?.price_trade_a || 0)}" class="w-full mt-1 p-2" />
        </div>
        <div>
          <label class="font-semibold">Micro Dist (Trade B)</label>
          <input id="fi-pb" type="number" step="0.01" value="${Number(existing?.price_trade_b || 0)}" class="w-full mt-1 p-2" />
        </div>
        <div>
          <label class="font-semibold">Gold (Trade C)</label>
          <input id="fi-pc" type="number" step="0.01" value="${Number(existing?.price_trade_c || 0)}" class="w-full mt-1 p-2" />
        </div>
        <div>
          <label class="font-semibold">Silver (Trade D)</label>
          <input id="fi-pd" type="number" step="0.01" value="${Number(existing?.price_trade_d ?? existing?.price_trade_b ?? 0)}" class="w-full mt-1 p-2" />
        </div>
        <div>
          <label class="font-semibold">Retail Price (₹)</label>
          <input id="fi-pr" type="number" step="0.01" value="${Number(existing?.price_retail || 0)}" class="w-full mt-1 p-2" />
        </div>
        ${
          !isEdit
            ? `<div>
                <label class="font-semibold">Opening Shelf Stock</label>
                <input id="fi-stk" type="number" value="0" class="w-full mt-1 p-2" />
              </div>`
            : ''
        }
      </div>
      <div class="flex justify-end gap-2 pt-3 border-t border-slate-200 dark:border-slate-700">
        <button id="fi-save-btn" type="button" class="bg-indigo-600 hover:bg-indigo-700 text-white font-semibold px-4 py-2 rounded-lg">
          ${isEdit ? 'Save Item Changes' : 'Create Item'}
        </button>
      </div>`
    );

    document.getElementById('fi-save-btn')?.addEventListener('click', async () => {
      const model_name = document.getElementById('fi-name').value.trim();
      const sku_barcode = document.getElementById('fi-barcode').value.trim();
      const category = document.getElementById('fi-cat').value.trim().toUpperCase() || 'COMBO';
      if (!model_name || !sku_barcode) return alert('Model Name and Barcode are required.');

      const pDef = parseFloat(document.getElementById('fi-pdef').value) || 0;
      const payload = {
        model_name,
        sku_barcode,
        category,
        company: document.getElementById('fi-comp').value.trim(),
        variant_grade: document.getElementById('fi-grade').value.trim(),
        colour: document.getElementById('fi-colour').value.trim(),
        tax_category: document.getElementById('fi-tax').value,
        cost_price: parseFloat(document.getElementById('fi-cost').value) || 0,
        gst_official_price: parseFloat(document.getElementById('fi-gst-price').value) || 0,
        price_default: pDef,
        price_trade_a: parseFloat(document.getElementById('fi-pa').value) || pDef,
        price_trade_b: parseFloat(document.getElementById('fi-pb').value) || pDef,
        price_trade_c: parseFloat(document.getElementById('fi-pc').value) || pDef,
        price_trade_d: parseFloat(document.getElementById('fi-pd').value) || pDef,
        price_retail: parseFloat(document.getElementById('fi-pr').value) || pDef
      };

      if (!isEdit) {
        payload.actual_stock_qty = parseInt(document.getElementById('fi-stk')?.value || '0', 10) || 0;
        payload.is_active = true;
      }

      if (supabase && isConfigured()) {
        const res = isEdit
          ? await supabase.from('products').update(payload).eq('id', existing.id)
          : await supabase.from('products').insert(payload);
        if (res.error) return alert(res.error.message);
      }

      window.vtelCloseModal();
      if (typeof refreshCatalog === 'function') await refreshCatalog();
      render();
    });
  }

  async function deleteOrArchiveProduct(p) {
    if (!canModify) return;
    if (!confirm(`Delete item "${p.model_name}" (${p.sku_barcode})?`)) return;
    if (supabase && isConfigured()) {
      const { error } = await supabase.from('products').delete().eq('id', p.id);
      if (error) {
        // Fallback to soft-archive if referenced by past invoices/purchases
        const arch = await supabase.from('products').update({ is_active: false }).eq('id', p.id);
        if (arch.error) return alert(arch.error.message);
        alert(`"${p.model_name}" has past transaction history, so it was safely archived (hidden from billing).`);
      }
    }
    if (typeof refreshCatalog === 'function') await refreshCatalog();
    render();
  }

  // --- PURCHASE VIEW / EDIT / VOID MODALS ---
  function openPurchaseDetailsModal(bill) {
    const lines = bill.purchase_items || [];
    const charges = bill.additional_charges || {};
    window.vtelOpenModal(
      `Purchase Bill: ${bill.supplier_invoice_no || `PUR-${bill.id}`}`,
      `
      <div class="grid grid-cols-2 gap-3 section-box">
        <div><span class="text-slate-500">Supplier:</span> <strong>${bill.suppliers?.supplier_name || '-'}</strong></div>
        <div><span class="text-slate-500">Date:</span> <strong>${String(bill.bill_date || bill.created_at || '').slice(0, 10)}</strong></div>
        <div><span class="text-slate-500">Freight / Packing / Hamali:</span> <strong>₹${Number(charges.freight || 0)} / ₹${Number(charges.packing || 0)} / ₹${Number(charges.hamali || 0)}</strong></div>
        <div><span class="text-slate-500">Total Bill Amount:</span> <strong class="text-indigo-600">₹${Number(bill.total_amount || 0).toFixed(2)}</strong></div>
        ${bill.last_edit_reason ? `<div class="col-span-2 text-amber-700 dark:text-amber-300"><strong>Last Audit Note:</strong> ${bill.last_edit_reason}</div>` : ''}
      </div>
      <div class="table-shell">
        <table class="text-xs text-left tabular-nums">
          <thead><tr><th>Item</th><th class="text-center">Qty</th><th class="text-right">Rate (₹)</th><th class="text-right">Subtotal</th></tr></thead>
          <tbody>
            ${lines
              .map(
                (l) => `<tr>
                  <td>${l.product_name || `SKU #${l.product_id}`}</td>
                  <td class="text-center">${l.qty}</td>
                  <td class="text-right">₹${Number(l.purchase_rate || 0).toFixed(2)}</td>
                  <td class="text-right font-bold">₹${Number(l.subtotal || l.qty * l.purchase_rate || 0).toFixed(2)}</td>
                </tr>`
              )
              .join('')}
          </tbody>
        </table>
      </div>`
    );
  }

  function openPurchaseEditModal(bill) {
    const billDate = String(bill.bill_date || bill.created_at || '').slice(0, 10);
    if (appSettings.gst_filing_lock_date && billDate <= appSettings.gst_filing_lock_date) {
      alert(`Period Locked: Purchases on or before ${appSettings.gst_filing_lock_date} cannot be edited.`);
      return;
    }
    window.vtelOpenModal(
      `Edit Purchase Header: ${bill.supplier_invoice_no || `PUR-${bill.id}`}`,
      `
      <div class="space-y-3">
        <div>
          <label class="font-semibold">Supplier Bill / Reference No</label>
          <input id="ep-ref" value="${bill.supplier_invoice_no || ''}" class="w-full mt-1 p-2" />
        </div>
        <div>
          <label class="font-semibold">Bill Date</label>
          <input id="ep-date" type="date" value="${billDate}" class="w-full mt-1 p-2" />
        </div>
        <div>
          <label class="font-semibold">Mandatory Edit Reason (Audit Trail) *</label>
          <input id="ep-reason" placeholder="e.g., Corrected supplier challan number" class="w-full mt-1 p-2" />
        </div>
        <button id="ep-save-btn" type="button" class="w-full bg-indigo-600 hover:bg-indigo-700 text-white font-semibold py-2 rounded-lg">Save Purchase Changes</button>
      </div>`
    );

    document.getElementById('ep-save-btn')?.addEventListener('click', async () => {
      const reason = document.getElementById('ep-reason').value.trim();
      if (!reason) return alert('Mandatory edit reason is required.');
      if (supabase && isConfigured()) {
        const { error } = await supabase
          .from('purchase_invoices')
          .update({
            supplier_invoice_no: document.getElementById('ep-ref').value.trim(),
            bill_date: document.getElementById('ep-date').value,
            revision_no: Number(bill.revision_no || 0) + 1,
            last_edited_at: new Date().toISOString(),
            last_edit_reason: reason
          })
          .eq('id', bill.id);
        if (error) return alert(error.message);
      }
      window.vtelCloseModal();
      await reloadPurchases();
      render();
    });
  }

  async function voidPurchaseBill(bill) {
    const billDate = String(bill.bill_date || bill.created_at || '').slice(0, 10);
    if (appSettings.gst_filing_lock_date && billDate <= appSettings.gst_filing_lock_date) {
      alert(`Period Locked: Purchases on or before ${appSettings.gst_filing_lock_date} cannot be voided.`);
      return;
    }
    const reason = prompt(`Void / Delete Purchase ${bill.supplier_invoice_no || bill.id} and reverse stock & supplier payable? Enter mandatory reason:`);
    if (!reason || !reason.trim()) return;

    if (supabase && isConfigured()) {
      for (const line of bill.purchase_items || []) {
        const prod = catalog.find((p) => Number(p.id) === Number(line.product_id));
        if (prod) {
          const nextStk = Number(prod.actual_stock_qty ?? prod.stock_qty ?? 0) - Number(line.qty || 0);
          await supabase.from('products').update({ actual_stock_qty: nextStk }).eq('id', prod.id);
        }
      }
      const sup = suppliers.find((s) => Number(s.id) === Number(bill.supplier_id));
      if (sup) {
        const nextPayable = Number(sup.current_payable || 0) - Number(bill.total_amount || 0);
        await supabase.from('suppliers').update({ current_payable: nextPayable }).eq('id', sup.id);
      }
      await supabase
        .from('purchase_invoices')
        .update({
          total_amount: 0,
          last_edited_at: new Date().toISOString(),
          last_edit_reason: `VOIDED: ${reason.trim()}`
        })
        .eq('id', bill.id);
    }

    if (typeof refreshCatalog === 'function') await refreshCatalog();
    await Promise.all([reloadSuppliers(), reloadPurchases()]);
    render();
  }

  // --- SALES INVOICE VIEW / CONTROLLED EDIT / VOID MODALS ---
  function openSalesInvoiceViewModal(inv) {
    const lines = inv.invoice_items || [];
    window.vtelOpenModal(
      `Sales Memo / Invoice: ${inv.invoice_no}`,
      `
      <div class="grid grid-cols-2 gap-3 section-box">
        <div><span class="text-slate-500">Customer:</span> <strong>${inv.customers?.shop_name || 'Walk-in'}</strong></div>
        <div><span class="text-slate-500">Date:</span> <strong>${String(inv.created_at || '').slice(0, 16).replace('T', ' ')}</strong></div>
        <div><span class="text-slate-500">Net Payable:</span> <strong>₹${Number(inv.net_payable || 0).toFixed(2)}</strong></div>
        <div><span class="text-slate-500">Paid Amount:</span> <strong>₹${Number(inv.paid_amount || 0).toFixed(2)}</strong></div>
        ${inv.last_edit_reason ? `<div class="col-span-2 text-amber-700 dark:text-amber-300"><strong>Revision ${inv.revision_no}:</strong> ${inv.last_edit_reason}</div>` : ''}
      </div>
      <div class="table-shell">
        <table class="text-xs text-left tabular-nums">
          <thead><tr><th>Item</th><th class="text-center">Qty</th><th class="text-right">Rate (₹)</th><th class="text-right">Subtotal</th></tr></thead>
          <tbody>
            ${lines
              .map(
                (l) => `<tr>
                  <td>${l.product_name}</td>
                  <td class="text-center">${l.qty}</td>
                  <td class="text-right">₹${Number(l.unit_price || 0).toFixed(2)}</td>
                  <td class="text-right font-bold">₹${Number(l.subtotal || 0).toFixed(2)}</td>
                </tr>`
              )
              .join('')}
          </tbody>
        </table>
      </div>
      <div class="flex justify-end gap-2">
        <button id="siv-print-btn" type="button" class="bg-indigo-600 hover:bg-indigo-700 text-white font-semibold px-4 py-2 rounded-lg">Reprint 80mm Memo</button>
      </div>`
    );
    document.getElementById('siv-print-btn')?.addEventListener('click', () => {
      triggerPrintHtml(
        buildCounterMemoHtml(
          {
            memoNo: inv.invoice_no,
            dateStr: String(inv.created_at || '').slice(0, 10),
            customerName: inv.customers?.shop_name || 'Walk-in',
            customerPhone: inv.customers?.phone || '',
            lines: lines.map((l) => ({
              name: l.product_name,
              qty: l.qty,
              unit_price: Number(l.unit_price || 0),
              netLine: Number(l.subtotal || 0)
            })),
            rawSubtotal: Number(inv.gross_amount || 0),
            totalSavings: Number(inv.discount || 0),
            netPayable: Number(inv.net_payable || 0),
            paidAmount: Number(inv.paid_amount || 0)
          },
          appSettings
        )
      );
    });
  }

  function openSalesInvoiceEditModal(inv) {
    const invDate = String(inv.created_at || '').slice(0, 10);
    if (appSettings.gst_filing_lock_date && invDate <= appSettings.gst_filing_lock_date) {
      alert(`Period Locked: Invoices on or before ${appSettings.gst_filing_lock_date} cannot be edited.`);
      return;
    }

    const draftLines = (inv.invoice_items || []).map((l) => ({
      product_id: l.product_id,
      name: l.product_name,
      qty: Number(l.qty || 1),
      actual_price: Number(l.unit_price || 0)
    }));

    const drawEditModal = () => {
      window.vtelOpenModal(
        `Controlled Invoice Edit: ${inv.invoice_no} (Rev ${inv.revision_no || 0})`,
        `
        <div class="table-shell">
          <table class="text-xs text-left tabular-nums">
            <thead><tr><th>Item</th><th class="text-center w-20">Qty</th><th class="text-right w-24">Rate (₹)</th><th class="text-right">Action</th></tr></thead>
            <tbody>
              ${draftLines
                .map(
                  (l, idx) => `
                  <tr>
                    <td class="font-medium">${l.name}</td>
                    <td class="text-center"><input data-idx="${idx}" type="number" value="${l.qty}" class="ei-qty w-16 text-center p-1" /></td>
                    <td class="text-right"><input data-idx="${idx}" type="number" step="0.01" value="${l.actual_price}" class="ei-rate w-20 text-right p-1" /></td>
                    <td class="text-right"><button data-idx="${idx}" type="button" class="ei-del surface-muted px-2 py-1 rounded text-rose-700 font-semibold">Delete</button></td>
                  </tr>`
                )
                .join('')}
            </tbody>
          </table>
        </div>
        <div class="grid grid-cols-2 gap-3 section-box">
          <div>
            <label class="font-semibold">Invoice Discount (₹)</label>
            <input id="ei-disc" type="number" step="0.01" value="${Number(inv.discount || 0)}" class="w-full mt-1 p-2" />
          </div>
          <div>
            <label class="font-semibold">Paid Amount (₹)</label>
            <input id="ei-paid" type="number" step="0.01" value="${Number(inv.paid_amount || 0)}" class="w-full mt-1 p-2" />
          </div>
          <div class="col-span-2">
            <label class="font-semibold">Mandatory Edit Reason (Audit Log) *</label>
            <input id="ei-reason" placeholder="e.g., Customer returned 1 combo / rate corrected" class="w-full mt-1 p-2" />
          </div>
        </div>
        <button id="ei-commit-btn" type="button" class="w-full bg-indigo-600 hover:bg-indigo-700 text-white font-bold py-2.5 rounded-lg">
          Commit Revision & Adjust Stock/Khata
        </button>`
      );

      document.querySelectorAll('.ei-qty').forEach((inp) =>
        inp.addEventListener('change', () => {
          draftLines[Number(inp.dataset.idx)].qty = parseInt(inp.value, 10) || 0;
        })
      );
      document.querySelectorAll('.ei-rate').forEach((inp) =>
        inp.addEventListener('change', () => {
          draftLines[Number(inp.dataset.idx)].actual_price = parseFloat(inp.value) || 0;
        })
      );
      document.querySelectorAll('.ei-del').forEach((btn) =>
        btn.addEventListener('click', () => {
          draftLines.splice(Number(btn.dataset.idx), 1);
          drawEditModal();
        })
      );

      document.getElementById('ei-commit-btn')?.addEventListener('click', async () => {
        const reason = document.getElementById('ei-reason').value.trim();
        if (!reason) return alert('Mandatory edit reason is required.');
        if (supabase && isConfigured()) {
          const { error } = await supabase.rpc('edit_saved_invoice', {
            p_invoice_id: inv.id,
            p_new_items: draftLines.filter((x) => x.qty !== 0),
            p_new_discount: parseFloat(document.getElementById('ei-disc').value) || 0,
            p_new_paid_amount: parseFloat(document.getElementById('ei-paid').value) || 0,
            p_edit_reason: reason,
            p_edited_by_role: session.role
          });
          if (error) return alert(error.message);
        }
        window.vtelCloseModal();
        if (typeof refreshCatalog === 'function') await refreshCatalog();
        await reloadSalesInvoices();
        render();
      });
    };

    drawEditModal();
  }

  async function voidSalesInvoice(inv) {
    const reason = prompt(`Void / Delete Sales Invoice ${inv.invoice_no} and restore stock & Khata? Enter mandatory reason:`);
    if (!reason || !reason.trim()) return;
    if (supabase && isConfigured()) {
      const { error } = await supabase.rpc('edit_saved_invoice', {
        p_invoice_id: inv.id,
        p_new_items: [],
        p_new_discount: 0,
        p_new_paid_amount: 0,
        p_edit_reason: `VOIDED: ${reason.trim()}`,
        p_edited_by_role: session.role
      });
      if (error) return alert(error.message);
    }
    if (typeof refreshCatalog === 'function') await refreshCatalog();
    await reloadSalesInvoices();
    render();
  }

  // --- MAIN WORKSPACE RENDER ---
  function render() {
    ws.innerHTML = `
      <div class="surface-card rounded-xl p-5 space-y-4">
        <!-- SUB-TAB BAR (STRICTLY SCOPED TO STOCK OR PURCHASE) -->
        <div class="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-slate-200 dark:border-slate-700">
          <div class="flex flex-wrap gap-1.5">
            ${allowedTabs
              .map(
                (t) => `
              <button data-tab="${t.id}" type="button" class="sp-tab px-3.5 py-1.5 rounded-lg text-xs font-semibold border transition ${
                activeTab === t.id
                  ? 'bg-indigo-600 text-white border-indigo-600 shadow-2xs'
                  : 'surface-muted hover:border-indigo-400'
              }">${t.label}</button>`
              )
              .join('')}
          </div>
          <span class="text-[11px] font-semibold px-2.5 py-1 rounded surface-muted">
            ${resolvedScope === 'stock' ? `Catalog: ${catalog.length} Active SKUs` : `Suppliers: ${suppliers.length} • Bills: ${purchaseBills.length}`}
          </span>
        </div>

        <div id="sp-tab-body" class="space-y-4 text-xs"></div>
      </div>`;

    ws.querySelectorAll('.sp-tab').forEach((btn) =>
      btn.addEventListener('click', () => {
        activeTab = btn.dataset.tab;
        render();
      })
    );

    const body = document.getElementById('sp-tab-body');

    // TAB 1: ITEM & PRICE MASTER (CATEGORY-GROUPED + VIEW/EDIT/DELETE)
    if (activeTab === 'items') {
      const tokens = itemQuery.trim().toLowerCase().split(/\s+/).filter(Boolean);
      const searched = catalog.filter((p) => {
        if (!tokens.length) return true;
        const hay = `${p.sku_barcode} ${p.model_name} ${p.company} ${p.category} ${p.variant_grade} ${p.colour}`.toLowerCase();
        return tokens.every((t) => hay.includes(t));
      });
      const grouped = groupByCategory(searched.slice(0, 120));
      const visibleGroups =
        itemCatFilter === 'ALL' ? grouped : grouped.filter((g) => g.category === itemCatFilter);

      body.innerHTML = `
        <div class="section-box flex flex-wrap items-center justify-between gap-2">
          <div class="flex flex-wrap items-center gap-2 flex-1 min-w-[260px]">
            <input id="item-master-search" value="${itemQuery}" placeholder="Search model, barcode, brand, or grade..." class="px-3 py-1.5 text-xs flex-1 min-w-[220px]" />
            <select id="item-cat-select" class="px-2.5 py-1.5 text-xs font-semibold">
              <option value="ALL">All Categories (${searched.length})</option>
              ${grouped.map((g) => `<option value="${g.category}" ${itemCatFilter === g.category ? 'selected' : ''}>${g.category} (${g.rows.length})</option>`).join('')}
            </select>
          </div>
          ${canModify ? `<button id="btn-new-item" type="button" class="bg-indigo-600 hover:bg-indigo-700 text-white font-semibold px-3.5 py-1.5 rounded-lg">+ New Item</button>` : ''}
        </div>

        <div class="space-y-4">
          ${
            visibleGroups.length === 0
              ? `<div class="section-box text-center text-slate-500 py-8">No items match your filter.</div>`
              : visibleGroups
                  .map(
                    (g) => `
                  <div class="table-shell overflow-x-auto">
                    <div class="px-3.5 py-2 bg-indigo-50/90 dark:bg-indigo-950/60 border-b border-slate-200 dark:border-slate-700 flex items-center justify-between">
                      <span class="font-bold text-indigo-700 dark:text-indigo-300">${g.category}</span>
                      <span class="text-[11px] font-semibold text-slate-500">${g.rows.length} item(s)</span>
                    </div>
                    <table class="text-xs text-left tabular-nums">
                      <thead>
                        <tr>
                          <th>Barcode</th>
                          <th>Model / Variant</th>
                          <th>Brand</th>
                          <th class="text-center">Shelf Stk</th>
                          ${!isCounter ? '<th class="text-right">Cost</th><th>Tax</th>' : ''}
                          <th class="text-right">Default</th>
                          <th class="text-right">Trade B</th>
                          <th class="text-right">Retail</th>
                          <th class="text-right">Actions</th>
                        </tr>
                      </thead>
                      <tbody>
                        ${g.rows
                          .map((p) => {
                            const stk = Number(p.actual_stock_qty ?? p.stock_qty ?? 0);
                            return `
                            <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/50">
                              <td class="font-mono text-[11px]">${p.sku_barcode || '-'}</td>
                              <td class="font-semibold">${p.model_name}</td>
                              <td>${p.company || '-'}</td>
                              <td class="text-center font-bold ${stk <= 0 ? 'text-rose-600' : 'text-emerald-600'}">${stk}</td>
                              ${
                                !isCounter
                                  ? `<td class="text-right">₹${Number(p.cost_price || 0).toFixed(2)}</td>
                                     <td><span class="px-1.5 py-0.5 rounded surface-muted text-[10px]">${p.tax_category || 'NON_GST'}</span></td>`
                                  : ''
                              }
                              <td class="text-right font-bold">₹${Number(p.price_default ?? p.price_trade_b ?? 0).toFixed(2)}</td>
                              <td class="text-right">₹${Number(p.price_trade_b || 0).toFixed(2)}</td>
                              <td class="text-right">₹${Number(p.price_retail || 0).toFixed(2)}</td>
                              <td class="text-right whitespace-nowrap space-x-1">
                                <button data-id="${p.id}" type="button" class="it-view surface-muted px-2 py-1 rounded font-semibold hover:border-indigo-400">View</button>
                                ${
                                  canModify
                                    ? `<button data-id="${p.id}" type="button" class="it-edit surface-muted px-2 py-1 rounded font-semibold text-amber-700 dark:text-amber-300 hover:border-amber-400">Edit</button>
                                       <button data-id="${p.id}" type="button" class="it-del surface-muted px-2 py-1 rounded font-semibold text-rose-700 dark:text-rose-300 hover:border-rose-400">Delete</button>`
                                    : ''
                                }
                              </td>
                            </tr>`;
                          })
                          .join('')}
                      </tbody>
                    </table>
                  </div>`
                  )
                  .join('')
          }
        </div>`;

      document.getElementById('item-master-search')?.addEventListener('input', (e) => {
        itemQuery = e.target.value;
        itemCatFilter = 'ALL';
        render();
        const inp = document.getElementById('item-master-search');
        inp?.focus();
        inp?.setSelectionRange(inp.value.length, inp.value.length);
      });
      document.getElementById('item-cat-select')?.addEventListener('change', (e) => {
        itemCatFilter = e.target.value;
        render();
      });
      document.getElementById('btn-new-item')?.addEventListener('click', () => openItemFormModal(null));
      body.querySelectorAll('.it-view').forEach((b) =>
        b.addEventListener('click', () => {
          const p = catalog.find((x) => String(x.id) === String(b.dataset.id));
          if (p) openItemDetailsModal(p);
        })
      );
      body.querySelectorAll('.it-edit').forEach((b) =>
        b.addEventListener('click', () => {
          const p = catalog.find((x) => String(x.id) === String(b.dataset.id));
          if (p) openItemFormModal(p);
        })
      );
      body.querySelectorAll('.it-del').forEach((b) =>
        b.addEventListener('click', () => {
          const p = catalog.find((x) => String(x.id) === String(b.dataset.id));
          if (p) deleteOrArchiveProduct(p);
        })
      );
    }

    // TAB 2: P&L STOCK AUDIT (PHYSICAL VS SYSTEM)
    else if (activeTab === 'audit') {
      const preview = computeStockAuditPreview(auditEntries);
      body.innerHTML = `
        <div class="section-box flex flex-wrap items-center justify-between gap-2">
          <div class="flex flex-wrap items-center gap-2 flex-1">
            <input id="audit-add-search" list="audit-prod-list" placeholder="Search item to add to physical audit sheet..." class="px-3 py-1.5 text-xs flex-1 min-w-[240px]" />
            <datalist id="audit-prod-list">
              ${catalog.slice(0, 600).map((p) => `<option value="${p.model_name} [${p.sku_barcode}]"></option>`).join('')}
            </datalist>
            <button id="btn-audit-add" type="button" class="bg-indigo-600 hover:bg-indigo-700 text-white font-semibold px-3 py-1.5 rounded-lg">+ Add Row</button>
          </div>
          <input id="audit-notes-inp" value="${auditNotes}" placeholder="Audit batch note..." class="px-3 py-1.5 text-xs w-64" />
        </div>

        ${
          !isCounter
            ? `<div class="grid grid-cols-1 sm:grid-cols-3 gap-3 tabular-nums">
                <div class="kpi-box border-l-rose-500">
                  <div class="text-[10px] font-bold uppercase text-slate-500">Shortage Loss (P&L Exp)</div>
                  <div class="text-sm font-bold text-rose-600 mt-0.5">₹${Number(preview.totalShortageLoss || 0).toFixed(2)}</div>
                </div>
                <div class="kpi-box border-l-emerald-500">
                  <div class="text-[10px] font-bold uppercase text-slate-500">Surplus Gain (P&L Inc)</div>
                  <div class="text-sm font-bold text-emerald-600 mt-0.5">₹${Number(preview.totalSurplusGain || 0).toFixed(2)}</div>
                </div>
                <div class="kpi-box">
                  <div class="text-[10px] font-bold uppercase text-slate-500">Net P&L Impact</div>
                  <div class="text-sm font-bold mt-0.5">₹${Number(preview.netPnlImpact || 0).toFixed(2)}</div>
                </div>
              </div>`
            : ''
        }

        <div class="table-shell overflow-x-auto">
          <table class="text-xs text-left tabular-nums">
            <thead>
              <tr>
                <th>Barcode</th>
                <th>Model Name</th>
                <th class="text-center">System Qty</th>
                <th class="text-center w-28">Physical Count</th>
                <th class="text-center">Variance</th>
                <th class="text-right">Actions</th>
              </tr>
            </thead>
            <tbody>
              ${
                auditEntries.length === 0
                  ? `<tr><td colspan="6" class="py-8 text-center text-slate-500">Search and add items above to verify physical shelf counts.</td></tr>`
                  : auditEntries
                      .map((row, idx) => {
                        const diff = Number(row.physical_qty) - Number(row.actual_stock_qty);
                        return `
                        <tr>
                          <td>${row.sku_barcode || '-'}</td>
                          <td class="font-semibold">${row.model_name}</td>
                          <td class="text-center">${row.actual_stock_qty}</td>
                          <td class="text-center"><input data-idx="${idx}" type="number" value="${row.physical_qty}" class="aud-phys w-20 text-center p-1 font-bold" /></td>
                          <td class="text-center font-bold ${diff < 0 ? 'text-rose-600' : diff > 0 ? 'text-emerald-600' : ''}">${diff > 0 ? '+' + diff : diff}</td>
                          <td class="text-right space-x-1">
                            <button data-id="${row.product_id}" type="button" class="aud-view surface-muted px-2 py-1 rounded font-semibold">View</button>
                            <button data-idx="${idx}" type="button" class="aud-del surface-muted px-2 py-1 rounded font-semibold text-rose-700">Delete</button>
                          </td>
                        </tr>`;
                      })
                      .join('')
              }
            </tbody>
          </table>
        </div>

        ${
          canModify && auditEntries.length > 0
            ? `<div class="flex justify-end">
                <button id="btn-post-audit" type="button" class="bg-indigo-600 hover:bg-indigo-700 text-white font-bold px-4 py-2 rounded-lg">
                  Post Stock Audit & Update P&L
                </button>
              </div>`
            : ''
        }`;

      document.getElementById('audit-notes-inp')?.addEventListener('input', (e) => {
        auditNotes = e.target.value;
      });
      document.getElementById('btn-audit-add')?.addEventListener('click', () => {
        const val = document.getElementById('audit-add-search').value.trim().toLowerCase();
        const found = catalog.find(
          (p) => `${p.model_name} [${p.sku_barcode}]`.toLowerCase() === val || p.sku_barcode?.toLowerCase() === val || p.model_name?.toLowerCase() === val
        );
        if (!found) return alert('Select a valid item from the list.');
        if (!auditEntries.some((x) => x.product_id === found.id)) {
          const stk = Number(found.actual_stock_qty ?? found.stock_qty ?? 0);
          auditEntries.push({
            product_id: found.id,
            model_name: found.model_name,
            sku_barcode: found.sku_barcode,
            actual_stock_qty: stk,
            physical_qty: stk,
            cost_price: Number(found.cost_price || 0)
          });
        }
        render();
      });

      body.querySelectorAll('.aud-phys').forEach((inp) =>
        inp.addEventListener('change', () => {
          auditEntries[Number(inp.dataset.idx)].physical_qty = parseInt(inp.value, 10) || 0;
          render();
        })
      );
      body.querySelectorAll('.aud-view').forEach((b) =>
        b.addEventListener('click', () => {
          const p = catalog.find((x) => String(x.id) === String(b.dataset.id));
          if (p) openItemDetailsModal(p);
        })
      );
      body.querySelectorAll('.aud-del').forEach((b) =>
        b.addEventListener('click', () => {
          auditEntries.splice(Number(b.dataset.idx), 1);
          render();
        })
      );
      document.getElementById('btn-post-audit')?.addEventListener('click', async () => {
        if (supabase && isConfigured()) {
          const { error } = await supabase.rpc('process_stock_audit', {
            p_entries: auditEntries.map((x) => ({ product_id: x.product_id, physical_qty: x.physical_qty })),
            p_notes: auditNotes
          });
          if (error) return alert(error.message);
        }
        alert('Stock audit posted and P&L variance recorded!');
        auditEntries = [];
        if (typeof refreshCatalog === 'function') await refreshCatalog();
        render();
      });
    }

    // TAB 3: PURCHASES (NEW BILL ENTRY + SAVED PURCHASES REGISTER WITH VIEW/EDIT/DELETE)
    else if (activeTab === 'purchase') {
      const landed = calculatePurchaseLandedSummary(
        purLines,
        {
          freight: Number(purHeader.freight || 0),
          packing: Number(purHeader.packing || 0),
          hamali: Number(purHeader.hamali || 0),
          round_off: Number(purHeader.round_off || 0)
        },
        purHeader.charge_mode
      );

      const filteredBills = purchaseBills.filter((b) => {
        if (!purchaseSearch) return true;
        const hay = `${b.supplier_invoice_no || ''} ${b.suppliers?.supplier_name || ''} ${b.last_edit_reason || ''}`.toLowerCase();
        return hay.includes(purchaseSearch.toLowerCase());
      });

      body.innerHTML = `
        <!-- NEW PURCHASE ENTRY BOX -->
        <div class="section-box space-y-3">
          <div class="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-slate-200 dark:border-slate-700">
            <div>
              <h3 class="font-bold text-sm text-indigo-600 dark:text-indigo-400">New Supplier Purchase Entry</h3>
              <p class="text-[11px] text-slate-500">Auto-tags GST_FULL vs GST_PARTIAL and syncs master cost & selling prices on save.</p>
            </div>
            <button id="btn-pur-new-sup" type="button" class="bg-indigo-600 hover:bg-indigo-700 text-white font-semibold px-3 py-1.5 rounded-lg text-xs">+ New Supplier</button>
          </div>

          <div class="grid grid-cols-1 sm:grid-cols-4 gap-2.5">
            <div class="sm:col-span-2">
              <label class="font-semibold">Supplier *</label>
              <select id="pur-sup-sel" class="w-full mt-1 p-2 font-semibold">
                ${suppliers
                  .map(
                    (s) =>
                      `<option value="${s.id}" ${String(s.id) === String(purHeader.supplier_id) ? 'selected' : ''}>${s.supplier_name} (${s.market_location || 'Local'}) — Due: ₹${Number(s.current_payable || 0).toFixed(0)}</option>`
                  )
                  .join('')}
              </select>
            </div>
            <div>
              <label class="font-semibold">Supplier Bill / Challan No</label>
              <input id="pur-bill-no" value="${purHeader.supplier_invoice_no}" placeholder="e.g. INV-4412" class="w-full mt-1 p-2" />
            </div>
            <div>
              <label class="font-semibold">Bill Date</label>
              <input id="pur-bill-date" type="date" value="${purHeader.bill_date}" class="w-full mt-1 p-2" />
            </div>
          </div>

          <div class="flex flex-wrap items-center gap-2">
            <input id="pur-item-search" list="pur-prod-datalist" placeholder="Search item by model or barcode to add to purchase bill..." class="flex-1 min-w-[240px] px-3 py-2 text-xs" />
            <datalist id="pur-prod-datalist">
              ${catalog.slice(0, 800).map((p) => `<option value="${p.model_name} [${p.sku_barcode}]"></option>`).join('')}
            </datalist>
            <button id="btn-pur-add-line" type="button" class="bg-indigo-600 hover:bg-indigo-700 text-white font-semibold px-3.5 py-2 rounded-lg">+ Add Item</button>
          </div>

          <div class="table-shell overflow-x-auto">
            <table class="text-xs text-left tabular-nums">
              <thead>
                <tr>
                  <th>Model / SKU</th>
                  <th class="text-center w-16">Qty</th>
                  <th class="text-right w-24">Cost (₹)</th>
                  <th class="w-24">Tax Mode</th>
                  <th class="text-right w-24">Default ₹</th>
                  <th class="text-right w-24">GST Price ₹</th>
                  <th class="text-right">Landed Cost</th>
                  <th class="text-right">Action</th>
                </tr>
              </thead>
              <tbody>
                ${
                  purLines.length === 0
                    ? `<tr><td colspan="8" class="py-5 text-center text-slate-500">Add purchased items above to build the supplier bill.</td></tr>`
                    : purLines
                        .map((l, idx) => {
                          const landedUnit = landed.items?.[idx]?.landed_unit_cost ?? l.purchase_rate;
                          const isGst = l.tax_mode === 'GST';
                          return `
                          <tr>
                            <td class="font-semibold">${l.model_name}<div class="text-[10px] text-slate-500">${l.sku_barcode}</div></td>
                            <td class="text-center"><input data-idx="${idx}" type="number" value="${l.qty}" class="pl-qty w-14 text-center p-1 font-bold" /></td>
                            <td class="text-right"><input data-idx="${idx}" type="number" step="0.01" value="${l.purchase_rate}" class="pl-cost w-20 text-right p-1" /></td>
                            <td>
                              <select data-idx="${idx}" class="pl-tax p-1 text-[11px] font-semibold">
                                <option value="NON_GST" ${!isGst ? 'selected' : ''}>Non-GST</option>
                                <option value="GST" ${isGst ? 'selected' : ''}>GST</option>
                              </select>
                            </td>
                            <td class="text-right"><input data-idx="${idx}" type="number" step="0.01" value="${l.price_default}" class="pl-def w-20 text-right p-1" /></td>
                            <td class="text-right">
                              <input data-idx="${idx}" type="number" step="0.01" value="${isGst ? l.gst_price : ''}" ${!isGst ? 'disabled placeholder="—"' : ''} class="pl-gst w-20 text-right p-1 disabled:opacity-40" />
                            </td>
                            <td class="text-right font-bold text-indigo-600 dark:text-indigo-400">₹${Number(landedUnit).toFixed(2)}</td>
                            <td class="text-right"><button data-idx="${idx}" type="button" class="pl-del surface-muted px-2 py-1 rounded text-rose-700 font-semibold">Delete</button></td>
                          </tr>`;
                        })
                        .join('')
                }
              </tbody>
            </table>
          </div>

          <div class="grid grid-cols-2 sm:grid-cols-5 gap-2.5 items-end">
            <div><label class="font-semibold">Freight (₹)</label><input id="pur-freight" type="number" step="0.01" value="${purHeader.freight}" class="w-full mt-1 p-1.5" /></div>
            <div><label class="font-semibold">Packing (₹)</label><input id="pur-packing" type="number" step="0.01" value="${purHeader.packing}" class="w-full mt-1 p-1.5" /></div>
            <div><label class="font-semibold">Hamali (₹)</label><input id="pur-hamali" type="number" step="0.01" value="${purHeader.hamali}" class="w-full mt-1 p-1.5" /></div>
            <div>
              <label class="font-semibold">Charges Handling</label>
              <select id="pur-chg-mode" class="w-full mt-1 p-1.5">
                <option value="APPORTION_TO_COST" ${purHeader.charge_mode === 'APPORTION_TO_COST' ? 'selected' : ''}>Add to Landed Cost</option>
                <option value="EXPENSE_SEPARATELY" ${purHeader.charge_mode === 'EXPENSE_SEPARATELY' ? 'selected' : ''}>Book as Expense</option>
              </select>
            </div>
            <div class="flex flex-col items-end justify-between">
              <div class="text-right font-bold text-sm mb-1">Bill Total: ₹${Number(landed.netPayable || 0).toFixed(2)}</div>
              <button id="btn-save-purchase" type="button" class="w-full bg-indigo-600 hover:bg-indigo-700 text-white font-bold py-2 px-3 rounded-lg">Save Purchase Bill</button>
            </div>
          </div>
        </div>

        <!-- SAVED PURCHASES REGISTER (WITH VIEW / EDIT / DELETE) -->
        <div class="space-y-2.5 pt-2">
          <div class="flex flex-wrap justify-between items-center gap-2">
            <h3 class="font-bold text-sm text-slate-700 dark:text-slate-200">Saved Purchase Bills Register (${filteredBills.length})</h3>
            <input id="pur-reg-search" value="${purchaseSearch}" placeholder="Search Bill No or Supplier..." class="px-3 py-1.5 text-xs w-64" />
          </div>
          <div class="table-shell overflow-x-auto">
            <table class="text-xs text-left tabular-nums">
              <thead>
                <tr>
                  <th>Bill / Ref No</th>
                  <th>Date</th>
                  <th>Supplier</th>
                  <th class="text-center">Lines</th>
                  <th class="text-right">Net Payable</th>
                  <th>Status</th>
                  <th class="text-right">Actions</th>
                </tr>
              </thead>
              <tbody>
                ${
                  filteredBills.length === 0
                    ? `<tr><td colspan="7" class="py-6 text-center text-slate-500">No saved purchase bills found.</td></tr>`
                    : filteredBills
                        .map((b) => {
                          const isVoid = String(b.last_edit_reason || '').startsWith('VOIDED:');
                          return `
                          <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/50 ${isVoid ? 'opacity-60' : ''}">
                            <td class="font-semibold">${b.supplier_invoice_no || `PUR-${b.id}`}</td>
                            <td>${String(b.bill_date || b.created_at || '').slice(0, 10)}</td>
                            <td>${b.suppliers?.supplier_name || '-'}</td>
                            <td class="text-center">${(b.purchase_items || []).length}</td>
                            <td class="text-right font-bold">₹${Number(b.total_amount || 0).toFixed(2)}</td>
                            <td>
                              <span class="px-2 py-0.5 rounded text-[10px] font-bold border ${
                                isVoid
                                  ? 'bg-rose-50 text-rose-700 border-rose-300 dark:bg-rose-950 dark:text-rose-300'
                                  : 'bg-emerald-50 text-emerald-700 border-emerald-300 dark:bg-emerald-950 dark:text-emerald-300'
                              }">${isVoid ? 'VOID' : `ACTIVE (Rev ${b.revision_no || 0})`}</span>
                            </td>
                            <td class="text-right whitespace-nowrap space-x-1">
                              <button data-id="${b.id}" type="button" class="pur-view surface-muted px-2 py-1 rounded font-semibold hover:border-indigo-400">View</button>
                              ${
                                !isVoid
                                  ? `<button data-id="${b.id}" type="button" class="pur-edit surface-muted px-2 py-1 rounded font-semibold text-amber-700 dark:text-amber-300 hover:border-amber-400">Edit</button>
                                     <button data-id="${b.id}" type="button" class="pur-void surface-muted px-2 py-1 rounded font-semibold text-rose-700 dark:text-rose-300 hover:border-rose-400">Delete</button>`
                                  : ''
                              }
                            </td>
                          </tr>`;
                        })
                        .join('')
                }
              </tbody>
            </table>
          </div>
        </div>`;

      document.getElementById('btn-pur-new-sup')?.addEventListener('click', () =>
        openNewSupplierModal((created) => {
          purHeader.supplier_id = String(created.id);
          render();
        })
      );
      document.getElementById('pur-sup-sel')?.addEventListener('change', (e) => {
        purHeader.supplier_id = e.target.value;
      });
      document.getElementById('pur-bill-no')?.addEventListener('input', (e) => {
        purHeader.supplier_invoice_no = e.target.value;
      });
      document.getElementById('pur-bill-date')?.addEventListener('change', (e) => {
        purHeader.bill_date = e.target.value;
      });
      document.getElementById('pur-freight')?.addEventListener('change', (e) => {
        purHeader.freight = parseFloat(e.target.value) || 0;
        render();
      });
      document.getElementById('pur-packing')?.addEventListener('change', (e) => {
        purHeader.packing = parseFloat(e.target.value) || 0;
        render();
      });
      document.getElementById('pur-hamali')?.addEventListener('change', (e) => {
        purHeader.hamali = parseFloat(e.target.value) || 0;
        render();
      });
      document.getElementById('pur-chg-mode')?.addEventListener('change', (e) => {
        purHeader.charge_mode = e.target.value;
        render();
      });

      document.getElementById('btn-pur-add-line')?.addEventListener('click', () => {
        const val = document.getElementById('pur-item-search').value.trim().toLowerCase();
        const found = catalog.find(
          (p) => `${p.model_name} [${p.sku_barcode}]`.toLowerCase() === val || p.sku_barcode?.toLowerCase() === val || p.model_name?.toLowerCase() === val
        );
        if (!found) return alert('Select a valid item from the catalog list.');
        const pDef = Number(found.price_default ?? found.price_trade_b ?? 0);
        const isGst = found.tax_category && found.tax_category !== 'NON_GST';
        purLines.push({
          product_id: found.id,
          model_name: found.model_name,
          sku_barcode: found.sku_barcode,
          qty: 1,
          purchase_rate: Number(found.cost_price || 0),
          tax_mode: isGst ? 'GST' : 'NON_GST',
          price_default: pDef,
          gst_price: isGst ? Number(found.gst_official_price || pDef) : 0
        });
        render();
      });

      body.querySelectorAll('.pl-qty').forEach((inp) =>
        inp.addEventListener('change', () => {
          purLines[Number(inp.dataset.idx)].qty = Math.max(1, parseInt(inp.value, 10) || 1);
          render();
        })
      );
      body.querySelectorAll('.pl-cost').forEach((inp) =>
        inp.addEventListener('change', () => {
          purLines[Number(inp.dataset.idx)].purchase_rate = Math.max(0, parseFloat(inp.value) || 0);
          render();
        })
      );
      body.querySelectorAll('.pl-tax').forEach((sel) =>
        sel.addEventListener('change', () => {
          const line = purLines[Number(sel.dataset.idx)];
          line.tax_mode = sel.value;
          line.gst_price = sel.value === 'GST' ? line.price_default : 0;
          render();
        })
      );
      body.querySelectorAll('.pl-def').forEach((inp) =>
        inp.addEventListener('change', () => {
          const line = purLines[Number(inp.dataset.idx)];
          const oldDef = line.price_default;
          line.price_default = Math.max(0, parseFloat(inp.value) || 0);
          if (line.tax_mode === 'GST' && (line.gst_price === 0 || line.gst_price === oldDef)) {
            line.gst_price = line.price_default;
          }
          render();
        })
      );
      body.querySelectorAll('.pl-gst').forEach((inp) =>
        inp.addEventListener('change', () => {
          purLines[Number(inp.dataset.idx)].gst_price = Math.max(0, parseFloat(inp.value) || 0);
          render();
        })
      );
      body.querySelectorAll('.pl-del').forEach((btn) =>
        btn.addEventListener('click', () => {
          purLines.splice(Number(btn.dataset.idx), 1);
          render();
        })
      );

      document.getElementById('btn-save-purchase')?.addEventListener('click', async () => {
        if (!purLines.length) return alert('Add at least one item to the purchase bill.');
        for (const l of purLines) {
          if (l.tax_mode === 'GST' && (l.gst_price <= 0 || l.gst_price > l.price_default)) {
            return alert(`Invalid GST Price on "${l.model_name}": must be > 0 and <= Default Price (₹${l.price_default}).`);
          }
        }

        const supId = Number(purHeader.supplier_id);
        const billNo = purHeader.supplier_invoice_no.trim() || `PUR-${Date.now().toString().slice(-6)}`;
        const totalAmt = Number(landed.netPayable || 0);

        if (supabase && isConfigured()) {
          const { data: pInv, error: pErr } = await supabase
            .from('purchase_invoices')
            .insert({
              supplier_id: supId,
              supplier_invoice_no: billNo,
              bill_date: purHeader.bill_date,
              total_amount: totalAmt,
              additional_charges: {
                freight: purHeader.freight,
                packing: purHeader.packing,
                hamali: purHeader.hamali,
                mode: purHeader.charge_mode
              }
            })
            .select()
            .single();
          if (pErr) return alert(pErr.message);

          for (let i = 0; i < purLines.length; i++) {
            const l = purLines[i];
            const finalCost = Number(landed.items?.[i]?.landed_unit_cost ?? l.purchase_rate);
            const taxCategory =
              l.tax_mode === 'NON_GST'
                ? 'NON_GST'
                : l.gst_price < l.price_default
                ? 'GST_PARTIAL'
                : 'GST_FULL';

            await supabase.from('purchase_items').insert({
              purchase_id: pInv.id,
              product_id: l.product_id,
              product_name: l.model_name,
              qty: l.qty,
              purchase_rate: finalCost,
              subtotal: l.qty * l.purchase_rate
            });

            const existingProd = catalog.find((p) => Number(p.id) === Number(l.product_id));
            const nextStk = Number(existingProd?.actual_stock_qty ?? existingProd?.stock_qty ?? 0) + l.qty;
            await supabase
              .from('products')
              .update({
                actual_stock_qty: nextStk,
                cost_price: finalCost,
                tax_category: taxCategory,
                price_default: l.price_default,
                gst_official_price: taxCategory === 'GST_PARTIAL' ? l.gst_price : 0
              })
              .eq('id', l.product_id);
          }

          const sup = suppliers.find((s) => Number(s.id) === supId);
          if (sup) {
            await supabase
              .from('suppliers')
              .update({ current_payable: Number(sup.current_payable || 0) + totalAmt })
              .eq('id', supId);
          }
        }

        alert(`Purchase Bill ${billNo} saved (₹${totalAmt.toFixed(2)})!`);
        purLines = [];
        purHeader.supplier_invoice_no = '';
        purHeader.freight = 0;
        purHeader.packing = 0;
        purHeader.hamali = 0;
        if (typeof refreshCatalog === 'function') await refreshCatalog();
        await Promise.all([reloadSuppliers(), reloadPurchases()]);
        render();
      });

      document.getElementById('pur-reg-search')?.addEventListener('input', (e) => {
        purchaseSearch = e.target.value;
        render();
        const inp = document.getElementById('pur-reg-search');
        inp?.focus();
        inp?.setSelectionRange(inp.value.length, inp.value.length);
      });

      body.querySelectorAll('.pur-view').forEach((b) =>
        b.addEventListener('click', () => {
          const bill = purchaseBills.find((x) => String(x.id) === String(b.dataset.id));
          if (bill) openPurchaseDetailsModal(bill);
        })
      );
      body.querySelectorAll('.pur-edit').forEach((b) =>
        b.addEventListener('click', () => {
          const bill = purchaseBills.find((x) => String(x.id) === String(b.dataset.id));
          if (bill) openPurchaseEditModal(bill);
        })
      );
      body.querySelectorAll('.pur-void').forEach((b) =>
        b.addEventListener('click', () => {
          const bill = purchaseBills.find((x) => String(x.id) === String(b.dataset.id));
          if (bill) voidPurchaseBill(bill);
        })
      );
    }

    // TAB 4: CONTROLLED SALES INVOICE EDITS (WITH VIEW / EDIT / DELETE)
    else if (activeTab === 'edit-inv') {
      const filteredSales = salesInvoices.filter((inv) => {
        if (!invSearch) return true;
        const hay = `${inv.invoice_no || ''} ${inv.customers?.shop_name || ''} ${inv.customers?.phone || ''}`.toLowerCase();
        return hay.includes(invSearch.toLowerCase());
      });

      body.innerHTML = `
        <div class="section-box flex flex-wrap justify-between items-center gap-2">
          <div>
            <h3 class="font-bold text-sm text-indigo-600 dark:text-indigo-400">Saved Sales Memos & Controlled Invoice Edits</h3>
            <p class="text-[11px] text-slate-500">Preserves original invoice numbers, enforces GST filing lock dates, and logs before/after snapshots.</p>
          </div>
          <input id="sales-inv-search" value="${invSearch}" placeholder="Search Invoice No / Customer..." class="px-3 py-1.5 text-xs w-64" />
        </div>

        <div class="table-shell overflow-x-auto">
          <table class="text-xs text-left tabular-nums">
            <thead>
              <tr>
                <th>Invoice / Memo No</th>
                <th>Date</th>
                <th>Customer</th>
                <th class="text-right">Net Payable</th>
                <th class="text-right">Paid</th>
                <th>Revision</th>
                <th class="text-right">Actions</th>
              </tr>
            </thead>
            <tbody>
              ${
                filteredSales.length === 0
                  ? `<tr><td colspan="7" class="py-8 text-center text-slate-500">No saved sales invoices found.</td></tr>`
                  : filteredSales
                      .map((inv) => {
                        const isVoid = String(inv.last_edit_reason || '').startsWith('VOIDED:');
                        return `
                        <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/50 ${isVoid ? 'opacity-60' : ''}">
                          <td class="font-semibold">${inv.invoice_no}</td>
                          <td>${String(inv.created_at || '').slice(0, 16).replace('T', ' ')}</td>
                          <td>${inv.customers?.shop_name || 'Walk-in'}</td>
                          <td class="text-right font-bold">₹${Number(inv.net_payable || 0).toFixed(2)}</td>
                          <td class="text-right">₹${Number(inv.paid_amount || 0).toFixed(2)}</td>
                          <td>
                            <span class="px-2 py-0.5 rounded text-[10px] font-bold border ${
                              isVoid
                                ? 'bg-rose-50 text-rose-700 border-rose-300 dark:bg-rose-950 dark:text-rose-300'
                                : 'surface-muted'
                            }">${isVoid ? 'VOID' : `Rev ${inv.revision_no || 0}`}</span>
                          </td>
                          <td class="text-right whitespace-nowrap space-x-1">
                            <button data-id="${inv.id}" type="button" class="si-view surface-muted px-2 py-1 rounded font-semibold hover:border-indigo-400">View</button>
                            ${
                              !isVoid
                                ? `<button data-id="${inv.id}" type="button" class="si-edit surface-muted px-2 py-1 rounded font-semibold text-amber-700 dark:text-amber-300 hover:border-amber-400">Edit</button>
                                   <button data-id="${inv.id}" type="button" class="si-void surface-muted px-2 py-1 rounded font-semibold text-rose-700 dark:text-rose-300 hover:border-rose-400">Delete</button>`
                                : ''
                            }
                          </td>
                        </tr>`;
                      })
                      .join('')
              }
            </tbody>
          </table>
        </div>`;

      document.getElementById('sales-inv-search')?.addEventListener('input', (e) => {
        invSearch = e.target.value;
        render();
        const inp = document.getElementById('sales-inv-search');
        inp?.focus();
        inp?.setSelectionRange(inp.value.length, inp.value.length);
      });

      body.querySelectorAll('.si-view').forEach((b) =>
        b.addEventListener('click', () => {
          const inv = salesInvoices.find((x) => String(x.id) === String(b.dataset.id));
          if (inv) openSalesInvoiceViewModal(inv);
        })
      );
      body.querySelectorAll('.si-edit').forEach((b) =>
        b.addEventListener('click', () => {
          const inv = salesInvoices.find((x) => String(x.id) === String(b.dataset.id));
          if (inv) openSalesInvoiceEditModal(inv);
        })
      );
      body.querySelectorAll('.si-void').forEach((b) =>
        b.addEventListener('click', () => {
          const inv = salesInvoices.find((x) => String(x.id) === String(b.dataset.id));
          if (inv) voidSalesInvoice(inv);
        })
      );
    }
  }

  render();
}