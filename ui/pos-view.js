import { supabase, isConfigured } from '../config/supabase.js';
import {
  PosCartEngine,
  getTierPrice,
  classifyOmniboxInput,
  canViewPrevBalance,
  searchCustomers,
  quickAddCustomer,
  submitPosCheckout,
  createEstimate,
  buildBalanceAlertMessage,
  buildWhatsAppDispatchUrl
} from '../modules/pos.js';
import { queueOfflineSale } from '../core/outbox.js';
import { renderCustomPrintHtml } from '../modules/pricing-prints.js';
import { triggerPrintHtml } from '../prints/thermal-80mm.js';

export async function renderPosWorkspace(container, { session, appSettings = {}, catalog = [], refreshCatalog }) {
  const cart = new PosCartEngine();
  let customers = [];
  let selectedCustomer = null;
  let heldBills = JSON.parse(localStorage.getItem('vtel_held_bills') || '[]');
  let keystrokeTimes = [];
  let upiSplits = [{ account_label: 'Primary UPI QR', amount: 0, utr_ref: '' }];
  let expressCashArmed = false;

  if (supabase && isConfigured()) {
    const src = session.role === 'COUNTER' ? 'view_pos_customers' : 'customers';
    const { data } = await supabase.from(src).select('*').order('shop_name').limit(2000);
    customers = data || [];
  }
  if (!customers.length) {
    customers = [
      { id: 1, shop_name: 'Walk-in Cash Customer', phone: '9999999999', customer_type: 'DEFAULT', current_balance: 0 }
    ];
  }
  selectedCustomer = customers[0];

  container.innerHTML = `
    <div class="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">

      <!-- LEFT / MAIN BILLING WORKSPACE (8 COLS) -->
      <div class="lg:col-span-8 space-y-3">

        <!-- TOP BAR: ITEM/BARCODE OMNIBOX + SERVICE QUICK-ADD + CUSTOMER SEARCH -->
        <div class="surface-card rounded-xl p-3.5 shadow-2xs space-y-3">
          <div class="grid grid-cols-1 md:grid-cols-12 gap-3">

            <!-- 1. PRIMARY ITEM NAME / BARCODE OMNIBOX -->
            <div class="md:col-span-7 relative">
              <div class="flex items-center justify-between gap-1 mb-1">
                <label for="pos-omnibox" class="text-[11px] font-semibold uppercase tracking-wider text-indigo-600 dark:text-indigo-400">
                  Item Name / Barcode <span class="font-normal text-slate-500">(Tab → Party)</span>
                </label>
                <div class="flex items-center gap-1.5">
                  <button id="btn-open-service" type="button"
                    class="text-[11px] font-semibold bg-indigo-50 text-indigo-700 border border-indigo-200 hover:bg-indigo-100 px-2 py-0.5 rounded transition">
                    + Service / Labour
                  </button>
                  <button id="btn-open-f9" type="button"
                    class="text-[11px] font-medium text-slate-700 hover:text-indigo-600 px-2 py-0.5 rounded surface-muted transition">
                    Stock & Rate (F9)
                  </button>
                </div>
              </div>
              <div class="relative">
                <svg class="w-4 h-4 text-slate-400 absolute left-3 top-2.5" fill="none" stroke="currentColor" stroke-width="1.75" viewBox="0 0 24 24">
                  <path stroke-linecap="round" stroke-linejoin="round" d="M21 21l-4.35-4.35m1.85-5.15a7 7 0 11-14 0 7 7 0 0114 0z" />
                </svg>
                <input id="pos-omnibox" type="text" autocomplete="off"
                  placeholder="Scan barcode or type model (e.g., M31, 11R, C/C ST, Service)..."
                  class="w-full pl-9 pr-3 py-2 text-sm surface-muted rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500 font-medium" />
              </div>
              <div id="pos-item-dropdown" class="hidden absolute left-0 right-0 mt-1 surface-card rounded-xl shadow-xl max-h-72 overflow-y-auto z-30 divide-y divide-slate-100 dark:divide-slate-800"></div>
            </div>

            <!-- 2. CUSTOMER SEARCH & QUICK ADD -->
            <div class="md:col-span-5 relative">
              <div class="flex items-center justify-between mb-1">
                <label for="pos-customer-search" class="text-[11px] font-semibold uppercase tracking-wider text-slate-600">
                  Customer <span class="font-normal text-slate-500">(Shift+Tab → Item)</span>
                </label>
                <button id="btn-quick-add-cust" type="button" class="text-[11px] font-semibold text-indigo-600 dark:text-indigo-400 hover:underline">
                  + New Party
                </button>
              </div>
              <input id="pos-customer-search" type="text" autocomplete="off"
                value="${selectedCustomer?.shop_name || ''}"
                placeholder="Search shop name or phone..."
                class="w-full px-3 py-2 text-sm surface-muted rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500" />
              <div id="pos-cust-dropdown" class="hidden absolute left-0 right-0 mt-1 surface-card rounded-xl shadow-xl max-h-60 overflow-y-auto z-30 divide-y divide-slate-100 dark:divide-slate-800"></div>
            </div>
          </div>

          <!-- SELECTED PARTY STRIP -->
          <div class="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-200 dark:border-slate-800 text-xs">
            <div class="flex items-center gap-2">
              <span class="text-slate-500">Active Party:</span>
              <span id="active-cust-label" class="font-semibold">${selectedCustomer?.shop_name || 'Walk-in Cash Customer'}</span>
              <span id="active-cust-phone" class="text-slate-500 tabular-nums">${selectedCustomer?.phone || ''}</span>
            </div>
            <div id="prev-bal-pill" class="hidden px-2.5 py-0.5 rounded-md font-semibold tabular-nums"></div>
          </div>
        </div>

        <!-- CART GRID -->
        <div class="surface-card rounded-xl shadow-2xs overflow-hidden">
          <div class="px-4 py-2.5 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2 text-xs">
            <span class="font-bold">Current Bill Items</span>
            <div class="flex flex-wrap gap-1.5 text-[11px]">
              <span class="px-2 py-0.5 rounded surface-muted">F2 Qty</span>
              <span class="px-2 py-0.5 rounded surface-muted">F3 Rate</span>
              <span class="px-2 py-0.5 rounded surface-muted font-semibold text-indigo-700">F8 Disc</span>
              <span class="px-2 py-0.5 rounded surface-muted">Shift+F8 Bill Disc</span>
              <span class="px-2 py-0.5 rounded surface-muted">F4 Del</span>
              <span class="px-2 py-0.5 rounded surface-muted">F6 Hold</span>
              <span class="px-2 py-0.5 rounded surface-muted">F7 Recall (${heldBills.length})</span>
            </div>
          </div>

          <div class="overflow-x-auto">
            <table class="w-full text-xs text-left tabular-nums">
              <thead>
                <tr class="border-b border-slate-200 dark:border-slate-800 text-[11px] uppercase text-slate-600 bg-slate-50 dark:bg-slate-900/50">
                  <th class="py-2.5 px-3 w-8">#</th>
                  <th class="py-2.5 px-3">Item / Service Description</th>
                  <th class="py-2.5 px-2 w-20 text-center">Qty</th>
                  <th class="py-2.5 px-2 w-24 text-right">Rate (₹)</th>
                  <th class="py-2.5 px-2 w-28 text-right">Disc (F8)</th>
                  <th class="py-2.5 px-3 w-24 text-right">Amount</th>
                  <th class="py-2.5 px-2 w-16 text-center">Act</th>
                </tr>
              </thead>
              <tbody id="pos-cart-body" class="divide-y divide-slate-200 dark:divide-slate-800"></tbody>
            </table>
          </div>

          <div id="pos-empty-state" class="py-12 text-center text-xs text-slate-500">
            Scan a barcode, type a model name, or click <strong>+ Service / Labour</strong> above to add items.
          </div>
        </div>
      </div>

      <!-- RIGHT CHECKOUT & TENDER PANEL (4 COLS) -->
      <div class="lg:col-span-4 space-y-3">
        <div class="surface-card rounded-xl p-4 shadow-2xs space-y-3.5 text-xs">
          <div class="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-2.5">
            <span class="font-bold text-sm">Checkout & Settlement</span>
            <div class="flex gap-1.5">
              <button id="btn-hold-bill" type="button" class="surface-muted hover:bg-amber-50 hover:text-amber-700 px-2.5 py-1 rounded-md font-medium transition">Hold (F6)</button>
              <button id="btn-recall-bill" type="button" class="surface-muted hover:bg-indigo-50 hover:text-indigo-700 px-2.5 py-1 rounded-md font-medium transition">Held (F7)</button>
            </div>
          </div>

          <!-- TOTALS BLOCK -->
          <div class="space-y-2 tabular-nums">
            <div class="flex justify-between">
              <span class="text-slate-600">Gross Total</span>
              <span id="sum-gross" class="font-semibold">₹0.00</span>
            </div>
            <div class="flex items-center justify-between gap-2">
              <label for="inv-disc-val" class="text-slate-600">Bill Discount <span class="text-[10px]">(Shift+F8)</span></label>
              <div class="flex items-center gap-1">
                <input id="inv-disc-val" type="number" min="0" step="1" placeholder="0" value=""
                  class="w-20 text-right surface-muted rounded-md px-2 py-1 font-semibold focus:outline-none focus:ring-2 focus:ring-indigo-500" />
                <button id="inv-disc-type" type="button" class="surface-muted px-2 py-1 rounded-md font-bold w-8">₹</button>
              </div>
            </div>
            <div class="flex justify-between items-baseline pt-2.5 border-t border-slate-200 dark:border-slate-800">
              <span class="font-bold text-sm">Net Payable</span>
              <span id="sum-net" class="text-2xl font-extrabold text-emerald-600 dark:text-emerald-400">₹0.00</span>
            </div>
          </div>

          <!-- PAYMENT TENDERS -->
          <div class="space-y-2.5 pt-2 border-t border-slate-200 dark:border-slate-800 tabular-nums">
            <div class="flex items-center justify-between">
              <label for="pay-cash" class="font-medium">Cash Received (₹)</label>
              <input id="pay-cash" type="number" min="0" step="1" placeholder="0" value=""
                class="w-32 text-right surface-muted rounded-lg px-2.5 py-1.5 font-semibold focus:outline-none focus:ring-2 focus:ring-emerald-500" />
            </div>

            <div class="space-y-1.5">
              <div class="flex items-center justify-between">
                <span class="font-medium">UPI / QR Split</span>
                <button id="btn-add-upi" type="button" class="text-[11px] font-semibold text-indigo-600 dark:text-indigo-400 hover:underline">+ Add QR</button>
              </div>
              <div id="upi-splits-list" class="space-y-1.5"></div>
            </div>

            <div class="grid grid-cols-2 gap-2">
              <div>
                <label class="text-[11px]">NEFT / Bank (₹)</label>
                <input id="pay-neft" type="number" min="0" step="1" placeholder="0" value=""
                  class="w-full mt-0.5 text-right surface-muted rounded-lg px-2.5 py-1.5 font-semibold focus:outline-none focus:ring-2 focus:ring-indigo-500" />
              </div>
              <div>
                <label class="text-[11px]">UTR Ref (Optional)</label>
                <input id="pay-utr" type="text" placeholder="UTR / Ref"
                  class="w-full mt-0.5 surface-muted rounded-lg px-2.5 py-1.5 focus:outline-none focus:ring-2 focus:ring-indigo-500" />
              </div>
            </div>

            <div id="express-cash-banner" class="hidden px-3 py-2 rounded-lg bg-emerald-50 dark:bg-emerald-950/70 border border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200 text-[11px] font-medium">
              Express Cash armed for full amount — press <strong>F5</strong> or <strong>Enter</strong> again to Save & Print immediately.
            </div>

            <label class="flex items-center gap-2 pt-1">
              <input id="chk-whatsapp-bal" type="checkbox" />
              <span>Send Balance Alert on WhatsApp after save</span>
            </label>
          </div>

          <!-- ACTION BUTTONS -->
          <div class="space-y-2 pt-2">
            <button id="btn-save-print" type="button"
              class="w-full bg-indigo-600 hover:bg-indigo-700 text-white font-bold py-3 rounded-xl shadow-sm transition flex items-center justify-center gap-2">
              <span>Save & Print Memo (F5)</span>
            </button>
            <button id="btn-save-estimate" type="button"
              class="w-full surface-muted hover:bg-slate-200 dark:hover:bg-slate-800 font-semibold py-2 rounded-xl transition">
              Save Non-Posting Estimate
            </button>
          </div>
        </div>
      </div>
    </div>

    <!-- QUICK SERVICE / LABOUR CHARGE MODAL -->
    <div id="service-modal" class="hidden fixed inset-0 bg-slate-950/60 flex items-center justify-center z-50 p-4">
      <div class="surface-card rounded-2xl w-full max-w-sm p-5 shadow-2xl space-y-3 text-xs">
        <div class="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-2">
          <h3 class="font-bold text-sm">Add Service / Repair Labour</h3>
          <button id="btn-close-srv" type="button" class="surface-muted px-2 py-1 rounded-md">Esc</button>
        </div>
        <div>
          <label class="font-medium">Service Description *</label>
          <input id="srv-name" type="text" placeholder="e.g., Folder Fitting / Charging Jack Repair"
            class="w-full mt-1 surface-muted rounded-lg p-2" />
        </div>
        <div>
          <label class="font-medium">Service Charge (₹) *</label>
          <input id="srv-rate" type="number" min="1" step="1" placeholder="0"
            class="w-full mt-1 surface-muted rounded-lg p-2 font-bold" />
        </div>
        <label class="flex items-center gap-2">
          <input id="srv-save-catalog" type="checkbox" checked />
          <span>Save in catalog for future 1-click search</span>
        </label>
        <button id="btn-add-srv-cart" type="button" class="w-full bg-indigo-600 hover:bg-indigo-700 text-white font-semibold py-2.5 rounded-xl">
          Add Service to Bill
        </button>
      </div>
    </div>

    <!-- F9 QUICK STOCK & DEFAULT PRICE LOOKUP DRAWER -->
    <div id="f9-modal" class="hidden fixed inset-0 bg-slate-950/60 flex items-center justify-center z-50 p-4">
      <div class="surface-card rounded-2xl w-full max-w-xl p-5 shadow-2xl space-y-3">
        <div class="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-2.5">
          <div>
            <h3 class="font-bold text-sm">Quick Stock & Default Price Lookup (F9)</h3>
            <p class="text-[11px] text-slate-500">Read-only inquiry — does not alter current cart</p>
          </div>
          <button id="btn-close-f9" type="button" class="surface-muted px-2.5 py-1 rounded-lg text-xs font-semibold">Esc</button>
        </div>
        <input id="f9-search-input" type="text" autocomplete="off"
          placeholder="Type model name or alias (e.g., M31, Y20, 1+11R)..."
          class="w-full px-3.5 py-2.5 text-sm surface-muted rounded-xl focus:outline-none focus:ring-2 focus:ring-indigo-500" />
        <div id="f9-results" class="max-h-80 overflow-y-auto divide-y divide-slate-200 dark:divide-slate-800 text-xs tabular-nums"></div>
      </div>
    </div>

    <!-- F7 RECALL HELD INVOICES MODAL -->
    <div id="f7-modal" class="hidden fixed inset-0 bg-slate-950/60 flex items-center justify-center z-50 p-4">
      <div class="surface-card rounded-2xl w-full max-w-lg p-5 shadow-2xl space-y-3">
        <div class="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-2.5">
          <h3 class="font-bold text-sm">Recall Held Invoice (F7)</h3>
          <button id="btn-close-f7" type="button" class="surface-muted px-2.5 py-1 rounded-lg text-xs font-semibold">Esc</button>
        </div>
        <div id="f7-list" class="max-h-72 overflow-y-auto divide-y divide-slate-200 dark:divide-slate-800 text-xs"></div>
      </div>
    </div>

    <!-- QUICK ADD CUSTOMER MODAL -->
    <div id="quick-cust-modal" class="hidden fixed inset-0 bg-slate-950/60 flex items-center justify-center z-50 p-4">
      <div class="surface-card rounded-2xl w-full max-w-sm p-5 shadow-2xl space-y-3 text-xs">
        <div class="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-2">
          <h3 class="font-bold text-sm">Quick Add Customer</h3>
          <button id="btn-close-qc" type="button" class="surface-muted px-2 py-1 rounded-md">Esc</button>
        </div>
        <div>
          <label class="font-medium">Shop / Customer Name *</label>
          <input id="qc-name" type="text" class="w-full mt-1 surface-muted rounded-lg p-2" />
        </div>
        <div>
          <label class="font-medium">Mobile Number (9 or 10 digits) *</label>
          <input id="qc-phone" type="text" maxlength="12" class="w-full mt-1 surface-muted rounded-lg p-2" />
        </div>
        <div>
          <label class="font-medium">GSTIN (Optional)</label>
          <input id="qc-gstin" type="text" maxlength="15" class="w-full mt-1 surface-muted rounded-lg p-2 uppercase" />
        </div>
        <button id="btn-save-qc" type="button" class="w-full bg-indigo-600 hover:bg-indigo-700 text-white font-semibold py-2.5 rounded-xl">
          Save & Select Party
        </button>
      </div>
    </div>
  `;

  const omniboxEl = document.getElementById('pos-omnibox');
  const itemDropEl = document.getElementById('pos-item-dropdown');
  const custSearchEl = document.getElementById('pos-customer-search');
  const custDropEl = document.getElementById('pos-cust-dropdown');

  const focusOmnibox = () => {
    expressCashArmed = false;
    document.getElementById('express-cash-banner')?.classList.add('hidden');
    setTimeout(() => {
      if (omniboxEl && document.body.contains(omniboxEl)) {
        omniboxEl.focus();
        omniboxEl.select();
      }
    }, 30);
  };

  function renderCustomerHeader() {
    document.getElementById('active-cust-label').textContent = selectedCustomer?.shop_name || 'Walk-in Cash Customer';
    document.getElementById('active-cust-phone').textContent = selectedCustomer?.phone || '';
    const pill = document.getElementById('prev-bal-pill');
    if (canViewPrevBalance(session.role, appSettings) && selectedCustomer?.current_balance !== undefined) {
      const bal = Number(selectedCustomer.current_balance || 0);
      pill.classList.remove('hidden');
      if (bal > 0) {
        pill.textContent = `Prev Bal: ₹${bal.toFixed(2)} Due`;
        pill.className = 'px-2.5 py-0.5 rounded-md font-semibold tabular-nums bg-amber-50 text-amber-800 border border-amber-300';
      } else if (bal < 0) {
        pill.textContent = `Store Credit: ₹${Math.abs(bal).toFixed(2)}`;
        pill.className = 'px-2.5 py-0.5 rounded-md font-semibold tabular-nums bg-emerald-50 text-emerald-800 border border-emerald-300';
      } else {
        pill.textContent = 'Prev Bal: ₹0.00';
        pill.className = 'px-2.5 py-0.5 rounded-md font-medium tabular-nums surface-muted';
      }
    } else {
      pill.classList.add('hidden');
    }
  }
  renderCustomerHeader();

  function renderUpiSplits() {
    const list = document.getElementById('upi-splits-list');
    list.innerHTML = upiSplits.map((u, idx) => `
      <div class="flex items-center gap-1.5">
        <input data-u-idx="${idx}" data-u-field="account_label" value="${u.account_label}" placeholder="QR Label"
          class="flex-1 surface-muted rounded-lg px-2 py-1 text-xs" />
        <input data-u-idx="${idx}" data-u-field="amount" type="number" min="0" value="${u.amount || ''}" placeholder="0"
          class="w-24 text-right surface-muted rounded-lg px-2 py-1 text-xs font-semibold" />
        ${upiSplits.length > 1 ? `<button data-u-del="${idx}" type="button" class="text-rose-600 px-1 font-bold">✕</button>` : ''}
      </div>`).join('');

    list.querySelectorAll('input').forEach((inp) => {
      inp.addEventListener('input', () => {
        const i = Number(inp.dataset.uIdx);
        const f = inp.dataset.uField;
        upiSplits[i][f] = f === 'amount' ? Number(inp.value || 0) : inp.value;
      });
    });
    list.querySelectorAll('[data-u-del]').forEach((btn) => {
      btn.addEventListener('click', () => {
        upiSplits.splice(Number(btn.dataset.uDel), 1);
        renderUpiSplits();
      });
    });
  }
  renderUpiSplits();

  document.getElementById('btn-add-upi').addEventListener('click', () => {
    upiSplits.push({ account_label: `UPI QR #${upiSplits.length + 1}`, amount: 0, utr_ref: '' });
    renderUpiSplits();
  });

  function renderCart() {
    const summary = cart.getSummary();
    const tbody = document.getElementById('pos-cart-body');
    const emptyEl = document.getElementById('pos-empty-state');

    if (summary.lines.length === 0) {
      tbody.innerHTML = '';
      emptyEl.classList.remove('hidden');
    } else {
      emptyEl.classList.add('hidden');
      tbody.innerHTML = summary.lines.map((line, idx) => {
        const isSelected = idx === cart.selectedIndex;
        const isService = String(line.category || '').toUpperCase() === 'SERVICE' || line.item_type === 'SERVICE';
        const remaining = line.stock_qty - Math.max(0, line.qty);
        const stockBadge = isService
          ? `<span class="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-semibold bg-indigo-50 text-indigo-700 border border-indigo-200">Service / Labour</span>`
          : line.stock_qty <= 0
            ? `<button type="button" data-mkt="${idx}" class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-semibold ${line.is_market_sourced ? 'bg-amber-100 text-amber-800 border border-amber-300' : 'bg-rose-50 text-rose-700 border border-rose-200'}">Stk: 0 • ${line.is_market_sourced ? 'Market Sourced' : 'Market?'}</button>`
            : remaining < 0
              ? `<button type="button" data-mkt="${idx}" class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-semibold bg-amber-100 text-amber-800 border border-amber-300">Stk: ${line.stock_qty} (Short ${Math.abs(remaining)}) • ${line.is_market_sourced ? 'Market Sourced' : 'Market?'}</button>`
              : `<span class="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-medium bg-emerald-50 text-emerald-700 border border-emerald-200">Stk: ${line.stock_qty}</span>`;

        return `
          <tr data-row-idx="${idx}" class="${isSelected ? 'bg-indigo-50/70 dark:bg-indigo-950/30' : ''} hover:bg-slate-50 dark:hover:bg-slate-800/40 transition">
            <td class="py-2 px-3 text-slate-500 font-medium">${idx + 1}</td>
            <td class="py-2 px-3">
              <div class="font-semibold leading-snug">${line.name}</div>
              <div class="mt-0.5 flex flex-wrap items-center gap-1.5">
                ${stockBadge}
                ${line.qty < 0 ? '<span class="px-1.5 py-0.5 rounded text-[10px] font-bold bg-rose-100 text-rose-700">RETURN</span>' : ''}
              </div>
            </td>
            <td class="py-2 px-2 text-center">
              <input data-qty-idx="${idx}" type="number" step="1" value="${line.qty}"
                class="w-16 text-center surface-muted rounded-md py-1 font-bold focus:outline-none focus:ring-2 focus:ring-indigo-500" />
            </td>
            <td class="py-2 px-2 text-right">
              <input data-rate-idx="${idx}" type="number" min="0" step="1" value="${line.actual_price}"
                class="w-20 text-right surface-muted rounded-md py-1 font-semibold focus:outline-none focus:ring-2 focus:ring-indigo-500" />
            </td>
            <td class="py-2 px-2 text-right">
              <div class="inline-flex items-center gap-1">
                <input data-disc-idx="${idx}" type="number" min="0" step="1" placeholder="0" value="${line.line_discount ? line.line_discount : ''}"
                  class="w-14 text-right surface-muted rounded-md py-1 font-semibold focus:outline-none focus:ring-2 focus:ring-indigo-500" />
                <button data-disctype-idx="${idx}" type="button" class="surface-muted px-1.5 py-1 rounded text-[10px] font-bold">
                  ${line.line_discount_type === 'PERCENT' ? '%' : '₹'}
                </button>
              </div>
            </td>
            <td class="py-2 px-3 text-right font-bold">₹${line.subtotal.toFixed(2)}</td>
            <td class="py-2 px-2 text-center">
              <div class="inline-flex items-center gap-1">
                <button data-ret-idx="${idx}" title="Toggle Return" type="button" class="surface-muted hover:bg-amber-100 px-1.5 py-1 rounded text-[11px]">↺</button>
                <button data-del-idx="${idx}" title="Remove (F4)" type="button" class="surface-muted hover:bg-rose-100 text-rose-600 px-1.5 py-1 rounded text-[11px] font-bold">✕</button>
              </div>
            </td>
          </tr>`;
      }).join('');

      tbody.querySelectorAll('tr[data-row-idx]').forEach((tr) => {
        tr.addEventListener('click', () => { cart.selectedIndex = Number(tr.dataset.rowIdx); });
      });
      tbody.querySelectorAll('[data-qty-idx]').forEach((inp) => {
        inp.addEventListener('change', () => { cart.updateQty(Number(inp.dataset.qtyIdx), inp.value); renderCart(); });
        inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); focusOmnibox(); } });
      });
      tbody.querySelectorAll('[data-rate-idx]').forEach((inp) => {
        inp.addEventListener('change', () => { cart.updatePrice(Number(inp.dataset.rateIdx), inp.value); renderCart(); });
        inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); focusOmnibox(); } });
      });
      tbody.querySelectorAll('[data-disc-idx]').forEach((inp) => {
        inp.addEventListener('change', () => {
          const i = Number(inp.dataset.discIdx);
          cart.updateLineDiscount(i, inp.value || 0, cart.items[i]?.line_discount_type || 'FLAT');
          renderCart();
        });
        inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); focusOmnibox(); } });
      });
      tbody.querySelectorAll('[data-disctype-idx]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const i = Number(btn.dataset.disctypeIdx);
          const next = cart.items[i]?.line_discount_type === 'PERCENT' ? 'FLAT' : 'PERCENT';
          cart.updateLineDiscount(i, cart.items[i]?.line_discount || 0, next);
          renderCart();
        });
      });
      tbody.querySelectorAll('[data-mkt]').forEach((btn) => {
        btn.addEventListener('click', (e) => { e.stopPropagation(); cart.toggleMarketSourced(Number(btn.dataset.mkt)); renderCart(); });
      });
      tbody.querySelectorAll('[data-ret-idx]').forEach((btn) => {
        btn.addEventListener('click', (e) => { e.stopPropagation(); cart.toggleReturn(Number(btn.dataset.retIdx)); renderCart(); });
      });
      tbody.querySelectorAll('[data-del-idx]').forEach((btn) => {
        btn.addEventListener('click', (e) => { e.stopPropagation(); cart.removeItem(Number(btn.dataset.delIdx)); renderCart(); focusOmnibox(); });
      });
    }

    document.getElementById('sum-gross').textContent = `₹${summary.gross.toFixed(2)}`;
    document.getElementById('sum-net').textContent = `₹${summary.netPayable.toFixed(2)}`;
  }

  document.getElementById('inv-disc-val').addEventListener('input', (e) => {
    cart.setInvoiceDiscount(e.target.value || 0, cart.invoiceDiscountType);
    renderCart();
  });
  document.getElementById('inv-disc-val').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); focusOmnibox(); }
  });
  document.getElementById('inv-disc-type').addEventListener('click', (e) => {
    const next = cart.invoiceDiscountType === 'PERCENT' ? 'FLAT' : 'PERCENT';
    e.target.textContent = next === 'PERCENT' ? '%' : '₹';
    cart.setInvoiceDiscount(document.getElementById('inv-disc-val').value || 0, next);
    renderCart();
  });

  function filterCatalog(query, limit = 25) {
    const q = String(query || '').trim().toLowerCase();
    if (!q) return [];
    const tokens = q.split(/\s+/).filter(Boolean);
    return (catalog || [])
      .filter((p) => {
        const hay = `${p.model_name || ''} ${(p.model_aliases || []).join(' ')} ${p.sku_barcode || ''}`.toLowerCase();
        return tokens.every((t) => hay.includes(t));
      })
      .slice(0, limit);
  }

  function addProductToCart(prod) {
    const custTier = selectedCustomer?.customer_type || 'DEFAULT';
    cart.addItem(prod, custTier, 1);
    renderCart();
    omniboxEl.value = '';
    itemDropEl.classList.add('hidden');
    keystrokeTimes = [];
    focusOmnibox();
  }

  // Service / Labour Modal Handlers
  const srvModal = document.getElementById('service-modal');
  document.getElementById('btn-open-service').addEventListener('click', () => {
    srvModal.classList.remove('hidden');
    document.getElementById('srv-name').value = '';
    document.getElementById('srv-rate').value = '';
    setTimeout(() => document.getElementById('srv-name').focus(), 30);
  });
  document.getElementById('btn-close-srv').addEventListener('click', () => {
    srvModal.classList.add('hidden');
    focusOmnibox();
  });
  document.getElementById('btn-add-srv-cart').addEventListener('click', async () => {
    const srvName = document.getElementById('srv-name').value.trim();
    const srvRate = Number(document.getElementById('srv-rate').value || 0);
    if (!srvName || srvRate <= 0) {
      alert('Enter both Service Description and Charge amount.');
      return;
    }
    let srvProd = {
      id: Date.now(),
      item_type: 'SERVICE',
      category: 'SERVICE',
      sku_barcode: 'SRV-ADHOC',
      model_name: srvName,
      price_default: srvRate,
      stock_qty: 0
    };
    if (document.getElementById('srv-save-catalog').checked && supabase && isConfigured()) {
      try {
        const { data } = await supabase.rpc('quick_add_service_item', {
          p_service_name: srvName,
          p_rate: srvRate,
          p_hsn: '998719'
        });
        if (data && data.id) {
          srvProd = data;
          if (typeof refreshCatalog === 'function') await refreshCatalog();
        }
      } catch (e) {}
    }
    cart.addItem(srvProd, 'DEFAULT', 1, srvRate);
    renderCart();
    srvModal.classList.add('hidden');
    focusOmnibox();
  });

  // Omnibox Typing & Tab-to-Customer
  omniboxEl.addEventListener('keydown', (e) => {
    keystrokeTimes.push(performance.now());
    if (e.key === 'Tab' && !e.shiftKey) {
      e.preventDefault();
      itemDropEl.classList.add('hidden');
      custSearchEl.focus();
      custSearchEl.select();
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      const val = omniboxEl.value.trim();
      if (!val) return;
      const modeInfo = classifyOmniboxInput(keystrokeTimes, val);
      const exactBc = (catalog || []).find((p) => String(p.sku_barcode || '').toLowerCase() === val.toLowerCase());
      if (exactBc || modeInfo.mode === 'BARCODE_BURST') {
        const target = exactBc || filterCatalog(val, 1)[0];
        if (target) {
          addProductToCart(target);
          return;
        }
      }
      const matches = filterCatalog(val, 1);
      if (matches.length === 1) addProductToCart(matches[0]);
    } else if (e.key === 'Escape') {
      itemDropEl.classList.add('hidden');
      omniboxEl.value = '';
    }
  });

  omniboxEl.addEventListener('input', () => {
    const val = omniboxEl.value.trim();
    if (!val) {
      itemDropEl.classList.add('hidden');
      return;
    }
    const matches = filterCatalog(val, 20);
    if (!matches.length) {
      itemDropEl.innerHTML = `<div class="p-3 text-xs text-slate-500">No matching item found for "${val}"</div>`;
      itemDropEl.classList.remove('hidden');
      return;
    }
    const custTier = selectedCustomer?.customer_type || 'DEFAULT';
    itemDropEl.innerHTML = matches.map((p, i) => {
      const rate = getTierPrice(p, custTier);
      const stk = Number(p.stock_qty ?? p.actual_stock_qty ?? 0);
      const isSrv = String(p.category || '').toUpperCase() === 'SERVICE' || p.item_type === 'SERVICE';
      return `
        <button type="button" data-pick-idx="${i}"
          class="w-full text-left px-3.5 py-2.5 hover:bg-indigo-50 dark:hover:bg-slate-800 flex items-center justify-between gap-2 text-xs transition">
          <div>
            <div class="font-semibold">${p.model_name}</div>
            <div class="text-[11px] ${isSrv ? 'text-indigo-600' : stk > 0 ? 'text-emerald-600' : 'text-amber-600'} font-medium">
              ${isSrv ? 'Service / Labour' : stk > 0 ? `In Stock: ${stk} pcs` : 'Out of Stock (Market Sourcing)'}
            </div>
          </div>
          <div class="font-bold text-sm tabular-nums text-indigo-600 dark:text-indigo-400">₹${rate.toFixed(0)}</div>
        </button>`;
    }).join('');
    itemDropEl.classList.remove('hidden');
    itemDropEl.querySelectorAll('[data-pick-idx]').forEach((btn) => {
      btn.addEventListener('click', () => addProductToCart(matches[Number(btn.dataset.pickIdx)]));
    });
  });

  custSearchEl.addEventListener('keydown', (e) => {
    if (e.key === 'Tab' && e.shiftKey) {
      e.preventDefault();
      custDropEl.classList.add('hidden');
      focusOmnibox();
    } else if (e.key === 'Escape') {
      custDropEl.classList.add('hidden');
      focusOmnibox();
    }
  });
  custSearchEl.addEventListener('focus', () => custSearchEl.select());
  custSearchEl.addEventListener('input', () => {
    const matches = searchCustomers(customers, custSearchEl.value, 15);
    custDropEl.innerHTML = matches.map((c, i) => `
      <button type="button" data-cust-idx="${i}"
        class="w-full text-left px-3 py-2 hover:bg-indigo-50 dark:hover:bg-slate-800 flex justify-between items-center text-xs">
        <span class="font-semibold">${c.shop_name}</span>
        <span class="text-slate-500 tabular-nums">${c.phone || ''}</span>
      </button>`).join('');
    custDropEl.classList.remove('hidden');
    custDropEl.querySelectorAll('[data-cust-idx]').forEach((btn) => {
      btn.addEventListener('click', () => {
        selectedCustomer = matches[Number(btn.dataset.custIdx)];
        custSearchEl.value = selectedCustomer.shop_name;
        custDropEl.classList.add('hidden');
        renderCustomerHeader();
        focusOmnibox();
      });
    });
  });

  // F9 Quick Stock & Default-Price Lookup
  const f9Modal = document.getElementById('f9-modal');
  const f9Input = document.getElementById('f9-search-input');
  const f9Results = document.getElementById('f9-results');

  function renderF9Results(query) {
    const list = query ? filterCatalog(query, 30) : (catalog || []).slice(0, 20);
    if (!list.length) {
      f9Results.innerHTML = `<div class="py-6 text-center text-slate-500">No items match "${query}"</div>`;
      return;
    }
    f9Results.innerHTML = list.map((p) => {
      const defPrice = getTierPrice(p, 'DEFAULT');
      const stk = Number(p.stock_qty ?? p.actual_stock_qty ?? 0);
      return `
        <div class="py-2.5 px-2 flex items-center justify-between gap-2">
          <div>
            <div class="font-semibold">${p.model_name}</div>
            <div class="text-[11px] ${stk > 0 ? 'text-emerald-600 font-semibold' : 'text-rose-600'}">
              ${stk > 0 ? `Available Stock: ${stk} pcs` : 'Out of Stock'}
            </div>
          </div>
          <div class="text-right">
            <div class="text-[10px] uppercase text-slate-500">Default Price</div>
            <div class="font-bold text-sm text-indigo-600 dark:text-indigo-400">₹${defPrice.toFixed(0)}</div>
          </div>
        </div>`;
    }).join('');
  }

  function openF9Drawer() {
    f9Modal.classList.remove('hidden');
    f9Input.value = '';
    renderF9Results('');
    setTimeout(() => f9Input.focus(), 30);
  }
  function closeF9Drawer() {
    f9Modal.classList.add('hidden');
    focusOmnibox();
  }
  document.getElementById('btn-open-f9').addEventListener('click', openF9Drawer);
  document.getElementById('btn-close-f9').addEventListener('click', closeF9Drawer);
  f9Input.addEventListener('input', () => renderF9Results(f9Input.value));

  // Hold (F6) & Recall (F7)
  function holdCurrentBill() {
    const summary = cart.getSummary();
    if (!summary.lines.length) return;
    heldBills.unshift({
      id: Date.now(),
      heldAt: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      customer: selectedCustomer,
      items: JSON.parse(JSON.stringify(cart.items)),
      invoiceDiscount: cart.invoiceDiscount,
      invoiceDiscountType: cart.invoiceDiscountType,
      netPayable: summary.netPayable
    });
    localStorage.setItem('vtel_held_bills', JSON.stringify(heldBills));
    cart.clear();
    renderCart();
    focusOmnibox();
  }

  function openF7Modal() {
    const modal = document.getElementById('f7-modal');
    const list = document.getElementById('f7-list');
    if (!heldBills.length) {
      list.innerHTML = `<div class="py-6 text-center text-slate-500">No held invoices right now.</div>`;
    } else {
      list.innerHTML = heldBills.map((b, i) => `
        <div class="py-2.5 flex items-center justify-between gap-2">
          <div>
            <div class="font-semibold">${b.customer?.shop_name || 'Walk-in'} <span class="text-slate-500 font-normal">(${b.heldAt})</span></div>
            <div class="text-[11px] text-slate-500">${b.items.length} item(s) • ₹${Number(b.netPayable || 0).toFixed(2)}</div>
          </div>
          <button type="button" data-recall-idx="${i}" class="bg-indigo-600 text-white px-3 py-1 rounded-lg font-semibold">Restore</button>
        </div>`).join('');
      list.querySelectorAll('[data-recall-idx]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const picked = heldBills.splice(Number(btn.dataset.recallIdx), 1)[0];
          localStorage.setItem('vtel_held_bills', JSON.stringify(heldBills));
          selectedCustomer = picked.customer || selectedCustomer;
          cart.items = picked.items || [];
          cart.invoiceDiscount = picked.invoiceDiscount || 0;
          cart.invoiceDiscountType = picked.invoiceDiscountType || 'FLAT';
          cart.selectedIndex = cart.items.length - 1;
          renderCustomerHeader();
          renderCart();
          modal.classList.add('hidden');
          focusOmnibox();
        });
      });
    }
    modal.classList.remove('hidden');
  }
  document.getElementById('btn-hold-bill').addEventListener('click', holdCurrentBill);
  document.getElementById('btn-recall-bill').addEventListener('click', openF7Modal);
  document.getElementById('btn-close-f7').addEventListener('click', () => {
    document.getElementById('f7-modal').classList.add('hidden');
    focusOmnibox();
  });

  // Quick Add Customer
  const qcModal = document.getElementById('quick-cust-modal');
  document.getElementById('btn-quick-add-cust').addEventListener('click', () => {
    qcModal.classList.remove('hidden');
    setTimeout(() => document.getElementById('qc-name').focus(), 30);
  });
  document.getElementById('btn-close-qc').addEventListener('click', () => {
    qcModal.classList.add('hidden');
    focusOmnibox();
  });
  document.getElementById('btn-save-qc').addEventListener('click', async () => {
    try {
      const res = await quickAddCustomer({
        shopName: document.getElementById('qc-name').value,
        phone: document.getElementById('qc-phone').value,
        customerType: 'DEFAULT',
        gstin: document.getElementById('qc-gstin').value
      });
      if (res.data) {
        customers.unshift(res.data);
        selectedCustomer = res.data;
        custSearchEl.value = res.data.shop_name;
        renderCustomerHeader();
      }
      qcModal.classList.add('hidden');
      focusOmnibox();
    } catch (err) {
      alert(err.message);
    }
  });

  // Save & Print Memo (F5 Express Cash)
  async function handleSaveAndPrint(isHotkeyF5 = false) {
    const summary = cart.getSummary();
    if (!summary.lines.length) {
      alert('Add at least one item before saving.');
      focusOmnibox();
      return;
    }
    const cashEl = document.getElementById('pay-cash');
    const neftEl = document.getElementById('pay-neft');
    const rawCashStr = cashEl.value.trim();
    const neftVal = Number(neftEl.value || 0);
    const upiTotal = upiSplits.reduce((acc, u) => acc + Number(u.amount || 0), 0);

    if (isHotkeyF5 && rawCashStr === '' && upiTotal === 0 && neftVal === 0 && summary.netPayable > 0 && !expressCashArmed) {
      cashEl.value = summary.netPayable.toFixed(0);
      expressCashArmed = true;
      document.getElementById('express-cash-banner').classList.remove('hidden');
      cashEl.focus();
      cashEl.select();
      return;
    }

    const finalCash = Number(cashEl.value || 0);
    const totalPaid = finalCash + upiTotal + neftVal;
    const txnUuid = crypto.randomUUID ? crypto.randomUUID() : `txn-${Date.now()}`;
    const payload = {
      customerId: selectedCustomer.id,
      cartSummary: summary,
      cashPaid: finalCash,
      upiSplits,
      neftPaid: neftVal,
      neftUtr: document.getElementById('pay-utr').value,
      commissionRules: appSettings.upi_commission_rules || [],
      clientTxnUuid: txnUuid
    };

    try {
      let res;
      if (navigator.onLine && supabase && isConfigured()) {
        res = await submitPosCheckout(payload);
      } else {
        await queueOfflineSale({
          p_customer_id: Number(selectedCustomer.id),
          p_cash_paid: finalCash,
          p_upi_paid: upiTotal,
          p_neft_paid: neftVal,
          p_neft_utr: String(document.getElementById('pay-utr').value || '').trim() || null,
          p_points_redeemed: Number(summary.pointsRedeemed || 0),
          p_invoice_discount: Number(summary.invoiceDiscountAmount || 0),
          p_bill_type: 'SALE',
          p_items: summary.lines.map((l) => ({
            product_id: l.product_id,
            name: l.name,
            qty: l.qty,
            actual_price: l.actual_price,
            line_discount: l.computed_line_discount || 0
          })),
          p_client_txn_uuid: txnUuid,
          client_txn_uuid: txnUuid
        });
        res = {
          memo_no: `MEMO-OFFLINE-${Date.now().toString().slice(-4)}`,
          new_khata_balance: Number(selectedCustomer.current_balance || 0) + (summary.netPayable - totalPaid)
        };
      }

      const memoHtml = renderCustomPrintHtml({
        docType: 'COUNTER_MEMO',
        appSettings,
        data: {
          memo_no: res.memo_no || 'MEMO',
          customer_name: selectedCustomer.shop_name,
          customer_phone: selectedCustomer.phone,
          items: summary.lines,
          gross: summary.gross,
          discount: summary.invoiceDiscountAmount + summary.totalLineDiscount,
          net_payable: summary.netPayable,
          paid_amount: totalPaid
        }
      });
      triggerPrintHtml(memoHtml);

      if (document.getElementById('chk-whatsapp-bal').checked && selectedCustomer.phone && !String(selectedCustomer.phone).startsWith('NO-PHONE')) {
        const msg = buildBalanceAlertMessage({
          shopName: appSettings.shop_name,
          customerName: selectedCustomer.shop_name,
          refNo: res.memo_no || 'MEMO',
          amount: summary.netPayable,
          updatedBalance: res.new_khata_balance ?? 0
        });
        window.open(buildWhatsAppDispatchUrl(selectedCustomer.phone, msg), '_blank');
      }

      cart.clear();
      cashEl.value = '';
      neftEl.value = '';
      document.getElementById('pay-utr').value = '';
      document.getElementById('inv-disc-val').value = '';
      upiSplits = [{ account_label: 'Primary UPI QR', amount: 0, utr_ref: '' }];
      renderUpiSplits();
      renderCart();
      if (typeof refreshCatalog === 'function') await refreshCatalog();
      focusOmnibox();
    } catch (err) {
      alert(err.message);
    }
  }

  document.getElementById('btn-save-print').addEventListener('click', () => handleSaveAndPrint(false));
  document.getElementById('btn-save-estimate').addEventListener('click', async () => {
    const summary = cart.getSummary();
    if (!summary.lines.length) return alert('Cart is empty.');
    const res = await createEstimate({ customer: selectedCustomer, cartSummary: summary });
    const estHtml = renderCustomPrintHtml({
      docType: 'ESTIMATE',
      appSettings,
      data: {
        estimate_no: res.estimate?.estimate_no || res.estimate_no,
        customer_name: selectedCustomer.shop_name,
        customer_phone: selectedCustomer.phone,
        items: summary.lines,
        gross: summary.gross,
        discount: summary.invoiceDiscountAmount + summary.totalLineDiscount,
        net_amount: summary.netPayable
      }
    });
    triggerPrintHtml(estHtml);
    cart.clear();
    renderCart();
    focusOmnibox();
  });

  // Global Counter Hotkeys (F2 Qty, F3 Rate, F4 Del, F5 Save, F6 Hold, F7 Recall, F8 Line Disc, Shift+F8 Bill Disc, F9 Lookup)
  const keyHandler = (e) => {
    if (!document.body.contains(omniboxEl)) {
      window.removeEventListener('keydown', keyHandler);
      return;
    }
    if (e.key === 'F2') {
      e.preventDefault();
      const inp = container.querySelector(`[data-qty-idx="${cart.selectedIndex}"]`);
      if (inp) { inp.focus(); inp.select(); }
    } else if (e.key === 'F3') {
      e.preventDefault();
      const inp = container.querySelector(`[data-rate-idx="${cart.selectedIndex}"]`);
      if (inp) { inp.focus(); inp.select(); }
    } else if (e.key === 'F4') {
      e.preventDefault();
      if (cart.selectedIndex >= 0) {
        cart.removeItem(cart.selectedIndex);
        renderCart();
        focusOmnibox();
      }
    } else if (e.key === 'F5') {
      e.preventDefault();
      handleSaveAndPrint(true);
    } else if (e.key === 'F6') {
      e.preventDefault();
      holdCurrentBill();
    } else if (e.key === 'F7') {
      e.preventDefault();
      openF7Modal();
    } else if (e.key === 'F8' && e.shiftKey) {
      e.preventDefault();
      const billDisc = document.getElementById('inv-disc-val');
      if (billDisc) { billDisc.focus(); billDisc.select(); }
    } else if (e.key === 'F8') {
      e.preventDefault();
      const inp = container.querySelector(`[data-disc-idx="${cart.selectedIndex}"]`);
      if (inp) { inp.focus(); inp.select(); }
    } else if (e.key === 'F9') {
      e.preventDefault();
      openF9Drawer();
    } else if (e.key === 'Escape') {
      srvModal.classList.add('hidden');
      f9Modal.classList.add('hidden');
      document.getElementById('f7-modal').classList.add('hidden');
      qcModal.classList.add('hidden');
      itemDropEl.classList.add('hidden');
      custDropEl.classList.add('hidden');
      focusOmnibox();
    }
  };
  window.addEventListener('keydown', keyHandler);

  renderCart();
  focusOmnibox();
}
