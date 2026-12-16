import { supabase, isConfigured } from '../config/supabase.js';
import { PosCartEngine, getTierPrice } from '../modules/pos.js';
import { findProductByBarcode, normalizeAliasToken, quickAddLocalItem } from '../modules/stock.js';

const ESTIMATES_LOCAL_KEY = 'vtel_local_estimates_v1';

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

function searchCatalogItems(catalog, query, limit = 80) {
  const raw = String(query || '').trim().toLowerCase();
  if (!raw) return (catalog || []).slice(0, limit);
  const tokens = raw.split(/\s+/).filter(Boolean);
  const norm = normalizeAliasToken(raw);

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
      const aliasMatch = Array.isArray(p.model_aliases) && p.model_aliases.some((a) => String(a).includes(norm));
      return tokenMatch || aliasMatch;
    })
    .slice(0, limit);
}

export async function renderPosWorkspace(ws, { session, appSettings, catalog = [], refreshCatalog }) {
  const isCounter = session?.role === 'COUNTER';
  const canEditBills = ['ADMIN', 'DELEGATE_ACCOUNTANT'].includes(session?.role);
  const showPrevBal = !isCounter || Boolean(appSettings?.show_prev_bal_counter);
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
  let expressCashArmed = false;
  let upiSplits = [{ account: 'Primary UPI QR', amount: '' }];

  async function loadCustomersAndMatrix() {
    if (supabase && isConfigured()) {
      try {
        const custTable = isCounter ? 'view_pos_customers' : 'customers';
        const { data } = await supabase.from(custTable).select('*').order('shop_name').limit(2000);
        customers = data || [];
      } catch {
        const { data } = await supabase.from('customers').select('*').order('shop_name').limit(2000);
        customers = data || [];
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
        { id: 1, shop_name: 'Walk-in Customer', phone: '0000000000', customer_type: 'RETAIL', current_balance: 0, gstin: null }
      ];
    }
    const currentStillExists = customers.find((c) => c.id === cart.customer?.id);
    cart.setCustomer(currentStillExists || customers[0]);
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
    if (!Number.isNaN(val) && val > 0) return val;
    return getTierPrice(product, tier);
  }

  function addProductWithMatrixRate(product, qty = 1) {
    const beforeLen = cart.items.length;
    const existingIdx = cart.items.findIndex((x) => x.product_id === product.id);
    cart.addExactSku(product, qty);
    const targetIdx = existingIdx >= 0 ? existingIdx : beforeLen;
    if (cart.items[targetIdx]) {
      cart.items[targetIdx].unit_price = resolveCustomerItemRate(product, cart.customer);
      cart.items[targetIdx].category = product.category || 'UNCATEGORIZED';
    }
  }

  function repriceCartForCustomer(cust) {
    cart.setCustomer(cust);
    cart.items.forEach((line) => {
      if (line._rawProduct) {
        line.unit_price = resolveCustomerItemRate(line._rawProduct, cust);
      }
    });
  }

  function getLocalEstimates() {
    try {
      return JSON.parse(localStorage.getItem(ESTIMATES_LOCAL_KEY) || '[]');
    } catch {
      return [];
    }
  }

  function saveLocalEstimates(list) {
    localStorage.setItem(ESTIMATES_LOCAL_KEY, JSON.stringify(list));
  }

  function focusOmnibox(selectAll = false) {
    setTimeout(() => {
      const box = document.getElementById('pos-omnibox');
      if (box) {
        box.focus();
        if (selectAll) box.select();
      }
    }, 30);
  }

  // --- VIEW / EDIT / DELETE MODALS ---
  function openItemViewModal(p) {
    const stk = Number(p.actual_stock_qty ?? p.stock_qty ?? 0);
    window.vtelOpenModal(
      `Item Details: ${p.model_name}`,
      `
      <div class="grid grid-cols-2 gap-3 section-box">
        <div><span class="text-slate-500">Barcode / SKU:</span> <strong>${p.sku_barcode || '-'}</strong></div>
        <div><span class="text-slate-500">Category:</span> <strong>${p.category || 'UNCATEGORIZED'}</strong></div>
        <div><span class="text-slate-500">Brand / Company:</span> <strong>${p.company || '-'}</strong></div>
        <div><span class="text-slate-500">Grade / Colour:</span> <strong>${[p.variant_grade, p.colour].filter(Boolean).join(' / ') || '-'}</strong></div>
        <div><span class="text-slate-500">Available Shelf Stock:</span> <strong class="${stk <= 0 ? 'text-rose-600' : 'text-emerald-600'}">${stk} pcs</strong></div>
        <div><span class="text-slate-500">Active Customer Rate:</span> <strong class="text-indigo-600">₹${resolveCustomerItemRate(p).toFixed(2)}</strong></div>
      </div>
      <div class="table-shell">
        <table class="text-xs text-left tabular-nums">
          <thead><tr><th>Price List</th><th class="text-right">Rate (₹)</th></tr></thead>
          <tbody>
            <tr><td>${priceLabels.DEFAULT || 'Default Price'}</td><td class="text-right font-semibold">₹${Number(p.price_default ?? p.price_trade_b ?? 0).toFixed(2)}</td></tr>
            <tr><td>${priceLabels.TRADE_A || 'Trade A'}</td><td class="text-right font-semibold">₹${Number(p.price_trade_a || 0).toFixed(2)}</td></tr>
            <tr><td>${priceLabels.TRADE_B || 'Trade B'}</td><td class="text-right font-semibold">₹${Number(p.price_trade_b || 0).toFixed(2)}</td></tr>
            <tr><td>${priceLabels.TRADE_C || 'Trade C'}</td><td class="text-right font-semibold">₹${Number(p.price_trade_c || 0).toFixed(2)}</td></tr>
            <tr><td>${priceLabels.TRADE_D || 'Trade D'}</td><td class="text-right font-semibold">₹${Number(p.price_trade_d ?? p.price_trade_b ?? 0).toFixed(2)}</td></tr>
            <tr><td>${priceLabels.RETAIL || 'Retail'}</td><td class="text-right font-semibold">₹${Number(p.price_retail || 0).toFixed(2)}</td></tr>
            ${!isCounter ? `<tr><td class="text-amber-600 font-semibold">Purchase Cost (Admin Only)</td><td class="text-right font-bold text-amber-600">₹${Number(p.cost_price || 0).toFixed(2)}</td></tr>` : ''}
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

  function openCustomerFormModal(existingCust = null) {
    const isEdit = Boolean(existingCust);
    window.vtelOpenModal(
      isEdit ? `Edit Customer: ${existingCust.shop_name}` : 'Create New Customer Account',
      `
      <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div>
          <label class="font-semibold">Shop / Customer Name *</label>
          <input id="mc-name" value="${existingCust?.shop_name || ''}" placeholder="e.g. Sri Balaji Mobiles" class="w-full mt-1 p-2" />
        </div>
        <div>
          <label class="font-semibold">Phone Number *</label>
          <input id="mc-phone" value="${existingCust?.phone || ''}" placeholder="10-digit mobile" class="w-full mt-1 p-2" />
        </div>
        <div>
          <label class="font-semibold">Price List Group</label>
          <select id="mc-tier" class="w-full mt-1 p-2">
            ${['DEFAULT', 'TRADE_A', 'TRADE_B', 'TRADE_C', 'TRADE_D', 'RETAIL']
              .map((t) => `<option value="${t}" ${(existingCust?.customer_type || 'DEFAULT') === t ? 'selected' : ''}>${priceLabels[t] || t}</option>`)
              .join('')}
          </select>
        </div>
        <div>
          <label class="font-semibold">GSTIN (Optional)</label>
          <input id="mc-gstin" value="${existingCust?.gstin || ''}" placeholder="29XXXXX..." class="w-full mt-1 p-2 uppercase" />
        </div>
        <div class="sm:col-span-2">
          <label class="font-semibold">Address / City</label>
          <input id="mc-addr" value="${existingCust?.address || ''}" placeholder="Market / Area / City" class="w-full mt-1 p-2" />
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

      if (supabase && isConfigured()) {
        if (isEdit) {
          const { data, error } = await supabase
            .from('customers')
            .update({ shop_name, phone, customer_type, gstin, address })
            .eq('id', existingCust.id)
            .select()
            .single();
          if (error) return alert(error.message);
          await loadCustomersAndMatrix();
          if (data) repriceCartForCustomer(data);
        } else {
          const { data, error } = await supabase
            .from('customers')
            .insert({ shop_name, phone, customer_type, gstin, address, current_balance: 0 })
            .select()
            .single();
          if (error) return alert(error.message);
          await loadCustomersAndMatrix();
          if (data) repriceCartForCustomer(data);
        }
      } else {
        const mock = { id: existingCust?.id || Date.now(), shop_name, phone, customer_type, gstin, address, current_balance: existingCust?.current_balance || 0 };
        if (isEdit) customers = customers.map((c) => (c.id === mock.id ? mock : c));
        else customers.unshift(mock);
        repriceCartForCustomer(mock);
      }

      window.vtelCloseModal();
      render();
      focusOmnibox();
    });
  }

  function openCustomerDirectoryModal() {
    let custFilter = '';
    const renderCustDir = () => {
      const rows = customers.filter((c) => {
        if (!custFilter) return true;
        return `${c.shop_name} ${c.phone} ${c.gstin || ''}`.toLowerCase().includes(custFilter.toLowerCase());
      });

      window.vtelOpenModal(
        `Customer Accounts Directory (${customers.length})`,
        `
        <div class="flex flex-wrap justify-between items-center gap-2">
          <input id="dir-cust-search" value="${custFilter}" placeholder="Filter by shop name, phone, GSTIN..." class="px-3 py-1.5 text-xs flex-1 min-w-[200px]" />
          <button id="dir-new-cust" type="button" class="bg-indigo-600 hover:bg-indigo-700 text-white font-semibold px-3 py-1.5 rounded-lg text-xs">+ New Customer</button>
        </div>
        <div class="table-shell max-h-[55vh] overflow-y-auto">
          <table class="text-xs text-left tabular-nums">
            <thead>
              <tr>
                <th>Shop / Customer</th>
                <th>Phone</th>
                <th>Price Tier</th>
                ${showPrevBal ? '<th class="text-right">Balance</th>' : ''}
                <th class="text-right">Actions</th>
              </tr>
            </thead>
            <tbody>
              ${rows
                .slice(0, 120)
                .map((c) => {
                  const bal = Number(c.current_balance || 0);
                  return `
                  <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/50">
                    <td class="font-semibold">${c.shop_name}</td>
                    <td>${c.phone}</td>
                    <td><span class="px-2 py-0.5 rounded surface-muted text-[10px] font-semibold">${priceLabels[c.customer_type] || c.customer_type}</span></td>
                    ${showPrevBal ? `<td class="text-right font-bold ${bal > 0 ? 'text-rose-600' : bal < 0 ? 'text-emerald-600' : ''}">₹${bal.toFixed(2)}</td>` : ''}
                    <td class="text-right whitespace-nowrap space-x-1">
                      <button data-id="${c.id}" type="button" class="dir-select bg-indigo-600 text-white px-2 py-1 rounded font-semibold">Select</button>
                      <button data-id="${c.id}" type="button" class="dir-view surface-muted px-2 py-1 rounded font-semibold">View</button>
                      <button data-id="${c.id}" type="button" class="dir-edit surface-muted px-2 py-1 rounded font-semibold text-amber-700 dark:text-amber-300">Edit</button>
                      ${
                        c.id !== 1 && !isCounter
                          ? `<button data-id="${c.id}" type="button" class="dir-del surface-muted px-2 py-1 rounded font-semibold text-rose-700 dark:text-rose-300">Delete</button>`
                          : ''
                      }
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
        renderCustDir();
        const inp = document.getElementById('dir-cust-search');
        inp?.focus();
        inp?.setSelectionRange(inp.value.length, inp.value.length);
      });

      document.getElementById('dir-new-cust')?.addEventListener('click', () => openCustomerFormModal(null));

      document.querySelectorAll('.dir-select').forEach((b) =>
        b.addEventListener('click', () => {
          const c = customers.find((x) => String(x.id) === String(b.dataset.id));
          if (c) {
            repriceCartForCustomer(c);
            window.vtelCloseModal();
            render();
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
              <div><span class="text-slate-500">Shop Name:</span> <strong>${c.shop_name}</strong></div>
              <div><span class="text-slate-500">Phone:</span> <strong>${c.phone}</strong></div>
              <div><span class="text-slate-500">Price Tier:</span> <strong>${priceLabels[c.customer_type] || c.customer_type}</strong></div>
              <div><span class="text-slate-500">GSTIN:</span> <strong>${c.gstin || 'Unregistered'}</strong></div>
              <div class="col-span-2"><span class="text-slate-500">Address:</span> <strong>${c.address || '-'}</strong></div>
              ${showPrevBal ? `<div class="col-span-2"><span class="text-slate-500">Current Khata Balance:</span> <strong class="${bal > 0 ? 'text-rose-600' : 'text-emerald-600'}">₹${bal.toFixed(2)} ${bal < 0 ? '(Advance Credit)' : bal > 0 ? '(Receivable)' : ''}</strong></div>` : ''}
            </div>
            <div class="flex justify-end gap-2">
              <button id="cv-edit-btn" type="button" class="surface-muted px-3 py-1.5 rounded-lg font-semibold text-amber-700 dark:text-amber-300">Edit Customer</button>
              <button id="cv-select-btn" type="button" class="bg-indigo-600 text-white px-4 py-1.5 rounded-lg font-semibold">Bill This Customer</button>
            </div>`
          );
          document.getElementById('cv-edit-btn')?.addEventListener('click', () => openCustomerFormModal(c));
          document.getElementById('cv-select-btn')?.addEventListener('click', () => {
            repriceCartForCustomer(c);
            window.vtelCloseModal();
            render();
            focusOmnibox();
          });
        })
      );

      document.querySelectorAll('.dir-edit').forEach((b) =>
        b.addEventListener('click', () => {
          const c = customers.find((x) => String(x.id) === String(b.dataset.id));
          if (c) openCustomerFormModal(c);
        })
      );

      document.querySelectorAll('.dir-del').forEach((b) =>
        b.addEventListener('click', async () => {
          const c = customers.find((x) => String(x.id) === String(b.dataset.id));
          if (!c) return;
          if (!confirm(`Delete customer "${c.shop_name}" (${c.phone})?`)) return;
          if (supabase && isConfigured()) {
            const { error } = await supabase.from('customers').delete().eq('id', c.id);
            if (error) {
              alert(`Cannot hard-delete customer with existing bills/ledger history (${error.message}).`);
              return;
            }
          }
          customers = customers.filter((x) => x.id !== c.id);
          if (cart.customer?.id === c.id) repriceCartForCustomer(customers[0]);
          renderCustDir();
          render();
        })
      );
    };

    renderCustDir();
  }

  function openHeldAndEstimatesModal() {
    const heldList = cart.getHeldBills();
    const estList = getLocalEstimates();

    window.vtelOpenModal(
      `Held Bills (${heldList.length}) & Saved Estimates (${estList.length})`,
      `
      <div class="space-y-4">
        <div class="section-box space-y-2">
          <div class="font-bold text-indigo-600 dark:text-indigo-400">Parked / Held Counter Bills</div>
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
                          <td class="font-semibold">${h.holdId}</td>
                          <td>${h.heldAt}</td>
                          <td>${h.customer?.shop_name || 'Walk-in'}</td>
                          <td class="text-center">${h.items?.length || 0}</td>
                          <td class="text-right whitespace-nowrap space-x-1">
                            <button data-id="${h.holdId}" type="button" class="held-view surface-muted px-2 py-1 rounded font-semibold">View</button>
                            <button data-id="${h.holdId}" type="button" class="held-restore bg-indigo-600 text-white px-2.5 py-1 rounded font-semibold">Edit / Resume</button>
                            <button data-id="${h.holdId}" type="button" class="held-del surface-muted px-2 py-1 rounded font-semibold text-rose-700 dark:text-rose-300">Delete</button>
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
          <div class="font-bold text-indigo-600 dark:text-indigo-400">Non-Posting Quotations / Estimates</div>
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
                          <td class="font-semibold">${e.estimate_no}</td>
                          <td>${e.customer?.shop_name || 'Walk-in'}</td>
                          <td class="text-right font-bold">₹${Number(e.net_amount || 0).toFixed(2)}</td>
                          <td class="text-right whitespace-nowrap space-x-1">
                            <button data-id="${e.estimate_no}" type="button" class="est-view surface-muted px-2 py-1 rounded font-semibold">View</button>
                            <button data-id="${e.estimate_no}" type="button" class="est-load bg-indigo-600 text-white px-2.5 py-1 rounded font-semibold">Edit / Convert</button>
                            <button data-id="${e.estimate_no}" type="button" class="est-del surface-muted px-2 py-1 rounded font-semibold text-rose-700 dark:text-rose-300">Delete</button>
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

    document.querySelectorAll('.held-view').forEach((b) =>
      b.addEventListener('click', () => {
        const h = heldList.find((x) => x.holdId === b.dataset.id);
        if (!h) return;
        alert(`Held Ticket ${h.holdId} (${h.customer?.shop_name}):\n` + (h.items || []).map((i) => `• ${i.name} x${i.qty} @ ₹${i.unit_price}`).join('\n'));
      })
    );
    document.querySelectorAll('.held-restore').forEach((b) =>
      b.addEventListener('click', () => {
        cart.restoreHeldBill(b.dataset.id);
        window.vtelCloseModal();
        render();
        focusOmnibox();
      })
    );
    document.querySelectorAll('.held-del').forEach((b) =>
      b.addEventListener('click', () => {
        if (!confirm('Delete this held bill?')) return;
        const next = heldList.filter((x) => x.holdId !== b.dataset.id);
        localStorage.setItem('vtel_held_invoices', JSON.stringify(next));
        openHeldAndEstimatesModal();
        render();
      })
    );

    document.querySelectorAll('.est-view').forEach((b) =>
      b.addEventListener('click', () => {
        const e = estList.find((x) => x.estimate_no === b.dataset.id);
        if (!e) return;
        alert(`Estimate ${e.estimate_no} (${e.customer?.shop_name}):\n` + (e.items || []).map((i) => `• ${i.name} x${i.qty} @ ₹${i.unit_price}`).join('\n'));
      })
    );
    document.querySelectorAll('.est-load').forEach((b) =>
      b.addEventListener('click', () => {
        const e = estList.find((x) => x.estimate_no === b.dataset.id);
        if (!e) return;
        cart.customer = e.customer || cart.customer;
        cart.items = JSON.parse(JSON.stringify(e.items || []));
        cart.invoiceDiscType = e.invoiceDiscType || 'AMT';
        cart.invoiceDiscVal = e.invoiceDiscVal || 0;
        cart.selectedIndex = cart.items.length - 1;
        window.vtelCloseModal();
        render();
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

  async function openRecentBillsModal() {
    let bills = [];
    if (supabase && isConfigured()) {
      const { data } = await supabase
        .from('invoices')
        .select('*, customers(shop_name, phone), invoice_items(*)')
        .order('created_at', { ascending: false })
        .limit(40);
      bills = data || [];
    }

    window.vtelOpenModal(
      'Recent Counter Memos & Sales Invoices',
      `
      <div class="table-shell max-h-[60vh] overflow-y-auto">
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
              bills.length === 0
                ? `<tr><td colspan="6" class="py-6 text-center text-slate-500">No saved counter invoices found.</td></tr>`
                : bills
                    .map(
                      (b) => `
                    <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/50">
                      <td class="font-semibold">${b.invoice_no}</td>
                      <td>${String(b.created_at || '').slice(0, 16).replace('T', ' ')}</td>
                      <td>${b.customers?.shop_name || 'Walk-in'}</td>
                      <td class="text-right font-bold">₹${Number(b.net_payable || 0).toFixed(2)}</td>
                      <td class="text-right">₹${Number(b.paid_amount || 0).toFixed(2)}</td>
                      <td class="text-right whitespace-nowrap space-x-1">
                        <button data-id="${b.id}" type="button" class="rb-view surface-muted px-2 py-1 rounded font-semibold">View</button>
                        ${
                          canEditBills
                            ? `<button data-id="${b.id}" type="button" class="rb-void surface-muted px-2 py-1 rounded font-semibold text-rose-700 dark:text-rose-300">Delete</button>`
                            : ''
                        }
                      </td>
                    </tr>`
                    )
                    .join('')
            }
          </tbody>
        </table>
      </div>`
    );

    document.querySelectorAll('.rb-view').forEach((btn) =>
      btn.addEventListener('click', () => {
        const b = bills.find((x) => String(x.id) === String(btn.dataset.id));
        if (!b) return;
        const lines = b.invoice_items || [];
        window.vtelOpenModal(
          `Memo Details: ${b.invoice_no}`,
          `
          <div class="grid grid-cols-2 gap-3 section-box">
            <div><span class="text-slate-500">Customer:</span> <strong>${b.customers?.shop_name || 'Walk-in'}</strong></div>
            <div><span class="text-slate-500">Date:</span> <strong>${String(b.created_at || '').slice(0, 16).replace('T', ' ')}</strong></div>
            <div><span class="text-slate-500">Net Payable:</span> <strong>₹${Number(b.net_payable || 0).toFixed(2)}</strong></div>
            <div><span class="text-slate-500">Paid:</span> <strong>₹${Number(b.paid_amount || 0).toFixed(2)}</strong></div>
          </div>
          <div class="table-shell">
            <table class="text-xs text-left tabular-nums">
              <thead><tr><th>Item</th><th class="text-center">Qty</th><th class="text-right">Rate</th><th class="text-right">Subtotal</th></tr></thead>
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
          </div>`
        );
      })
    );

    document.querySelectorAll('.rb-void').forEach((btn) =>
      btn.addEventListener('click', async () => {
        const b = bills.find((x) => String(x.id) === String(btn.dataset.id));
        if (!b) return;
        const reason = prompt(`Void / Delete bill ${b.invoice_no} and restore shelf stock? Enter mandatory reason:`);
        if (!reason || !reason.trim()) return;
        if (supabase && isConfigured()) {
          const { error } = await supabase.rpc('edit_saved_invoice', {
            p_invoice_id: b.id,
            p_new_items: [],
            p_new_discount: 0,
            p_new_paid_amount: 0,
            p_edit_reason: `VOIDED: ${reason.trim()}`,
            p_edited_by_role: session.role
          });
          if (error) return alert(error.message);
        }
        if (typeof refreshCatalog === 'function') await refreshCatalog();
        openRecentBillsModal();
      })
    );
  }

  function openQuickLookupModal() {
    let q = '';
    const drawLookup = () => {
      const matches = searchCatalogItems(catalog, q, 60);
      const grouped = groupMatchesByCategory(matches);

      window.vtelOpenModal(
        'F9 — Category-Wise Stock & Price Lookup (Read-Only)',
        `
        <input id="f9-lookup-input" value="${q}" placeholder="Type model, brand, category, or barcode..." class="w-full p-2.5 text-xs" />
        <div class="max-h-[58vh] overflow-y-auto space-y-3">
          ${
            grouped.length === 0
              ? `<div class="section-box text-center text-slate-500">No matching items found.</div>`
              : grouped
                  .map(
                    (g) => `
                  <div class="table-shell">
                    <div class="px-3 py-1.5 bg-indigo-50 dark:bg-indigo-950/60 border-b border-slate-200 dark:border-slate-700 flex justify-between items-center">
                      <span class="font-bold text-indigo-700 dark:text-indigo-300 text-xs">${g.category}</span>
                      <span class="text-[11px] font-semibold text-slate-500">${g.rows.length} match(es)</span>
                    </div>
                    <table class="text-xs text-left tabular-nums">
                      <thead><tr><th>Model / Variant</th><th>Barcode</th><th class="text-center">Shelf Stk</th><th class="text-right">Default Rate</th><th class="text-right">Action</th></tr></thead>
                      <tbody>
                        ${g.rows
                          .map((p) => {
                            const stk = Number(p.actual_stock_qty ?? p.stock_qty ?? 0);
                            return `
                            <tr>
                              <td class="font-medium">${p.model_name}</td>
                              <td class="text-slate-500">${p.sku_barcode || '-'}</td>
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
        drawLookup();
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

  // --- MAIN RENDER ---
  function render() {
    const totals = cart.computeTotals();
    const rawMatches = searchCatalogItems(catalog, searchQuery, 80);
    const groupedAll = groupMatchesByCategory(rawMatches);
    const visibleGroups =
      activeCategoryFilter === 'ALL'
        ? groupedAll
        : groupedAll.filter((g) => g.category === activeCategoryFilter);

    const cust = cart.customer || { shop_name: 'Walk-in Customer', phone: '0000000000', customer_type: 'RETAIL', current_balance: 0 };
    const prevBal = Number(cust.current_balance || 0);
    const heldCount = cart.getHeldBills().length;

    ws.innerHTML = `
      <div class="grid grid-cols-1 lg:grid-cols-12 gap-4">
        <!-- LEFT 5 COLS: CATEGORY-GROUPED OMNIBOX SEARCH -->
        <div class="lg:col-span-5 surface-card rounded-xl p-4 flex flex-col gap-3">
          <div class="flex flex-wrap items-center justify-between gap-2 pb-2.5 border-b border-slate-200 dark:border-slate-700">
            <div>
              <h2 class="font-bold text-sm text-indigo-600 dark:text-indigo-400">Item & Barcode Search (Category-Wise)</h2>
              <p class="text-[11px] text-slate-500">Scan barcode or search model / alias • F2 Focus • F9 Lookup</p>
            </div>
            <div class="flex gap-1.5">
              <button id="btn-f9-lookup" type="button" class="surface-muted px-2.5 py-1 rounded-lg text-[11px] font-semibold hover:border-indigo-400">F9 Lookup</button>
              <button id="btn-quick-local-item" type="button" class="surface-muted px-2.5 py-1 rounded-lg text-[11px] font-semibold text-indigo-600 dark:text-indigo-400 hover:border-indigo-400">+ Local Item</button>
            </div>
          </div>

          <input id="pos-omnibox" type="text" value="${searchQuery}" placeholder="Scan barcode or type model (e.g. A15 combo, Redmi note 10 battery)..."
            class="w-full px-3 py-2.5 text-xs font-medium" />

          <!-- CATEGORY FILTER CHIPS -->
          <div class="flex flex-wrap gap-1.5">
            <button data-cat="ALL" type="button" class="cat-pill px-2.5 py-1 rounded-md text-[11px] font-semibold border transition ${
              activeCategoryFilter === 'ALL'
                ? 'bg-indigo-600 text-white border-indigo-600'
                : 'surface-muted hover:border-indigo-400'
            }">All (${rawMatches.length})</button>
            ${groupedAll
              .map(
                (g) => `
              <button data-cat="${g.category}" type="button" class="cat-pill px-2.5 py-1 rounded-md text-[11px] font-semibold border transition ${
                activeCategoryFilter === g.category
                  ? 'bg-indigo-600 text-white border-indigo-600'
                  : 'surface-muted hover:border-indigo-400'
              }">${g.category} (${g.rows.length})</button>`
              )
              .join('')}
          </div>

          <!-- CATEGORY-GROUPED MATCH CARDS -->
          <div class="max-h-[62vh] overflow-y-auto space-y-3 pr-0.5">
            ${
              visibleGroups.length === 0
                ? `<div class="section-box text-center text-xs text-slate-500 py-8">No matching items in catalog.</div>`
                : visibleGroups
                    .map(
                      (g) => `
                    <div class="table-shell">
                      <div class="px-3 py-1.5 bg-indigo-50/90 dark:bg-indigo-950/60 border-b border-slate-200 dark:border-slate-700 flex items-center justify-between">
                        <span class="font-bold text-[11px] tracking-wide text-indigo-700 dark:text-indigo-300">${g.category}</span>
                        <span class="text-[10px] font-semibold px-2 py-0.5 rounded bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700">${g.rows.length} item(s)</span>
                      </div>
                      <div class="divide-y divide-slate-200 dark:divide-slate-700">
                        ${g.rows
                          .map((p) => {
                            const stk = Number(p.actual_stock_qty ?? p.stock_qty ?? 0);
                            const rate = resolveCustomerItemRate(p);
                            return `
                            <div class="px-3 py-2 flex items-center justify-between gap-2 hover:bg-slate-50 dark:hover:bg-slate-800/50">
                              <div class="min-w-0 flex-1 cursor-pointer pos-pick-item" data-id="${p.id}">
                                <div class="font-semibold text-xs truncate">${p.model_name}</div>
                                <div class="text-[11px] text-slate-500 flex flex-wrap items-center gap-1.5 mt-0.5">
                                  <span>${p.sku_barcode || ''}</span>
                                  ${p.company ? `<span class="px-1.5 py-0.2 rounded surface-muted text-[10px]">${p.company}</span>` : ''}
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
                    .join('')
            }
          </div>
        </div>

        <!-- RIGHT 7 COLS: CUSTOMER BAR, CART TABLE & MULTI-TENDER CHECKOUT -->
        <div class="lg:col-span-7 flex flex-col gap-3">
          <!-- CUSTOMER & ACTION TOOLBAR BOX -->
          <div class="surface-card rounded-xl p-3.5 space-y-2.5">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <div class="flex items-center gap-2 flex-1 min-w-[240px]">
                <input id="pos-customer-search" list="pos-cust-datalist" value="${cust.shop_name} (${cust.phone})" placeholder="F3 Search Customer by Name or Phone..."
                  class="flex-1 px-3 py-1.5 text-xs font-semibold" />
                <datalist id="pos-cust-datalist">
                  ${customers.map((c) => `<option value="${c.shop_name} (${c.phone})"></option>`).join('')}
                </datalist>
              </div>
              <div class="flex flex-wrap items-center gap-1.5 text-[11px]">
                <button id="btn-cust-new" type="button" class="bg-indigo-600 hover:bg-indigo-700 text-white font-semibold px-2.5 py-1.5 rounded-lg">+ New</button>
                <button id="btn-cust-view" type="button" class="surface-muted font-semibold px-2.5 py-1.5 rounded-lg hover:border-indigo-400">View</button>
                <button id="btn-cust-edit" type="button" class="surface-muted font-semibold px-2.5 py-1.5 rounded-lg text-amber-700 dark:text-amber-300 hover:border-amber-400">Edit</button>
                <button id="btn-cust-dir" type="button" class="surface-muted font-semibold px-2.5 py-1.5 rounded-lg hover:border-indigo-400">All Customers</button>
              </div>
            </div>

            <div class="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-200 dark:border-slate-700 text-[11px]">
              <div class="flex flex-wrap items-center gap-2">
                <span class="px-2 py-0.5 rounded surface-muted font-semibold">Tier: ${priceLabels[cust.customer_type] || cust.customer_type}</span>
                ${cust.gstin ? `<span class="px-2 py-0.5 rounded bg-emerald-50 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300 border border-emerald-300 dark:border-emerald-800 font-semibold">GSTIN: ${cust.gstin}</span>` : ''}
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
                <button id="btn-f4-est" type="button" class="surface-muted px-2.5 py-1 rounded font-semibold hover:border-indigo-400">F4 Estimate</button>
                <button id="btn-f6-hold" type="button" class="surface-muted px-2.5 py-1 rounded font-semibold hover:border-indigo-400">F6 Hold</button>
                <button id="btn-f7-held" type="button" class="surface-muted px-2.5 py-1 rounded font-semibold hover:border-indigo-400">F7 Held/Est (${heldCount})</button>
                <button id="btn-recent-bills" type="button" class="surface-muted px-2.5 py-1 rounded font-semibold hover:border-indigo-400">Recent Bills</button>
              </div>
            </div>
          </div>

          <!-- CART LINES TABLE BOX -->
          <div class="surface-card rounded-xl p-3.5 space-y-2">
            <div class="flex justify-between items-center">
              <span class="font-bold text-xs text-slate-700 dark:text-slate-200">Active Bill Lines (${totals.lines.length})</span>
              <span class="text-[11px] text-slate-500">Use -1 Qty for instant exchange return</span>
            </div>

            <div class="table-shell overflow-x-auto max-h-[34vh] overflow-y-auto">
              <table class="text-xs text-left tabular-nums">
                <thead>
                  <tr>
                    <th>Item Description</th>
                    <th class="text-center w-20">Qty</th>
                    <th class="text-right w-24">Rate (₹)</th>
                    <th class="text-right w-28">Disc</th>
                    <th class="text-right">Net (₹)</th>
                    <th class="text-right">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  ${
                    totals.lines.length === 0
                      ? `<tr><td colspan="6" class="py-8 text-center text-slate-500">Cart is empty. Scan a barcode or click + Add on the left.</td></tr>`
                      : totals.lines
                          .map(
                            (l, idx) => `
                          <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/50">
                            <td>
                              <div class="font-semibold">${l.name}</div>
                              <div class="text-[10px] text-slate-500">Stk: ${l.available_stock} • ${l.sku_barcode || ''}</div>
                            </td>
                            <td class="text-center">
                              <input data-idx="${idx}" type="number" value="${l.qty}" class="cart-qty w-16 text-center py-1 text-xs font-bold" />
                            </td>
                            <td class="text-right">
                              <input data-idx="${idx}" type="number" step="0.01" value="${l.unit_price}" class="cart-rate w-20 text-right py-1 text-xs font-semibold" />
                            </td>
                            <td class="text-right">
                              <div class="inline-flex items-center gap-1">
                                <select data-idx="${idx}" class="cart-disc-type py-1 px-1 text-[10px]">
                                  <option value="AMT" ${l.disc_type === 'AMT' ? 'selected' : ''}>₹</option>
                                  <option value="PCT" ${l.disc_type === 'PCT' ? 'selected' : ''}>%</option>
                                </select>
                                <input data-idx="${idx}" type="number" step="0.01" value="${l.disc_val}" class="cart-disc-val w-14 text-right py-1 text-xs" />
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
                <div class="text-[10px] uppercase font-bold text-slate-500">Invoice Disc</div>
                <div class="flex items-center gap-1 mt-0.5">
                  <select id="inv-disc-type" class="py-0.5 px-1 text-[11px]">
                    <option value="AMT" ${cart.invoiceDiscType === 'AMT' ? 'selected' : ''}>₹</option>
                    <option value="PCT" ${cart.invoiceDiscType === 'PCT' ? 'selected' : ''}>%</option>
                  </select>
                  <input id="inv-disc-val" type="number" step="0.01" value="${cart.invoiceDiscVal}" class="w-16 py-0.5 px-1.5 text-xs font-bold" />
                </div>
              </div>
              <div class="kpi-box">
                <div class="text-[10px] uppercase font-bold text-slate-500">Total Savings</div>
                <div class="text-sm font-bold text-emerald-600 dark:text-emerald-400 mt-0.5">₹${totals.totalSavings.toFixed(2)}</div>
              </div>
              <div class="kpi-box border-l-emerald-500">
                <div class="text-[10px] uppercase font-bold text-slate-500">Net Payable</div>
                <div class="text-base font-extrabold text-indigo-600 dark:text-indigo-400 mt-0.5">₹${totals.netPayable.toFixed(2)}</div>
              </div>
            </div>

            <div class="section-box grid grid-cols-1 sm:grid-cols-3 gap-2.5 text-xs">
              <div>
                <label class="font-semibold text-slate-600 dark:text-slate-300">Cash Paid (₹)</label>
                <input id="pay-cash" type="number" step="0.01" placeholder="0.00" class="w-full mt-1 p-2 font-bold" />
              </div>
              <div>
                <label class="font-semibold text-slate-600 dark:text-slate-300">UPI Paid (₹)</label>
                <input id="pay-upi" type="number" step="0.01" placeholder="0.00" class="w-full mt-1 p-2 font-bold" />
              </div>
              <div>
                <label class="font-semibold text-slate-600 dark:text-slate-300">NEFT / Bank + UTR</label>
                <div class="flex gap-1 mt-1">
                  <input id="pay-neft" type="number" step="0.01" placeholder="₹" class="w-1/2 p-2 font-bold" />
                  <input id="pay-utr" type="text" placeholder="UTR (Opt)" class="w-1/2 p-2" />
                </div>
              </div>
            </div>

            <div class="flex flex-wrap items-center justify-between gap-2 pt-1">
              <button id="btn-clear-cart" type="button" class="surface-muted px-3 py-2 rounded-lg text-xs font-semibold text-rose-700 dark:text-rose-300 hover:border-rose-400">Clear Cart</button>
              <div class="flex flex-wrap gap-2">
                <button id="btn-f5-express" type="button" class="surface-muted px-3.5 py-2 rounded-lg text-xs font-bold hover:border-indigo-400">
                  F5 Express Cash (₹${totals.netPayable.toFixed(2)})
                </button>
                <button id="btn-save-print" type="button" class="bg-indigo-600 hover:bg-indigo-700 text-white font-bold px-5 py-2 rounded-lg text-xs shadow-sm">
                  Save & Print 80mm Memo
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>`;

    // --- EVENT LISTENERS ---
    const omnibox = document.getElementById('pos-omnibox');
    omnibox?.addEventListener('input', (e) => {
      searchQuery = e.target.value;
      activeCategoryFilter = 'ALL';
      render();
      const el = document.getElementById('pos-omnibox');
      el?.focus();
      el?.setSelectionRange(el.value.length, el.value.length);
    });

    omnibox?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        const exact = findProductByBarcode(catalog, omnibox.value);
        if (exact) {
          addProductWithMatrixRate(exact, 1);
          searchQuery = '';
          render();
          focusOmnibox();
          return;
        }
        const first = visibleGroups[0]?.rows[0];
        if (first) {
          addProductWithMatrixRate(first, 1);
          searchQuery = '';
          render();
          focusOmnibox();
        }
      } else if (e.key === 'Tab' && !e.shiftKey) {
        e.preventDefault();
        document.getElementById('pos-customer-search')?.focus();
      }
    });

    const custSearch = document.getElementById('pos-customer-search');
    custSearch?.addEventListener('change', () => {
      const val = custSearch.value.trim().toLowerCase();
      const matched = customers.find(
        (c) => `${c.shop_name} (${c.phone})`.toLowerCase() === val || c.phone === val || c.shop_name.toLowerCase() === val
      );
      if (matched) {
        repriceCartForCustomer(matched);
        render();
        focusOmnibox();
      }
    });
    custSearch?.addEventListener('keydown', (e) => {
      if ((e.key === 'Tab' && e.shiftKey) || e.key === 'Escape') {
        e.preventDefault();
        focusOmnibox();
      }
    });

    ws.querySelectorAll('.cat-pill').forEach((btn) =>
      btn.addEventListener('click', () => {
        activeCategoryFilter = btn.dataset.cat;
        render();
        focusOmnibox();
      })
    );

    ws.querySelectorAll('.pos-pick-item').forEach((el) =>
      el.addEventListener('click', () => {
        const prod = catalog.find((p) => String(p.id) === String(el.dataset.id));
        if (prod) {
          addProductWithMatrixRate(prod, 1);
          render();
          focusOmnibox();
        }
      })
    );

    ws.querySelectorAll('.pos-view-item').forEach((el) =>
      el.addEventListener('click', () => {
        const prod = catalog.find((p) => String(p.id) === String(el.dataset.id));
        if (prod) openItemViewModal(prod);
      })
    );

    ws.querySelectorAll('.cart-qty').forEach((inp) =>
      inp.addEventListener('change', () => {
        cart.updateLineQty(Number(inp.dataset.idx), inp.value);
        render();
      })
    );