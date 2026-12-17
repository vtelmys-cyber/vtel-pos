// ============================================================================
// VTEL POS — Counter POS Workspace (Feedback 2–4 Complete)
// - Category-grouped search with ArrowUp/ArrowDown + Enter selection
// - F8 Per-Piece Discount (internal billing only; memo shows Total Discount box)
// - Clean Customer box reset on F6 Hold / F7 Recall / F4 Estimate Convert
// - Auto GST split checkout banner (Reprint Memo + Print GST Tax Invoice)
// - Merged Supabase + Local Recent Sales Invoices with useful filters
// - + Add / View / Edit / Delete across POS lists & Feature-Level Access Rights
// ============================================================================
import { supabase, isConfigured } from '../config/supabase.js';
import {
  PosCartEngine,
  getTierPrice,
  loadLocalSavedInvoices,
  saveNonPostingEstimate,
  convertEstimateToCart,
  buildUpiSplitSummary,
  editSavedInvoice
} from '../modules/pos.js';
import * as stockMod from '../modules/stock.js';
import { hasFeatureAccess } from '../modules/settings.js';
import {
  buildCounterMemoHtml,
  buildGstTaxInvoiceHtml,
  buildEstimateHtml,
  triggerPrintHtml
} from '../prints/thermal-80mm.js';

const ESTIMATES_LOCAL_KEY = 'vtel_local_estimates_v1';

