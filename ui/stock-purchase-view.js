import { supabase, isConfigured } from '../config/supabase.js';
import { saveProductItem, computeStockAuditPreview, submitStockAudit } from '../modules/stock.js';
import { calculatePurchaseLandedSummary, submitDirectPurchaseWithCharges } from '../modules/purchase.js';
import { editSavedInvoice } from '../modules/pos.js';

export async function renderStockPurchaseWorkspace(container, { session, catalog, refreshCatalog, initialTab = 'items' }) {
  let activeSubTab = initialTab; // 'items' | 'audit' | 'purchase' | 'edit-inv'
  let suppliers = [];
  let recentInvoices = [];
  let auditCounts = {};
  let purchaseLines = [];

  if (supabase && isConfigured()) {
    const [{ data: sups }, { data: invs }] = await Promise.all([
      supabase.from('suppliers').select('*').order('name'),
      supabase.from('invoices').select('id, invoice_no, net_payable, paid_amount, discount, revision_no, created_at, invoice_items(*)').order('id', { ascending: false }).limit(20)
    ]);
    suppliers = sups || [];
    recentInvoices = invs || [];
  }

  function draw() {
    container.innerHTML = `
      <div class="space-y-4">
        <div class="flex flex-wrap gap-2 border-b border-slate-800 pb-3">
          ${[
            ['items', 'Item & Price Editor'],
            ['audit', 'P&L Stock Audit'],
            ['purchase', 'Purchase + Charges'],
            ['edit-inv', 'Controlled Invoice Edit']
          ].map(([k, lbl]) => `
            <button data-sub="${k}" class="sub-tab px-3 py-1.5 rounded-lg text-xs font-semibold ${activeSubTab === k ? 'bg-emerald-500 text-slate-950' : 'bg-slate-900 border border-slate-800 text-slate-300'}">${lbl}</button>
          `).join('')}
        </div>
        <div id="sp-body"></div>
      </div>`;

    container.querySelectorAll('.sub-tab').forEach((b) =>
      b.addEventListener('click', () => { activeSubTab = b.dataset.sub; draw(); })
    );

    const body = container.querySelector('#sp-body');
    if (activeSubTab === 'items') drawItemEditor(body);
    else if (activeSubTab === 'audit') drawStockAudit(body);
    else if (activeSubTab === 'purchase') drawPurchaseEntry(body);
    else drawControlledInvoiceEdit(body);
  }

  // --- SUB-TAB 1: COMPLETE ITEM & ATTRIBUTE EDITOR ---
  function drawItemEditor(body) {
    body.innerHTML = `
      <div class="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <div class="bg-slate-900 border border-slate-800 rounded-xl p-4 space-y-2.5 text-xs">
          <h3 class="font-bold text-sm text-emerald-400">Add / Edit Product SKU</h3>
          <input id="it-id" type="hidden" />
          <div class="grid grid-cols-2 gap-2">
            <input id="it-sku" placeholder="Barcode / SKU *" class="bg-slate-800 border border-slate-700 rounded px-2.5 py-1.5" />
            <select id="it-cat" class="bg-slate-800 border border-slate-700 rounded px-2 py-1.5">
              ${['COMBO', 'BATTERY', 'FRAME', 'BACK CAP', 'C/C ST', 'ON/OFF ST', 'VOL ST', 'CAMERA GLASS', 'OUTER BUTTON', 'LCD FLEX', 'OUT SIM'].map((c) => `<option value="${c}">${c}</option>`).join('')}
            </select>
          </div>
          <div class="grid grid-cols-2 gap-2">
            <input id="it-company" placeholder="Company (e.g. SAMSUNG)" class="bg-slate-800 border border-slate-700 rounded px-2.5 py-1.5" />
            <input id="it-grade" placeholder="Grade (OLED / HD+ / OG)" class="bg-slate-800 border border-slate-700 rounded px-2.5 py-1.5" />
          </div>
          <div class="grid grid-cols-3 gap-2">
            <input id="it-model" placeholder="Model Name *" class="col-span-2 bg-slate-800 border border-slate-700 rounded px-2.5 py-1.5" />
            <input id="it-colour" placeholder="Colour (W)" class="bg-slate-800 border border-slate-700 rounded px-2.5 py-1.5" />
          </div>
          <div class="grid grid-cols-3 gap-2">
            <select id="it-tax" class="bg-slate-800 border border-slate-700 rounded px-2 py-1.5">
              <option value="NON_GST">NON_GST</option>
              <option value="GST_PARTIAL">GST_PARTIAL</option>
              <option value="GST_FULL">GST_FULL</option>
            </select>
            <input id="it-hsn" value="8517" placeholder="HSN" class="bg-slate-800 border border-slate-700 rounded px-2 py-1.5" />
            <input id="it-gstrate" type="number" value="18" placeholder="GST %" class="bg-slate-800 border border-slate-700 rounded px-2 py-1.5" />
          </div>
          <div class="grid grid-cols-3 gap-2 pt-1 border-t border-slate-800">
            <input id="it-cost" type="number" placeholder="Cost ₹" class="bg-slate-800 border border-slate-700 rounded px-2 py-1.5" />
            <input id="it-gst-full" type="number" placeholder="Full GST ₹" class="bg-slate-800 border border-slate-700 rounded px-2 py-1.5" />
            <input id="it-gst-part" type="number" placeholder="Partial GST ₹" class="bg-slate-800 border border-slate-700 rounded px-2 py-1.5" />
          </div>
          <div class="grid grid-cols-4 gap-1.5">
            <input id="it-pa" type="number" placeholder="Trade A" class="bg-slate-800 border border-slate-700 rounded px-2 py-1.5" />
            <input id="it-pb" type="number" placeholder="Trade B" class="bg-slate-800 border border-slate-700 rounded px-2 py-1.5" />
            <input id="it-pc" type="number" placeholder="Trade C" class="bg-slate-800 border border-slate-700 rounded px-2 py-1.5" />
            <input id="it-pr" type="number" placeholder="Retail" class="bg-slate-800 border border-slate-700 rounded px-2 py-1.5" />
          </div>
          <div class="grid grid-cols-2 gap-2">
            <input id="it-stk" type="number" placeholder="Actual Stock" class="bg-slate-800 border border-slate-700 rounded px-2 py-1.5" />
            <input id="it-stat-stk" type="number" placeholder="Statutory Stock" class="bg-slate-800 border border-slate-700 rounded px-2 py-1.5" />
          </div>
          <button id="btn-save-item" class="w-full bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold py-2 rounded-lg">Save Product SKU</button>
        </div>

        <div class="lg:col-span-2 bg-slate-900 border border-slate-800 rounded-xl p-4 space-y-2 text-xs">
          <div class="flex justify-between items-center">
            <h3 class="font-bold text-sm text-white">Catalog (${catalog.length} SKUs)</h3>
            <input id="it-filter" placeholder="Filter by model or barcode..." class="bg-slate-800 border border-slate-700 rounded px-2.5 py-1 w-56" />
          </div>
          <div class="overflow-x-auto max-h-[420px] overflow-y-auto">
            <table class="w-full text-left border-collapse">
              <thead><tr class="border-b border-slate-800 text-slate-400">
                <th class="py-1.5">SKU</th><th>Model</th><th>Cat</th><th>Tax</th><th class="text-right">Trade B</th><th class="text-right">Stock</th><th></th>
              </tr></thead>
              <tbody id="it-table-body"></tbody>
            </table>
          </div>
        </div>
      </div>`;

    const renderRows = (q = '') => {
      const filt = (catalog || []).filter((p) =>
        `${p.sku_barcode} ${p.model_name} ${p.company}`.toLowerCase().includes(q.toLowerCase())
      ).slice(0, 60);
      body.querySelector('#it-table-body').innerHTML = filt.map((p) => `
        <tr class="border-b border-slate-800/60 hover:bg-slate-800/40">
          <td class="py-1.5 font-mono text-[11px]">${p.sku_barcode}</td>
          <td class="py-1.5 font-medium">${p.model_name} <span class="text-slate-400">${p.variant_grade || ''}</span></td>
          <td>${p.category || 'COMBO'}</td>
          <td>${p.tax_category || 'NON_GST'}</td>
          <td class="text-right">₹${Number(p.price_trade_b || 0)}</td>
          <td class="text-right font-bold ${Number(p.actual_stock_qty ?? p.stock_qty) < 0 ? 'text-rose-400' : 'text-emerald-400'}">${p.actual_stock_qty ?? p.stock_qty ?? 0}</td>
          <td class="text-right"><button data-pid="${p.id}" class="edit-sku text-sky-400 hover:underline">Edit</button></td>
        </tr>`).join('');

      body.querySelectorAll('.edit-sku').forEach((btn) =>
        btn.addEventListener('click', () => {
          const p = catalog.find((x) => String(x.id) === btn.dataset.pid);
          if (!p) return;
          body.querySelector('#it-id').value = p.id;
          body.querySelector('#it-sku').value = p.sku_barcode || '';
          body.querySelector('#it-cat').value = p.category || 'COMBO';
          body.querySelector('#it-company').value = p.company || '';
          body.querySelector('#it-grade').value = p.variant_grade || '';
          body.querySelector('#it-model').value = p.model_name || '';
          body.querySelector('#it-colour').value = p.colour || '';
          body.querySelector('#it-tax').value = p.tax_category || 'NON_GST';
          body.querySelector('#it-hsn').value = p.hsn_code || '8517';
          body.querySelector('#it-gstrate').value = p.gst_rate ?? 18;
          body.querySelector('#it-cost').value = p.cost_price || 0;
          body.querySelector('#it-gst-full').value = p.gst_full_price || 0;
          body.querySelector('#it-gst-part').value = p.gst_official_price || 0;
          body.querySelector('#it-pa').value = p.price_trade_a || 0;
          body.querySelector('#it-pb').value = p.price_trade_b || 0;
          body.querySelector('#it-pc').value = p.price_trade_c || 0;
          body.querySelector('#it-pr').value = p.price_retail || 0;
          body.querySelector('#it-stk').value = p.actual_stock_qty ?? p.stock_qty ?? 0;
          body.querySelector('#it-stat-stk').value = p.statutory_stock_qty ?? 0;
        })
      );
    };

    renderRows('');
    body.querySelector('#it-filter').addEventListener('input', (e) => renderRows(e.target.value));
    body.querySelector('#btn-save-item').addEventListener('click', async () => {
      try {
        await saveProductItem({
          id: body.querySelector('#it-id').value || undefined,
          sku_barcode: body.querySelector('#it-sku').value,
          category: body.querySelector('#it-cat').value,
          company: body.querySelector('#it-company').value,
          variant_grade: body.querySelector('#it-grade').value,
          model_name: body.querySelector('#it-model').value,
          colour: body.querySelector('#it-colour').value,
          tax_category: body.querySelector('#it-tax').value,
          hsn_code: body.querySelector('#it-hsn').value,
          gst_rate: body.querySelector('#it-gstrate').value,
          cost_price: body.querySelector('#it-cost').value,
          gst_full_price: body.querySelector('#it-gst-full').value,
          gst_official_price: body.querySelector('#it-gst-part').value,
          price_trade_a: body.querySelector('#it-pa').value,
          price_trade_b: body.querySelector('#it-pb').value,
          price_trade_c: body.querySelector('#it-pc').value,
          price_retail: body.querySelector('#it-pr').value,
          actual_stock_qty: body.querySelector('#it-stk').value,
          statutory_stock_qty: body.querySelector('#it-stat-stk').value
        });
        alert('Product saved successfully.');
        if (typeof refreshCatalog === 'function') await refreshCatalog();
        draw();
      } catch (err) { alert(err.message); }
    });
  }

  // --- SUB-TAB 2: P&L STOCK AUDIT ---
  function drawStockAudit(body) {
    const entries = (catalog || []).slice(0, 40).map((p) => ({
      product_id: p.id,
      model_name: p.model_name,
      actual_stock_qty: Number(p.actual_stock_qty ?? p.stock_qty ?? 0),
      cost_price: Number(p.cost_price || 0),
      physical_qty: auditCounts[p.id] !== undefined ? auditCounts[p.id] : Number(p.actual_stock_qty ?? p.stock_qty ?? 0)
    }));
    const preview = computeStockAuditPreview(entries);

    body.innerHTML = `
      <div class="bg-slate-900 border border-slate-800 rounded-xl p-4 space-y-3 text-xs">
        <div class="flex flex-wrap justify-between items-center gap-2">
          <div>
            <h3 class="font-bold text-sm text-emerald-400">Physical vs. System Stock Audit (P&L Auto-Post)</h3>
            <p class="text-slate-400">Shortages post to <strong>Stock Shortage Loss</strong>; surpluses post to <strong>Stock Surplus Gain</strong>.</p>
          </div>
          <div class="flex gap-3 font-bold">
            <span class="text-rose-400">Loss: ₹${preview.totalShortageLoss.toFixed(2)}</span>
            <span class="text-emerald-400">Gain: ₹${preview.totalSurplusGain.toFixed(2)}</span>
            <button id="btn-post-audit" class="bg-emerald-500 text-slate-950 px-3 py-1.5 rounded-lg">Post Audit (${preview.rows.length} changes)</button>
          </div>
        </div>
        <div class="overflow-x-auto max-h-[380px] overflow-y-auto">
          <table class="w-full text-left border-collapse">
            <thead><tr class="border-b border-slate-800 text-slate-400">
              <th class="py-1.5">Model</th><th class="text-right">System Qty</th><th class="text-center">Physical Count</th><th class="text-right">Cost</th><th class="text-right">Variance</th>
            </tr></thead>
            <tbody>
              ${entries.map((e) => {
                const diff = e.physical_qty - e.actual_stock_qty;
                return `<tr class="border-b border-slate-800/60">
                  <td class="py-1.5">${e.model_name}</td>
                  <td class="text-right">${e.actual_stock_qty}</td>
                  <td class="text-center"><input data-aid="${e.product_id}" class="audit-phy w-20 text-center bg-slate-800 border border-slate-700 rounded py-1" type="number" value="${e.physical_qty}" /></td>
                  <td class="text-right">₹${e.cost_price}</td>
                  <td class="text-right font-bold ${diff < 0 ? 'text-rose-400' : diff > 0 ? 'text-emerald-400' : 'text-slate-500'}">${diff}</td>
                </tr>`;
              }).join('')}
            </tbody>
          </table>
        </div>
      </div>`;

    body.querySelectorAll('.audit-phy').forEach((inp) =>
      inp.addEventListener('change', () => {
        auditCounts[inp.dataset.aid] = Number(inp.value);
        drawStockAudit(body);
      })
    );

    body.querySelector('#btn-post-audit').addEventListener('click', async () => {
      try {
        const res = await submitStockAudit(entries, 'Physical Stock Audit');
        alert(`Stock Audit posted! Adjusted: ${res.adjusted_items ?? preview.rows.length} items.`);
        auditCounts = {};
        if (typeof refreshCatalog === 'function') await refreshCatalog();
        draw();
      } catch (err) { alert(err.message); }
    });
  }

  // --- SUB-TAB 3: PURCHASE ENTRY + ADDITIONAL CHARGES ---
  function drawPurchaseEntry(body) {
    body.innerHTML = `
      <div class="bg-slate-900 border border-slate-800 rounded-xl p-4 space-y-3 text-xs">
        <h3 class="font-bold text-sm text-emerald-400">Direct Purchase with Freight, Packing, Hamali & Round-off</h3>
        <div class="grid grid-cols-1 md:grid-cols-4 gap-2">
          <select id="pur-sup" class="bg-slate-800 border border-slate-700 rounded px-2.5 py-2">
            ${suppliers.length ? suppliers.map((s) => `<option value="${s.id}">${s.name}</option>`).join('') : '<option value="1">Default Supplier</option>'}
          </select>
          <input id="pur-bill" placeholder="Supplier Bill No" class="bg-slate-800 border border-slate-700 rounded px-2.5 py-2" />
          <select id="pur-routing" class="bg-slate-800 border border-slate-700 rounded px-2.5 py-2">
            <option value="APPORTION_TO_COST">Apportion Charges to Item Cost</option>
            <option value="INDIRECT_EXPENSE">Post Charges to Indirect Expense (P&L)</option>
          </select>
          <label class="flex items-center gap-2 px-2"><input id="pur-gst" type="checkbox" /> Official GST Bill</label>
        </div>

        <div class="grid grid-cols-1 md:grid-cols-4 gap-2 pt-2 border-t border-slate-800">
          <select id="pur-prod" class="md:col-span-2 bg-slate-800 border border-slate-700 rounded px-2 py-1.5">
            ${(catalog || []).slice(0, 80).map((p) => `<option value="${p.id}">${p.model_name} (${p.sku_barcode})</option>`).join('')}
          </select>
          <input id="pur-qty" type="number" value="1" placeholder="Qty" class="bg-slate-800 border border-slate-700 rounded px-2 py-1.5" />
          <div class="flex gap-1.5">
            <input id="pur-rate" type="number" placeholder="Rate ₹" class="flex-1 bg-slate-800 border border-slate-700 rounded px-2 py-1.5" />
            <button id="btn-add-pline" class="bg-sky-600 text-white px-3 rounded font-bold">+ Add</button>
          </div>
        </div>

        <div id="pur-lines" class="space-y-1">
          ${purchaseLines.map((l, i) => `<div class="flex justify-between bg-slate-800 px-3 py-1.5 rounded"><span>${l.name} — ${l.qty} × ₹${l.purchase_rate}</span><button data-pi="${i}" class="del-pline text-rose-400">✕</button></div>`).join('')}
        </div>

        <div class="grid grid-cols-2 md:grid-cols-5 gap-2 pt-2 border-t border-slate-800">
          <input id="chg-freight" type="number" placeholder="Freight ₹" class="bg-slate-800 border border-slate-700 rounded px-2 py-1.5" />
          <input id="chg-packing" type="number" placeholder="Packing ₹" class="bg-slate-800 border border-slate-700 rounded px-2 py-1.5" />
          <input id="chg-hamali" type="number" placeholder="Hamali ₹" class="bg-slate-800 border border-slate-700 rounded px-2 py-1.5" />
          <input id="chg-round" type="number" placeholder="Round-off ₹" class="bg-slate-800 border border-slate-700 rounded px-2 py-1.5" />
          <button id="btn-save-pur" class="bg-emerald-500 text-slate-950 font-bold rounded py-1.5">Save Purchase</button>
        </div>
      </div>`;

    body.querySelector('#btn-add-pline').addEventListener('click', () => {
      const sel = body.querySelector('#pur-prod');
      const qty = Number(body.querySelector('#pur-qty').value || 0);
      const rate = Number(body.querySelector('#pur-rate').value || 0);
      if (qty <= 0 || rate <= 0) return alert('Enter valid qty and rate.');
      purchaseLines.push({ product_id: Number(sel.value), name: sel.options[sel.selectedIndex]?.text || 'Item', qty, purchase_rate: rate });
      drawPurchaseEntry(body);
    });
    body.querySelectorAll('.del-pline').forEach((b) =>
      b.addEventListener('click', () => { purchaseLines.splice(Number(b.dataset.pi), 1); drawPurchaseEntry(body); })
    );
    body.querySelector('#btn-save-pur').addEventListener('click', async () => {
      try {
        const res = await submitDirectPurchaseWithCharges({
          supplierId: body.querySelector('#pur-sup').value,
          supplierBillNo: body.querySelector('#pur-bill').value,
          isOfficialGst: body.querySelector('#pur-gst').checked,
          items: purchaseLines,
          routingMode: body.querySelector('#pur-routing').value,
          charges: {
            freight: Number(body.querySelector('#chg-freight').value || 0),
            packing: Number(body.querySelector('#chg-packing').value || 0),
            hamali: Number(body.querySelector('#chg-hamali').value || 0),
            round_off: Number(body.querySelector('#chg-round').value || 0)
          }
        });
        alert(`Purchase saved! Net Payable: ₹${res.summary.netPayable.toFixed(2)}`);
        purchaseLines = [];
        if (typeof refreshCatalog === 'function') await refreshCatalog();
        draw();
      } catch (err) { alert(err.message); }
    });
  }

  // --- SUB-TAB 4: CONTROLLED EDIT OF SAVED SALES INVOICES ---
  function drawControlledInvoiceEdit(body) {
    body.innerHTML = `
      <div class="bg-slate-900 border border-slate-800 rounded-xl p-4 space-y-3 text-xs">
        <h3 class="font-bold text-sm text-amber-400">Controlled Editing of Saved Sales Invoices (Audit Logged)</h3>
        <div class="space-y-2">
          ${recentInvoices.length === 0 ? '<p class="text-slate-400">No saved invoices found.</p>' : recentInvoices.map((inv) => `
            <div class="flex flex-wrap justify-between items-center bg-slate-800/70 border border-slate-700 rounded-lg p-2.5 gap-2">
              <div>
                <span class="font-bold text-white">${inv.invoice_no}</span>
                <span class="text-slate-400 ml-2">Rev ${inv.revision_no || 0} | Net: ₹${Number(inv.net_payable || 0).toFixed(2)} | Paid: ₹${Number(inv.paid_amount || 0).toFixed(2)}</span>
              </div>
              <button data-iid="${inv.id}" class="btn-edit-inv bg-amber-500 text-slate-950 font-bold px-3 py-1 rounded">Edit Invoice</button>
            </div>`).join('')}
        </div>
      </div>`;

    body.querySelectorAll('.btn-edit-inv').forEach((btn) =>
      btn.addEventListener('click', async () => {
        const inv = recentInvoices.find((x) => String(x.id) === btn.dataset.iid);
        if (!inv) return;
        const reason = prompt(`Mandatory Edit Reason for ${inv.invoice_no}:`);
        if (!reason) return;
        const newPaid = prompt(`Updated Paid Amount (Current: ₹${inv.paid_amount}):`, inv.paid_amount);
        if (newPaid === null) return;
        try {
          const items = (inv.invoice_items || []).map((i) => ({
            product_id: i.product_id, name: i.product_name, qty: i.qty, actual_price: Number(i.unit_price)
          }));
          const res = await editSavedInvoice({
            invoiceId: inv.id,
            newItems: items,
            newDiscount: Number(inv.discount || 0),
            newPaidAmount: Number(newPaid),
            editReason: reason,
            editedByRole: session.role
          });
          alert(`Updated ${res.invoice_no} to Rev ${res.revision_no}`);
          draw();
        } catch (err) { alert(err.message); }
      })
    );
  }

  draw();
}