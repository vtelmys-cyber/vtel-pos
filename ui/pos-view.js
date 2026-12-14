import { supabase, isConfigured } from '../config/supabase.js';
import { findProductByBarcode, searchDirectSkuCatalog, quickLookupProducts } from '../modules/stock.js';
import {
  PosCartEngine,
  classifyOmniboxInput,
  canViewPrevBalance,
  searchCustomers,
  quickAddCustomer,
  submitPosCheckout,
  createEstimate,
  listOpenEstimates,
  buildBalanceAlertMessage,
  buildWhatsAppDispatchUrl
} from '../modules/pos.js';
import {
  getPriceListNames,
  loadCustomerCategoryMatrix,
  resolveEffectiveUnitPrice,
  renderCustomPrintHtml
} from '../modules/pricing-prints.js';
import { triggerPrintHtml } from '../prints/thermal-80mm.js';

const HELD_BILLS_KEY = 'vtel_held_bills_v2';

function getHeldBills() {
  try { return JSON.parse(localStorage.getItem(HELD_BILLS_KEY) || '[]'); } catch { return []; }
}
function saveHeldBills(list) {
  localStorage.setItem(HELD_BILLS_KEY, JSON.stringify(list));
}

export async function renderPosWorkspace(container, { session, appSettings, catalog, refreshCatalog }) {
  const cart = new PosCartEngine();
  let customers = [];
  let selectedCustomer = null;
  let categoryOverrides = [];
  let upiSplits = [{ account_label: 'Default UPI', amount: 0, utr_ref: '' }];
  let keystrokeTimes = [];

  async function refreshCustomerOverrides() {
    if (!selectedCustomer?.id) { categoryOverrides = []; return; }
    try {
      categoryOverrides = await loadCustomerCategoryMatrix(selectedCustomer.id);
    } catch {
      categoryOverrides = [];
    }
  }

  if (supabase && isConfigured()) {
    const { data } = await supabase.from('customers').select('*').order('shop_name');
    customers = data || [];
  }
  if (!customers.length) {
    customers = [{ id: 1, shop_name: 'Walk-in Cash Customer', phone: '9999999999', customer_type: 'RETAIL', current_balance: 0 }];
  }
  selectedCustomer = customers[0];
  await refreshCustomerOverrides();

  const showPrevBal = canViewPrevBalance(session.role, appSettings);
  const labels = appSettings.column_labels || { model_name: 'Model / Item', qty: 'Qty', rate: 'Rate', amount: 'Amount' };
  const tierNames = getPriceListNames(appSettings);

  function addProductWithMatrix(product, qty = 1) {
    const resolved = resolveEffectiveUnitPrice({
      product,
      customer: selectedCustomer,
      categoryOverrides,
      priceListNames: tierNames
    });
    cart.addItem(product, resolved.appliedTier, qty);
  }

  function draw() {
    const summary = cart.getSummary();
    const heldList = getHeldBills();
    const bal = Number(selectedCustomer?.current_balance || 0);
    const activeTierCode = selectedCustomer?.customer_type || 'RETAIL';
    const activeTierLabel = tierNames[activeTierCode] || activeTierCode;

    container.innerHTML = `
      <div class="space-y-4">
        <!-- TOP READ-ONLY QUICK PRICE & STOCK LOOKUP BAR -->
        <div class="bg-slate-900 border border-slate-800 rounded-xl p-3">
          <div class="flex flex-wrap items-center gap-2">
            <span class="text-xs font-bold text-sky-400 whitespace-nowrap">Quick Price / Stock Lookup (Read-Only):</span>
            <input id="quick-lookup-input" type="text" placeholder="Check stock & tier rates without adding to cart..."
              class="flex-1 min-w-[220px] bg-slate-800 border border-slate-700 rounded-lg px-3 py-1.5 text-xs text-white" />
          </div>
          <div id="quick-lookup-results" class="mt-2 hidden grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2 text-xs"></div>
        </div>

        <div class="grid grid-cols-1 lg:grid-cols-3 gap-4">
          <!-- LEFT 2 COLUMNS: CUSTOMER BAR + UNIFIED OMNIBOX + CART TABLE -->
          <div class="lg:col-span-2 bg-slate-900 border border-slate-800 rounded-xl p-4 space-y-3">
            <!-- Inline Customer Search, Quick-Add & Prev Bal Badge (Option A) -->
            <div class="flex flex-wrap items-center gap-2 pb-2 border-b border-slate-800">
              <div class="relative flex-1 min-w-[220px]">
                <input id="cust-search-input" type="text"
                  value="${selectedCustomer ? `${selectedCustomer.shop_name} (${selectedCustomer.phone})` : ''}" placeholder="Search Customer by Name or Phone..." class="w-full bg-slate-800 border border-slate-700 rounded-lg px-3 py-1.5 text-xs font-semibold text-emerald-300" /> <div id="cust-dropdown" class="hidden absolute left-0 right-0 mt-1 bg-slate-800 border border-slate-700 rounded-lg shadow-xl z-20 max-h-44 overflow-y-auto text-xs"></div> </div> <span class="text-[11px] px-2 py-1 rounded bg-slate-800 border border-slate-700 text-slate-300" title="Default Price List"> ${activeTierLabel}${categoryOverrides.length ? ` (+${categoryOverrides.length} Cat Override)` : ''}
              </span>
              ${showPrevBal ? `
                <span class="text-xs font-bold px-2.5 py-1 rounded-lg ${bal > 0 ? 'bg-amber-950 text-amber-300 border border-amber-700' : 'bg-emerald-950 text-emerald-300 border border-emerald-800'}">
                  Prev Bal: ₹${bal.toFixed(2)}
                </span>` : ''}
              <button id="btn-toggle-quick-cust" class="bg-slate-800 hover:bg-slate-700 border border-slate-700 px-2.5 py-1.5 rounded-lg text-xs font-semibold">+ New Customer</button>
            </div>

            <!-- Inline Quick-Add Customer Popover -->
            <div id="quick-cust-box" class="hidden bg-slate-800/80 border border-slate-700 rounded-lg p-3 grid grid-cols-1 md:grid-cols-4 gap-2 text-xs">
              <input id="qc-name" placeholder="Shop / Customer Name *" class="bg-slate-900 border border-slate-700 rounded px-2 py-1.5" />
              <input id="qc-phone" placeholder="10-Digit Phone *" class="bg-slate-900 border border-slate-700 rounded px-2 py-1.5" />
              <select id="qc-type" class="bg-slate-900 border border-slate-700 rounded px-2 py-1.5">
                <option value="TRADE_A">${tierNames.TRADE_A}</option>
                <option value="TRADE_B" selected>${tierNames.TRADE_B}</option>
                <option value="TRADE_C">${tierNames.TRADE_C}</option>
                <option value="RETAIL">${tierNames.RETAIL}</option>
              </select>
              <button id="btn-save-quick-cust" class="bg-emerald-500 text-slate-950 font-bold rounded px-3 py-1.5">Save & Select</button>
            </div>

            <!-- Unified POS Omnibox -->
            <div class="flex gap-2">
              <input id="pos-omnibox" type="text" placeholder="Scan Barcode (<45ms auto-add) or type Model / Alias..."
                class="flex-1 bg-slate-800 border border-emerald-600/60 rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:ring-2 focus:ring-emerald-500" />
              <button id="btn-load-estimates" class="bg-slate-800 hover:bg-slate-700 border border-slate-700 px-3 py-2 rounded-lg text-xs font-semibold">Open Estimates</button>
            </div>
            <div id="omnibox-results" class="space-y-1 max-h-44 overflow-y-auto"></div>

            <!-- Active Cart Table -->
            <div class="overflow-x-auto">
              <table class="w-full text-xs text-left border-collapse">
                <thead>
                  <tr class="border-b border-slate-800 text-slate-400">
                    <th class="py-2">${labels.model_name}</th>
                    <th class="py-2 text-center w-20">${labels.qty} (F2)</th>
                    <th class="py-2 text-right w-24">${labels.rate} (F3)</th>
                    <th class="py-2 text-right w-20">Disc</th>
                    <th class="py-2 text-right w-24">${labels.amount}</th>
                    <th class="py-2 text-right w-16">Act</th>
                  </tr>
                </thead>
                <tbody>
                  ${summary.lines.length === 0
                    ? `<tr><td colspan="6" class="py-8 text-center text-slate-500">Scan a barcode or search above to add items. Shortcuts: F2 Qty | F3 Price | F4 Del | F5 Save | F6 Hold | F7 Pick</td></tr>`
                    : summary.lines.map((l, idx) => `
                      <tr class="border-b border-slate-800/60 ${idx === cart.selectedIndex ? 'bg-slate-800/50' : ''}">
                        <td class="py-2 font-medium cursor-pointer select-row" data-idx="${idx}">
                          ${l.name}${l.qty < 0 ? '<span class="text-rose-400 font-bold">[RET]</span>' : ''}
                        </td>
                        <td class="py-2 text-center">
                          <input data-idx="${idx}" class="cart-qty w-16 text-center bg-slate-800 border border-slate-700 rounded py-1" type="number" value="${l.qty}" />
                        </td>
                        <td class="py-2 text-right">
                          <input data-idx="${idx}" class="cart-rate w-20 text-right bg-slate-800 border border-slate-700 rounded py-1" type="number" value="${l.actual_price}" />
                        </td>
                        <td class="py-2 text-right">
                          <input data-idx="${idx}" class="cart-disc w-16 text-right bg-slate-800 border border-slate-700 rounded py-1" type="number" value="${l.line_discount}" />
                        </td>
                        <td class="py-2 text-right font-semibold">₹${l.subtotal.toFixed(2)}</td>
                        <td class="py-2 text-right space-x-1">
                          <button data-idx="${idx}" title="Toggle Return" class="cart-ret text-amber-400 px-1">↺</button>
                          <button data-idx="${idx}" title="Remove (F4)" class="cart-del text-rose-400 px-1">✕</button>
                        </td>
                      </tr>`).join('')}
                </tbody>
              </table>
            </div>
          </div>

          <!-- RIGHT COLUMN: CHECKOUT, SPLIT UPI, OPTIONAL UTR & SEND MESSAGE -->
          <div class="bg-slate-900 border border-slate-800 rounded-xl p-4 flex flex-col justify-between space-y-4">
            <div class="space-y-3">
              <h3 class="font-bold text-sm text-emerald-400">Checkout & Split Tender</h3>
              <div class="space-y-1.5 text-xs">
                <div class="flex justify-between"><span>Gross Total:</span><span>₹${summary.gross.toFixed(2)}</span></div>
                <div class="flex justify-between items-center">
                  <span>Invoice Discount (₹):</span>
                  <input id="inv-disc-input" type="number" value="${cart.invoiceDiscount}" class="w-24 text-right bg-slate-800 border border-slate-700 rounded px-2 py-1" />
                </div>
                <div class="flex justify-between text-base font-bold border-t border-slate-800 pt-2 text-white">
                  <span>Net Payable:</span><span>₹${summary.netPayable.toFixed(2)}</span>
                </div>
              </div>

              <div class="space-y-2 text-xs pt-2 border-t border-slate-800">
                <input id="pay-cash" type="number" placeholder="Cash Paid (₹)" class="w-full bg-slate-800 border border-slate-700 rounded-lg px-3 py-2" />

                <!-- Dynamic Multiple UPI Rows -->
                <div class="space-y-1.5">
                  <div class="flex justify-between items-center">
                    <span class="text-slate-400 font-semibold">UPI Payments</span>
                    <button id="btn-add-upi" class="text-emerald-400 hover:underline font-semibold">+ Add UPI</button>
                  </div>
                  ${upiSplits.map((u, i) => `
                    <div class="flex gap-1.5">
                      <input data-uidx="${i}" class="upi-label flex-1 bg-slate-800 border border-slate-700 rounded px-2 py-1.5" value="${u.account_label}" placeholder="QR Label" />
                      <input data-uidx="${i}" class="upi-amt w-24 bg-slate-800 border border-slate-700 rounded px-2 py-1.5 text-right" type="number" value="${u.amount || ''}" placeholder="₹ Amt" />
                      ${upiSplits.length > 1 ? `<button data-uidx="${i}" class="upi-del text-rose-400 px-1">✕</button>` : ''}
                    </div>`).join('')}
                </div>

                <!-- Optional NEFT + UTR -->
                <div class="flex gap-2">
                  <input id="pay-neft" type="number" placeholder="NEFT Paid (₹)" class="flex-1 bg-slate-800 border border-slate-700 rounded-lg px-3 py-2" />
                  <input id="pay-utr" type="text" placeholder="UTR (Optional)" class="w-28 bg-slate-800 border border-slate-700 rounded-lg px-2 py-2" />
                </div>

                <!-- Send Message Checkbox -->
                <label class="flex items-center gap-2 pt-1 text-xs text-slate-300 cursor-pointer">
                  <input id="chk-send-msg" type="checkbox" checked class="rounded" />
                  <span>Send WhatsApp Balance Alert after save</span>
                </label>
              </div>
            </div>

            <div class="space-y-2">
              <button id="btn-save-print" class="w-full bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold py-2.5 rounded-xl text-sm">
                F5: Save & Print Memo
              </button>
              <div class="grid grid-cols-3 gap-1.5 text-xs">
                <button id="btn-save-est" class="bg-indigo-950 hover:bg-indigo-900 border border-indigo-700 text-indigo-200 py-2 rounded-lg font-semibold">Estimate</button>
                <button id="btn-hold-bill" class="bg-slate-800 hover:bg-slate-700 py-2 rounded-lg">F6: Hold</button>
                <button id="btn-pick-held" class="bg-slate-800 hover:bg-slate-700 py-2 rounded-lg">F7: Pick (${heldList.length})</button>
              </div>
            </div>
          </div>
        </div>
      </div>`;

    bindEvents();
  }

  function bindEvents() {
    // 1. Read-Only Quick Lookup Bar
    const qlInput = container.querySelector('#quick-lookup-input');
    const qlRes = container.querySelector('#quick-lookup-results');
    qlInput.addEventListener('input', () => {
      const q = qlInput.value.trim();
      if (!q) { qlRes.classList.add('hidden'); return; }
      const hits = quickLookupProducts(catalog, q, 6);
      qlRes.classList.remove('hidden');
      qlRes.innerHTML = hits.length
        ? hits.map((h) => {
            const eff = resolveEffectiveUnitPrice({ product: h, customer: selectedCustomer, categoryOverrides, priceListNames: tierNames });
            return `
              <div class="bg-slate-800 border border-slate-700 rounded-lg p-2">
                <div class="font-bold text-white">${h.model_name} <span class="text-slate-400 font-normal">(${h.variant_grade})</span></div>
                <div class="text-emerald-400 mt-0.5">Stock: <strong>${h.stock_qty}</strong> | Your Rate (${eff.tierLabel}): <strong>₹${eff.unitPrice}</strong></div>
                <div class="text-[11px] text-slate-400">A:₹${h.price_trade_a} B:₹${h.price_trade_b} C:₹${h.price_trade_c} R:₹${h.price_retail}</div>
              </div>`;
          }).join('')
        : `<div class="text-slate-400">No matching SKU found.</div>`;
    });

    // 2. Inline Customer Search & Quick-Add
    const custInput = container.querySelector('#cust-search-input');
    const custDrop = container.querySelector('#cust-dropdown');
    custInput.addEventListener('input', () => {
      const matches = searchCustomers(customers, custInput.value, 10);
      custDrop.classList.remove('hidden');
      custDrop.innerHTML = matches.map((c) => `
        <button data-cid="${c.id}" class="pick-cust w-full text-left px-3 py-2 hover:bg-slate-700 flex justify-between">
          <span><strong>${c.shop_name}</strong> (${c.phone})</span>
          <span class="text-slate-400">${tierNames[c.customer_type] || c.customer_type}</span>
        </button>`).join('');
      custDrop.querySelectorAll('.pick-cust').forEach((b) => {
        b.addEventListener('click', async () => {
          selectedCustomer = customers.find((c) => String(c.id) === b.dataset.cid);
          custDrop.classList.add('hidden');
          await refreshCustomerOverrides();
          draw();
        });
      });
    });

    container.querySelector('#btn-toggle-quick-cust').addEventListener('click', () => {
      container.querySelector('#quick-cust-box').classList.toggle('hidden');
    });

    container.querySelector('#btn-save-quick-cust').addEventListener('click', async () => {
      try {
        const res = await quickAddCustomer({
          shopName: container.querySelector('#qc-name').value,
          phone: container.querySelector('#qc-phone').value,
          customerType: container.querySelector('#qc-type').value
        });
        customers.unshift(res.data);
        selectedCustomer = res.data;
        await refreshCustomerOverrides();
        draw();
      } catch (err) { alert(err.message); }
    });

    // 3. Unified POS Omnibox (<45ms USB Barcode Burst vs Manual Search)
    const omni = container.querySelector('#pos-omnibox');
    const omniBox = container.querySelector('#omnibox-results');
    omni.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        const mode = classifyOmniboxInput(keystrokeTimes, omni.value);
        keystrokeTimes = [];
        const exact = findProductByBarcode(catalog, mode.query);
        if (exact) {
          addProductWithMatrix(exact, 1);
          draw();
          container.querySelector('#pos-omnibox')?.focus();
          return;
        }
        const hits = searchDirectSkuCatalog(catalog, mode.query, 1);
        if (hits.length === 1) {
          addProductWithMatrix(hits[0], 1);
          draw();
          container.querySelector('#pos-omnibox')?.focus();
        }
      } else if (e.key.length === 1) {
        keystrokeTimes.push(Date.now());
      }
    });

    omni.addEventListener('input', () => {
      const q = omni.value.trim();
      if (!q) { omniBox.innerHTML = ''; return; }
      const hits = searchDirectSkuCatalog(catalog, q, 8);
      omniBox.innerHTML = hits.map((p) => {
        const eff = resolveEffectiveUnitPrice({ product: p, customer: selectedCustomer, categoryOverrides, priceListNames: tierNames });
        return `
          <button data-pid="${p.id}" class="pick-sku w-full text-left bg-slate-800/80 hover:bg-slate-700 px-3 py-2 rounded-lg flex justify-between text-xs">
            <span><strong>${p.model_name}</strong> <span class="text-slate-400">(${p.variant_grade || 'STD'}) [${p.sku_barcode}]</span></span>
            <span>Stock: <strong>${p.actual_stock_qty ?? p.stock_qty ?? 0}</strong> | ₹${eff.unitPrice}${eff.isCategoryOverride ? ' ★' : ''}</span>
          </button>`;
      }).join('');
      omniBox.querySelectorAll('.pick-sku').forEach((btn) => {
        btn.addEventListener('click', () => {
          const item = catalog.find((x) => String(x.id) === btn.dataset.pid);
          if (item) { addProductWithMatrix(item, 1); draw(); }
        });
      });
    });

    // 4. Cart Edits
    container.querySelectorAll('.select-row').forEach((td) =>
      td.addEventListener('click', () => { cart.selectedIndex = Number(td.dataset.idx); draw(); })
    );
    container.querySelectorAll('.cart-qty').forEach((inp) =>
      inp.addEventListener('change', () => { cart.updateQty(Number(inp.dataset.idx), inp.value); draw(); })
    );
    container.querySelectorAll('.cart-rate').forEach((inp) =>
      inp.addEventListener('change', () => { cart.updatePrice(Number(inp.dataset.idx), inp.value); draw(); })
    );
    container.querySelectorAll('.cart-disc').forEach((inp) =>
      inp.addEventListener('change', () => { cart.updateLineDiscount(Number(inp.dataset.idx), inp.value, 'FLAT'); draw(); })
    );
    container.querySelectorAll('.cart-ret').forEach((btn) =>
      btn.addEventListener('click', () => { cart.toggleReturn(Number(btn.dataset.idx)); draw(); })
    );
    container.querySelectorAll('.cart-del').forEach((btn) =>
      btn.addEventListener('click', () => { cart.removeItem(Number(btn.dataset.idx)); draw(); })
    );
    container.querySelector('#inv-disc-input').addEventListener('change', (e) => {
      cart.setInvoiceDiscount(e.target.value, 'FLAT');
      draw();
    });

    // 5. Multiple UPI Splits
    container.querySelector('#btn-add-upi').addEventListener('click', () => {
      upiSplits.push({ account_label: `UPI QR ${upiSplits.length + 1}`, amount: 0, utr_ref: '' });
      draw();
    });
    container.querySelectorAll('.upi-label').forEach((inp) =>
      inp.addEventListener('input', () => { upiSplits[Number(inp.dataset.uidx)].account_label = inp.value; })
    );
    container.querySelectorAll('.upi-amt').forEach((inp) =>
      inp.addEventListener('input', () => { upiSplits[Number(inp.dataset.uidx)].amount = Number(inp.value || 0); })
    );
    container.querySelectorAll('.upi-del').forEach((btn) =>
      btn.addEventListener('click', () => { upiSplits.splice(Number(btn.dataset.uidx), 1); draw(); })
    );

    // 6. Checkout, Estimate, Hold & Pick Held
    const doSaveAndPrint = async () => {
      try {
        const summary = cart.getSummary();
        const cash = Number(container.querySelector('#pay-cash').value || 0);
        const neft = Number(container.querySelector('#pay-neft').value || 0);
        const utr = container.querySelector('#pay-utr').value.trim() || null;
        const sendMsg = container.querySelector('#chk-send-msg').checked;

        const res = await submitPosCheckout({
          customerId: selectedCustomer.id,
          cartSummary: summary,
          cashPaid: cash,
          upiSplits,
          neftPaid: neft,
          neftUtr: utr,
          commissionRules: appSettings.upi_commission_rules || []
        });

        const totalPaid = cash + neft + (res.upiCalc?.totalUpi || 0);
        triggerPrintHtml(renderCustomPrintHtml({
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
        }));

        if (sendMsg && selectedCustomer.phone) {
          const newBal = Number(selectedCustomer.current_balance || 0) + (summary.netPayable - totalPaid);
          selectedCustomer.current_balance = newBal;
          const msg = buildBalanceAlertMessage({
            shopName: appSettings.shop_name,
            customerName: selectedCustomer.shop_name,
            refNo: res.memo_no || 'MEMO',
            amount: summary.netPayable,
            updatedBalance: newBal
          });
          window.open(buildWhatsAppDispatchUrl(selectedCustomer.phone, msg), '_blank');
        }

        cart.clear();
        upiSplits = [{ account_label: 'Default UPI', amount: 0, utr_ref: '' }];
        if (typeof refreshCatalog === 'function') await refreshCatalog();
        draw();
      } catch (err) { alert(err.message); }
    };

    container.querySelector('#btn-save-print').addEventListener('click', doSaveAndPrint);

    container.querySelector('#btn-save-est').addEventListener('click', async () => {
      try {
        const res = await createEstimate({ customer: selectedCustomer, cartSummary: cart.getSummary() });
        alert(`Estimate saved: ${res.estimate?.estimate_no || res.estimate_no} (Zero stock/ledger impact)`);
        cart.clear();
        draw();
      } catch (err) { alert(err.message); }
    });

    container.querySelector('#btn-load-estimates').addEventListener('click', async () => {
      const ests = await listOpenEstimates();
      if (!ests.length) return alert('No open estimates found.');
      const pick = prompt(`Open Estimates:\n${ests.map((e, i) => `${i + 1}.${e.estimate_no} — ${e.customer_name} (₹${e.net_amount})`).join('\n')}\n\nEnter number to load into cart:`);
      const idx = Number(pick) - 1;
      if (ests[idx]) {
        cart.clear();
        for (const it of ests[idx].estimate_items || []) {
          cart.items.push({ product_id: it.product_id, name: it.product_name, qty: it.qty, actual_price: Number(it.unit_price), line_discount: Number(it.line_discount || 0), line_discount_type: 'FLAT' });
        }
        draw();
      }
    });

    container.querySelector('#btn-hold-bill').addEventListener('click', () => {
      if (!cart.items.length) return;
      const list = getHeldBills();
      list.push({ id: Date.now(), customer: selectedCustomer, items: cart.items, disc: cart.invoiceDiscount });
      saveHeldBills(list);
      cart.clear();
      draw();
    });

    container.querySelector('#btn-pick-held').addEventListener('click', async () => {
      const list = getHeldBills();
      if (!list.length) return alert('No held bills.');
      const restored = list.pop();
      saveHeldBills(list);
      selectedCustomer = restored.customer || selectedCustomer;
      await refreshCustomerOverrides();
      cart.items = restored.items || [];
      cart.invoiceDiscount = restored.disc || 0;
      draw();
    });

    // 7. Counter Keyboard Shortcuts (F2-F7)
    window._vtelPosKeyHandler && window.removeEventListener('keydown', window._vtelPosKeyHandler);
    window._vtelPosKeyHandler = (e) => {
      if (!document.body.contains(container)) return;
      const idx = cart.selectedIndex >= 0 ? cart.selectedIndex : cart.items.length - 1;
      if (e.key === 'F2' && idx >= 0) { e.preventDefault(); container.querySelector(`.cart-qty[data-idx="${idx}"]`)?.focus(); }
      if (e.key === 'F3' && idx >= 0) { e.preventDefault(); container.querySelector(`.cart-rate[data-idx="${idx}"]`)?.focus(); }
      if (e.key === 'F4' && idx >= 0) { e.preventDefault(); cart.removeItem(idx); draw(); }
      if (e.key === 'F5') { e.preventDefault(); doSaveAndPrint(); }
      if (e.key === 'F6') { e.preventDefault(); container.querySelector('#btn-hold-bill')?.click(); }
      if (e.key === 'F7') { e.preventDefault(); container.querySelector('#btn-pick-held')?.click(); }
    };
    window.addEventListener('keydown', window._vtelPosKeyHandler);
  }

  draw();
}