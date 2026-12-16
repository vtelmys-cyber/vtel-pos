import { supabase, isConfigured } from '../config/supabase.js';
import { saveAppSettings } from '../modules/settings.js';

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

// ============================================================================
// 1. GODOWNS & SMART AUTO-REORDER WORKSPACE
// ============================================================================
export async function renderGodownReorderWorkspace(
  ws,
  { session, appSettings = {}, catalog = [], refreshCatalog }
) {
  const isCounter = session?.role === 'COUNTER';
  const canModify = ['ADMIN', 'DELEGATE_ACCOUNTANT'].includes(session?.role);

  let activeTab = 'GODOWNS'; // GODOWNS | TRANSFERS | REORDER
  let godowns = [];
  let godownStock = [];
  let transfers = [];
  let excludedReorderIds = new Set();
  let customReorderOverrides = {}; // product_id -> { min_qty, order_qty }
  let reorderSearch = '';
  let reorderCatFilter = 'ALL';

  async function loadGodownData() {
    if (!supabase || !isConfigured()) {
      godowns = [{ id: 1, name: 'Main Backroom Godown', location: 'Shop Floor Rear' }];
      godownStock = [];
      transfers = [];
      return;
    }

    try {
      const [gRes, gsRes, trRes] = await Promise.all([
        supabase.from('godowns').select('*').order('name'),
        supabase.from('godown_stock').select('*, godowns(name), products(model_name, sku_barcode, category)'),
        supabase
          .from('godown_transfers')
          .select('*, godowns(name), products(model_name, sku_barcode)')
          .order('created_at', { ascending: false })
          .limit(80)
      ]);
      godowns = gRes.data || [];
      godownStock = gsRes.data || [];
      transfers = trRes.data || [];
    } catch {
      godowns = [];
      godownStock = [];
      transfers = [];
    }

    if (!godowns.length) {
      godowns = [{ id: 1, name: 'Main Backroom Godown', location: 'Shop Rear' }];
    }
  }

  await loadGodownData();

  function openGodownFormModal(existing = null) {
    const isEdit = Boolean(existing);
    window.vtelOpenModal(
      isEdit ? `Edit Godown: ${existing.name}` : 'Create New Godown / Storage Location',
      `
      <div class="space-y-3">
        <div>
          <label class="font-semibold">Godown / Warehouse Name *</label>
          <input id="gd-name" value="${existing?.name || ''}" placeholder="e.g. Upstairs Bulk Store / Godown 2" class="w-full mt-1 p-2" />
        </div>
        <div>
          <label class="font-semibold">Location / Address</label>
          <input id="gd-loc" value="${existing?.location || ''}" placeholder="e.g. 1st Floor, Main Shop" class="w-full mt-1 p-2" />
        </div>
        <button id="gd-save-btn" type="button" class="w-full bg-indigo-600 hover:bg-indigo-700 text-white font-bold py-2 rounded-lg">
          ${isEdit ? 'Save Godown Changes' : 'Create Godown'}
        </button>
      </div>`
    );

    document.getElementById('gd-save-btn')?.addEventListener('click', async () => {
      const name = document.getElementById('gd-name').value.trim();
      const location = document.getElementById('gd-loc').value.trim();
      if (!name) return alert('Godown Name is required.');

      if (supabase && isConfigured()) {
        const res = isEdit
          ? await supabase.from('godowns').update({ name, location }).eq('id', existing.id)
          : await supabase.from('godowns').insert({ name, location });
        if (res.error) return alert(res.error.message);
      }
      window.vtelCloseModal();
      await loadGodownData();
      render();
    });
  }

  function openGodownViewModal(gd) {
    const rows = godownStock.filter((s) => Number(s.godown_id) === Number(gd.id) && Number(s.qty || 0) > 0);
    window.vtelOpenModal(
      `Godown Stock Inspection: ${gd.name}`,
      `
      <div class="section-box flex justify-between items-center">
        <div><strong>Location:</strong> ${gd.location || 'Main Premises'}</div>
        <div><strong>Total Stored Units:</strong> ${rows.reduce((s, r) => s + Number(r.qty || 0), 0)} pcs</div>
      </div>
      <div class="table-shell max-h-[52vh] overflow-y-auto">
        <table class="text-xs text-left tabular-nums">
          <thead><tr><th>Barcode</th><th>Model Name</th><th>Category</th><th class="text-right">Godown Qty</th></tr></thead>
          <tbody>
            ${
              rows.length === 0
                ? `<tr><td colspan="4" class="py-6 text-center text-slate-500">No stock currently stored in this godown.</td></tr>`
                : rows
                    .map(
                      (r) => `<tr>
                        <td>${r.products?.sku_barcode || '-'}</td>
                        <td class="font-semibold">${r.products?.model_name || `SKU #${r.product_id}`}</td>
                        <td>${r.products?.category || '-'}</td>
                        <td class="text-right font-bold text-indigo-600">${r.qty}</td>
                      </tr>`
                    )
                    .join('')
            }
          </tbody>
        </table>
      </div>`
    );
  }

  function render() {
    ws.innerHTML = `
      <div class="surface-card rounded-xl p-5 space-y-4">
        <div class="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-slate-200 dark:border-slate-700">
          <div class="flex flex-wrap gap-1.5">
            <button data-tab="GODOWNS" type="button" class="gr-tab px-3.5 py-1.5 rounded-lg text-xs font-semibold border transition ${
              activeTab === 'GODOWNS' ? 'bg-indigo-600 text-white border-indigo-600' : 'surface-muted hover:border-indigo-400'
            }">Godowns & Bulk Stock (${godowns.length})</button>
            <button data-tab="TRANSFERS" type="button" class="gr-tab px-3.5 py-1.5 rounded-lg text-xs font-semibold border transition ${
              activeTab === 'TRANSFERS' ? 'bg-indigo-600 text-white border-indigo-600' : 'surface-muted hover:border-indigo-400'
            }">Inter-Godown Transfers (${transfers.length})</button>
            ${
              !isCounter
                ? `<button data-tab="REORDER" type="button" class="gr-tab px-3.5 py-1.5 rounded-lg text-xs font-semibold border transition ${
                    activeTab === 'REORDER' ? 'bg-indigo-600 text-white border-indigo-600' : 'surface-muted hover:border-indigo-400'
                  }">Smart Auto-Reorder Engine</button>`
                : ''
            }
          </div>
          <span class="text-[11px] font-semibold px-2.5 py-1 rounded surface-muted">
            Counter Shelf SKUs: ${catalog.length}
          </span>
        </div>

        <div id="gr-body" class="space-y-4 text-xs"></div>
      </div>`;

    ws.querySelectorAll('.gr-tab').forEach((b) =>
      b.addEventListener('click', () => {
        activeTab = b.dataset.tab;
        render();
      })
    );

    const body = document.getElementById('gr-body');

    // TAB 1: GODOWN MASTER & STOCK LIST
    if (activeTab === 'GODOWNS') {
      body.innerHTML = `
        <div class="section-box flex flex-wrap justify-between items-center gap-2">
          <div>
            <h3 class="font-bold text-sm text-indigo-600 dark:text-indigo-400">Godown & Storage Locations</h3>
            <p class="text-[11px] text-slate-500">Separate bulk backroom inventory from Counter POS shelf stock.</p>
          </div>
          ${canModify ? `<button id="btn-new-godown" type="button" class="bg-indigo-600 hover:bg-indigo-700 text-white font-bold px-3.5 py-1.5 rounded-lg">+ New Godown</button>` : ''}
        </div>

        <div class="table-shell overflow-x-auto">
          <table class="text-xs text-left tabular-nums">
            <thead>
              <tr>
                <th>Godown Name</th>
                <th>Location</th>
                <th class="text-center">Distinct SKUs</th>
                <th class="text-right">Total Units</th>
                <th class="text-right">Actions</th>
              </tr>
            </thead>
            <tbody>
              ${godowns
                .map((gd) => {
                  const rows = godownStock.filter((s) => Number(s.godown_id) === Number(gd.id) && Number(s.qty || 0) > 0);
                  const totalUnits = rows.reduce((s, r) => s + Number(r.qty || 0), 0);
                  return `
                  <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/50">
                    <td class="font-bold">${gd.name}</td>
                    <td>${gd.location || '—'}</td>
                    <td class="text-center">${rows.length}</td>
                    <td class="text-right font-bold text-indigo-600 dark:text-indigo-400">${totalUnits} pcs</td>
                    <td class="text-right whitespace-nowrap space-x-1">
                      <button data-id="${gd.id}" type="button" class="gd-view surface-muted px-2 py-1 rounded font-semibold hover:border-indigo-400">View</button>
                      ${
                        canModify
                          ? `<button data-id="${gd.id}" type="button" class="gd-edit surface-muted px-2 py-1 rounded font-semibold text-amber-700 dark:text-amber-300">Edit</button>
                             <button data-id="${gd.id}" type="button" class="gd-del surface-muted px-2 py-1 rounded font-semibold text-rose-700 dark:text-rose-300">Delete</button>`
                          : ''
                      }
                    </td>
                  </tr>`;
                })
                .join('')}
            </tbody>
          </table>
        </div>`;

      document.getElementById('btn-new-godown')?.addEventListener('click', () => openGodownFormModal(null));
      body.querySelectorAll('.gd-view').forEach((b) =>
        b.addEventListener('click', () => {
          const gd = godowns.find((x) => String(x.id) === String(b.dataset.id));
          if (gd) openGodownViewModal(gd);
        })
      );
      body.querySelectorAll('.gd-edit').forEach((b) =>
        b.addEventListener('click', () => {
          const gd = godowns.find((x) => String(x.id) === String(b.dataset.id));
          if (gd) openGodownFormModal(gd);
        })
      );
      body.querySelectorAll('.gd-del').forEach((b) =>
        b.addEventListener('click', async () => {
          const gd = godowns.find((x) => String(x.id) === String(b.dataset.id));
          if (!gd) return;
          const hasStock = godownStock.some((s) => Number(s.godown_id) === Number(gd.id) && Number(s.qty || 0) > 0);
          if (hasStock) return alert(`Cannot delete "${gd.name}" while it still holds stock. Transfer stock to Counter Shelf first.`);
          if (!confirm(`Delete godown "${gd.name}"?`)) return;
          if (supabase && isConfigured()) {
            const { error } = await supabase.from('godowns').delete().eq('id', gd.id);
            if (error) return alert(error.message);
          }
          await loadGodownData();
          render();
        })
      );
    }

    // TAB 2: INTER-GODOWN STOCK TRANSFERS (CREATE + VIEW / EDIT / DELETE)
    else if (activeTab === 'TRANSFERS') {
      body.innerHTML = `
        <div class="section-box space-y-3">
          <h3 class="font-bold text-sm text-indigo-600 dark:text-indigo-400">Move Stock: Godown ↔ Counter Shelf</h3>
          <div class="grid grid-cols-1 sm:grid-cols-5 gap-2.5 items-end">
            <div class="sm:col-span-2">
              <label class="font-semibold">Item / SKU *</label>
              <input id="tr-item-inp" list="tr-prod-list" placeholder="Search model or barcode..." class="w-full mt-1 p-2" />
              <datalist id="tr-prod-list">
                ${catalog.slice(0, 800).map((p) => `<option value="${p.model_name} [${p.sku_barcode}]"></option>`).join('')}
              </datalist>
            </div>
            <div>
              <label class="font-semibold">Godown *</label>
              <select id="tr-gd-sel" class="w-full mt-1 p-2 font-semibold">
                ${godowns.map((g) => `<option value="${g.id}">${g.name}</option>`).join('')}
              </select>
            </div>
            <div>
              <label class="font-semibold">Direction *</label>
              <select id="tr-dir-sel" class="w-full mt-1 p-2 font-semibold">
                <option value="GODOWN_TO_SHELF">Godown → Counter Shelf (+Shelf)</option>
                <option value="SHELF_TO_GODOWN">Counter Shelf → Godown (-Shelf)</option>
              </select>
            </div>
            <div class="flex gap-1.5">
              <input id="tr-qty-inp" type="number" min="1" value="1" class="w-20 p-2 text-center font-bold" />
              <button id="btn-post-transfer" type="button" class="flex-1 bg-indigo-600 hover:bg-indigo-700 text-white font-bold py-2 px-3 rounded-lg">Transfer</button>
            </div>
          </div>
        </div>

        <div class="table-shell overflow-x-auto">
          <table class="text-xs text-left tabular-nums">
            <thead>
              <tr>
                <th>Date</th>
                <th>Item</th>
                <th>Godown</th>
                <th>Direction</th>
                <th class="text-center">Qty</th>
                <th>Notes</th>
                <th class="text-right">Actions</th>
              </tr>
            </thead>
            <tbody>
              ${
                transfers.length === 0
                  ? `<tr><td colspan="7" class="py-6 text-center text-slate-500">No inter-godown transfers recorded yet.</td></tr>`
                  : transfers
                      .map(
                        (tr) => `
                        <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/50">
                          <td>${String(tr.created_at || '').slice(0, 16).replace('T', ' ')}</td>
                          <td class="font-semibold">${tr.products?.model_name || `SKU #${tr.product_id}`}</td>
                          <td>${tr.godowns?.name || '-'}</td>
                          <td><span class="px-2 py-0.5 rounded surface-muted text-[10px] font-bold">${tr.direction}</span></td>
                          <td class="text-center font-bold">${tr.qty}</td>
                          <td class="text-slate-500">${tr.notes || '—'}</td>
                          <td class="text-right whitespace-nowrap space-x-1">
                            <button data-id="${tr.id}" type="button" class="tr-view surface-muted px-2 py-1 rounded font-semibold">View</button>
                            ${
                              canModify
                                ? `<button data-id="${tr.id}" type="button" class="tr-edit surface-muted px-2 py-1 rounded font-semibold text-amber-700 dark:text-amber-300">Edit</button>
                                   <button data-id="${tr.id}" type="button" class="tr-del surface-muted px-2 py-1 rounded font-semibold text-rose-700 dark:text-rose-300">Delete</button>`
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

      document.getElementById('btn-post-transfer')?.addEventListener('click', async () => {
        const val = document.getElementById('tr-item-inp').value.trim().toLowerCase();
        const prod = catalog.find(
          (p) => `${p.model_name} [${p.sku_barcode}]`.toLowerCase() === val || p.sku_barcode?.toLowerCase() === val || p.model_name?.toLowerCase() === val
        );
        if (!prod) return alert('Select a valid item from the catalog list.');
        const gdId = Number(document.getElementById('tr-gd-sel').value);
        const dir = document.getElementById('tr-dir-sel').value;
        const qty = Math.max(1, parseInt(document.getElementById('tr-qty-inp').value, 10) || 1);

        if (supabase && isConfigured()) {
          const { error } = await supabase.rpc('process_godown_transfer', {
            p_godown_id: gdId,
            p_product_id: prod.id,
            p_qty: qty,
            p_direction: dir,
            p_notes: `Transferred by ${session?.role || 'STAFF'}`
          });
          if (error) return alert(error.message);
        }

        alert(`Transferred ${qty} pcs of ${prod.model_name} (${dir})!`);
        if (typeof refreshCatalog === 'function') await refreshCatalog();
        await loadGodownData();
        render();
      });

      body.querySelectorAll('.tr-view').forEach((b) =>
        b.addEventListener('click', () => {
          const tr = transfers.find((x) => String(x.id) === String(b.dataset.id));
          if (tr) alert(`Transfer #${tr.id}\nItem: ${tr.products?.model_name}\nGodown: ${tr.godowns?.name}\nDirection: ${tr.direction}\nQty: ${tr.qty}\nNotes: ${tr.notes || '-'}`);
        })
      );
      body.querySelectorAll('.tr-edit').forEach((b) =>
        b.addEventListener('click', async () => {
          const tr = transfers.find((x) => String(x.id) === String(b.dataset.id));
          if (!tr) return;
          const nextNote = prompt('Edit transfer reference note:', tr.notes || '');
          if (nextNote === null) return;
          if (supabase && isConfigured()) {
            await supabase.from('godown_transfers').update({ notes: nextNote.trim() }).eq('id', tr.id);
          }
          await loadGodownData();
          render();
        })
      );
      body.querySelectorAll('.tr-del').forEach((b) =>
        b.addEventListener('click', async () => {
          const tr = transfers.find((x) => String(x.id) === String(b.dataset.id));
          if (!tr || !confirm(`Reverse & delete transfer #${tr.id} (${tr.qty} pcs)?`)) return;
          const reverseDir = tr.direction === 'GODOWN_TO_SHELF' ? 'SHELF_TO_GODOWN' : 'GODOWN_TO_SHELF';
          if (supabase && isConfigured()) {
            await supabase.rpc('process_godown_transfer', {
              p_godown_id: tr.godown_id,
              p_product_id: tr.product_id,
              p_qty: tr.qty,
              p_direction: reverseDir,
              p_notes: `REVERSAL OF TRANSFER #${tr.id}`
            });
            await supabase.from('godown_transfers').delete().eq('id', tr.id);
          }
          if (typeof refreshCatalog === 'function') await refreshCatalog();
          await loadGodownData();
          render();
        })
      );
    }

    // TAB 3: SMART AUTO-REORDER ENGINE (CATEGORY-WISE GROUPED + VIEW / EDIT / DELETE)
    else if (activeTab === 'REORDER') {
      const candidates = catalog
        .filter((p) => !excludedReorderIds.has(p.id))
        .map((p) => {
          const stk = Number(p.actual_stock_qty ?? p.stock_qty ?? 0);
          const ov = customReorderOverrides[p.id];
          const minQty = ov?.min_qty ?? Number(p.min_stock_level ?? 3);
          const orderQty = ov?.order_qty ?? Math.max(0, minQty * 2 - stk);
          return { ...p, _stk: stk, _minQty: minQty, _orderQty: orderQty };
        })
        .filter((p) => p._stk <= p._minQty && p._orderQty > 0)
        .filter((p) => {
          if (!reorderSearch) return true;
          return `${p.model_name} ${p.sku_barcode} ${p.company} ${p.category}`.toLowerCase().includes(reorderSearch.toLowerCase());
        });

      const grouped = groupByCategory(candidates);
      const visibleGroups =
        reorderCatFilter === 'ALL' ? grouped : grouped.filter((g) => g.category === reorderCatFilter);

      body.innerHTML = `
        <div class="section-box flex flex-wrap items-center justify-between gap-2">
          <div class="flex flex-wrap items-center gap-2 flex-1">
            <input id="ro-search-inp" value="${reorderSearch}" placeholder="Filter reorder items..." class="px-3 py-1.5 text-xs w-60" />
            <select id="ro-cat-sel" class="px-2.5 py-1.5 text-xs font-semibold">
              <option value="ALL">All Low-Stock Categories (${candidates.length})</option>
              ${grouped.map((g) => `<option value="${g.category}" ${reorderCatFilter === g.category ? 'selected' : ''}>${g.category} (${g.rows.length})</option>`).join('')}
            </select>
          </div>
          <button id="btn-export-po" type="button" class="bg-indigo-600 hover:bg-indigo-700 text-white font-bold px-3.5 py-1.5 rounded-lg">
            Export Purchase Order (.xlsx)
          </button>
        </div>

        <div class="space-y-4">
          ${
            visibleGroups.length === 0
              ? `<div class="section-box text-center text-slate-500 py-8">All catalog items are above minimum stock levels!</div>`
              : visibleGroups
                  .map(
                    (g) => `
                  <div class="table-shell overflow-x-auto">
                    <div class="px-3.5 py-2 bg-indigo-50/90 dark:bg-indigo-950/60 border-b border-slate-200 dark:border-slate-700 flex justify-between items-center">
                      <span class="font-bold text-indigo-700 dark:text-indigo-300">${g.category}</span>
                      <span class="text-[11px] font-semibold text-slate-500">${g.rows.length} item(s) to reorder</span>
                    </div>
                    <table class="text-xs text-left tabular-nums">
                      <thead>
                        <tr>
                          <th>Barcode</th>
                          <th>Model Name</th>
                          <th class="text-center">Current Stk</th>
                          <th class="text-center">Min Level</th>
                          <th class="text-center">Order Qty</th>
                          <th class="text-right">Est. Cost</th>
                          <th class="text-right">Actions</th>
                        </tr>
                      </thead>
                      <tbody>
                        ${g.rows
                          .map(
                            (p) => `
                            <tr>
                              <td>${p.sku_barcode || '-'}</td>
                              <td class="font-semibold">${p.model_name}</td>
                              <td class="text-center font-bold text-rose-600">${p._stk}</td>
                              <td class="text-center">${p._minQty}</td>
                              <td class="text-center font-bold text-indigo-600">${p._orderQty}</td>
                              <td class="text-right">₹${(p._orderQty * Number(p.cost_price || 0)).toFixed(2)}</td>
                              <td class="text-right whitespace-nowrap space-x-1">
                                <button data-id="${p.id}" type="button" class="ro-view surface-muted px-2 py-1 rounded font-semibold">View</button>
                                <button data-id="${p.id}" type="button" class="ro-edit surface-muted px-2 py-1 rounded font-semibold text-amber-700 dark:text-amber-300">Edit</button>
                                <button data-id="${p.id}" type="button" class="ro-del surface-muted px-2 py-1 rounded font-semibold text-rose-700 dark:text-rose-300">Delete</button>
                              </td>
                            </tr>`
                          )
                          .join('')}
                      </tbody>
                    </table>
                  </div>`
                  )
                  .join('')
          }
        </div>`;

      document.getElementById('ro-search-inp')?.addEventListener('input', (e) => {
        reorderSearch = e.target.value;
        render();
        const inp = document.getElementById('ro-search-inp');
        inp?.focus();
        inp?.setSelectionRange(inp.value.length, inp.value.length);
      });
      document.getElementById('ro-cat-sel')?.addEventListener('change', (e) => {
        reorderCatFilter = e.target.value;
        render();
      });
      body.querySelectorAll('.ro-view').forEach((b) =>
        b.addEventListener('click', () => {
          const p = candidates.find((x) => String(x.id) === String(b.dataset.id));
          if (p) alert(`${p.model_name} (${p.sku_barcode})\nCategory: ${p.category}\nCurrent Shelf Stock: ${p._stk}\nMin Level: ${p._minQty}\nSuggested Order: ${p._orderQty}\nLast Cost: ₹${Number(p.cost_price || 0).toFixed(2)}`);
        })
      );
      body.querySelectorAll('.ro-edit').forEach((b) =>
        b.addEventListener('click', () => {
          const p = candidates.find((x) => String(x.id) === String(b.dataset.id));
          if (!p) return;
          const nextOrder = parseInt(prompt(`Edit Order Quantity for ${p.model_name}:`, String(p._orderQty)) || '0', 10);
          if (nextOrder > 0) {
            customReorderOverrides[p.id] = { min_qty: p._minQty, order_qty: nextOrder };
            render();
          }
        })
      );
      body.querySelectorAll('.ro-del').forEach((b) =>
        b.addEventListener('click', () => {
          excludedReorderIds.add(Number(b.dataset.id));
          render();
        })
      );
      document.getElementById('btn-export-po')?.addEventListener('click', () => {
        if (!globalThis.XLSX) return alert('SheetJS library not loaded.');
        const rows = candidates.map((p) => ({
          Category: p.category,
          Barcode: p.sku_barcode,
          Model_Name: p.model_name,
          Current_Stock: p._stk,
          Order_Qty: p._orderQty,
          Unit_Cost: Number(p.cost_price || 0),
          Est_Total: Number((p._orderQty * Number(p.cost_price || 0)).toFixed(2))
        }));
        const wb = globalThis.XLSX.utils.book_new();
        globalThis.XLSX.utils.book_append_sheet(wb, globalThis.XLSX.utils.json_to_sheet(rows), 'Purchase_Order');
        globalThis.XLSX.writeFile(wb, `VTEL_PURCHASE_ORDER_${new Date().toISOString().slice(0, 10)}.xlsx`);
      });
    }
  }

  render();
}