function esc(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function normAlias(str) {
  return String(str || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function formatCustomerLabel(c) {
  if (!c) return 'Walk-in Customer';
  const name = String(c.shop_name || 'Walk-in Customer').trim();
  const phone = String(c.phone || '').trim();
  if (!phone || phone === '0000000000') return name;
  return `${name} (${phone})`;
}

function groupMatchesByCategory(items) {
  const map = new Map();
  for (const item of items) {
    const cat = String(item.category || 'UNCATEGORIZED').trim().toUpperCase() || 'UNCATEGORIZED';
    if (!map.has(cat)) map.set(cat, []);
    map.get(cat).push(item);
  }
  return Array.from(map.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([category, rows]) => ({ category, rows }));
}

function flattenGroups(groups) {
  const out = [];
  for (const g of groups) {
    for (const r of g.rows) out.push(r);
  }
  return out;
}

function searchCatalogItems(catalog, query, limit = 80) {
  const raw = String(query || '').trim().toLowerCase();
  if (!raw) return (catalog || []).slice(0, limit);
  const tokens = raw.split(/\s+/).filter(Boolean);
  const norm = normAlias(raw);

  return (catalog || [])
    .filter((p) => {
      const barcode = String(p.sku_barcode || '').toLowerCase();
      const name = String(p.model_name || '').toLowerCase();
      const company = String(p.company || '').toLowerCase();
      const cat = String(p.category || '').toLowerCase();
      const grade = String(p.variant_grade || '').toLowerCase();
      const colour = String(p.colour || '').toLowerCase();
      const hay = `${barcode} ${name} ${company} ${cat} ${grade} ${colour}`;
      const tokenMatch = tokens.every((t) => hay.includes(t));
      const aliasArr = Array.isArray(p.model_aliases) ? p.model_aliases : [];
      const aliasMatch = norm.length >= 2 && aliasArr.some((a) => normAlias(a).includes(norm));
      return tokenMatch || aliasMatch;
    })
    .slice(0, limit);
}

function findExactBarcode(catalog, rawInput) {
  const clean = String(rawInput || '').trim();
  if (!clean) return null;
  if (typeof stockMod.findProductByBarcode === 'function') {
    const found = stockMod.findProductByBarcode(catalog, clean);
    if (found) return found;
  }
  const low = clean.toLowerCase();
  return (catalog || []).find((p) => String(p.sku_barcode || '').trim().toLowerCase() === low) || null;
}

export async function renderPosWorkspace(
  ws,
  { session, appSettings = {}, catalog = [], refreshCatalog, onNavigate }
) {
  const isCounter = session?.role === 'COUNTER';
  const canDiscountF8 = hasFeatureAccess(session, 'pos.discount_f8', appSettings);
  const canRateOverride = hasFeatureAccess(session, 'pos.rate_override', appSettings);
  const canEstimatesF4 = hasFeatureAccess(session, 'pos.estimates_f4', appSettings);
  const canHoldF6F7 = hasFeatureAccess(session, 'pos.hold_f6_f7', appSettings);
  const canLookupF9 = hasFeatureAccess(session, 'pos.quick_lookup_f9', appSettings);
  const canRecentBills = hasFeatureAccess(session, 'pos.recent_bills', appSettings);
  const canQuickLocal = hasFeatureAccess(session, 'pos.quick_local_item', appSettings);
  const canCustCreateEdit = hasFeatureAccess(session, 'pos.customer_create_edit', appSettings);
  const canCustDelete = hasFeatureAccess(session, 'pos.customer_delete', appSettings);
  const canCreateItem = hasFeatureAccess(session, 'stock.create_item', appSettings);
  const canEditSalesInv = hasFeatureAccess(session, 'purchase.sales_inv_edit', appSettings);
  const canVoidSalesInv = hasFeatureAccess(session, 'purchase.sales_inv_void', appSettings);
  const canPrintGst = hasFeatureAccess(session, 'gst.invoices_print', appSettings);
  const showPrevBal =
    !isCounter ||
    Boolean(appSettings?.show_prev_bal_counter) ||
    hasFeatureAccess(session, 'pos.view_prev_balance', appSettings);

  const priceLabels = appSettings?.price_list_names || {
    DEFAULT: 'Default Price',
    TRADE_A: 'Super Distributors',
    TRADE_B: 'Micro Distributors',
    TRADE_C: 'Gold Customers',
    TRADE_D: 'Silver Customers',
    RETAIL: 'Retail Customers'
  };

  const cart = new PosCartEngine();
  let customers = [];
  let categoryOverrides = [];
  let searchQuery = '';
  let activeCategoryFilter = 'ALL';
  let highlightedIdx = 0;
  let visibleFlatItems = [];
  let expressCashArmed = false;
  let showSplitUpi = false;
  let upiSplits = [{ account: 'Primary UPI QR', amount: '', comm_type: 'PCT', comm_val: 0 }];
  let lastCheckoutBanner = null; // { memoSnapshot, gstInvoiceSaved, waUrl, queuedOffline }

  // Cached payment inputs across cart re-renders
  let payCashDraft = '';
  let payUpiDraft = '';
  let payNeftDraft = '';
  let payUtrDraft = '';

  function snapshotPaymentInputs() {
    const c = document.getElementById('pay-cash');
    const u = document.getElementById('pay-upi');
    const n = document.getElementById('pay-neft');
    const t = document.getElementById('pay-utr');
    if (c) payCashDraft = c.value;
    if (u) payUpiDraft = u.value;
    if (n) payNeftDraft = n.value;
    if (t) payUtrDraft = t.value;
  }

  function clearPaymentDrafts() {
    payCashDraft = '';
    payUpiDraft = '';
    payNeftDraft = '';
    payUtrDraft = '';
    upiSplits = [{ account: 'Primary UPI QR', amount: '', comm_type: 'PCT', comm_val: 0 }];
    expressCashArmed = false;
  }

  async function loadCustomersAndMatrix() {
    if (supabase && isConfigured()) {
      try {
        const custTable = isCounter ? 'view_pos_customers' : 'customers';
        const { data } = await supabase.from(custTable).select('*').order('shop_name').limit(2500);
        customers = data || [];
      } catch {
        try {
          const { data } = await supabase.from('customers').select('*').order('shop_name').limit(2500);
          customers = data || [];
        } catch {
          customers = [];
        }
      }
      try {
        const { data: mat } = await supabase.from('customer_category_prices').select('*');
        categoryOverrides = mat || [];
      } catch {
        categoryOverrides = [];
      }
    }
    if (!customers.length) {
      customers = [
        { id: 1, shop_name: 'Walk-in Customer', phone: '0000000000', customer_type: 'DEFAULT', current_balance: 0, gstin: null }
      ];
    }
    cart.setDefaultCustomer(customers[0]);
    const stillThere = customers.find((c) => Number(c.id) === Number(cart.customer?.id));
    cart.setCustomer(stillThere || customers[0]);
  }

  await loadCustomersAndMatrix();

  function resolveCustomerItemRate(product, cust = cart.customer) {
    const cat = String(product.category || '').toUpperCase();
    const override = categoryOverrides.find(
      (m) => Number(m.customer_id) === Number(cust?.id) && String(m.item_category || '').toUpperCase() === cat
    );
    const tier = override?.price_tier || cust?.customer_type || 'DEFAULT';
    const tierMap = {
      DEFAULT: product.price_default ?? product.price_trade_b,
      TRADE_A: product.price_trade_a,
      TRADE_B: product.price_trade_b,
      TRADE_C: product.price_trade_c,
      TRADE_D: product.price_trade_d ?? product.price_trade_b,
      RETAIL: product.price_retail
    };
    const val = Number(tierMap[tier]);
    if (Number.isFinite(val) && val > 0) return val;
    return getTierPrice(product, tier);
  }

  function addProductWithMatrixRate(product, qty = 1) {
    if (!product || !product.id) return;
    snapshotPaymentInputs();
    const existingIdx = cart.items.findIndex((x) => Number(x.product_id) === Number(product.id));
    cart.addExactSku(product, qty);
    if (existingIdx < 0 && cart.items[cart.items.length - 1]) {
      // Only apply matrix tier price on newly added lines so manual rate overrides stick
      cart.items[cart.items.length - 1].unit_price = resolveCustomerItemRate(product, cart.customer);
      cart.items[cart.items.length - 1].category = product.category || 'UNCATEGORIZED';
    }
  }

  function repriceCartForCustomer(cust) {
    snapshotPaymentInputs();
    cart.setCustomer(cust);
    cart.items.forEach((line) => {
      if (line._rawProduct) {
        line.unit_price = resolveCustomerItemRate(line._rawProduct, cust);
      }
    });
  }

  function syncCustomerInputEl() {
    const el = document.getElementById('pos-customer-search');
    if (el) {
      el.value = formatCustomerLabel(cart.customer);
      el.defaultValue = el.value;
    }
  }

  function getLocalEstimates() {
    try {
      return JSON.parse(localStorage.getItem(ESTIMATES_LOCAL_KEY) || '[]');
    } catch {
      return [];
    }
  }

  function saveLocalEstimates(list) {
    try {
      localStorage.setItem(ESTIMATES_LOCAL_KEY, JSON.stringify(list));
    } catch {}
  }

  function focusOmnibox(selectAll = false) {
    setTimeout(() => {
      const box = document.getElementById('pos-omnibox');
      if (box) {
        box.focus();
        if (selectAll) box.select();
      }
    }, 20);
  }

  function focusDiscountF8() {
    if (!canDiscountF8) {
      alert('Discount permission is disabled for your role.');
      return;
    }
    if (!cart.items.length) {
      focusOmnibox();
      return;
    }
    const targetIdx =
      cart.selectedIndex >= 0 && cart.selectedIndex < cart.items.length
        ? cart.selectedIndex
        : cart.items.length - 1;
    cart.selectedIndex = targetIdx;
    const inp = ws.querySelector(`.cart-disc-val[data-idx="${targetIdx}"]`);
    if (inp) {
      inp.focus();
      inp.select();
      inp.scrollIntoView({ block: 'nearest' });
    }
  }

  // --- ITEM VIEW MODAL ---
  function openItemViewModal(p) {
    const stk = Number(p.actual_stock_qty ?? p.stock_qty ?? 0);
    window.vtelOpenModal(
      `Item Details: ${p.model_name}`,
      `
      <div class="grid grid-cols-2 gap-3 section-box">
        <div><span class="text-slate-500">Barcode / SKU:</span> <strong>${esc(p.sku_barcode || '-')}</strong></div>
        <div><span class="text-slate-500">Category:</span> <strong>${esc(p.category || 'UNCATEGORIZED')}</strong></div>
        <div><span class="text-slate-500">Brand / Company:</span> <strong>${esc(p.company || '-')}</strong></div>
        <div><span class="text-slate-500">Grade / Colour:</span> <strong>${esc([p.variant_grade, p.colour].filter(Boolean).join(' / ') || '-')}</strong></div>
        <div><span class="text-slate-500">Shelf Stock:</span> <strong class="${stk <= 0 ? 'text-rose-600' : 'text-emerald-600'}">${stk} pcs</strong></div>
        <div><span class="text-slate-500">Active Customer Rate:</span> <strong class="text-indigo-600">₹${resolveCustomerItemRate(p).toFixed(2)}</strong></div>
      </div>
      <div class="table-shell">
        <table class="text-xs text-left tabular-nums">
          <thead><tr><th>Price List</th><th class="text-right">Rate (₹)</th></tr></thead>
          <tbody>
            ${
              isCounter
                ? `<tr><td>${esc(priceLabels.DEFAULT || 'Default Price')}</td><td class="text-right font-bold">₹${Number(p.price_default ?? p.price_trade_b ?? 0).toFixed(2)}</td></tr>`
                : `<tr><td>${esc(priceLabels.DEFAULT || 'Default Price')}</td><td class="text-right font-semibold">₹${Number(p.price_default ?? p.price_trade_b ?? 0).toFixed(2)}</td></tr>
                   <tr><td>${esc(priceLabels.TRADE_A || 'Trade A')}</td><td class="text-right font-semibold">₹${Number(p.price_trade_a || 0).toFixed(2)}</td></tr>
                   <tr><td>${esc(priceLabels.TRADE_B || 'Trade B')}</td><td class="text-right font-semibold">₹${Number(p.price_trade_b || 0).toFixed(2)}</td></tr>
                   <tr><td>${esc(priceLabels.TRADE_C || 'Trade C')}</td><td class="text-right font-semibold">₹${Number(p.price_trade_c || 0).toFixed(2)}</td></tr>
                   <tr><td>${esc(priceLabels.TRADE_D || 'Trade D')}</td><td class="text-right font-semibold">₹${Number(p.price_trade_d ?? p.price_trade_b ?? 0).toFixed(2)}</td></tr>
                   <tr><td>${esc(priceLabels.RETAIL || 'Retail')}</td><td class="text-right font-semibold">₹${Number(p.price_retail || 0).toFixed(2)}</td></tr>
                   <tr><td class="text-amber-600 font-semibold">Purchase Cost (Admin Only)</td><td class="text-right font-bold text-amber-600">₹${Number(p.cost_price || 0).toFixed(2)}</td></tr>`
            }
          </tbody>
        </table>
      </div>
      <div class="flex justify-end gap-2">
        <button id="modal-add-item-btn" type="button" class="bg-indigo-600 hover:bg-indigo-700 text-white font-semibold px-4 py-2 rounded-lg">+ Add to Cart</button>
      </div>`
    );
    document.getElementById('modal-add-item-btn')?.addEventListener('click', () => {
      addProductWithMatrixRate(p, 1);
      window.vtelCloseModal();
      render();
      focusOmnibox();
    });
  }

  // --- CUSTOMER CREATE / EDIT / DIRECTORY MODALS ---
  function openCustomerFormModal(existingCust = null, onDone = null) {
    if (!canCustCreateEdit) return alert('Customer create/edit permission is disabled.');
    const isEdit = Boolean(existingCust);
    window.vtelOpenModal(
      isEdit ? `Edit Customer: ${existingCust.shop_name}` : 'Create New Customer Account',
      `
      <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div>
          <label class="font-semibold">Shop / Customer Name *</label>
          <input id="mc-name" value="${esc(existingCust?.shop_name || '')}" placeholder="e.g. Sri Balaji Mobiles" class="w-full mt-1 p-2" />
        </div>
        <div>
          <label class="font-semibold">Phone Number *</label>
          <input id="mc-phone" value="${esc(existingCust?.phone || '')}" placeholder="10-digit mobile" class="w-full mt-1 p-2" />
        </div>
        <div>
          <label class="font-semibold">Price List Group</label>
          <select id="mc-tier" class="w-full mt-1 p-2">
            ${['DEFAULT', 'TRADE_A', 'TRADE_B', 'TRADE_C', 'TRADE_D', 'RETAIL']
              .map((t) => `<option value="${t}" ${(existingCust?.customer_type || 'DEFAULT') === t ? 'selected' : ''}>${esc(priceLabels[t] || t)}</option>`)
              .join('')}
          </select>
        </div>
        <div>
          <label class="font-semibold">GSTIN (Optional)</label>
          <input id="mc-gstin" value="${esc(existingCust?.gstin || '')}" placeholder="29XXXXX..." class="w-full mt-1 p-2 uppercase font-mono" />
        </div>
        <div class="sm:col-span-2">
          <label class="font-semibold">Address / City</label>
          <input id="mc-addr" value="${esc(existingCust?.address || '')}" placeholder="Market / Area / City" class="w-full mt-1 p-2" />
        </div>
      </div>
      <div class="flex justify-end gap-2 pt-3 border-t border-slate-200 dark:border-slate-700">
        <button id="mc-save-btn" type="button" class="bg-indigo-600 hover:bg-indigo-700 text-white font-semibold px-4 py-2 rounded-lg">
          ${isEdit ? 'Save Customer Changes' : 'Create Customer'}
        </button>
      </div>`
    );

    document.getElementById('mc-save-btn')?.addEventListener('click', async () => {
      const shop_name = document.getElementById('mc-name').value.trim();
      const phone = document.getElementById('mc-phone').value.trim();
      const customer_type = document.getElementById('mc-tier').value;
      const gstin = document.getElementById('mc-gstin').value.trim().toUpperCase() || null;
      const address = document.getElementById('mc-addr').value.trim();

      if (!shop_name || !phone) return alert('Shop Name and Phone are required.');

      let savedRec = null;
      if (supabase && isConfigured()) {
        const res = isEdit
          ? await supabase.from('customers').update({ shop_name, phone, customer_type, gstin, address }).eq('id', existingCust.id).select().single()
          : await supabase.from('customers').insert({ shop_name, phone, customer_type, gstin, address, current_balance: 0 }).select().single();
        if (res.error) return alert(res.error.message);
        savedRec = res.data;
        await loadCustomersAndMatrix();
        if (savedRec) repriceCartForCustomer(savedRec);
      } else {
        savedRec = {
          id: existingCust?.id || Date.now(),
          shop_name,
          phone,
          customer_type,
          gstin,
          address,
          current_balance: existingCust?.current_balance || 0
        };
        if (isEdit) customers = customers.map((c) => (c.id === savedRec.id ? savedRec : c));
        else customers.unshift(savedRec);
        repriceCartForCustomer(savedRec);
      }

      if (typeof onDone === 'function') {
        onDone(savedRec);
      } else {
        window.vtelCloseModal();
      }
      render();
      syncCustomerInputEl();
      focusOmnibox();
    });
  }

  function openCustomerDirectoryModal() {
    let custFilter = '';
    let tierFilter = 'ALL';
    let balFilter = 'ALL'; // ALL | DUE | ADVANCE

    const drawDir = () => {
      const rows = customers.filter((c) => {
        if (custFilter && !`${c.shop_name} ${c.phone} ${c.gstin || ''}`.toLowerCase().includes(custFilter.toLowerCase())) {
          return false;
        }
        if (tierFilter !== 'ALL' && (c.customer_type || 'DEFAULT') !== tierFilter) return false;
        const bal = Number(c.current_balance || 0);
        if (balFilter === 'DUE' && bal <= 0.009) return false;
        if (balFilter === 'ADVANCE' && bal >= -0.009) return false;
        return true;
      });

      window.vtelOpenModal(
        `Customer Accounts Directory (${rows.length} / ${customers.length})`,
        `
        <div class="flex flex-wrap items-center gap-2">
          <input id="dir-cust-search" value="${esc(custFilter)}" placeholder="Search shop name, phone, GSTIN..." class="px-3 py-1.5 text-xs flex-1 min-w-[180px]" />
          <select id="dir-tier-filter" class="px-2 py-1.5 text-xs font-semibold">
            <option value="ALL">All Tiers</option>
            ${['DEFAULT', 'TRADE_A', 'TRADE_B', 'TRADE_C', 'TRADE_D', 'RETAIL']
              .map((t) => `<option value="${t}" ${tierFilter === t ? 'selected' : ''}>${esc(priceLabels[t] || t)}</option>`)
              .join('')}
          </select>
          ${
            showPrevBal
              ? `<select id="dir-bal-filter" class="px-2 py-1.5 text-xs font-semibold">
                  <option value="ALL" ${balFilter === 'ALL' ? 'selected' : ''}>All Balances</option>
                  <option value="DUE" ${balFilter === 'DUE' ? 'selected' : ''}>Due &gt; ₹0</option>
                  <option value="ADVANCE" ${balFilter === 'ADVANCE' ? 'selected' : ''}>Advance &lt; ₹0</option>
                </select>`
              : ''
          }
          ${canCustCreateEdit ? `<button id="dir-new-cust" type="button" class="bg-indigo-600 hover:bg-indigo-700 text-white font-semibold px-3 py-1.5 rounded-lg text-xs">+ Add</button>` : ''}
        </div>
        <div class="table-shell max-h-[55vh] overflow-y-auto">
          <table class="text-xs text-left tabular-nums">
            <thead>
              <tr>
                <th>Shop / Customer</th>
                <th>Phone</th>
                <th>Tier</th>
                ${showPrevBal ? '<th class="text-right">Balance</th>' : ''}
                <th class="text-right">Actions</th>
              </tr>
            </thead>
            <tbody>
              ${rows
                .slice(0, 150)
                .map((c) => {
                  const bal = Number(c.current_balance || 0);
                  return `
                  <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/50">
                    <td class="font-semibold">${esc(c.shop_name)}</td>
                    <td>${esc(c.phone)}</td>
                    <td><span class="px-2 py-0.5 rounded surface-muted text-[10px] font-semibold">${esc(priceLabels[c.customer_type] || c.customer_type || 'DEFAULT')}</span></td>
                    ${showPrevBal ? `<td class="text-right font-bold ${bal > 0 ? 'text-rose-600' : bal < 0 ? 'text-emerald-600' : ''}">₹${bal.toFixed(2)}</td>` : ''}
                    <td class="text-right whitespace-nowrap space-x-1">
                      <button data-id="${c.id}" type="button" class="dir-select bg-indigo-600 text-white px-2 py-1 rounded font-semibold">Select</button>
                      <button data-id="${c.id}" type="button" class="dir-view surface-muted px-2 py-1 rounded font-semibold">View</button>
                      ${canCustCreateEdit ? `<button data-id="${c.id}" type="button" class="dir-edit surface-muted px-2 py-1 rounded font-semibold text-amber-700 dark:text-amber-300">Edit</button>` : ''}
                      ${Number(c.id) !== 1 && canCustDelete ? `<button data-id="${c.id}" type="button" class="dir-del surface-muted px-2 py-1 rounded font-semibold text-rose-700 dark:text-rose-300">Delete</button>` : ''}
                    </td>
                  </tr>`;
                })
                .join('')}
            </tbody>
          </table>
        </div>`
      );

      document.getElementById('dir-cust-search')?.addEventListener('input', (e) => {
        custFilter = e.target.value;
        drawDir();
        const inp = document.getElementById('dir-cust-search');
        inp?.focus();
        inp?.setSelectionRange(inp.value.length, inp.value.length);
      });
      document.getElementById('dir-tier-filter')?.addEventListener('change', (e) => {
        tierFilter = e.target.value;
        drawDir();
      });
      document.getElementById('dir-bal-filter')?.addEventListener('change', (e) => {
        balFilter = e.target.value;
        drawDir();
      });
      document.getElementById('dir-new-cust')?.addEventListener('click', () =>
        openCustomerFormModal(null, () => openCustomerDirectoryModal())
      );

      document.querySelectorAll('.dir-select').forEach((b) =>
        b.addEventListener('click', () => {
          const c = customers.find((x) => String(x.id) === String(b.dataset.id));
          if (c) {
            repriceCartForCustomer(c);
            window.vtelCloseModal();
            render();
            syncCustomerInputEl();
            focusOmnibox();
          }
        })
      );
      document.querySelectorAll('.dir-view').forEach((b) =>
        b.addEventListener('click', () => {
          const c = customers.find((x) => String(x.id) === String(b.dataset.id));
          if (!c) return;
          const bal = Number(c.current_balance || 0);
          window.vtelOpenModal(
            `Customer Profile: ${c.shop_name}`,
            `
            <div class="grid grid-cols-2 gap-3 section-box">
              <div><span class="text-slate-500">Shop Name:</span> <strong>${esc(c.shop_name)}</strong></div>
              <div><span class="text-slate-500">Phone:</span> <strong>${esc(c.phone)}</strong></div>
              <div><span class="text-slate-500">Price Tier:</span> <strong>${esc(priceLabels[c.customer_type] || c.customer_type || 'DEFAULT')}</strong></div>
              <div><span class="text-slate-500">GSTIN:</span> <strong>${esc(c.gstin || 'Unregistered')}</strong></div>
              <div class="col-span-2"><span class="text-slate-500">Address:</span> <strong>${esc(c.address || '-')}</strong></div>
              ${showPrevBal ? `<div class="col-span-2"><span class="text-slate-500">Current Khata Balance:</span> <strong class="${bal > 0 ? 'text-rose-600' : 'text-emerald-600'}">₹${bal.toFixed(2)} ${bal < 0 ? '(Advance Credit)' : bal > 0 ? '(Receivable)' : ''}</strong></div>` : ''}
            </div>
            <div class="flex justify-end gap-2">
              <button id="cv-back-btn" type="button" class="surface-muted px-3 py-1.5 rounded-lg font-semibold">Back</button>
              ${canCustCreateEdit ? `<button id="cv-edit-btn" type="button" class="surface-muted px-3 py-1.5 rounded-lg font-semibold text-amber-700 dark:text-amber-300">Edit Customer</button>` : ''}
              <button id="cv-select-btn" type="button" class="bg-indigo-600 text-white px-4 py-1.5 rounded-lg font-semibold">Bill This Customer</button>
            </div>`
          );
          document.getElementById('cv-back-btn')?.addEventListener('click', drawDir);
          document.getElementById('cv-edit-btn')?.addEventListener('click', () => openCustomerFormModal(c, drawDir));
          document.getElementById('cv-select-btn')?.addEventListener('click', () => {
            repriceCartForCustomer(c);
            window.vtelCloseModal();
            render();
            syncCustomerInputEl();
            focusOmnibox();
          });
        })
      );
      document.querySelectorAll('.dir-edit').forEach((b) =>
        b.addEventListener('click', () => {
          const c = customers.find((x) => String(x.id) === String(b.dataset.id));
          if (c) openCustomerFormModal(c, drawDir);
        })
      );
      document.querySelectorAll('.dir-del').forEach((b) =>
        b.addEventListener('click', async () => {
          const c = customers.find((x) => String(x.id) === String(b.dataset.id));
          if (!c || !confirm(`Delete customer "${c.shop_name}" (${c.phone})?`)) return;
          if (supabase && isConfigured()) {
            const { error } = await supabase.from('customers').delete().eq('id', c.id);
            if (error) return alert(`Cannot hard-delete customer with existing bills/ledger history (${error.message}).`);
          }
          customers = customers.filter((x) => x.id !== c.id);
          if (Number(cart.customer?.id) === Number(c.id)) repriceCartForCustomer(customers[0]);
          drawDir();
          render();
          syncCustomerInputEl();
        })
      );
    };

    drawDir();
  }

  // --- HELD BILLS (F7) & ESTIMATES (F4) MODAL ---
  function openHeldAndEstimatesModal() {
    const heldList = cart.getHeldBills();
    const estList = getLocalEstimates();

    window.vtelOpenModal(
      `Held Bills (${heldList.length}) & Saved Estimates (${estList.length})`,
      `
      <div class="space-y-4">
        <div class="section-box space-y-2">
          <div class="flex justify-between items-center">
            <div class="font-bold text-indigo-600 dark:text-indigo-400">Parked / Held Counter Bills</div>
            ${cart.items.length ? `<button id="modal-hold-now" type="button" class="bg-indigo-600 text-white px-2.5 py-1 rounded text-[11px] font-semibold">+ Add / Hold Active Cart</button>` : ''}
          </div>
          <div class="table-shell">
            <table class="text-xs text-left tabular-nums">
              <thead><tr><th>Hold ID</th><th>Time</th><th>Customer</th><th class="text-center">Items</th><th class="text-right">Actions</th></tr></thead>
              <tbody>
                ${
                  heldList.length === 0
                    ? `<tr><td colspan="5" class="py-4 text-center text-slate-500">No held bills right now. Press F6 to park an active cart.</td></tr>`
                    : heldList
                        .map(
                          (h) => `
                        <tr>
                          <td class="font-semibold">${esc(h.holdId)}</td>
                          <td>${esc(h.heldAt)}</td>
                          <td class="font-semibold">${esc(h.customer?.shop_name || 'Walk-in')}</td>
                          <td class="text-center">${h.items?.length || 0}</td>
                          <td class="text-right whitespace-nowrap space-x-1">
                            <button data-id="${esc(h.holdId)}" type="button" class="held-view surface-muted px-2 py-1 rounded font-semibold">View</button>
                            <button data-id="${esc(h.holdId)}" type="button" class="held-restore bg-indigo-600 text-white px-2.5 py-1 rounded font-semibold">Edit / Resume</button>
                            <button data-id="${esc(h.holdId)}" type="button" class="held-del surface-muted px-2 py-1 rounded font-semibold text-rose-700 dark:text-rose-300">Delete</button>
                          </td>
                        </tr>`
                        )
                        .join('')
                }
              </tbody>
            </table>
          </div>
        </div>

        <div class="section-box space-y-2">
          <div class="flex justify-between items-center">
            <div class="font-bold text-indigo-600 dark:text-indigo-400">Non-Posting Quotations / Estimates</div>
            ${canEstimatesF4 && cart.items.length ? `<button id="modal-est-now" type="button" class="bg-indigo-600 text-white px-2.5 py-1 rounded text-[11px] font-semibold">+ Add Estimate</button>` : ''}
          </div>
          <div class="table-shell">
            <table class="text-xs text-left tabular-nums">
              <thead><tr><th>Estimate No</th><th>Customer</th><th class="text-right">Net Total</th><th class="text-right">Actions</th></tr></thead>
              <tbody>
                ${
                  estList.length === 0
                    ? `<tr><td colspan="4" class="py-4 text-center text-slate-500">No saved estimates yet. Press F4 to save current cart as an estimate.</td></tr>`
                    : estList
                        .map(
                          (e) => `
                        <tr>
                          <td class="font-semibold">${esc(e.estimate_no)}</td>
                          <td>${esc(e.customer?.shop_name || 'Walk-in')}</td>
                          <td class="text-right font-bold">₹${Number(e.net_amount || 0).toFixed(2)}</td>
                          <td class="text-right whitespace-nowrap space-x-1">
                            <button data-id="${esc(e.estimate_no)}" type="button" class="est-view surface-muted px-2 py-1 rounded font-semibold">View</button>
                            <button data-id="${esc(e.estimate_no)}" type="button" class="est-print surface-muted px-2 py-1 rounded font-semibold">Print</button>
                            <button data-id="${esc(e.estimate_no)}" type="button" class="est-load bg-indigo-600 text-white px-2.5 py-1 rounded font-semibold">Edit / Convert</button>
                            <button data-id="${esc(e.estimate_no)}" type="button" class="est-del surface-muted px-2 py-1 rounded font-semibold text-rose-700 dark:text-rose-300">Delete</button>
                          </td>
                        </tr>`
                        )
                        .join('')
                }
              </tbody>
            </table>
          </div>
        </div>
      </div>`
    );

    document.getElementById('modal-hold-now')?.addEventListener('click', () => {
      cart.holdCurrentBill();
      clearPaymentDrafts();
      openHeldAndEstimatesModal();
      render();
      syncCustomerInputEl();
    });
    document.getElementById('modal-est-now')?.addEventListener('click', () => {
      const t = cart.computeTotals();
      saveNonPostingEstimate({
        customer: cart.customer,
        items: cart.items,
        invoiceDiscType: cart.invoiceDiscType,
        invoiceDiscVal: cart.invoiceDiscVal,
        netAmount: t.netPayable
      });
      openHeldAndEstimatesModal();
    });

    document.querySelectorAll('.held-view').forEach((b) =>
      b.addEventListener('click', () => {
        const h = heldList.find((x) => x.holdId === b.dataset.id);
        if (!h) return;
        alert(`Held Ticket ${h.holdId} (${h.customer?.shop_name || 'Walk-in'}):\n` + (h.items || []).map((i) => `• ${i.name} x${i.qty} @ ₹${i.unit_price}`).join('\n'));
      })
    );
    document.querySelectorAll('.held-restore').forEach((b) =>
      b.addEventListener('click', () => {
        if (cart.items.length > 0 && !confirm('Replace active cart items with this held bill?')) return;
        cart.restoreHeldBill(b.dataset.id);
        clearPaymentDrafts();
        window.vtelCloseModal();
        render();
        syncCustomerInputEl(); // Force customer box to match restored bill (fixes stale last-searched name)
        focusOmnibox();
      })
    );
    document.querySelectorAll('.held-del').forEach((b) =>
      b.addEventListener('click', () => {
        if (!confirm('Delete this held bill?')) return;
        cart.deleteHeldBill(b.dataset.id);
        openHeldAndEstimatesModal();
        render();
      })
    );

    document.querySelectorAll('.est-view').forEach((b) =>
      b.addEventListener('click', () => {
        const e = estList.find((x) => x.estimate_no === b.dataset.id);
        if (!e) return;
        alert(`Estimate ${e.estimate_no} (${e.customer?.shop_name || 'Walk-in'}):\n` + (e.items || []).map((i) => `• ${i.name} x${i.qty} @ ₹${i.unit_price}`).join('\n'));
      })
    );
    document.querySelectorAll('.est-print').forEach((b) =>
      b.addEventListener('click', () => {
        const e = estList.find((x) => x.estimate_no === b.dataset.id);
        if (e) triggerPrintHtml(buildEstimateHtml(e, appSettings));
      })
    );
    document.querySelectorAll('.est-load').forEach((b) =>
      b.addEventListener('click', () => {
        const e = estList.find((x) => x.estimate_no === b.dataset.id);
        if (!e) return;
        convertEstimateToCart(cart, e);
        clearPaymentDrafts();
        window.vtelCloseModal();
        render();
        syncCustomerInputEl();
        focusOmnibox();
      })
    );
    document.querySelectorAll('.est-del').forEach((b) =>
      b.addEventListener('click', () => {
        if (!confirm('Delete this estimate?')) return;
        saveLocalEstimates(estList.filter((x) => x.estimate_no !== b.dataset.id));
        openHeldAndEstimatesModal();
      })
    );
  }

  // --- RECENT SALES INVOICES MODAL (MERGES SUPABASE + LOCAL + FILTERS) ---
  async function openRecentBillsModal() {
    let remoteBills = [];
    if (supabase && isConfigured()) {
      const { data, error } = await supabase
        .from('invoices')
        .select('*, customers(shop_name, phone), invoice_items(*)')
        .order('created_at', { ascending: false })
        .limit(120);
      if (!error && Array.isArray(data)) {
        remoteBills = data;
      } else {
        // Fallback without nested join if PostgREST FK join fails
        const fb = await supabase.from('invoices').select('*').order('created_at', { ascending: false }).limit(120);
        remoteBills = fb.data || [];
      }
    }
    const localBills = loadLocalSavedInvoices();
    const mergedMap = new Map();
    for (const b of [...remoteBills, ...localBills]) {
      const key = String(b.invoice_no || b.id);
      if (!mergedMap.has(key)) mergedMap.set(key, b);
    }
    let bills = Array.from(mergedMap.values()).sort(
      (a, b) => new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime()
    );

    let qText = '';
    let dateFrom = '';
    let dateTo = '';
    let payStatus = 'ALL'; // ALL | PAID | DUE
    let recStatus = 'ALL'; // ALL | ACTIVE | VOID

    const drawBills = () => {
      const filtered = bills.filter((b) => {
        const custName = b.customers?.shop_name || b.customer_name || 'Walk-in';
        const custPhone = b.customers?.phone || b.customer_phone || '';
        const invDate = String(b.created_at || '').slice(0, 10);
        const isVoid = String(b.last_edit_reason || '').startsWith('VOIDED:');
        const due = Number(b.net_payable || 0) - Number(b.paid_amount || 0);

        if (qText && !`${b.invoice_no} ${custName} ${custPhone}`.toLowerCase().includes(qText.toLowerCase())) return false;
        if (dateFrom && invDate < dateFrom) return false;
        if (dateTo && invDate > dateTo) return false;
        if (payStatus === 'PAID' && due > 0.01) return false;
        if (payStatus === 'DUE' && due <= 0.01) return false;
        if (recStatus === 'ACTIVE' && isVoid) return false;
        if (recStatus === 'VOID' && !isVoid) return false;
        return true;
      });

      window.vtelOpenModal(
        `Recent Counter Memos & Sales Invoices (${filtered.length} / ${bills.length})`,
        `
        <div class="section-box grid grid-cols-1 sm:grid-cols-6 gap-2 items-center">
          <input id="rb-q" value="${esc(qText)}" placeholder="Search bill no / customer / phone..." class="sm:col-span-2 px-2.5 py-1.5 text-xs" />
          <input id="rb-from" type="date" value="${esc(dateFrom)}" class="px-2 py-1.5 text-xs" title="From Date" />
          <input id="rb-to" type="date" value="${esc(dateTo)}" class="px-2 py-1.5 text-xs" title="To Date" />
          <select id="rb-pay" class="px-2 py-1.5 text-xs font-semibold">
            <option value="ALL" ${payStatus === 'ALL' ? 'selected' : ''}>All Payments</option>
            <option value="PAID" ${payStatus === 'PAID' ? 'selected' : ''}>Fully Paid</option>
            <option value="DUE" ${payStatus === 'DUE' ? 'selected' : ''}>Credit / Due</option>
          </select>
          <select id="rb-stat" class="px-2 py-1.5 text-xs font-semibold">
            <option value="ALL" ${recStatus === 'ALL' ? 'selected' : ''}>All Status</option>
            <option value="ACTIVE" ${recStatus === 'ACTIVE' ? 'selected' : ''}>Active Only</option>
            <option value="VOID" ${recStatus === 'VOID' ? 'selected' : ''}>Voided Only</option>
          </select>
        </div>

        <div class="table-shell max-h-[54vh] overflow-y-auto">
          <table class="text-xs text-left tabular-nums">
            <thead>
              <tr>
                <th>Memo / Bill No</th>
                <th>Date</th>
                <th>Customer</th>
                <th class="text-right">Net Payable</th>
                <th class="text-right">Paid</th>
                <th class="text-right">Actions</th>
              </tr>
            </thead>
            <tbody>
              ${
                filtered.length === 0
                  ? `<tr><td colspan="6" class="py-6 text-center text-slate-500">No sales invoices match your filters.</td></tr>`
                  : filtered
                      .map((b) => {
                        const isVoid = String(b.last_edit_reason || '').startsWith('VOIDED:');
                        const cname = b.customers?.shop_name || b.customer_name || 'Walk-in';
                        return `
                        <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/50 ${isVoid ? 'opacity-60' : ''}">
                          <td class="font-semibold">${esc(b.invoice_no)}${b._offlineQueued ? ' <span class="text-[9px] text-amber-600">(Local)</span>' : ''}</td>
                          <td>${esc(String(b.created_at || '').slice(0, 16).replace('T', ' '))}</td>
                          <td>${esc(cname)}</td>
                          <td class="text-right font-bold">₹${Number(b.net_payable || 0).toFixed(2)}</td>
                          <td class="text-right">₹${Number(b.paid_amount || 0).toFixed(2)}</td>
                          <td class="text-right whitespace-nowrap space-x-1">
                            <button data-no="${esc(b.invoice_no)}" type="button" class="rb-view surface-muted px-2 py-1 rounded font-semibold">View</button>
                            ${canEditSalesInv && !isVoid && !b._offlineQueued ? `<button data-no="${esc(b.invoice_no)}" type="button" class="rb-edit surface-muted px-2 py-1 rounded font-semibold text-amber-700 dark:text-amber-300">Edit</button>` : ''}
                            ${canVoidSalesInv && !isVoid && !b._offlineQueued ? `<button data-no="${esc(b.invoice_no)}" type="button" class="rb-void surface-muted px-2 py-1 rounded font-semibold text-rose-700 dark:text-rose-300">Delete</button>` : ''}
                          </td>
                        </tr>`;
                      })
                      .join('')
              }
            </tbody>
          </table>
        </div>`
      );

      document.getElementById('rb-q')?.addEventListener('input', (e) => {
        qText = e.target.value;
        drawBills();
        const inp = document.getElementById('rb-q');
        inp?.focus();
        inp?.setSelectionRange(inp.value.length, inp.value.length);
      });
      document.getElementById('rb-from')?.addEventListener('change', (e) => { dateFrom = e.target.value; drawBills(); });
      document.getElementById('rb-to')?.addEventListener('change', (e) => { dateTo = e.target.value; drawBills(); });
      document.getElementById('rb-pay')?.addEventListener('change', (e) => { payStatus = e.target.value; drawBills(); });
      document.getElementById('rb-stat')?.addEventListener('change', (e) => { recStatus = e.target.value; drawBills(); });

      document.querySelectorAll('.rb-view').forEach((btn) =>
        btn.addEventListener('click', () => {
          const b = bills.find((x) => String(x.invoice_no) === String(btn.dataset.no));
          if (!b) return;
          const lines = b.invoice_items || b.items || [];
          window.vtelOpenModal(
            `Memo Details: ${b.invoice_no}`,
            `
            <div class="grid grid-cols-2 gap-3 section-box">
              <div><span class="text-slate-500">Customer:</span> <strong>${esc(b.customers?.shop_name || b.customer_name || 'Walk-in')}</strong></div>
              <div><span class="text-slate-500">Date:</span> <strong>${esc(String(b.created_at || '').slice(0, 16).replace('T', ' '))}</strong></div>
              <div><span class="text-slate-500">Total Discount:</span> <strong>₹${Number(b.discount || 0).toFixed(2)}</strong></div>
              <div><span class="text-slate-500">Net Payable:</span> <strong>₹${Number(b.net_payable || 0).toFixed(2)}</strong></div>
              <div><span class="text-slate-500">Paid:</span> <strong>₹${Number(b.paid_amount || 0).toFixed(2)}</strong></div>
              ${b.last_edit_reason ? `<div class="col-span-2 text-amber-700 dark:text-amber-300"><strong>Audit Note:</strong> ${esc(b.last_edit_reason)}</div>` : ''}
            </div>
            <div class="table-shell">
              <table class="text-xs text-left tabular-nums">
                <thead><tr><th>Item</th><th class="text-center">Qty</th><th class="text-right">Rate</th><th class="text-right">Amt</th></tr></thead>
                <tbody>
                  ${lines.map((l) => `<tr>
                    <td>${esc(l.product_name || l.name)}</td>
                    <td class="text-center">${l.qty}</td>
                    <td class="text-right">₹${Number(l.unit_price || 0).toFixed(2)}</td>
                    <td class="text-right font-bold">₹${Number((l.qty || 0) * (l.unit_price || 0)).toFixed(2)}</td>
                  </tr>`).join('')}
                </tbody>
              </table>
            </div>
            <div class="flex justify-between gap-2">
              <button id="rb-back" type="button" class="surface-muted px-3 py-2 rounded-lg font-semibold">Back to List</button>
              <button id="rb-reprint" type="button" class="bg-indigo-600 text-white font-semibold px-4 py-2 rounded-lg">Reprint 80mm Memo</button>
            </div>`
          );
          document.getElementById('rb-back')?.addEventListener('click', drawBills);
          document.getElementById('rb-reprint')?.addEventListener('click', () => {
            triggerPrintHtml(
              buildCounterMemoHtml(
                {
                  memoNo: b.invoice_no,
                  dateStr: String(b.created_at || '').slice(0, 16).replace('T', ' '),
                  customerName: b.customers?.shop_name || b.customer_name || 'Walk-in',
                  customerPhone: b.customers?.phone || b.customer_phone || '',
                  lines: lines.map((l) => ({
                    name: l.product_name || l.name,
                    qty: l.qty,
                    unit_price: Number(l.unit_price || 0),
                    netLine: Number(l.subtotal || 0)
                  })),
                  rawSubtotal: Number(b.gross_amount || 0),
                  totalSavings: Number(b.discount || 0),
                  netPayable: Number(b.net_payable || 0),
                  paidAmount: Number(b.paid_amount || 0),
                  last_edit_reason: b.last_edit_reason
                },
                appSettings
              )
            );
          });
        })
      );

      document.querySelectorAll('.rb-edit').forEach((btn) =>
        btn.addEventListener('click', () => {
          window.vtelCloseModal();
          if (typeof onNavigate === 'function') {
            onNavigate('purchase', { initialTab: 'edit-inv' });
          } else {
            alert('Open Purchases & Bill Edits → Controlled Sales Invoice Edits to revise line items.');
          }
        })
      );

      document.querySelectorAll('.rb-void').forEach((btn) =>
        btn.addEventListener('click', async () => {
          const b = bills.find((x) => String(x.invoice_no) === String(btn.dataset.no));
          if (!b) return;
          const reason = prompt(`Void / Delete bill ${b.invoice_no} and restore shelf stock? Enter mandatory reason:`);
          if (!reason || !reason.trim()) return;
          try {
            await editSavedInvoice({
              invoiceId: b.id,
              newItems: [],
              newDiscount: 0,
              newPaidAmount: 0,
              editReason: `VOIDED: ${reason.trim()}`,
              editedByRole: session.role
            });
            if (typeof refreshCatalog === 'function') await refreshCatalog();
            openRecentBillsModal();
          } catch (err) {
            alert(err.message);
          }
        })
      );
    };

    drawBills();
  }

  // --- F9 QUICK STOCK & PRICE LOOKUP MODAL (ArrowUp/ArrowDown Ready) ---
  function openQuickLookupModal() {
    let q = '';
    let hlIdx = 0;

    const drawLookup = () => {
      const matches = searchCatalogItems(catalog, q, 60);
      const grouped = groupMatchesByCategory(matches);
      const flat = flattenGroups(grouped);
      if (hlIdx >= flat.length) hlIdx = 0;
      if (hlIdx < 0) hlIdx = 0;

      let runningIdx = 0;
      window.vtelOpenModal(
        'F9 — Category-Wise Stock & Default Price Lookup',
        `
        <input id="f9-lookup-input" value="${esc(q)}" placeholder="Type model, brand, category, or barcode (Arrow keys + Enter to view)..." class="w-full p-2.5 text-xs" />
        <div class="max-h-[58vh] overflow-y-auto space-y-3">
          ${
            grouped.length === 0
              ? `<div class="section-box text-center text-slate-500">No matching items found.</div>`
              : grouped
                  .map(
                    (g) => `
                  <div class="table-shell">
                    <div class="px-3 py-1.5 bg-indigo-50 dark:bg-indigo-950/60 border-b border-slate-200 dark:border-slate-700 flex justify-between items-center">
                      <span class="font-bold text-indigo-700 dark:text-indigo-300 text-xs">${esc(g.category)}</span>
                      <span class="text-[11px] font-semibold text-slate-500">${g.rows.length} match(es)</span>
                    </div>
                    <table class="text-xs text-left tabular-nums">
                      <thead><tr><th>Model / Variant</th><th>Barcode</th><th class="text-center">Shelf Stk</th><th class="text-right">Default Rate</th><th class="text-right">Action</th></tr></thead>
                      <tbody>
                        ${g.rows
                          .map((p) => {
                            const myIdx = runningIdx++;
                            const stk = Number(p.actual_stock_qty ?? p.stock_qty ?? 0);
                            const isHl = myIdx === hlIdx;
                            return `
                            <tr data-f9-idx="${myIdx}" class="${isHl ? 'bg-indigo-100/80 dark:bg-indigo-950/70' : ''}">
                              <td class="font-medium">${esc(p.model_name)}</td>
                              <td class="text-slate-500">${esc(p.sku_barcode || '-')}</td>
                              <td class="text-center font-bold ${stk <= 0 ? 'text-rose-600' : 'text-emerald-600'}">${stk}</td>
                              <td class="text-right font-bold">₹${Number(p.price_default ?? p.price_trade_b ?? 0).toFixed(2)}</td>
                              <td class="text-right">
                                <button data-id="${p.id}" type="button" class="f9-view surface-muted px-2 py-1 rounded font-semibold">View</button>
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
        </div>`
      );

      const inp = document.getElementById('f9-lookup-input');
      inp?.focus();
      inp?.setSelectionRange(inp.value.length, inp.value.length);
      inp?.addEventListener('input', (e) => {
        q = e.target.value;
        hlIdx = 0;
        drawLookup();
      });
      inp?.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          if (flat.length) { hlIdx = (hlIdx + 1) % flat.length; drawLookup(); }
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          if (flat.length) { hlIdx = (hlIdx - 1 + flat.length) % flat.length; drawLookup(); }
        } else if (e.key === 'Enter' && flat[hlIdx]) {
          e.preventDefault();
          openItemViewModal(flat[hlIdx]);
        }
      });

      document.querySelectorAll('.f9-view').forEach((b) =>
        b.addEventListener('click', () => {
          const p = catalog.find((x) => String(x.id) === String(b.dataset.id));
          if (p) openItemViewModal(p);
        })
      );
    };

    drawLookup();
  }

  // --- PARTIAL SEARCH AREA RENDER (Preserves Omnibox Focus & Zero Flicker) ---
  function renderSearchArea() {
    const chipsEl = document.getElementById('pos-cat-chips');
    const resultsEl = document.getElementById('pos-search-results');
    if (!chipsEl || !resultsEl) return;

    const rawMatches = searchCatalogItems(catalog, searchQuery, 80);
    const groupedAll = groupMatchesByCategory(rawMatches);
    const visibleGroups =
      activeCategoryFilter === 'ALL'
        ? groupedAll
        : groupedAll.filter((g) => g.category === activeCategoryFilter);

    visibleFlatItems = flattenGroups(visibleGroups);
    if (highlightedIdx >= visibleFlatItems.length) highlightedIdx = Math.max(0, visibleFlatItems.length - 1);
    if (highlightedIdx < 0) highlightedIdx = 0;

    chipsEl.innerHTML = `
      <button data-cat="ALL" type="button" class="cat-pill px-2.5 py-1 rounded-md text-[11px] font-semibold border transition ${
        activeCategoryFilter === 'ALL'
          ? 'bg-indigo-600 text-white border-indigo-600'
          : 'surface-muted hover:border-indigo-400'
      }">All (${rawMatches.length})</button>
      ${groupedAll
        .map(
          (g) => `
        <button data-cat="${esc(g.category)}" type="button" class="cat-pill px-2.5 py-1 rounded-md text-[11px] font-semibold border transition ${
          activeCategoryFilter === g.category
            ? 'bg-indigo-600 text-white border-indigo-600'
            : 'surface-muted hover:border-indigo-400'
        }">${esc(g.category)} (${g.rows.length})</button>`
        )
        .join('')}
    `;

    let flatCounter = 0;
    resultsEl.innerHTML =
      visibleGroups.length === 0
        ? `<div class="section-box text-center text-xs text-slate-500 py-8">No matching items in catalog.</div>`
        : visibleGroups
            .map(
              (g) => `
            <div class="table-shell">
              <div class="px-3 py-1.5 bg-indigo-50/90 dark:bg-indigo-950/60 border-b border-slate-200 dark:border-slate-700 flex items-center justify-between">
                <span class="font-bold text-[11px] tracking-wide text-indigo-700 dark:text-indigo-300">${esc(g.category)}</span>
                <span class="text-[10px] font-semibold px-2 py-0.5 rounded bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700">${g.rows.length} item(s)</span>
              </div>
              <div class="divide-y divide-slate-200 dark:divide-slate-700">
                ${g.rows
                  .map((p) => {
                    const myIdx = flatCounter++;
                    const isHl = myIdx === highlightedIdx;
                    const stk = Number(p.actual_stock_qty ?? p.stock_qty ?? 0);
                    const rate = resolveCustomerItemRate(p);
                    return `
                    <div data-flat-idx="${myIdx}" class="pos-match-row px-3 py-2 flex items-center justify-between gap-2 transition ${
                      isHl
                        ? 'bg-indigo-100/90 dark:bg-indigo-950/80 ring-1 ring-inset ring-indigo-500'
                        : 'hover:bg-slate-50 dark:hover:bg-slate-800/50'
                    }">
                      <div class="min-w-0 flex-1 cursor-pointer pos-pick-item" data-id="${p.id}">
                        <div class="font-semibold text-xs truncate">${isHl ? '▸ ' : ''}${esc(p.model_name)}</div>
                        <div class="text-[11px] text-slate-500 flex flex-wrap items-center gap-1.5 mt-0.5">
                          <span>${esc(p.sku_barcode || '')}</span>
                          ${p.company ? `<span class="px-1.5 py-0.2 rounded surface-muted text-[10px]">${esc(p.company)}</span>` : ''}
                          <span class="px-1.5 py-0.2 rounded text-[10px] font-bold ${
                            stk <= 0
                              ? 'bg-rose-50 text-rose-700 border border-rose-200 dark:bg-rose-950 dark:text-rose-300 dark:border-rose-800'
                              : 'bg-emerald-50 text-emerald-700 border border-emerald-200 dark:bg-emerald-950 dark:text-emerald-300 dark:border-emerald-800'
                          }">Stk: ${stk}</span>
                        </div>
                      </div>
                      <div class="flex items-center gap-1.5 shrink-0 tabular-nums">
                        <span class="font-bold text-xs text-indigo-600 dark:text-indigo-400 mr-1">₹${rate.toFixed(2)}</span>
                        <button data-id="${p.id}" type="button" class="pos-view-item surface-muted px-2 py-1 rounded text-[11px] font-semibold hover:border-indigo-400">View</button>
                        <button data-id="${p.id}" type="button" class="pos-pick-item bg-indigo-600 hover:bg-indigo-700 text-white px-2.5 py-1 rounded text-[11px] font-semibold">+ Add</button>
                      </div>
                    </div>`;
                  })
                  .join('')}
              </div>
            </div>`
            )
            .join('');

    chipsEl.querySelectorAll('.cat-pill').forEach((btn) =>
      btn.addEventListener('click', () => {
        activeCategoryFilter = btn.dataset.cat;
        highlightedIdx = 0;
        renderSearchArea();
        focusOmnibox();
      })
    );

    resultsEl.querySelectorAll('.pos-pick-item').forEach((el) =>
      el.addEventListener('click', () => {
        const prod = catalog.find((p) => String(p.id) === String(el.dataset.id));
        if (prod) {
          addProductWithMatrixRate(prod, 1);
          render();
          focusOmnibox();
        }
      })
    );

    resultsEl.querySelectorAll('.pos-view-item').forEach((el) =>
      el.addEventListener('click', () => {
        const prod = catalog.find((p) => String(p.id) === String(el.dataset.id));
        if (prod) openItemViewModal(prod);
      })
    );

    const activeRow = resultsEl.querySelector(`.pos-match-row[data-flat-idx="${highlightedIdx}"]`);
    if (activeRow) activeRow.scrollIntoView({ block: 'nearest' });
  }

  function updateSearchHighlightOnly() {
    const resultsEl = document.getElementById('pos-search-results');
    if (!resultsEl) return;
    resultsEl.querySelectorAll('.pos-match-row').forEach((row) => {
      const idx = Number(row.dataset.flatIdx);
      const isHl = idx === highlightedIdx;
      row.className = `pos-match-row px-3 py-2 flex items-center justify-between gap-2 transition ${
        isHl
          ? 'bg-indigo-100/90 dark:bg-indigo-950/80 ring-1 ring-inset ring-indigo-500'
          : 'hover:bg-slate-50 dark:hover:bg-slate-800/50'
      }`;
      const titleDiv = row.querySelector('.pos-pick-item > div');
      if (titleDiv) {
        const cleanTxt = titleDiv.textContent.replace(/^▸\s*/, '');
        titleDiv.textContent = isHl ? `▸ ${cleanTxt}` : cleanTxt;
      }
    });
    const activeRow = resultsEl.querySelector(`.pos-match-row[data-flat-idx="${highlightedIdx}"]`);
    if (activeRow) activeRow.scrollIntoView({ block: 'nearest' });
  }

  // --- MAIN RENDER ---
  function render() {
    const totals = cart.computeTotals();
    const cust = cart.customer || cart.defaultCustomer;
    const prevBal = Number(cust.current_balance || 0);
    const heldCount = cart.getHeldBills().length;
    const upiSplitSummary = showSplitUpi ? buildUpiSplitSummary(upiSplits) : null;

    ws.innerHTML = `
      <div class="grid grid-cols-1 lg:grid-cols-12 gap-4">
        <!-- LEFT 5 COLS: CATEGORY-GROUPED OMNIBOX SEARCH -->
        <div class="lg:col-span-5 surface-card rounded-xl p-4 flex flex-col gap-3">
          <div class="flex flex-wrap items-center justify-between gap-2 pb-2.5 border-b border-slate-200 dark:border-slate-700">
            <div>
              <h2 class="font-bold text-sm text-indigo-600 dark:text-indigo-400">Item &amp; Barcode Search (Category-Wise)</h2>
              <p class="text-[11px] text-slate-500">↑/↓ Select • Enter Add • F2 Focus • F8 Disc/pc • F9 Lookup</p>
            </div>
            <div class="flex gap-1.5">
              ${canLookupF9 ? `<button id="btn-f9-lookup" type="button" class="surface-muted px-2.5 py-1 rounded-lg text-[11px] font-semibold hover:border-indigo-400">F9 Lookup</button>` : ''}
              ${canQuickLocal ? `<button id="btn-quick-local-item" type="button" class="surface-muted px-2.5 py-1 rounded-lg text-[11px] font-semibold text-indigo-600 dark:text-indigo-400 hover:border-indigo-400">+ Local Item</button>` : ''}
              ${canCreateItem ? `<button id="btn-pos-add-item" type="button" class="surface-muted px-2.5 py-1 rounded-lg text-[11px] font-semibold text-emerald-700 dark:text-emerald-300 hover:border-emerald-400">+ Add Item</button>` : ''}
            </div>
          </div>

          <input id="pos-omnibox" type="text" value="${esc(searchQuery)}" placeholder="Scan barcode or type model (e.g. A15 combo, dc 101)..."
            class="w-full px-3 py-2.5 text-xs font-medium" />

          <div id="pos-cat-chips" class="flex flex-wrap gap-1.5"></div>
          <div id="pos-search-results" class="max-h-[62vh] overflow-y-auto space-y-3 pr-0.5"></div>
        </div>

        <!-- RIGHT 7 COLS: BANNER, CUSTOMER BAR, CART TABLE & MULTI-TENDER CHECKOUT -->
        <div class="lg:col-span-7 flex flex-col gap-3">
          ${
            lastCheckoutBanner
              ? `<div class="surface-card rounded-xl p-3 border-2 border-emerald-400 dark:border-emerald-700 bg-emerald-50/60 dark:bg-emerald-950/40 flex flex-wrap items-center justify-between gap-2 text-xs">
                  <div class="space-y-0.5">
                    <div class="font-bold text-emerald-800 dark:text-emerald-300">
                      Saved Counter Memo: ${esc(lastCheckoutBanner.memoSnapshot?.memoNo || '')}
                      ${lastCheckoutBanner.queuedOffline ? '(Queued Offline)' : ''}
                    </div>
                    ${
                      lastCheckoutBanner.gstInvoiceSaved?.gst_invoice_no
                        ? `<div class="text-[11px] font-semibold text-indigo-700 dark:text-indigo-300">
                            Auto-Generated GST Tax Invoice: ${esc(lastCheckoutBanner.gstInvoiceSaved.gst_invoice_no)}
                          </div>`
                        : ''
                    }
                  </div>
                  <div class="flex flex-wrap items-center gap-1.5">
                    <button id="btn-bnr-reprint-memo" type="button" class="surface-card px-2.5 py-1 rounded font-semibold hover:border-indigo-400">Reprint Memo</button>
                    ${
                      lastCheckoutBanner.gstInvoiceSaved?.gst_invoice_no && canPrintGst
                        ? `<button id="btn-bnr-print-gst" type="button" class="bg-indigo-600 hover:bg-indigo-700 text-white px-2.5 py-1 rounded font-semibold">Print GST Invoice</button>`
                        : ''
                    }
                    ${
                      lastCheckoutBanner.waUrl && showPrevBal
                        ? `<a href="${esc(lastCheckoutBanner.waUrl)}" target="_blank" rel="noopener" class="surface-card px-2.5 py-1 rounded font-semibold text-emerald-700 dark:text-emerald-300">Send WhatsApp</a>`
                        : ''
                    }
                    <button id="btn-bnr-close" type="button" class="surface-muted px-2 py-1 rounded font-semibold">✕</button>
                  </div>
                </div>`
              : ''
          }

          <!-- CUSTOMER & ACTION TOOLBAR BOX -->
          <div class="surface-card rounded-xl p-3.5 space-y-2.5">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <div class="flex items-center gap-1.5 flex-1 min-w-[240px]">
                <input id="pos-customer-search" list="pos-cust-datalist" value="${esc(formatCustomerLabel(cust))}" placeholder="F3 Search Customer by Name or Phone..."
                  class="flex-1 px-3 py-1.5 text-xs font-semibold" />
                <button id="btn-cust-clear" type="button" title="Reset to Walk-in Customer" class="surface-muted px-2 py-1.5 rounded-lg text-xs font-bold hover:border-rose-400">✕</button>
                <datalist id="pos-cust-datalist">
                  ${customers.map((c) => `<option value="${esc(formatCustomerLabel(c))}"></option>`).join('')}
                </datalist>
              </div>
              <div class="flex flex-wrap items-center gap-1.5 text-[11px]">
                ${canCustCreateEdit ? `<button id="btn-cust-new" type="button" class="bg-indigo-600 hover:bg-indigo-700 text-white font-semibold px-2.5 py-1.5 rounded-lg">+ Add</button>` : ''}
                <button id="btn-cust-view" type="button" class="surface-muted font-semibold px-2.5 py-1.5 rounded-lg hover:border-indigo-400">View</button>
                ${canCustCreateEdit ? `<button id="btn-cust-edit" type="button" class="surface-muted font-semibold px-2.5 py-1.5 rounded-lg text-amber-700 dark:text-amber-300 hover:border-amber-400">Edit</button>` : ''}
                <button id="btn-cust-dir" type="button" class="surface-muted font-semibold px-2.5 py-1.5 rounded-lg hover:border-indigo-400">All Customers</button>
              </div>
            </div>

            <div class="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-200 dark:border-slate-700 text-[11px]">
              <div class="flex flex-wrap items-center gap-2">
                <span class="px-2 py-0.5 rounded surface-muted font-semibold">Tier: ${esc(priceLabels[cust.customer_type] || cust.customer_type || 'DEFAULT')}</span>
                ${cust.gstin ? `<span class="px-2 py-0.5 rounded bg-emerald-50 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300 border border-emerald-300 dark:border-emerald-800 font-semibold">GSTIN: ${esc(cust.gstin)}</span>` : ''}
                ${
                  showPrevBal
                    ? `<span class="px-2 py-0.5 rounded font-bold border ${
                        prevBal > 0
                          ? 'bg-rose-50 text-rose-700 border-rose-300 dark:bg-rose-950 dark:text-rose-300 dark:border-rose-800'
                          : prevBal < 0
                          ? 'bg-emerald-50 text-emerald-700 border-emerald-300 dark:bg-emerald-950 dark:text-emerald-300 dark:border-emerald-800'
                          : 'surface-muted'
                      }">Prev Bal: ₹${prevBal.toFixed(2)} ${prevBal < 0 ? '(Advance)' : ''}</span>`
                    : ''
                }
              </div>
              <div class="flex flex-wrap items-center gap-1.5">
                ${canEstimatesF4 ? `<button id="btn-f4-est" type="button" class="surface-muted px-2.5 py-1 rounded font-semibold hover:border-indigo-400">F4 Estimate</button>` : ''}
                ${canHoldF6F7 ? `<button id="btn-f6-hold" type="button" class="surface-muted px-2.5 py-1 rounded font-semibold hover:border-indigo-400">F6 Hold</button>` : ''}
                ${canHoldF6F7 ? `<button id="btn-f7-held" type="button" class="surface-muted px-2.5 py-1 rounded font-semibold hover:border-indigo-400">F7 Held/Est (${heldCount})</button>` : ''}
                ${canRecentBills ? `<button id="btn-recent-bills" type="button" class="surface-muted px-2.5 py-1 rounded font-semibold hover:border-indigo-400">Recent Bills</button>` : ''}
              </div>
            </div>
          </div>

          <!-- CART LINES TABLE BOX -->
          <div class="surface-card rounded-xl p-3.5 space-y-2">
            <div class="flex flex-wrap justify-between items-center gap-2">
              <span class="font-bold text-xs text-slate-700 dark:text-slate-200">Active Bill Lines (${totals.lines.length}) • Total Qty: ${totals.totalUnits}</span>
              <span class="text-[11px] text-slate-500"><strong>F8</strong> Per-piece disc (memo prints Total Discount only) • Use -1 Qty for return</span>
            </div>

            <div class="table-shell overflow-x-auto max-h-[34vh] overflow-y-auto">
              <table class="text-xs text-left tabular-nums">
                <thead>
                  <tr>
                    <th>Item Description</th>
                    <th class="text-center w-20">Qty</th>
                    <th class="text-right w-24">Rate (₹)</th>
                    <th class="text-right w-32">Disc / pc (F8)</th>
                    <th class="text-right">Net (₹)</th>
                    <th class="text-right">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  ${
                    totals.lines.length === 0
                      ? `<tr><td colspan="6" class="py-8 text-center text-slate-500">Cart is empty. Scan a barcode, press Enter on a match, or click + Add.</td></tr>`
                      : totals.lines
                          .map(
                            (l, idx) => `
                          <tr data-cart-row="${idx}" class="cart-row cursor-pointer ${
                              idx === cart.selectedIndex
                                ? 'bg-indigo-50/70 dark:bg-indigo-950/40'
                                : 'hover:bg-slate-50 dark:hover:bg-slate-800/50'
                            }">
                            <td>
                              <div class="font-semibold">${esc(l.name)}</div>
                              <div class="text-[10px] text-slate-500">Stk: ${l.available_stock} • ${esc(l.sku_barcode || '')}${l.unit_disc > 0 ? ` • Eff: ₹${l.effective_unit_price.toFixed(2)}/pc` : ''}</div>
                            </td>
                            <td class="text-center">
                              <input data-idx="${idx}" type="number" value="${l.qty}" class="cart-qty w-16 text-center py-1 text-xs font-bold" />
                            </td>
                            <td class="text-right">
                              <input data-idx="${idx}" type="number" step="0.01" value="${l.unit_price}" ${!canRateOverride ? 'readonly title="Rate override restricted"' : ''} class="cart-rate w-20 text-right py-1 text-xs font-semibold ${!canRateOverride ? 'opacity-75 cursor-not-allowed' : ''}" />
                            </td>
                            <td class="text-right">
                              <div class="inline-flex items-center gap-1">
                                <select data-idx="${idx}" ${!canDiscountF8 ? 'disabled' : ''} class="cart-disc-type py-1 px-1 text-[10px]">
                                  <option value="AMT" ${l.disc_type === 'AMT' ? 'selected' : ''}>₹/pc</option>
                                  <option value="PCT" ${l.disc_type === 'PCT' ? 'selected' : ''}>%/pc</option>
                                </select>
                                <input data-idx="${idx}" type="number" step="0.01" value="${l.disc_val}" ${!canDiscountF8 ? 'disabled' : ''} placeholder="0" class="cart-disc-val w-14 text-right py-1 text-xs" />
                              </div>
                            </td>
                            <td class="text-right font-bold">₹${l.netLine.toFixed(2)}</td>
                            <td class="text-right whitespace-nowrap space-x-1">
                              ${l._rawProduct ? `<button data-idx="${idx}" type="button" class="cart-view surface-muted px-2 py-1 rounded text-[11px] font-semibold">View</button>` : ''}
                              <button data-idx="${idx}" type="button" class="cart-del surface-muted px-2 py-1 rounded text-[11px] font-semibold text-rose-700 dark:text-rose-300">Delete</button>
                            </td>
                          </tr>`
                          )
                          .join('')
                  }
                </tbody>
              </table>
            </div>
          </div>

          <!-- CHECKOUT & MULTI-TENDER BOX -->
          <div class="surface-card rounded-xl p-4 space-y-3">
            <div class="grid grid-cols-2 sm:grid-cols-4 gap-2.5 tabular-nums">
              <div class="kpi-box">
                <div class="text-[10px] uppercase font-bold text-slate-500">Gross Subtotal</div>
                <div class="text-sm font-bold mt-0.5">₹${totals.rawSubtotal.toFixed(2)}</div>
              </div>
              <div class="kpi-box">
                <div class="text-[10px] uppercase font-bold text-slate-500">Extra Bill Disc</div>
                <div class="flex items-center gap-1 mt-0.5">
                  <select id="inv-disc-type" ${!canDiscountF8 ? 'disabled' : ''} class="py-0.5 px-1 text-[11px]">
                    <option value="AMT" ${cart.invoiceDiscType === 'AMT' ? 'selected' : ''}>₹</option>
                    <option value="PCT" ${cart.invoiceDiscType === 'PCT' ? 'selected' : ''}>%</option>
                  </select>
                  <input id="inv-disc-val" type="number" step="0.01" value="${cart.invoiceDiscVal}" ${!canDiscountF8 ? 'disabled' : ''} class="w-16 py-0.5 px-1.5 text-xs font-bold" />
                </div>
              </div>
              <div class="kpi-box border-l-amber-500">
                <div class="text-[10px] uppercase font-bold text-slate-500">Total Discount</div>
                <div class="text-sm font-bold text-emerald-600 dark:text-emerald-400 mt-0.5">₹${totals.totalSavings.toFixed(2)}</div>
              </div>
              <div class="kpi-box border-l-emerald-500">
                <div class="text-[10px] uppercase font-bold text-slate-500">Net Payable</div>
                <div class="text-base font-extrabold text-indigo-600 dark:text-indigo-400 mt-0.5">₹${totals.netPayable.toFixed(2)}</div>
              </div>
            </div>

            <div class="section-box space-y-2.5 text-xs">
              <div class="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                <div>
                  <label class="font-semibold text-slate-600 dark:text-slate-300">Cash Paid (₹)</label>
                  <input id="pay-cash" type="number" step="0.01" value="${esc(payCashDraft)}" placeholder="0.00" class="w-full mt-1 p-2 font-bold" />
                </div>
                <div>
                  <div class="flex justify-between items-center">
                    <label class="font-semibold text-slate-600 dark:text-slate-300">UPI Paid (₹)</label>
                    <button id="btn-toggle-split-upi" type="button" class="text-[10px] font-bold text-indigo-600 dark:text-indigo-400 hover:underline">${showSplitUpi ? 'Single UPI' : '+ Split UPI'}</button>
                  </div>
                  ${
                    showSplitUpi
                      ? `<div class="mt-1 p-2 surface-card rounded-lg font-bold text-indigo-600">Split Total: ₹${(upiSplitSummary?.totalUpi || 0).toFixed(2)}</div>`
                      : `<input id="pay-upi" type="number" step="0.01" value="${esc(payUpiDraft)}" placeholder="0.00" class="w-full mt-1 p-2 font-bold" />`
                  }
                </div>
                <div>
                  <label class="font-semibold text-slate-600 dark:text-slate-300">NEFT / Bank + UTR (Opt)</label>
                  <div class="flex gap-1 mt-1">
                    <input id="pay-neft" type="number" step="0.01" value="${esc(payNeftDraft)}" placeholder="₹" class="w-1/2 p-2 font-bold" />
                    <input id="pay-utr" type="text" value="${esc(payUtrDraft)}" placeholder="UTR" class="w-1/2 p-2" />
                  </div>
                </div>
              </div>

              ${
                showSplitUpi
                  ? `<div class="surface-card rounded-lg p-2.5 space-y-2">
                      <div class="flex justify-between items-center">
                        <span class="font-bold text-[11px]">Multiple UPI Splits &amp; Commission Rules</span>
                        <button id="btn-add-upi-row" type="button" class="surface-muted px-2 py-0.5 rounded text-[10px] font-bold">+ Add UPI Row</button>
                      </div>
                      ${upiSplits
                        .map(
                          (row, i) => `
                        <div class="grid grid-cols-12 gap-1.5 items-center">
                          <input data-i="${i}" value="${esc(row.account)}" placeholder="UPI Account" class="upi-acc col-span-5 p-1.5 text-xs" />
                          <input data-i="${i}" type="number" step="0.01" value="${esc(row.amount)}" placeholder="Amount ₹" class="upi-amt col-span-3 p-1.5 text-xs font-bold" />
                          <input data-i="${i}" type="number" step="0.01" value="${esc(row.comm_val)}" placeholder="Fee %" class="upi-comm col-span-3 p-1.5 text-xs" />
                          <button data-i="${i}" type="button" class="upi-del col-span-1 surface-muted py-1.5 rounded text-rose-600 font-bold">×</button>
                        </div>`
                        )
                        .join('')}
                    </div>`
                  : ''
              }
            </div>

            <div class="flex flex-wrap items-center justify-between gap-2 pt-1">
              <button id="btn-clear-cart" type="button" class="surface-muted px-3 py-2 rounded-lg text-xs font-semibold text-rose-700 dark:text-rose-300 hover:border-rose-400">Clear Cart</button>
              <div class="flex flex-wrap gap-2">
                <button id="btn-f5-express" type="button" class="surface-muted px-3.5 py-2 rounded-lg text-xs font-bold hover:border-indigo-400">
                  F5 Express Cash (₹${totals.netPayable.toFixed(2)})
                </button>
                <button id="btn-save-print" type="button" class="bg-indigo-600 hover:bg-indigo-700 text-white font-bold px-5 py-2 rounded-lg text-xs shadow-sm">
                  Save &amp; Print 80mm Memo
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>`;

    renderSearchArea();

    // --- OMNIBOX SEARCH + ARROW UP/DOWN + ENTER ---
    const omnibox = document.getElementById('pos-omnibox');
    omnibox?.addEventListener('input', (e) => {
      searchQuery = e.target.value;
      activeCategoryFilter = 'ALL';
      highlightedIdx = 0;
      renderSearchArea();
    });

    omnibox?.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (visibleFlatItems.length > 0) {
          highlightedIdx = (highlightedIdx + 1) % visibleFlatItems.length;
          updateSearchHighlightOnly();
        }
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (visibleFlatItems.length > 0) {
          highlightedIdx = (highlightedIdx - 1 + visibleFlatItems.length) % visibleFlatItems.length;
          updateSearchHighlightOnly();
        }
      } else if (e.key === 'Enter') {
        e.preventDefault();
        const exact = findExactBarcode(catalog, omnibox.value);
        if (exact) {
          addProductWithMatrixRate(exact, 1);
          searchQuery = '';
          highlightedIdx = 0;
          render();
          focusOmnibox();
          return;
        }
        const picked = visibleFlatItems[highlightedIdx] || visibleFlatItems[0];
        if (picked) {
          addProductWithMatrixRate(picked, 1);
          searchQuery = '';
          highlightedIdx = 0;
          render();
          focusOmnibox();
        }
      } else if (e.key === 'Tab' && !e.shiftKey) {
        e.preventDefault();
        const cEl = document.getElementById('pos-customer-search');
        cEl?.focus();
        cEl?.select();
      }
    });

    // --- CUSTOMER SEARCH & RESET ---
    const custSearch = document.getElementById('pos-customer-search');
    const resolveTypedCustomer = () => {
      const val = (custSearch?.value || '').trim().toLowerCase();
      if (!val) return;
      const matched = customers.find(
        (c) =>
          formatCustomerLabel(c).toLowerCase() === val ||
          String(c.phone || '').toLowerCase() === val ||
          String(c.shop_name || '').toLowerCase() === val
      );
      if (matched) {
        repriceCartForCustomer(matched);
        render();
        syncCustomerInputEl();
        focusOmnibox();
      }
    };
    custSearch?.addEventListener('change', resolveTypedCustomer);
    custSearch?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        resolveTypedCustomer();
      } else if ((e.key === 'Tab' && e.shiftKey) || e.key === 'Escape') {
        e.preventDefault();
        syncCustomerInputEl();
        focusOmnibox();
      }
    });

    document.getElementById('btn-cust-clear')?.addEventListener('click', () => {
      repriceCartForCustomer(customers[0]);
      render();
      syncCustomerInputEl();
      focusOmnibox();
    });

    // --- CART ROW EVENTS ---
    ws.querySelectorAll('.cart-row').forEach((tr) =>
      tr.addEventListener('click', () => {
        cart.selectedIndex = Number(tr.dataset.cartRow);
      })
    );
    ws.querySelectorAll('.cart-qty').forEach((inp) => {
      inp.addEventListener('change', () => {
        snapshotPaymentInputs();
        cart.updateLineQty(Number(inp.dataset.idx), inp.value);
        render();
      });
      inp.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); inp.dispatchEvent(new Event('change')); focusOmnibox(); }
      });
    });
    ws.querySelectorAll('.cart-rate').forEach((inp) => {
      inp.addEventListener('change', () => {
        if (!canRateOverride) return;
        snapshotPaymentInputs();
        cart.updateLinePrice(Number(inp.dataset.idx), inp.value);
        render();
      });
      inp.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); inp.dispatchEvent(new Event('change')); focusOmnibox(); }
      });
    });
    ws.querySelectorAll('.cart-disc-type').forEach((sel) =>
      sel.addEventListener('change', () => {
        snapshotPaymentInputs();
        const idx = Number(sel.dataset.idx);
        cart.updateLineDiscount(idx, sel.value, cart.items[idx]?.disc_val || 0);
        render();
      })
    );
    ws.querySelectorAll('.cart-disc-val').forEach((inp) => {
      inp.addEventListener('change', () => {
        snapshotPaymentInputs();
        const idx = Number(inp.dataset.idx);
        cart.updateLineDiscount(idx, cart.items[idx]?.disc_type || 'AMT', inp.value);
        render();
      });
      inp.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); inp.dispatchEvent(new Event('change')); focusOmnibox(); }
      });
    });
    ws.querySelectorAll('.cart-view').forEach((btn) =>
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const line = cart.items[Number(btn.dataset.idx)];
        if (line?._rawProduct) openItemViewModal(line._rawProduct);
      })
    );
    ws.querySelectorAll('.cart-del').forEach((btn) =>
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        snapshotPaymentInputs();
        cart.removeLine(Number(btn.dataset.idx));
        render();
        focusOmnibox();
      })
    );

    document.getElementById('inv-disc-type')?.addEventListener('change', (e) => {
      snapshotPaymentInputs();
      cart.invoiceDiscType = e.target.value;
      render();
    });
    document.getElementById('inv-disc-val')?.addEventListener('change', (e) => {
      snapshotPaymentInputs();
      cart.invoiceDiscVal = Math.max(0, parseFloat(e.target.value) || 0);
      render();
    });

    // --- SPLIT UPI EVENTS ---
    document.getElementById('btn-toggle-split-upi')?.addEventListener('click', () => {
      snapshotPaymentInputs();
      showSplitUpi = !showSplitUpi;
      render();
    });
    document.getElementById('btn-add-upi-row')?.addEventListener('click', () => {
      snapshotPaymentInputs();
      upiSplits.push({ account: `UPI QR-${upiSplits.length + 1}`, amount: '', comm_type: 'PCT', comm_val: 0 });
      render();
    });
    ws.querySelectorAll('.upi-acc').forEach((el) =>
      el.addEventListener('input', () => { upiSplits[Number(el.dataset.i)].account = el.value; })
    );
    ws.querySelectorAll('.upi-amt').forEach((el) =>
      el.addEventListener('change', () => { upiSplits[Number(el.dataset.i)].amount = el.value; render(); })
    );
    ws.querySelectorAll('.upi-comm').forEach((el) =>
      el.addEventListener('input', () => { upiSplits[Number(el.dataset.i)].comm_val = parseFloat(el.value) || 0; })
    );
    ws.querySelectorAll('.upi-del').forEach((el) =>
      el.addEventListener('click', () => {
        upiSplits.splice(Number(el.dataset.i), 1);
        if (!upiSplits.length) upiSplits.push({ account: 'Primary UPI QR', amount: '', comm_type: 'PCT', comm_val: 0 });
        render();
      })
    );

    // --- POST-CHECKOUT BANNER EVENTS ---
    document.getElementById('btn-bnr-reprint-memo')?.addEventListener('click', () => {
      if (lastCheckoutBanner?.memoSnapshot) {
        triggerPrintHtml(buildCounterMemoHtml(lastCheckoutBanner.memoSnapshot, appSettings));
      }
    });
    document.getElementById('btn-bnr-print-gst')?.addEventListener('click', async () => {
      const gInv = lastCheckoutBanner?.gstInvoiceSaved;
      if (!gInv) return;
      if (Array.isArray(gInv.gst_invoice_items) && gInv.gst_invoice_items.length) {
        triggerPrintHtml(buildGstTaxInvoiceHtml(gInv, gInv.gst_invoice_items, appSettings));
        return;
      }
      // Fetch full GST invoice from Supabase if RPC returned only header id/no
      if (supabase && isConfigured() && gInv.id) {
        const { data } = await supabase
          .from('gst_invoices')
          .select('*, gst_invoice_items(*)')
          .eq('id', gInv.id)
          .single();
        if (data) triggerPrintHtml(buildGstTaxInvoiceHtml(data, data.gst_invoice_items || [], appSettings));
      }
    });
    document.getElementById('btn-bnr-close')?.addEventListener('click', () => {
      lastCheckoutBanner = null;
      render();
      focusOmnibox();
    });

    // --- HEADER TOOLBAR BUTTONS ---
    document.getElementById('btn-cust-new')?.addEventListener('click', () => openCustomerFormModal(null));
    document.getElementById('btn-cust-view')?.addEventListener('click', () => {
      if (!cart.customer) return;
      const bal = Number(cart.customer.current_balance || 0);
      window.vtelOpenModal(
        `Customer: ${cart.customer.shop_name}`,
        `
        <div class="grid grid-cols-2 gap-3 section-box">
          <div><span class="text-slate-500">Phone:</span> <strong>${esc(cart.customer.phone)}</strong></div>
          <div><span class="text-slate-500">Price Tier:</span> <strong>${esc(priceLabels[cart.customer.customer_type] || cart.customer.customer_type || 'DEFAULT')}</strong></div>
          <div><span class="text-slate-500">GSTIN:</span> <strong>${esc(cart.customer.gstin || 'Unregistered')}</strong></div>
          ${showPrevBal ? `<div><span class="text-slate-500">Khata Balance:</span> <strong>₹${bal.toFixed(2)}</strong></div>` : ''}
        </div>`
      );
    });
    document.getElementById('btn-cust-edit')?.addEventListener('click', () => {
      if (cart.customer) openCustomerFormModal(cart.customer);
    });
    document.getElementById('btn-cust-dir')?.addEventListener('click', openCustomerDirectoryModal);

    document.getElementById('btn-f9-lookup')?.addEventListener('click', openQuickLookupModal);
    document.getElementById('btn-f7-held')?.addEventListener('click', openHeldAndEstimatesModal);
    document.getElementById('btn-recent-bills')?.addEventListener('click', openRecentBillsModal);
    document.getElementById('btn-pos-add-item')?.addEventListener('click', () => {
      if (typeof onNavigate === 'function') onNavigate('stock', { initialTab: 'items' });
    });

    document.getElementById('btn-f6-hold')?.addEventListener('click', () => {
      const ticket = cart.holdCurrentBill();
      if (ticket) {
        clearPaymentDrafts();
        alert(`Bill parked as ${ticket.holdId} (${ticket.customer?.shop_name || 'Walk-in'}).`);
        render();
        syncCustomerInputEl();
        focusOmnibox();
      }
    });

    document.getElementById('btn-f4-est')?.addEventListener('click', () => {
      if (!cart.items.length) return alert('Add items to cart before saving an estimate.');
      const t = cart.computeTotals();
      const rec = saveNonPostingEstimate({
        customer: cart.customer,
        items: cart.items,
        invoiceDiscType: cart.invoiceDiscType,
        invoiceDiscVal: cart.invoiceDiscVal,
        netAmount: t.netPayable
      });
      if (confirm(`Saved Estimate ${rec.estimate_no} (₹${t.netPayable.toFixed(2)}).\nPrint 80mm Quotation now?`)) {
        triggerPrintHtml(buildEstimateHtml(rec, appSettings));
      }
      render();
    });

    document.getElementById('btn-quick-local-item')?.addEventListener('click', async () => {
      const modelName = prompt('Quick-Add Local Sourced Model Name:');
      if (!modelName || !modelName.trim()) return;
      const sellPrice = parseFloat(prompt('Selling Rate (₹):', '0') || '0');
      try {
        if (typeof stockMod.quickAddLocalItem === 'function') {
          await stockMod.quickAddLocalItem({ modelName: modelName.trim(), sellPrice });
        } else if (supabase && isConfigured()) {
          await supabase.from('products').insert({
            model_name: modelName.trim(),
            sku_barcode: 'LOC-' + Date.now().toString().slice(-6),
            category: 'LOCAL',
            price_default: sellPrice,
            price_trade_b: sellPrice,
            price_retail: sellPrice,
            actual_stock_qty: 0,
            tax_category: 'NON_GST'
          });
        }
        if (typeof refreshCatalog === 'function') await refreshCatalog();
        alert(`Added "${modelName.trim()}" to catalog!`);
        render();
      } catch (err) {
        alert(err.message);
      }
    });

    document.getElementById('btn-clear-cart')?.addEventListener('click', () => {
      if (cart.items.length && confirm('Clear all items from active cart?')) {
        cart.clear();
        clearPaymentDrafts();
        render();
        syncCustomerInputEl();
        focusOmnibox();
      }
    });

    // --- CHECKOUT (Auto-Saves Counter Memo + Statutory GST Invoice when applicable) ---
    async function executeCheckout(forceExpressCash = false) {
      if (!cart.items.length) return alert('Cart is empty.');
      const t = cart.computeTotals();
      let cashPaid = parseFloat(document.getElementById('pay-cash')?.value || '0') || 0;
      const upiPaid = showSplitUpi
        ? buildUpiSplitSummary(upiSplits).totalUpi
        : parseFloat(document.getElementById('pay-upi')?.value || '0') || 0;
      const neftPaid = parseFloat(document.getElementById('pay-neft')?.value || '0') || 0;
      const neftUtr = document.getElementById('pay-utr')?.value.trim() || null;

      if (forceExpressCash && cashPaid === 0 && upiPaid === 0 && neftPaid === 0) {
        if (!expressCashArmed) {
          const cEl = document.getElementById('pay-cash');
          if (cEl) {
            cEl.value = t.netPayable.toFixed(2);
            cEl.focus();
            cEl.select();
          }
          expressCashArmed = true;
          return;
        }
        cashPaid = t.netPayable;
      }

      try {
        const res = await cart.checkout({
          cashPaid,
          upiPaid,
          upiSplits: showSplitUpi ? upiSplits : [],
          neftPaid,
          neftUtr,
          appSettings
        });

        clearPaymentDrafts();
        lastCheckoutBanner = {
          memoSnapshot: res.memoSnapshot,
          gstInvoiceSaved: res.gstInvoiceSaved,
          waUrl: res.waUrl,
          queuedOffline: res.queuedOffline
        };

        if (typeof refreshCatalog === 'function') await refreshCatalog();
        await loadCustomersAndMatrix();
        triggerPrintHtml(buildCounterMemoHtml(res.memoSnapshot, appSettings));
        render();
        syncCustomerInputEl();
        focusOmnibox();
      } catch (err) {
        alert(`Checkout failed: ${err.message}`);
      }
    }

    document.getElementById('pay-cash')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && expressCashArmed) {
        e.preventDefault();
        executeCheckout(true);
      }
    });
    document.getElementById('btn-f5-express')?.addEventListener('click', () => executeCheckout(true));
    document.getElementById('btn-save-print')?.addEventListener('click', () => executeCheckout(false));
  }

  // --- GLOBAL F2–F9 POS HOTKEYS (Deduplicated across tab switches) ---
  if (window.__vtelPosKeyHandler) {
    window.removeEventListener('keydown', window.__vtelPosKeyHandler);
  }
  const keyHandler = (e) => {
    if (!document.getElementById('pos-omnibox')) {
      window.removeEventListener('keydown', keyHandler);
      return;
    }
    const modalOpen = !document.getElementById('global-modal')?.classList.contains('hidden');
    if (modalOpen) return;

    if (e.key === 'F2') {
      e.preventDefault();
      focusOmnibox(true);
    } else if (e.key === 'F3') {
      e.preventDefault();
      const c = document.getElementById('pos-customer-search');
      c?.focus();
      c?.select();
    } else if (e.key === 'F4' && canEstimatesF4) {
      e.preventDefault();
      document.getElementById('btn-f4-est')?.click();
    } else if (e.key === 'F5') {
      e.preventDefault();
      document.getElementById('btn-f5-express')?.click();
    } else if (e.key === 'F6' && canHoldF6F7) {
      e.preventDefault();
      document.getElementById('btn-f6-hold')?.click();
    } else if (e.key === 'F7' && canHoldF6F7) {
      e.preventDefault();
      openHeldAndEstimatesModal();
    } else if (e.key === 'F8' && canDiscountF8) {
      e.preventDefault();
      focusDiscountF8();
    } else if (e.key === 'F9' && canLookupF9) {
      e.preventDefault();
      openQuickLookupModal();
    }
  };
  window.__vtelPosKeyHandler = keyHandler;
  window.addEventListener('keydown', keyHandler);

  render();
  syncCustomerInputEl();
  focusOmnibox();
}