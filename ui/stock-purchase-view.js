import { supabase, isConfigured } from '../config/supabase.js';
import { saveProductItem, submitStockAudit } from '../modules/stock.js';
import {
  DEFAULT_TIER_MARKUP_RULES,
  calculateTierPricesFromCost,
  getActiveTaxCategories,
  getDefaultTaxSlab,
  attachTabGridNavigation
} from '../modules/pricing-prints.js';

export async function renderStockPurchaseWorkspace(container, { session, catalog = [], refreshCatalog, initialTab = 'items' }) {
  let activeTab = initialTab; // 'items' | 'purchase' | 'audit'
  let searchQuery = '';
  let selectedCategory = 'ALL';
  let stockFilter = 'ALL'; // 'ALL' | 'IN_STOCK' | 'ZERO' | 'NEGATIVE'
  let sortMode = 'ALPHA_ASC'; // 'ALPHA_ASC' | 'ALPHA_DESC' | 'STOCK_DESC' | 'STOCK_ASC' | 'PRICE_ASC' | 'PRICE_DESC'
  let pageLimit = 100;

  let suppliers = [];
  let appSettings = {};
  if (supabase && isConfigured()) {
    const [{ data: supData }, { data: cfgData }] = await Promise.all([
      supabase.from('suppliers').select('*').order('name'),
      supabase.rpc('get_safe_app_settings')
    ]);
    suppliers = supData || [];
    appSettings = cfgData || {};
  }

  let markupRules = JSON.parse(JSON.stringify(appSettings.tier_markup_rules || DEFAULT_TIER_MARKUP_RULES));
  let purchaseRows = [createEmptyPurchaseRow()];

  function createEmptyPurchaseRow() {
    const defSlab = getDefaultTaxSlab(appSettings);
    return {
      sku_barcode: '',
      model_name: '',
      category: 'COMBO',
      qty: 1,
      cost_price: '',
      tax_mode: 'NON_GST', // 'NON_GST' | 'GST'
      gst_rate: defSlab.rate ?? 18,
      price_default: '',
      price_trade_a: '',
      price_trade_b: '',
      price_trade_c: '',
      price_trade_d: '',
      price_retail: '',
      gst_official_price: ''
    };
  }

  function renderMain() {
    const distinctCategories = ['ALL', ...Array.from(new Set((catalog || []).map((p) => String(p.category || 'COMBO').toUpperCase()))).sort()];

    container.innerHTML = `
      <div class="space-y-3 text-xs">
        <!-- TOP SUB-TABS -->
        <div class="surface-card rounded-xl p-2 flex flex-wrap items-center justify-between gap-2">
          <div class="flex flex-wrap gap-1.5">
            <button data-subtab="items" type="button" class="px-3.5 py-1.5 rounded-lg font-semibold ${activeTab === 'items' ? 'bg-indigo-600 text-white' : 'surface-muted'}">
              Item & Service Catalog (${catalog.length})
            </button>
            <button data-subtab="purchase" type="button" class="px-3.5 py-1.5 rounded-lg font-semibold ${activeTab === 'purchase' ? 'bg-indigo-600 text-white' : 'surface-muted'}">
              Purchase Entry (Tab Grid)
            </button>
            <button data-subtab="audit" type="button" class="px-3.5 py-1.5 rounded-lg font-semibold ${activeTab === 'audit' ? 'bg-indigo-600 text-white' : 'surface-muted'}">
              Physical Stock Audit
            </button>
          </div>
          <button id="btn-new-item-modal" type="button" class="bg-emerald-600 hover:bg-emerald-700 text-white font-semibold px-3.5 py-1.5 rounded-lg">
            + Add New Item / Service
          </button>
        </div>

        <div id="sp-tab-body"></div>
      </div>

      <!-- ADD / EDIT ITEM OR SERVICE MODAL -->
      <div id="item-editor-modal" class="hidden fixed inset-0 bg-slate-950/60 flex items-center justify-center z-50 p-4">
        <div class="surface-card rounded-2xl w-full max-w-2xl p-5 shadow-2xl space-y-3 text-xs">
          <div class="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-2">
            <h3 class="font-bold text-sm" id="ie-title">Add / Edit Item or Service</h3>
            <button id="btn-close-ie" type="button" class="surface-muted px-2.5 py-1 rounded-md">Esc</button>
          </div>
          <div class="grid grid-cols-1 md:grid-cols-3 gap-3">
            <div>
              <label class="font-medium">Record Type</label>
              <select id="ie-item-type" class="w-full mt-1 surface-muted rounded-lg p-2">
                <option value="PART">Spare Part / Product (Track Stock)</option>
                <option value="SERVICE">Service / Labour (No Stock)</option>
              </select>
            </div>
            <div>
              <label class="font-medium">SKU / Barcode</label>
              <input id="ie-barcode" type="text" placeholder="Auto-generated if blank" class="w-full mt-1 surface-muted rounded-lg p-2" />
            </div>
            <div>
              <label class="font-medium">Category</label>
              <input id="ie-category" type="text" value="COMBO" class="w-full mt-1 surface-muted rounded-lg p-2 uppercase" />
            </div>
            <div class="md:col-span-2">
              <label class="font-medium">Model / Item / Service Name *</label>
              <input id="ie-model" type="text" placeholder="e.g., M31 / M31S (OLED) or Folder Fitting Charge" class="w-full mt-1 surface-muted rounded-lg p-2" />
            </div>
            <div>
              <label class="font-medium">Cost Price (After Tax ₹)</label>
              <input id="ie-cost" type="number" min="0" step="0.01" placeholder="0" class="w-full mt-1 surface-muted rounded-lg p-2" />
            </div>
            <div>
              <label class="font-medium">Default Price (₹) *</label>
              <input id="ie-def" type="number" min="0" step="1" placeholder="0" class="w-full mt-1 surface-muted rounded-lg p-2 font-bold" />
            </div>
            <div>
              <label class="font-medium">Super Distributors (₹)</label>
              <input id="ie-ta" type="number" min="0" step="1" placeholder="0" class="w-full mt-1 surface-muted rounded-lg p-2" />
            </div>
            <div>
              <label class="font-medium">Micro Distributors (₹)</label>
              <input id="ie-tb" type="number" min="0" step="1" placeholder="0" class="w-full mt-1 surface-muted rounded-lg p-2" />
            </div>
            <div>
              <label class="font-medium">Gold Customers (₹)</label>
              <input id="ie-tc" type="number" min="0" step="1" placeholder="0" class="w-full mt-1 surface-muted rounded-lg p-2" />
            </div>
            <div>
              <label class="font-medium">Silver Customers (₹)</label>
              <input id="ie-td" type="number" min="0" step="1" placeholder="0" class="w-full mt-1 surface-muted rounded-lg p-2" />
            </div>
            <div>
              <label class="font-medium">Retail Customers (₹)</label>
              <input id="ie-ret" type="number" min="0" step="1" placeholder="0" class="w-full mt-1 surface-muted rounded-lg p-2" />
            </div>
            <div>
              <label class="font-medium">Physical Stock Qty</label>
              <input id="ie-stk" type="number" step="1" placeholder="0" class="w-full mt-1 surface-muted rounded-lg p-2" />
            </div>
            <div>
              <label class="font-medium">GST Rate (%)</label>
              <input id="ie-gst-rate" type="number" step="1" value="18" class="w-full mt-1 surface-muted rounded-lg p-2" />
            </div>
          </div>
          <div class="flex justify-end gap-2 pt-2">
            <button id="btn-save-ie" type="button" class="bg-indigo-600 hover:bg-indigo-700 text-white font-semibold px-4 py-2 rounded-lg">
              Save Record
            </button>
          </div>
        </div>
      </div>
    `;

    container.querySelectorAll('[data-subtab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeTab = btn.dataset.subtab;
        renderMain();
      });
    });

    const ieModal = document.getElementById('item-editor-modal');
    document.getElementById('btn-new-item-modal').addEventListener('click', () => {
      document.getElementById('ie-title').textContent = 'Add New Spare Part or Service';
      ['ie-barcode', 'ie-model', 'ie-cost', 'ie-def', 'ie-ta', 'ie-tb', 'ie-tc', 'ie-td', 'ie-ret', 'ie-stk'].forEach((id) => {
        document.getElementById(id).value = '';
      });
      document.getElementById('ie-category').value = 'COMBO';
      document.getElementById('ie-item-type').value = 'PART';
      ieModal.classList.remove('hidden');
      setTimeout(() => document.getElementById('ie-model').focus(), 30);
    });
    document.getElementById('btn-close-ie').addEventListener('click', () => ieModal.classList.add('hidden'));

    document.getElementById('btn-save-ie').addEventListener('click', async () => {
      try {
        const isService = document.getElementById('ie-item-type').value === 'SERVICE';
        const defVal = Number(document.getElementById('ie-def').value || 0);
        await saveProductItem({
          item_type: isService ? 'SERVICE' : 'PART',
          sku_barcode: document.getElementById('ie-barcode').value,
          category: isService ? 'SERVICE' : document.getElementById('ie-category').value,
          model_name: document.getElementById('ie-model').value,
          cost_price: Number(document.getElementById('ie-cost').value || 0),
          price_default: defVal,
          price_trade_a: Number(document.getElementById('ie-ta').value || defVal),
          price_trade_b: Number(document.getElementById('ie-tb').value || defVal),
          price_trade_c: Number(document.getElementById('ie-tc').value || defVal),
          price_trade_d: Number(document.getElementById('ie-td').value || defVal),
          price_retail: Number(document.getElementById('ie-ret').value || defVal),
          actual_stock_qty: isService ? 0 : Number(document.getElementById('ie-stk').value || 0),
          gst_rate: Number(document.getElementById('ie-gst-rate').value || 18)
        });
        ieModal.classList.add('hidden');
        if (typeof refreshCatalog === 'function') await refreshCatalog();
        renderMain();
      } catch (err) {
        alert(err.message);
      }
    });

    const bodyEl = document.getElementById('sp-tab-body');
    if (activeTab === 'items') renderItemsCatalogTab(bodyEl, distinctCategories);
    else if (activeTab === 'purchase') renderPurchaseTab(bodyEl);
    else if (activeTab === 'audit') renderAuditTab(bodyEl);
  }

  // --- TAB 1: ALPHABETICAL & CATEGORICAL STOCK VIEW ---
  function renderItemsCatalogTab(targetEl, distinctCategories) {
    const q = searchQuery.trim().toLowerCase();
    const tokens = q.split(/\s+/).filter(Boolean);

    let filtered = (catalog || []).filter((p) => {
      if (selectedCategory !== 'ALL' && String(p.category || 'COMBO').toUpperCase() !== selectedCategory) return false;
      const stk = Number(p.actual_stock_qty ?? p.stock_qty ?? 0);
      if (stockFilter === 'IN_STOCK' && stk <= 0) return false;
      if (stockFilter === 'ZERO' && stk !== 0) return false;
      if (stockFilter === 'NEGATIVE' && stk >= 0) return false;
      if (tokens.length) {
        const hay = `${p.sku_barcode || ''} ${p.model_name || ''} ${p.category || ''} ${p.company || ''}`.toLowerCase();
        if (!tokens.every((t) => hay.includes(t))) return false;
      }
      return true;
    });

    filtered.sort((a, b) => {
      const nameA = String(a.model_name || '').toLowerCase();
      const nameB = String(b.model_name || '').toLowerCase();
      const stkA = Number(a.actual_stock_qty ?? a.stock_qty ?? 0);
      const stkB = Number(b.actual_stock_qty ?? b.stock_qty ?? 0);
      const prA = Number(a.price_default ?? a.price_trade_b ?? 0);
      const prB = Number(b.price_default ?? b.price_trade_b ?? 0);

      if (sortMode === 'ALPHA_DESC') return nameB.localeCompare(nameA);
      if (sortMode === 'STOCK_DESC') return stkB - stkA;
      if (sortMode === 'STOCK_ASC') return stkA - stkB;
      if (sortMode === 'PRICE_DESC') return prB - prA;
      if (sortMode === 'PRICE_ASC') return prA - prB;
      return nameA.localeCompare(nameB);
    });

    const visibleRows = filtered.slice(0, pageLimit);

    targetEl.innerHTML = `
      <div class="surface-card rounded-xl p-4 space-y-3">
        <!-- FILTER & SORT RIBBON -->
        <div class="grid grid-cols-1 md:grid-cols-12 gap-2.5">
          <div class="md:col-span-4">
            <label class="text-[11px] font-semibold">Search Model / Barcode</label>
            <input id="stk-search" type="text" value="${searchQuery}" placeholder="Type model, brand or barcode..."
              class="w-full mt-1 surface-muted rounded-lg px-3 py-1.5" />
          </div>
          <div class="md:col-span-3">
            <label class="text-[11px] font-semibold">Filter by Category</label>
            <select id="stk-cat-filter" class="w-full mt-1 surface-muted rounded-lg px-2.5 py-1.5">
              ${distinctCategories.map((c) => `<option value="${c}" ${selectedCategory === c ? 'selected' : ''}>${c === 'ALL' ? 'All Categories' : c}</option>`).join('')}
            </select>
          </div>
          <div class="md:col-span-2">
            <label class="text-[11px] font-semibold">Stock Filter</label>
            <select id="stk-qty-filter" class="w-full mt-1 surface-muted rounded-lg px-2.5 py-1.5">
              <option value="ALL" ${stockFilter === 'ALL' ? 'selected' : ''}>All Stock</option>
              <option value="IN_STOCK" ${stockFilter === 'IN_STOCK' ? 'selected' : ''}>In Stock (&gt; 0)</option>
              <option value="ZERO" ${stockFilter === 'ZERO' ? 'selected' : ''}>Zero Stock (= 0)</option>
              <option value="NEGATIVE" ${stockFilter === 'NEGATIVE' ? 'selected' : ''}>Negative (&lt; 0)</option>
            </select>
          </div>
          <div class="md:col-span-3">
            <label class="text-[11px] font-semibold">Sort Order</label>
            <select id="stk-sort-mode" class="w-full mt-1 surface-muted rounded-lg px-2.5 py-1.5">
              <option value="ALPHA_ASC" ${sortMode === 'ALPHA_ASC' ? 'selected' : ''}>Alphabetical: A → Z</option>
              <option value="ALPHA_DESC" ${sortMode === 'ALPHA_DESC' ? 'selected' : ''}>Alphabetical: Z → A</option>
              <option value="STOCK_DESC" ${sortMode === 'STOCK_DESC' ? 'selected' : ''}>Stock: High → Low</option>
              <option value="STOCK_ASC" ${sortMode === 'STOCK_ASC' ? 'selected' : ''}>Stock: Low → High</option>
              <option value="PRICE_ASC" ${sortMode === 'PRICE_ASC' ? 'selected' : ''}>Default Price: Low → High</option>
              <option value="PRICE_DESC" ${sortMode === 'PRICE_DESC' ? 'selected' : ''}>Default Price: High → Low</option>
            </select>
          </div>
        </div>

        <div class="flex justify-between items-center text-[11px] text-slate-600">
          <span>Showing <strong>${visibleRows.length}</strong> of <strong>${filtered.length}</strong> matching items</span>
          ${filtered.length > pageLimit ? `<button id="btn-load-more-stk" type="button" class="text-indigo-600 font-semibold hover:underline">Show +200 more rows</button>` : ''}
        </div>

        <div class="overflow-x-auto border border-slate-200 dark:border-slate-800 rounded-lg">
          <table class="w-full text-xs text-left tabular-nums">
            <thead class="bg-slate-100 dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 text-[11px] uppercase">
              <tr>
                <th class="py-2 px-3">Barcode</th>
                <th class="py-2 px-3">Category</th>
                <th class="py-2 px-3">Model / Item Name</th>
                <th class="py-2 px-3 text-right">Stock</th>
                ${session.role !== 'COUNTER' ? '<th class="py-2 px-3 text-right">Cost (₹)</th>' : ''}
                <th class="py-2 px-3 text-right">Default (₹)</th>
                <th class="py-2 px-3 text-right">Super / Micro</th>
                <th class="py-2 px-3 text-right">Gold / Silver / Retail</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-slate-200 dark:divide-slate-800">
              ${visibleRows.map((p) => {
                const stk = Number(p.actual_stock_qty ?? p.stock_qty ?? 0);
                const defP = Number(p.price_default ?? p.price_trade_b ?? 0);
                return `
                  <tr class="hover:bg-indigo-50/40 dark:hover:bg-slate-800/40">
                    <td class="py-2 px-3 font-mono text-[11px]">${p.sku_barcode || ''}</td>
                    <td class="py-2 px-3"><span class="px-2 py-0.5 rounded surface-muted text-[10px] font-semibold">${p.category || 'COMBO'}</span></td>
                    <td class="py-2 px-3 font-semibold">${p.model_name}</td>
                    <td class="py-2 px-3 text-right font-bold ${stk > 0 ? 'text-emerald-600' : stk < 0 ? 'text-rose-600' : ''}">${stk}</td>
                    ${session.role !== 'COUNTER' ? `<td class="py-2 px-3 text-right">₹${Number(p.cost_price || 0).toFixed(2)}</td>` : ''}
                    <td class="py-2 px-3 text-right font-bold text-indigo-600">₹${defP.toFixed(0)}</td>
                    <td class="py-2 px-3 text-right">₹${Number(p.price_trade_a || defP).toFixed(0)} / ₹${Number(p.price_trade_b || defP).toFixed(0)}</td>
                    <td class="py-2 px-3 text-right">₹${Number(p.price_trade_c || defP).toFixed(0)} / ₹${Number(p.price_trade_d || defP).toFixed(0)} / ₹${Number(p.price_retail || defP).toFixed(0)}</td>
                  </tr>`;
              }).join('')}
            </tbody>
          </table>
        </div>
      </div>
    `;

    document.getElementById('stk-search').addEventListener('input', (e) => {
      searchQuery = e.target.value;
      pageLimit = 100;
      renderItemsCatalogTab(targetEl, distinctCategories);
      const inp = document.getElementById('stk-search');
      inp.focus();
      inp.setSelectionRange(inp.value.length, inp.value.length);
    });
    document.getElementById('stk-cat-filter').addEventListener('change', (e) => {
      selectedCategory = e.target.value;
      pageLimit = 100;
      renderItemsCatalogTab(targetEl, distinctCategories);
    });
    document.getElementById('stk-qty-filter').addEventListener('change', (e) => {
      stockFilter = e.target.value;
      pageLimit = 100;
      renderItemsCatalogTab(targetEl, distinctCategories);
    });
    document.getElementById('stk-sort-mode').addEventListener('change', (e) => {
      sortMode = e.target.value;
      renderItemsCatalogTab(targetEl, distinctCategories);
    });
    document.getElementById('btn-load-more-stk')?.addEventListener('click', () => {
      pageLimit += 200;
      renderItemsCatalogTab(targetEl, distinctCategories);
    });
  }

  // --- TAB 2: TAB-NAVIGABLE PURCHASE ENTRY GRID WITH EDITABLE MARKUPS & GST TOGGLE ---
  function renderPurchaseTab(targetEl) {
    const slabs = getActiveTaxCategories(appSettings);
    const pct = markupRules.default_pct;

    targetEl.innerHTML = `
      <div class="surface-card rounded-xl p-4 space-y-4">
        <!-- EDITABLE MARKUP % BAR -->
        <div class="surface-muted rounded-xl p-3 space-y-2">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <span class="font-bold">Editable Tier Markup % (Auto-Calculates Rounded Selling Prices from Cost)</span>
            <select id="purc-round-rule" class="surface-card rounded-lg px-2 py-1 text-xs font-medium">
              <option value="SMART_50" ${markupRules.round_off === 'SMART_50' ? 'selected' : ''}>Round: ₹1 (&lt;₹50) / ₹5 (₹50+)</option>
              <option value="ROUND_1" ${markupRules.round_off === 'ROUND_1' ? 'selected' : ''}>Round: Nearest ₹1</option>
              <option value="ROUND_5" ${markupRules.round_off === 'ROUND_5' ? 'selected' : ''}>Round: Nearest ₹5</option>
              <option value="ROUND_10" ${markupRules.round_off === 'ROUND_10' ? 'selected' : ''}>Round: Nearest ₹10</option>
            </select>
          </div>
          <div class="grid grid-cols-2 sm:grid-cols-6 gap-2">
            <div><label class="text-[10px] font-semibold">Default %</label><input data-mk="DEFAULT" type="number" value="${pct.DEFAULT}" class="w-full mt-0.5 rounded p-1 text-right font-bold" /></div>
            <div><label class="text-[10px] font-semibold">Super Dist %</label><input data-mk="TRADE_A" type="number" value="${pct.TRADE_A}" class="w-full mt-0.5 rounded p-1 text-right font-bold" /></div>
            <div><label class="text-[10px] font-semibold">Micro Dist %</label><input data-mk="TRADE_B" type="number" value="${pct.TRADE_B}" class="w-full mt-0.5 rounded p-1 text-right font-bold" /></div>
            <div><label class="text-[10px] font-semibold">Gold %</label><input data-mk="TRADE_C" type="number" value="${pct.TRADE_C}" class="w-full mt-0.5 rounded p-1 text-right font-bold" /></div>
            <div><label class="text-[10px] font-semibold">Silver %</label><input data-mk="TRADE_D" type="number" value="${pct.TRADE_D}" class="w-full mt-0.5 rounded p-1 text-right font-bold" /></div>
            <div><label class="text-[10px] font-semibold">Retail %</label><input data-mk="RETAIL" type="number" value="${pct.RETAIL}" class="w-full mt-0.5 rounded p-1 text-right font-bold" /></div>
          </div>
        </div>

        <!-- SUPPLIER HEADER -->
        <div class="grid grid-cols-1 md:grid-cols-3 gap-3">
          <div>
            <label class="font-semibold">Supplier *</label>
            <select id="purc-supplier" class="w-full mt-1 surface-muted rounded-lg p-2">
              <option value="">-- Select Supplier --</option>
              ${suppliers.map((s) => `<option value="${s.id}">${s.name}</option>`).join('')}
            </select>
          </div>
          <div>
            <label class="font-semibold">Supplier Bill / Invoice No</label>
            <input id="purc-inv-no" type="text" placeholder="e.g., GST/26-27/1045" class="w-full mt-1 surface-muted rounded-lg p-2" />
          </div>
          <div>
            <label class="font-semibold">Bill Date</label>
            <input id="purc-date" type="date" value="${new Date().toISOString().slice(0, 10)}" class="w-full mt-1 surface-muted rounded-lg p-2" />
          </div>
        </div>

        <!-- EXCEL-LIKE TAB-NAVIGABLE PURCHASE GRID -->
        <div class="overflow-x-auto border border-slate-200 dark:border-slate-800 rounded-lg">
          <table id="purc-grid-table" class="w-full text-xs text-left tabular-nums">
            <thead class="bg-slate-100 dark:bg-slate-900 border-b border-slate-200 text-[10px] uppercase">
              <tr>
                <th class="py-2 px-2">Item / Model Name</th>
                <th class="py-2 px-1 w-14 text-center">Qty</th>
                <th class="py-2 px-1 w-20 text-right">Cost (Incl)</th>
                <th class="py-2 px-1 w-22">Tax Mode</th>
                <th class="py-2 px-1 w-20">Slab %</th>
                <th class="py-2 px-1 w-20 text-right">Default</th>
                <th class="py-2 px-1 w-18 text-right">Super</th>
                <th class="py-2 px-1 w-18 text-right">Micro</th>
                <th class="py-2 px-1 w-18 text-right">Gold</th>
                <th class="py-2 px-1 w-18 text-right">Silver</th>
                <th class="py-2 px-1 w-18 text-right">Retail</th>
                <th class="py-2 px-1 w-22 text-right">GST Price</th>
                <th class="py-2 px-1 w-8"></th>
              </tr>
            </thead>
            <tbody id="purc-grid-body" class="divide-y divide-slate-200"></tbody>
          </table>
        </div>

        <div class="flex justify-between items-center">
          <button id="btn-add-purc-row" type="button" class="surface-muted px-3 py-1.5 rounded-lg font-semibold">+ Add Row</button>
          <button id="btn-save-purchase" type="button" class="bg-indigo-600 hover:bg-indigo-700 text-white font-bold px-5 py-2 rounded-xl">
            Save Purchase & Sync Catalog Prices
          </button>
        </div>
      </div>
    `;

    targetEl.querySelectorAll('[data-mk]').forEach((inp) => {
      inp.addEventListener('change', () => {
        markupRules.default_pct[inp.dataset.mk] = Number(inp.value || 0);
      });
    });
    document.getElementById('purc-round-rule').addEventListener('change', (e) => {
      markupRules.round_off = e.target.value;
    });

    const tbody = document.getElementById('purc-grid-body');
    function drawRows() {
      tbody.innerHTML = purchaseRows.map((r, i) => {
        const isGst = r.tax_mode === 'GST';
        return `
          <tr>
            <td class="p-1.5"><input data-pi="${i}" data-pf="model_name" value="${r.model_name}" placeholder="Model name..." class="w-44 rounded p-1 font-semibold" /></td>
            <td class="p-1"><input data-pi="${i}" data-pf="qty" type="number" value="${r.qty}" class="w-14 text-center rounded p-1 font-bold" /></td>
            <td class="p-1"><input data-pi="${i}" data-pf="cost_price" type="number" step="0.01" value="${r.cost_price}" placeholder="0" class="w-20 text-right rounded p-1 font-semibold" /></td>
            <td class="p-1">
              <select data-pi="${i}" data-pf="tax_mode" class="rounded p-1 font-semibold">
                <option value="NON_GST" ${!isGst ? 'selected' : ''}>Non-GST</option>
                <option value="GST" ${isGst ? 'selected' : ''}>GST</option>
              </select>
            </td>
            <td class="p-1">
              <select data-pi="${i}" data-pf="gst_rate" ${!isGst ? 'disabled tabindex="-1"' : ''} class="rounded p-1">
                ${slabs.map((s) => `<option value="${s.rate}" ${Number(r.gst_rate) === Number(s.rate) ? 'selected' : ''}>${s.rate}%</option>`).join('')}
              </select>
            </td>
            <td class="p-1"><input data-pi="${i}" data-pf="price_default" type="number" value="${r.price_default}" placeholder="0" class="w-20 text-right rounded p-1 font-bold" /></td>
            <td class="p-1"><input data-pi="${i}" data-pf="price_trade_a" type="number" value="${r.price_trade_a}" placeholder="0" class="w-18 text-right rounded p-1" /></td>
            <td class="p-1"><input data-pi="${i}" data-pf="price_trade_b" type="number" value="${r.price_trade_b}" placeholder="0" class="w-18 text-right rounded p-1" /></td>
            <td class="p-1"><input data-pi="${i}" data-pf="price_trade_c" type="number" value="${r.price_trade_c}" placeholder="0" class="w-18 text-right rounded p-1" /></td>
            <td class="p-1"><input data-pi="${i}" data-pf="price_trade_d" type="number" value="${r.price_trade_d}" placeholder="0" class="w-18 text-right rounded p-1" /></td>
            <td class="p-1"><input data-pi="${i}" data-pf="price_retail" type="number" value="${r.price_retail}" placeholder="0" class="w-18 text-right rounded p-1" /></td>
            <td class="p-1"><input data-pi="${i}" data-pf="gst_official_price" type="number" value="${isGst ? r.gst_official_price : ''}" placeholder="${isGst ? 'GST Rate' : '—'}" ${!isGst ? 'disabled tabindex="-1"' : ''} class="w-22 text-right rounded p-1 font-semibold" /></td>
            <td class="p-1 text-center"><button data-pdel="${i}" type="button" tabindex="-1" class="text-rose-600 font-bold">✕</button></td>
          </tr>`;
      }).join('');

      tbody.querySelectorAll('[data-pi]').forEach((el) => {
        el.addEventListener('change', () => {
          const i = Number(el.dataset.pi);
          const f = el.dataset.pf;
          purchaseRows[i][f] = el.value;

          // Auto-calculate 6 selling prices when cost_price is entered
          if (f === 'cost_price' && Number(el.value) > 0) {
            const calc = calculateTierPricesFromCost({
              costAfterTax: Number(el.value),
              category: purchaseRows[i].category,
              markupRules
            });
            Object.assign(purchaseRows[i], calc);
            if (purchaseRows[i].tax_mode === 'GST' && !purchaseRows[i].gst_official_price) {
              purchaseRows[i].gst_official_price = calc.price_default;
            }
            drawRows();
          } else if (f === 'tax_mode') {
            if (el.value === 'GST') {
              purchaseRows[i].gst_official_price = purchaseRows[i].price_default || '';
            } else {
              purchaseRows[i].gst_official_price = '';
            }
            drawRows();
          } else if (f === 'price_default' && purchaseRows[i].tax_mode === 'GST') {
            purchaseRows[i].gst_official_price = el.value;
            drawRows();
          }
        });
      });
      tbody.querySelectorAll('[data-pdel]').forEach((btn) => {
        btn.addEventListener('click', () => {
          purchaseRows.splice(Number(btn.dataset.pdel), 1);
          if (!purchaseRows.length) purchaseRows.push(createEmptyPurchaseRow());
          drawRows();
        });
      });
    }
    drawRows();

    attachTabGridNavigation(document.getElementById('purc-grid-table'), {
      onAddNewRow: () => {
        purchaseRows.push(createEmptyPurchaseRow());
        drawRows();
        const inputs = tbody.querySelectorAll('tr:last-child input');
        if (inputs[0]) inputs[0].focus();
      }
    });

    document.getElementById('btn-add-purc-row').addEventListener('click', () => {
      purchaseRows.push(createEmptyPurchaseRow());
      drawRows();
    });

    document.getElementById('btn-save-purchase').addEventListener('click', async () => {
      const valid = purchaseRows.filter((r) => String(r.model_name || '').trim() && Number(r.qty) > 0);
      if (!valid.length) return alert('Enter at least one item row with Qty > 0.');
      try {
        for (const r of valid) {
          const isGst = r.tax_mode === 'GST';
          const defPrice = Number(r.price_default || 0);
          const gstPrice = isGst ? Number(r.gst_official_price || defPrice) : 0;
          const taxCat = !isGst ? 'NON_GST' : gstPrice < defPrice ? 'GST_PARTIAL' : 'GST_FULL';
          const existing = (catalog || []).find((p) => String(p.model_name || '').toLowerCase() === r.model_name.trim().toLowerCase());
          const nextStk = Number(existing?.actual_stock_qty || 0) + Number(r.qty || 0);
          const nextStatStk = Number(existing?.statutory_stock_qty || 0) + (isGst ? Number(r.qty || 0) : 0);

          await saveProductItem({
            id: existing?.id,
            sku_barcode: existing?.sku_barcode || r.sku_barcode,
            category: existing?.category || r.category || 'COMBO',
            model_name: r.model_name.trim(),
            tax_category: taxCat,
            gst_official_price: taxCat === 'GST_PARTIAL' ? gstPrice : 0,
            gst_rate: Number(r.gst_rate || 18),
            cost_price: Number(r.cost_price || 0),
            price_default: defPrice,
            price_trade_a: Number(r.price_trade_a || defPrice),
            price_trade_b: Number(r.price_trade_b || defPrice),
            price_trade_c: Number(r.price_trade_c || defPrice),
            price_trade_d: Number(r.price_trade_d || defPrice),
            price_retail: Number(r.price_retail || defPrice),
            actual_stock_qty: nextStk,
            statutory_stock_qty: nextStatStk
          });
        }
        alert(`Saved ${valid.length} purchase line(s) & updated catalog prices!`);
        purchaseRows = [createEmptyPurchaseRow()];
        if (typeof refreshCatalog === 'function') await refreshCatalog();
        drawRows();
      } catch (err) {
        alert(err.message);
      }
    });
  }

  // --- TAB 3: PHYSICAL STOCK AUDIT ---
  function renderAuditTab(targetEl) {
    const sample = (catalog || []).slice(0, 50);
    targetEl.innerHTML = `
      <div class="surface-card rounded-xl p-4 space-y-3">
        <div class="flex justify-between items-center">
          <span class="font-bold">Physical Stock Variance Entry</span>
          <button id="btn-commit-audit" type="button" class="bg-indigo-600 text-white font-semibold px-4 py-1.5 rounded-lg">Post Audit Adjustments</button>
        </div>
        <table class="w-full text-xs text-left tabular-nums">
          <thead class="bg-slate-100 border-b"><tr><th class="p-2">Model Name</th><th class="p-2 text-right">System Qty</th><th class="p-2 text-right">Physical Count</th></tr></thead>
          <tbody>
            ${sample.map((p) => `
              <tr class="border-b">
                <td class="p-2 font-semibold">${p.model_name}</td>
                <td class="p-2 text-right">${Number(p.actual_stock_qty ?? 0)}</td>
                <td class="p-2 text-right"><input data-aud-id="${p.id}" data-sys="${Number(p.actual_stock_qty ?? 0)}" type="number" placeholder="${Number(p.actual_stock_qty ?? 0)}" class="w-24 text-right rounded p-1" /></td>
              </tr>`).join('')}
          </tbody>
        </table>
      </div>
    `;
    document.getElementById('btn-commit-audit').addEventListener('click', async () => {
      const entries = [];
      targetEl.querySelectorAll('[data-aud-id]').forEach((inp) => {
        if (inp.value !== '') {
          entries.push({ product_id: Number(inp.dataset.audId), system_qty: Number(inp.dataset.sys), physical_qty: Number(inp.value) });
        }
      });
      if (!entries.length) return alert('Enter at least one physical count.');
      try {
        await submitStockAudit(entries);
        alert('Stock audit posted!');
        if (typeof refreshCatalog === 'function') await refreshCatalog();
      } catch (err) {
        alert(err.message);
      }
    });
  }

  renderMain();
}