// ============================================================================
// 2. BUSINESS HEALTH REPORTS & EXECUTIVE PACK WORKSPACE
// ============================================================================
export async function renderCorporateReportsWorkspace(ws, { appSettings = {} }) {
  let products = [];
  let customers = [];
  let suppliers = [];
  let invoices = [];

  if (supabase && isConfigured()) {
    const [pRes, cRes, sRes, iRes] = await Promise.all([
      supabase.from('products').select('*').limit(10000),
      supabase.from('customers').select('*').limit(3000),
      supabase.from('suppliers').select('*').limit(1000),
      supabase.from('invoices').select('*').order('created_at', { ascending: false }).limit(500)
    ]);
    products = pRes.data || [];
    customers = cRes.data || [];
    suppliers = sRes.data || [];
    invoices = iRes.data || [];
  }

  const totalStockValue = products.reduce(
    (s, p) => s + Math.max(0, Number(p.actual_stock_qty || 0)) * Number(p.cost_price || 0),
    0
  );
  const totalReceivables = customers.reduce((s, c) => s + Math.max(0, Number(c.current_balance || 0)), 0);
  const totalPayables = suppliers.reduce((s, sp) => s + Math.max(0, Number(sp.current_payable || 0)), 0);
  const activeInvoices = invoices.filter((i) => !String(i.last_edit_reason || '').startsWith('VOIDED:'));
  const totalSales = activeInvoices.reduce((s, i) => s + Number(i.net_payable || 0), 0);

  const groupedCats = groupByCategory(products).map((g) => {
    const units = g.rows.reduce((s, p) => s + Math.max(0, Number(p.actual_stock_qty || 0)), 0);
    const val = g.rows.reduce((s, p) => s + Math.max(0, Number(p.actual_stock_qty || 0)) * Number(p.cost_price || 0), 0);
    return { category: g.category, skuCount: g.rows.length, units, val, rows: g.rows };
  });

  ws.innerHTML = `
    <div class="surface-card rounded-xl p-5 space-y-5 text-xs">
      <div class="flex flex-wrap justify-between items-center gap-2 pb-3 border-b border-slate-200 dark:border-slate-700">
        <div>
          <h2 class="font-bold text-base text-indigo-600 dark:text-indigo-400">Business Health Reports & Period-End Rollover</h2>
          <p class="text-[11px] text-slate-500">Live valuation, receivables/payables snapshot, and 5-sheet Executive Excel pack.</p>
        </div>
        <div class="flex flex-wrap gap-2">
          <button id="btn-exec-xlsx" type="button" class="bg-indigo-600 hover:bg-indigo-700 text-white font-bold px-3.5 py-2 rounded-lg">
            Download 5-Sheet Executive Pack (.xlsx)
          </button>
          <button id="btn-period-lock" type="button" class="surface-muted font-semibold px-3.5 py-2 rounded-lg hover:border-amber-400">
            Lock Fiscal Period
          </button>
        </div>
      </div>

      <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 tabular-nums">
        <div class="kpi-box">
          <div class="text-[10px] font-bold uppercase text-slate-500">Recent Sales Volume</div>
          <div class="text-base font-extrabold mt-0.5">₹${totalSales.toFixed(2)}</div>
        </div>
        <div class="kpi-box border-l-emerald-500">
          <div class="text-[10px] font-bold uppercase text-slate-500">Closing Stock Valuation</div>
          <div class="text-base font-extrabold text-emerald-600 mt-0.5">₹${totalStockValue.toFixed(2)}</div>
        </div>
        <div class="kpi-box border-l-amber-500">
          <div class="text-[10px] font-bold uppercase text-slate-500">Customer Receivables</div>
          <div class="text-base font-extrabold text-amber-600 mt-0.5">₹${totalReceivables.toFixed(2)}</div>
        </div>
        <div class="kpi-box border-l-rose-500">
          <div class="text-[10px] font-bold uppercase text-slate-500">Supplier Payables</div>
          <div class="text-base font-extrabold text-rose-600 mt-0.5">₹${totalPayables.toFixed(2)}</div>
        </div>
      </div>

      <div class="table-shell overflow-x-auto">
        <table class="text-xs text-left tabular-nums">
          <thead>
            <tr>
              <th>Product Category</th>
              <th class="text-center">Active SKUs</th>
              <th class="text-center">Shelf Units</th>
              <th class="text-right">Stock Cost Value (₹)</th>
              <th class="text-right">Actions</th>
            </tr>
          </thead>
          <tbody>
            ${groupedCats
              .map(
                (c) => `
                <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/50">
                  <td class="font-bold">${c.category}</td>
                  <td class="text-center">${c.skuCount}</td>
                  <td class="text-center">${c.units}</td>
                  <td class="text-right font-bold">₹${c.val.toFixed(2)}</td>
                  <td class="text-right">
                    <button data-cat="${c.category}" type="button" class="rep-cat-view surface-muted px-2.5 py-1 rounded font-semibold hover:border-indigo-400">View</button>
                  </td>
                </tr>`
              )
              .join('')}
          </tbody>
        </table>
      </div>
    </div>`;

  ws.querySelectorAll('.rep-cat-view').forEach((b) =>
    b.addEventListener('click', () => {
      const cat = groupedCats.find((x) => x.category === b.dataset.cat);
      if (!cat) return;
      window.vtelOpenModal(
        `Category Stock Breakdown: ${cat.category}`,
        `
        <div class="table-shell max-h-[55vh] overflow-y-auto">
          <table class="text-xs text-left tabular-nums">
            <thead><tr><th>Barcode</th><th>Model</th><th class="text-center">Qty</th><th class="text-right">Cost</th><th class="text-right">Valuation</th></tr></thead>
            <tbody>
              ${cat.rows
                .slice(0, 150)
                .map((p) => {
                  const q = Math.max(0, Number(p.actual_stock_qty || 0));
                  const c = Number(p.cost_price || 0);
                  return `<tr><td>${p.sku_barcode}</td><td class="font-semibold">${p.model_name}</td><td class="text-center">${q}</td><td class="text-right">₹${c.toFixed(2)}</td><td class="text-right font-bold">₹${(q * c).toFixed(2)}</td></tr>`;
                })
                .join('')}
            </tbody>
          </table>
        </div>`
      );
    })
  );

  document.getElementById('btn-exec-xlsx')?.addEventListener('click', () => {
    if (!globalThis.XLSX) return alert('SheetJS library not loaded.');
    const wb = globalThis.XLSX.utils.book_new();
    globalThis.XLSX.utils.book_append_sheet(
      wb,
      globalThis.XLSX.utils.json_to_sheet([
        { Metric: 'Recent Sales Volume', Value: totalSales },
        { Metric: 'Closing Stock Valuation', Value: totalStockValue },
        { Metric: 'Customer Receivables', Value: totalReceivables },
        { Metric: 'Supplier Payables', Value: totalPayables }
      ]),
      'Executive_KPIs'
    );
    globalThis.XLSX.utils.book_append_sheet(
      wb,
      globalThis.XLSX.utils.json_to_sheet(
        groupedCats.map((c) => ({ Category: c.category, Active_SKUs: c.skuCount, Units: c.units, Cost_Value: c.val }))
      ),
      'Category_Valuation'
    );
    globalThis.XLSX.utils.book_append_sheet(
      wb,
      globalThis.XLSX.utils.json_to_sheet(
        customers.map((c) => ({ Shop_Name: c.shop_name, Phone: c.phone, Tier: c.customer_type, Balance: Number(c.current_balance || 0) }))
      ),
      'Customer_Receivables'
    );
    globalThis.XLSX.utils.book_append_sheet(
      wb,
      globalThis.XLSX.utils.json_to_sheet(
        suppliers.map((s) => ({ Supplier: s.name || s.supplier_name, Location: s.market_location || '', Payable: Number(s.current_payable || 0) }))
      ),
      'Supplier_Payables'
    );
    globalThis.XLSX.writeFile(wb, `VTEL_EXECUTIVE_PACK_${new Date().toISOString().slice(0, 10)}.xlsx`);
  });

  document.getElementById('btn-period-lock')?.addEventListener('click', async () => {
    const lockDate = prompt('Set Period Lock Date (YYYY-MM-DD). Vouchers on or before this date will be locked:', new Date().toISOString().slice(0, 10));
    if (!lockDate) return;
    await saveAppSettings({ gst_filing_lock_date: lockDate });
    alert(`Period locked through ${lockDate}!`);
  });
}

// ============================================================================
// 3. ADMIN SETTINGS EXTENSION PANEL (PRICE MATRIX & PRINT CUSTOMIZER)
// ============================================================================
export async function renderAdminBatchBSettingsPanel(mountEl, { appSettings = {}, onSettingsUpdated }) {
  if (!mountEl) return;

  let matrixRows = [];
  let customers = [];

  if (supabase && isConfigured()) {
    try {
      const [mRes, cRes] = await Promise.all([
        supabase.from('customer_category_prices').select('*, customers(shop_name, phone)').order('id', { ascending: false }),
        supabase.from('customers').select('id, shop_name, phone').order('shop_name').limit(1500)
      ]);
      matrixRows = mRes.data || [];
      customers = cRes.data || [];
    } catch {}
  }

  const priceNames = appSettings.price_list_names || {
    DEFAULT: 'Default Price',
    TRADE_A: 'Super Distributors',
    TRADE_B: 'Micro Distributors',
    TRADE_C: 'Gold Customers',
    TRADE_D: 'Silver Customers',
    RETAIL: 'Retail Customers'
  };

  mountEl.innerHTML = `
    <div class="space-y-4">
      <!-- CUSTOMER-CATEGORY PRICE MATRIX -->
      <div class="section-box space-y-3">
        <div class="flex flex-wrap justify-between items-center gap-2">
          <div>
            <h3 class="font-bold text-slate-700 dark:text-slate-200">Customer-Category Price Tier Matrix</h3>
            <p class="text-[11px] text-slate-500">Assign special category price lists to specific customers (e.g., Trade A for COMBO, Trade B for BATTERY).</p>
          </div>
          <button id="btn-add-matrix" type="button" class="bg-indigo-600 hover:bg-indigo-700 text-white font-semibold px-3 py-1.5 rounded-lg">+ Add Rule</button>
        </div>

        <div class="table-shell overflow-x-auto">
          <table class="text-xs text-left">
            <thead><tr><th>Customer</th><th>Item Category</th><th>Assigned Tier</th><th class="text-right">Actions</th></tr></thead>
            <tbody>
              ${
                matrixRows.length === 0
                  ? `<tr><td colspan="4" class="py-4 text-center text-slate-500">No customer-category overrides configured yet.</td></tr>`
                  : matrixRows
                      .map(
                        (r) => `
                        <tr>
                          <td class="font-semibold">${r.customers?.shop_name || `Customer #${r.customer_id}`}</td>
                          <td>${r.item_category}</td>
                          <td><span class="px-2 py-0.5 rounded surface-muted font-bold text-[10px]">${priceNames[r.price_tier] || r.price_tier}</span></td>
                          <td class="text-right space-x-1">
                            <button data-id="${r.id}" type="button" class="mx-view surface-muted px-2 py-1 rounded font-semibold">View</button>
                            <button data-id="${r.id}" type="button" class="mx-del surface-muted px-2 py-1 rounded font-semibold text-rose-700">Delete</button>
                          </td>
                        </tr>`
                      )
                      .join('')
              }
            </tbody>
          </table>
        </div>
      </div>

      <!-- 80MM THERMAL PRINT & FOOTER CUSTOMIZER -->
      <div class="section-box space-y-3">
        <h3 class="font-bold text-slate-700 dark:text-slate-200">80mm Thermal Print & Memo Footer Customizer</h3>
        <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
          <div>
            <label class="font-semibold">Receipt Header Tagline</label>
            <input id="pr-tagline" value="${appSettings.print_header_tagline || 'Wholesale & Retail Mobile Spares'}" class="w-full mt-1 p-2" />
          </div>
          <div>
            <label class="font-semibold">Receipt Footer Note</label>
            <input id="pr-footer" value="${appSettings.print_footer_note || 'Check combo/display before pasting. No warranty after pasting.'}" class="w-full mt-1 p-2" />
          </div>
        </div>
        <button id="btn-save-print-cfg" type="button" class="bg-indigo-600 hover:bg-indigo-700 text-white font-semibold px-3.5 py-1.5 rounded-lg">Save Print Settings</button>
      </div>
    </div>`;

  document.getElementById('btn-add-matrix')?.addEventListener('click', () => {
    window.vtelOpenModal(
      'Add Customer-Category Price Override',
      `
      <div class="space-y-3">
        <div>
          <label class="font-semibold">Customer *</label>
          <select id="mx-cust" class="w-full mt-1 p-2">
            ${customers.map((c) => `<option value="${c.id}">${c.shop_name} (${c.phone})</option>`).join('')}
          </select>
        </div>
        <div>
          <label class="font-semibold">Item Category *</label>
          <input id="mx-cat" value="COMBO" placeholder="e.g. COMBO / BATTERY / FRAME" class="w-full mt-1 p-2 uppercase" />
        </div>
        <div>
          <label class="font-semibold">Price List Tier *</label>
          <select id="mx-tier" class="w-full mt-1 p-2">
            ${['DEFAULT', 'TRADE_A', 'TRADE_B', 'TRADE_C', 'TRADE_D', 'RETAIL']
              .map((t) => `<option value="${t}">${priceNames[t] || t}</option>`)
              .join('')}
          </select>
        </div>
        <button id="mx-save-btn" type="button" class="w-full bg-indigo-600 text-white font-bold py-2 rounded-lg">Save Price Rule</button>
      </div>`
    );

    document.getElementById('mx-save-btn')?.addEventListener('click', async () => {
      if (supabase && isConfigured()) {
        const { error } = await supabase.from('customer_category_prices').upsert({
          customer_id: Number(document.getElementById('mx-cust').value),
          item_category: document.getElementById('mx-cat').value.trim().toUpperCase(),
          price_tier: document.getElementById('mx-tier').value
        });
        if (error) return alert(error.message);
      }
      window.vtelCloseModal();
      await renderAdminBatchBSettingsPanel(mountEl, { appSettings, onSettingsUpdated });
    });
  });

  mountEl.querySelectorAll('.mx-view').forEach((b) =>
    b.addEventListener('click', () => {
      const r = matrixRows.find((x) => String(x.id) === String(b.dataset.id));
      if (r) alert(`Customer: ${r.customers?.shop_name}\nCategory: ${r.item_category}\nTier: ${priceNames[r.price_tier] || r.price_tier}`);
    })
  );

  mountEl.querySelectorAll('.mx-del').forEach((b) =>
    b.addEventListener('click', async () => {
      if (!confirm('Delete this price matrix override?')) return;
      if (supabase && isConfigured()) {
        await supabase.from('customer_category_prices').delete().eq('id', b.dataset.id);
      }
      await renderAdminBatchBSettingsPanel(mountEl, { appSettings, onSettingsUpdated });
    })
  );

  document.getElementById('btn-save-print-cfg')?.addEventListener('click', async () => {
    const saved = await saveAppSettings({
      print_header_tagline: document.getElementById('pr-tagline').value.trim(),
      print_footer_note: document.getElementById('pr-footer').value.trim()
    });
    if (typeof onSettingsUpdated === 'function') onSettingsUpdated({ ...appSettings, ...saved });
    alert('Print settings saved!');
  });
}