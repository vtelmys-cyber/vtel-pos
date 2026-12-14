import { supabase, isConfigured } from '../config/supabase.js';
import {
  getPriceListNames,
  savePriceListNames,
  loadCustomerCategoryMatrix,
  upsertCustomerCategoryPrice,
  deleteCustomerCategoryPrice,
  DEFAULT_PRINT_FORMATS,
  getPrintFormatConfig,
  savePrintFormatConfig,
  renderCustomPrintHtml
} from '../modules/pricing-prints.js';
import {
  DEFAULT_GODOWNS,
  loadGodownStock,
  loadRecentGodownTransfers,
  submitGodownTransfer,
  DEFAULT_CATEGORY_REORDER_DAYS,
  saveCategoryReorderDays,
  fetchLiveAutoReorderReport,
  getMessagingConfig,
  saveMessagingConfig,
  renderMessageTemplate,
  filterCustomersDueForReminder,
  dispatchCustomerMessage
} from '../modules/godown-reorder.js';
import {
  fetchLiveCorporateDataset,
  buildExecutiveWorkbookSheets,
  exportExecutiveBusinessHealthPack,
  runPeriodCarryForwardRollover
} from '../modules/corporate-reports.js';
import { triggerPrintHtml } from '../prints/thermal-80mm.js';

const ITEM_CATEGORIES = [
  'COMBO',
  'BATTERY',
  'FRAME',
  'BACK CAP',
  'C/C ST',
  'ON/OFF ST',
  'VOL ST',
  'CAMERA GLASS',
  'OUTER BUTTON',
  'LCD FLEX',
  'OUT SIM'
];

// --- 1. INTER-GODOWN TRANSFERS & AUTO-REORDER WORKSPACE ---
export async function renderGodownReorderWorkspace(container, { session, appSettings, catalog, refreshCatalog, onSettingsUpdated }) {
  let subTab = 'transfers'; // 'transfers' | 'reorder'
  let godownRows = [];
  let recentTransfers = [];
  let reorderSuggestions = [];

  async function loadData() {
    if (supabase && isConfigured()) {
      const [gStock, xfers] = await Promise.all([
        loadGodownStock(),
        loadRecentGodownTransfers(25)
      ]);
      godownRows = gStock;
      recentTransfers = xfers;
    }
  }

  await loadData();

  function draw() {
    const godowns = appSettings?.godowns || DEFAULT_GODOWNS;
    const isAdmin = session.role === 'ADMIN';

    container.innerHTML = `
      <div class="space-y-4 text-xs">
        <div class="flex flex-wrap gap-2 border-b border-slate-800 pb-3">
          <button data-st="transfers" class="gr-tab px-3 py-1.5 rounded-lg font-semibold ${subTab === 'transfers' ? 'bg-emerald-500 text-slate-950' : 'bg-slate-900 border border-slate-800 text-slate-300'}">
            Inter-Godown Stock Transfers
          </button>
          ${isAdmin ? `
            <button data-st="reorder" class="gr-tab px-3 py-1.5 rounded-lg font-semibold ${subTab === 'reorder' ? 'bg-emerald-500 text-slate-950' : 'bg-slate-900 border border-slate-800 text-slate-300'}">
              Smart Auto-Reorder Engine (Min-Max & Lead Days)
            </button>` : ''}
        </div>
        <div id="gr-body"></div>
      </div>`;

    container.querySelectorAll('.gr-tab').forEach((b) =>
      b.addEventListener('click', async () => {
        subTab = b.dataset.st;
        if (subTab === 'reorder' && isAdmin) {
          reorderSuggestions = await fetchLiveAutoReorderReport(appSettings);
        }
        draw();
      })
    );

    const body = container.querySelector('#gr-body');
    if (subTab === 'transfers') drawTransfers(body, godowns);
    else drawReorder(body);
  }

  function drawTransfers(body, godowns) {
    body.innerHTML = `
      <div class="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <div class="bg-slate-900 border border-slate-800 rounded-xl p-4 space-y-3">
          <h3 class="font-bold text-sm text-emerald-400">New Godown / Bench Transfer</h3>
          <p class="text-[11px] text-slate-400">
            Move stock between Main Counter, Godown 1, Service Bench, or Defective RTV quarantine.
          </p>
          <div>
            <label class="text-slate-400">Product SKU *</label>
            <select id="gt-prod" class="w-full mt-1 bg-slate-800 border border-slate-700 rounded px-2.5 py-2">
              ${(catalog || []).slice(0, 150).map((p) => `<option value="${p.id}">${p.model_name} (${p.sku_barcode}) — Shelf: ${p.actual_stock_qty ?? p.stock_qty ?? 0}</option>`).join('')}
            </select>
          </div>
          <div class="grid grid-cols-2 gap-2">
            <div>
              <label class="text-slate-400">From Location</label>
              <select id="gt-from" class="w-full mt-1 bg-slate-800 border border-slate-700 rounded px-2 py-2">
                ${godowns.map((g) => `<option value="${g}">${g}</option>`).join('')}
              </select>
            </div>
            <div>
              <label class="text-slate-400">To Location</label>
              <select id="gt-to" class="w-full mt-1 bg-slate-800 border border-slate-700 rounded px-2 py-2">
                ${godowns.map((g, idx) => `<option value="${g}" ${idx === 1 ? 'selected' : ''}>${g}</option>`).join('')}
              </select>
            </div>
          </div>
          <div class="grid grid-cols-3 gap-2">
            <input id="gt-qty" type="number" min="1" value="1" placeholder="Qty *" class="bg-slate-800 border border-slate-700 rounded px-2.5 py-2" />
            <input id="gt-notes" placeholder="Reason / Fault / Technician Note" class="col-span-2 bg-slate-800 border border-slate-700 rounded px-2.5 py-2" />
          </div>
          <button id="btn-submit-gt" class="w-full bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold py-2 rounded-lg">
            Post Inter-Godown Transfer
          </button>
        </div>

        <div class="lg:col-span-2 space-y-4">
          <div class="bg-slate-900 border border-slate-800 rounded-xl p-4 space-y-2">
            <h3 class="font-bold text-sm text-white">Location-Wise Stock Breakdown</h3>
            <div class="overflow-x-auto max-h-52 overflow-y-auto">
              <table class="w-full text-left border-collapse">
                <thead><tr class="border-b border-slate-800 text-slate-400">
                  <th class="py-1.5">Model</th><th>SKU</th><th>Godown / Bin</th><th class="text-right">Bin Qty</th>
                </tr></thead>
                <tbody>
                  ${godownRows.length === 0
                    ? `<tr><td colspan="4" class="py-4 text-center text-slate-500">No multi-godown movements logged yet. Post a transfer to initialize location bins.</td></tr>`
                    : godownRows.map((r) => `
                      <tr class="border-b border-slate-800/60">
                        <td class="py-1.5 font-medium">${r.products?.model_name || r.product_id}</td>
                        <td class="font-mono text-[11px]">${r.products?.sku_barcode || ''}</td>
                        <td><span class="px-2 py-0.5 rounded bg-slate-800 border border-slate-700">${r.godown_code}</span></td>
                        <td class="text-right font-bold ${r.godown_code === 'DEFECTIVE_RTV' ? 'text-amber-400' : 'text-emerald-400'}">${r.qty}</td>
                      </tr>`).join('')}
                </tbody>
              </table>
            </div>
          </div>

          <div class="bg-slate-900 border border-slate-800 rounded-xl p-4 space-y-2">
            <h3 class="font-bold text-sm text-sky-400">Recent Transfer Vouchers</h3>
            <div class="overflow-x-auto max-h-48 overflow-y-auto">
              <table class="w-full text-left border-collapse">
                <thead><tr class="border-b border-slate-800 text-slate-400">
                  <th class="py-1.5">Transfer No</th><th>Model</th><th>Route</th><th class="text-right">Qty</th><th>Notes</th>
                </tr></thead>
                <tbody>
                  ${recentTransfers.length === 0
                    ? `<tr><td colspan="5" class="py-4 text-center text-slate-500">No transfer vouchers yet.</td></tr>`
                    : recentTransfers.map((t) => `
                      <tr class="border-b border-slate-800/60">
                        <td class="py-1.5 font-semibold">${t.transfer_no}</td>
                        <td>${t.products?.model_name || t.product_id}</td>
                        <td>${t.from_godown} → <strong>${t.to_godown}</strong></td>
                        <td class="text-right font-bold">${t.qty}</td>
                        <td class="text-slate-400">${t.notes || ''}</td>
                      </tr>`).join('')}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </div>`;

    body.querySelector('#btn-submit-gt').addEventListener('click', async () => {
      try {
        const res = await submitGodownTransfer({
          productId: body.querySelector('#gt-prod').value,
          fromGodown: body.querySelector('#gt-from').value,
          toGodown: body.querySelector('#gt-to').value,
          qty: body.querySelector('#gt-qty').value,
          notes: body.querySelector('#gt-notes').value
        });
        alert(`Transfer posted: ${res.transfer_no}`);
        await loadData();
        if (typeof refreshCatalog === 'function') await refreshCatalog();
        draw();
      } catch (err) {
        alert(err.message);
      }
    });
  }

  function drawReorder(body) {
    const leadDays = { ...DEFAULT_CATEGORY_REORDER_DAYS, ...(appSettings?.category_reorder_days || {}) };
    const totalEstPo = reorderSuggestions.reduce((s, r) => s + Number(r.estimated_po_value || 0), 0);

    body.innerHTML = `
      <div class="space-y-4">
        <div class="bg-slate-900 border border-slate-800 rounded-xl p-4 space-y-3">
          <div class="flex flex-wrap justify-between items-center gap-2">
            <div>
              <h3 class="font-bold text-sm text-emerald-400">Category Lead-Time Days & Reorder Cycle</h3>
              <p class="text-[11px] text-slate-400">Combines 30-day sales velocity + category supplier lead days + Min/Max levels.</p>
            </div>
            <button id="btn-save-lead-days" class="bg-sky-500 text-slate-950 font-bold px-3 py-1.5 rounded-lg">Save Lead Days</button>
          </div>
          <div class="grid grid-cols-2 md:grid-cols-4 gap-2">
            ${['COMBO', 'BATTERY', 'CHARGING_STRIP', 'DEFAULT'].map((k) => `
              <div class="bg-slate-800/80 border border-slate-700 rounded-lg p-2">
                <label class="text-[11px] text-slate-400">${k} Lead Days</label>
                <input data-cat="${k}" type="number" min="1" value="${leadDays[k] ?? 7}" class="lead-day-inp w-full mt-1 bg-slate-900 border border-slate-700 rounded px-2 py-1 font-bold" />
              </div>`).join('')}
          </div>
        </div>

        <div class="bg-slate-900 border border-slate-800 rounded-xl p-4 space-y-3">
          <div class="flex flex-wrap justify-between items-center gap-2">
            <h3 class="font-bold text-sm text-amber-400">
              Suggested Purchase Reorders (${reorderSuggestions.length} SKUs | Est. PO Value: ₹${totalEstPo.toFixed(2)})
            </h3>
            <button id="btn-export-po-xlsx" class="bg-emerald-500 text-slate-950 font-bold px-3 py-1.5 rounded-lg">
              Download Reorder Sheet (.xlsx)
            </button>
          </div>
          <div class="overflow-x-auto max-h-[380px] overflow-y-auto">
            <table class="w-full text-left border-collapse">
              <thead><tr class="border-b border-slate-800 text-slate-400">
                <th class="py-1.5">Urgency</th><th>SKU</th><th>Model</th><th>Cat</th><th class="text-right">Stock</th><th class="text-right">30d Sold</th><th class="text-right">Lead (d)</th><th class="text-right">Order Qty</th><th class="text-right">Est. Cost</th>
              </tr></thead>
              <tbody>
                ${reorderSuggestions.length === 0
                  ? `<tr><td colspan="9" class="py-6 text-center text-slate-500">All SKUs are healthy above reorder points!</td></tr>`
                  : reorderSuggestions.map((r) => `
                    <tr class="border-b border-slate-800/60">
                      <td class="py-1.5 font-bold ${r.urgency === 'CRITICAL_NEGATIVE' ? 'text-rose-400' : r.urgency === 'OUT_OF_STOCK' ? 'text-amber-400' : 'text-sky-400'}">${r.urgency}</td>
                      <td class="font-mono text-[11px]">${r.sku_barcode}</td>
                      <td class="font-medium">${r.model_name}</td>
                      <td>${r.category}</td>
                      <td class="text-right font-bold">${r.current_stock}</td>
                      <td class="text-right">${r.sold_30d}</td>
                      <td class="text-right">${r.lead_time_days}d</td>
                      <td class="text-right font-bold text-emerald-400">${r.suggested_order_qty}</td>
                      <td class="text-right">₹${r.estimated_po_value.toFixed(2)}</td>
                    </tr>`).join('')}
              </tbody>
            </table>
          </div>
        </div>
      </div>`;

    body.querySelector('#btn-save-lead-days').addEventListener('click', async () => {
      try {
        const nextMap = {};
        body.querySelectorAll('.lead-day-inp').forEach((inp) => {
          nextMap[inp.dataset.cat] = Number(inp.value || 7);
        });
        const saved = await saveCategoryReorderDays(nextMap, appSettings);
        appSettings = { ...appSettings, category_reorder_days: saved };
        if (typeof onSettingsUpdated === 'function') onSettingsUpdated(appSettings);
        reorderSuggestions = await fetchLiveAutoReorderReport(appSettings);
        alert('Category lead-time days updated!');
        draw();
      } catch (err) {
        alert(err.message);
      }
    });

    body.querySelector('#btn-export-po-xlsx').addEventListener('click', () => {
      if (!window.XLSX) return alert('SheetJS (XLSX) not loaded.');
      const wb = window.XLSX.utils.book_new();
      const ws = window.XLSX.utils.json_to_sheet(
        reorderSuggestions.length ? reorderSuggestions : [{ Info: 'No items below reorder point' }]
      );
      window.XLSX.utils.book_append_sheet(wb, ws, 'Auto_Reorder_PO');
      window.XLSX.writeFile(wb, `VTEL_REORDER_SUGGESTIONS_${new Date().toISOString().slice(0, 10)}.xlsx`);
    });
  }

  draw();
}

// --- 2. CORPORATE BUSINESS HEALTH REPORTS & 1-CLICK EXECUTIVE PACK (READ-ONLY) ---
export async function renderCorporateReportsWorkspace(container, { appSettings }) {
  const today = new Date().toISOString().slice(0, 10);
  const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  let fromDate = thirtyDaysAgo;
  let toDate = today;

  async function draw() {
    container.innerHTML = `<div class="text-xs text-slate-400 p-6">Loading Corporate Business Health Analytics...</div>`;
    const dataset = await fetchLiveCorporateDataset({ fromDate, toDate });
    const built = buildExecutiveWorkbookSheets(dataset, appSettings);
    const { prof, wc, inv, risk } = built.reports;

    container.innerHTML = `
      <div class="space-y-4 text-xs">
        <!-- Header & 1-Click Executive Health Pack Download -->
        <div class="bg-slate-900 border border-slate-800 rounded-xl p-4 flex flex-wrap justify-between items-center gap-3">
          <div>
            <h2 class="font-bold text-base text-emerald-400">Corporate Business Health Reports & Executive Dossier</h2>
            <p class="text-[11px] text-slate-400">4-Suite BI X-Ray: Profitability, Working Capital/Aging, Inventory ABC/GMROI & Risk Audits.</p>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <input id="rep-from" type="date" value="${fromDate}" class="bg-slate-800 border border-slate-700 rounded px-2 py-1.5" />
            <span>to</span>
            <input id="rep-to" type="date" value="${toDate}" class="bg-slate-800 border border-slate-700 rounded px-2 py-1.5" />
            <button id="btn-refresh-rep" class="bg-slate-800 hover:bg-slate-700 border border-slate-700 px-3 py-1.5 rounded-lg font-semibold">Refresh</button>
            <button id="btn-dl-exec-pack" class="bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold px-4 py-1.5 rounded-lg">
              Download Executive Health Pack (.xlsx)
            </button>
          </div>
        </div>

        <!-- SUITE 1: PROFITABILITY & MARGIN -->
        <div class="bg-slate-900 border border-slate-800 rounded-xl p-4 space-y-3">
          <h3 class="font-bold text-sm text-sky-400">1. Profitability & Margin Analysis</h3>
          <div class="grid grid-cols-2 md:grid-cols-5 gap-2">
            <div class="bg-slate-800/80 p-2.5 rounded-lg"><div class="text-slate-400">Net Sales</div><div class="text-sm font-bold text-white">₹${prof.netSales.toFixed(2)}</div></div>
            <div class="bg-slate-800/80 p-2.5 rounded-lg"><div class="text-slate-400">Cash/UPI Sales</div><div class="text-sm font-bold text-emerald-400">₹${prof.cashBankSales.toFixed(2)}</div></div>
            <div class="bg-slate-800/80 p-2.5 rounded-lg"><div class="text-slate-400">Credit (Khata) Sales</div><div class="text-sm font-bold text-amber-400">₹${prof.creditSales.toFixed(2)}</div></div>
            <div class="bg-slate-800/80 p-2.5 rounded-lg"><div class="text-slate-400">Gross Profit (${prof.grossMarginPct}%)</div><div class="text-sm font-bold text-emerald-300">₹${prof.grossProfit.toFixed(2)}</div></div>
            <div class="bg-slate-800/80 p-2.5 rounded-lg"><div class="text-slate-400">Net Profit (${prof.netMarginPct}%)</div><div class="text-sm font-bold text-white">₹${prof.netProfit.toFixed(2)}</div></div>
          </div>
        </div>

        <!-- SUITE 2: WORKING CAPITAL, AGING & CASH FLOW -->
        <div class="bg-slate-900 border border-slate-800 rounded-xl p-4 space-y-3">
          <h3 class="font-bold text-sm text-amber-400">2. Working Capital, Khata Aging & Cash Flow</h3>
          <div class="grid grid-cols-2 md:grid-cols-6 gap-2">
            <div class="bg-slate-800/80 p-2.5 rounded-lg"><div class="text-slate-400">Khata Receivables</div><div class="text-sm font-bold text-amber-300">₹${wc.totalReceivables.toFixed(2)}</div></div>
            <div class="bg-slate-800/80 p-2.5 rounded-lg"><div class="text-slate-400">Vendor Payables</div><div class="text-sm font-bold text-rose-300">₹${wc.totalPayables.toFixed(2)}</div></div>
            <div class="bg-slate-800/80 p-2.5 rounded-lg"><div class="text-slate-400">DSO Speed</div><div class="text-sm font-bold text-white">${wc.dsoDays} days</div></div>
            <div class="bg-slate-800/80 p-2.5 rounded-lg"><div class="text-slate-400">Aging 0–15d</div><div class="text-sm font-bold text-emerald-400">₹${wc.agingBuckets['0-15d'].toFixed(0)}</div></div>
            <div class="bg-slate-800/80 p-2.5 rounded-lg"><div class="text-slate-400">Aging 16–60d</div><div class="text-sm font-bold text-amber-400">₹${(wc.agingBuckets['16-30d'] + wc.agingBuckets['31-60d']).toFixed(0)}</div></div>
            <div class="bg-slate-800/80 p-2.5 rounded-lg"><div class="text-slate-400">Overdue 60+d</div><div class="text-sm font-bold text-rose-400">₹${wc.agingBuckets['60+d'].toFixed(0)}</div></div>
          </div>
        </div>

        <!-- SUITE 3 & 4: INVENTORY EFFICIENCY & OPERATIONAL RISK AUDITS -->
        <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <div class="bg-slate-900 border border-slate-800 rounded-xl p-4 space-y-2.5">
            <h3 class="font-bold text-sm text-emerald-400">3. Inventory Efficiency (ABC, GMROI, Dead Stock & RTV)</h3>
            <div class="grid grid-cols-2 gap-2">
              <div class="bg-slate-800/80 p-2 rounded">Actual Stock Value: <strong>₹${inv.totalActualStockValue.toFixed(2)}</strong></div>
              <div class="bg-slate-800/80 p-2 rounded">Annualized GMROI: <strong>${inv.gmroi}x</strong></div>
              <div class="bg-slate-800/80 p-2 rounded">ABC Split: <strong>A:${inv.abcSummary.A} | B:${inv.abcSummary.B} | C:${inv.abcSummary.C}</strong></div>
              <div class="bg-slate-800/80 p-2 rounded">Dead Stock (60+d): <strong class="text-amber-300">${inv.deadStock60Count} SKUs (₹${inv.deadStockCapital.toFixed(0)})</strong></div>
              <div class="bg-slate-800/80 p-2 rounded col-span-2">Defective RTV Bin: <strong class="text-rose-300">${inv.totalDefectiveUnits} pcs (₹${inv.totalDefectiveValue.toFixed(2)})</strong></div>
            </div>
          </div>

          <div class="bg-slate-900 border border-slate-800 rounded-xl p-4 space-y-2.5">
            <h3 class="font-bold text-sm text-rose-400">4. Operational, Security & Custody Risk Audits</h3>
            <div class="grid grid-cols-2 gap-2">
              <div class="bg-slate-800/80 p-2 rounded">Negative Stock SKUs: <strong class="${risk.negativeStockCount > 0 ? 'text-rose-400' : 'text-emerald-400'}">${risk.negativeStockCount}</strong></div>
              <div class="bg-slate-800/80 p-2 rounded">Revised/Edited Invoices: <strong>${risk.editedInvoicesCount}</strong></div>
              <div class="bg-slate-800/80 p-2 rounded">Unknown Device / Off-Hrs: <strong>${risk.securitySummary.unknownDeviceEvents} / ${risk.securitySummary.offHoursEvents}</strong></div>
              <div class="bg-slate-800/80 p-2 rounded">Open Repair Jobs: <strong>${risk.openServiceJobs}</strong></div>
              <div class="bg-slate-800/80 p-2 rounded col-span-2">Active Pawn Exposure: <strong class="text-amber-300">${risk.activePawnCount} tickets (₹${risk.activePawnPrincipal.toFixed(2)})</strong></div>
            </div>
          </div>
        </div>
      </div>`;

    container.querySelector('#btn-refresh-rep').addEventListener('click', () => {
      fromDate = container.querySelector('#rep-from').value;
      toDate = container.querySelector('#rep-to').value;
      draw();
    });

    container.querySelector('#btn-dl-exec-pack').addEventListener('click', async () => {
      try {
        const res = await exportExecutiveBusinessHealthPack({
          fromDate: container.querySelector('#rep-from').value,
          toDate: container.querySelector('#rep-to').value,
          appSettings
        });
        alert(`Downloaded 5-Sheet Executive Business Health Pack: ${res.filename}`);
      } catch (err) {
        alert(err.message);
      }
    });
  }

  await draw();
}

// --- 3. ADMIN SETTINGS BATCH B PANEL (PRICE MATRIX, PRINT DESIGNER, MESSAGING & ROLLOVER) ---
export async function renderAdminBatchBSettingsPanel(container, { appSettings, onSettingsUpdated }) {
  let customers = [];
  let selectedCustId = null;
  let custMatrix = [];
  let selectedPrintDoc = 'COUNTER_MEMO';

  if (supabase && isConfigured()) {
    const { data } = await supabase.from('customers').select('id, shop_name, phone, customer_type, current_balance, last_reminded_at').order('shop_name');
    customers = data || [];
    if (customers.length) {
      selectedCustId = customers[0].id;
      custMatrix = await loadCustomerCategoryMatrix(selectedCustId);
    }
  }

  function draw() {
    const tierNames = getPriceListNames(appSettings);
    const printCfg = getPrintFormatConfig(appSettings, selectedPrintDoc);
    const msgCfg = getMessagingConfig(appSettings);
    const dueReminders = filterCustomersDueForReminder(customers, msgCfg.reminder_interval_days);

    container.innerHTML = `
      <div class="space-y-6 border-t border-slate-800 pt-5 text-xs">
        <!-- A. EDITABLE PRICE LIST NAMES & CUSTOMER CATEGORY MATRIX -->
        <div class="space-y-3">
          <h3 class="font-bold text-sm text-emerald-400">Price List Names & Customer Category-Specific Price Matrix</h3>
          <div class="grid grid-cols-2 md:grid-cols-4 gap-2">
            ${['TRADE_A', 'TRADE_B', 'TRADE_C', 'RETAIL'].map((k) => `
              <div>
                <label class="text-[11px] text-slate-400">${k} Label</label>
                <input data-tier="${k}" value="${tierNames[k]}" class="tier-name-inp w-full mt-1 bg-slate-800 border border-slate-700 rounded px-2 py-1.5" />
              </div>`).join('')}
          </div>
          <button id="btn-save-tier-names" class="bg-sky-600 hover:bg-sky-500 text-white font-bold px-3 py-1.5 rounded-lg">Save Price List Names</button>

          <div class="bg-slate-800/60 border border-slate-700 rounded-xl p-3 space-y-2.5">
            <div class="font-semibold text-slate-200">Per-Customer Category Overrides (e.g., Super Wholesale on COMBO, Regular on BATTERY)</div>
            <div class="grid grid-cols-1 md:grid-cols-4 gap-2">
              <select id="pm-cust" class="bg-slate-900 border border-slate-700 rounded px-2 py-1.5">
                ${customers.map((c) => `<option value="${c.id}" ${String(c.id) === String(selectedCustId) ? 'selected' : ''}>${c.shop_name} (Default: ${c.customer_type})</option>`).join('')}
              </select>
              <select id="pm-cat" class="bg-slate-900 border border-slate-700 rounded px-2 py-1.5">
                ${ITEM_CATEGORIES.map((cat) => `<option value="${cat}">${cat}</option>`).join('')}
              </select>
              <select id="pm-tier" class="bg-slate-900 border border-slate-700 rounded px-2 py-1.5">
                ${['TRADE_A', 'TRADE_B', 'TRADE_C', 'RETAIL'].map((t) => `<option value="${t}">${tierNames[t]} (${t})</option>`).join('')}
              </select>
              <button id="btn-add-pm" class="bg-emerald-500 text-slate-950 font-bold rounded px-3 py-1.5">Assign Category Price</button>
            </div>
            <div class="space-y-1">
              ${custMatrix.length === 0
                ? `<div class="text-slate-400 text-[11px]">No category overrides for selected customer (using default customer tier).</div>`
                : custMatrix.map((ov) => `
                  <div class="flex justify-between items-center bg-slate-900 px-2.5 py-1.5 rounded border border-slate-800">
                    <span>Category <strong>${ov.item_category}</strong> → <strong class="text-emerald-400">${tierNames[ov.price_tier] || ov.price_tier}</strong></span>
                    <button data-ovid="${ov.id}" class="del-pm text-rose-400 hover:underline">Remove</button>
                  </div>`).join('')}
            </div>
          </div>
        </div>

        <!-- B. MODIFIABLE & EDITABLE PRINT FORMATS -->
        <div class="border-t border-slate-800 pt-5 space-y-3">
          <div class="flex flex-wrap justify-between items-center gap-2">
            <h3 class="font-bold text-sm text-sky-400">Print Format Customizer (Memo, GST Invoice, Estimate & Pawn)</h3>
            <select id="pf-doc-type" class="bg-slate-800 border border-slate-700 rounded px-2.5 py-1.5 font-semibold">
              ${Object.keys(DEFAULT_PRINT_FORMATS).map((dt) => `<option value="${dt}" ${dt === selectedPrintDoc ? 'selected' : ''}>${dt}</option>`).join('')}
            </select>
          </div>
          <div class="grid grid-cols-1 md:grid-cols-3 gap-2">
            <div>
              <label class="text-slate-400">Document Header Title</label>
              <input id="pf-title" value="${printCfg.headerTitle || ''}" class="w-full mt-1 bg-slate-800 border border-slate-700 rounded px-2 py-1.5" />
            </div>
            <div>
              <label class="text-slate-400">Paper Width (mm)</label>
              <select id="pf-width" class="w-full mt-1 bg-slate-800 border border-slate-700 rounded px-2 py-1.5">
                ${[58, 80, 140, 210].map((w) => `<option value="${w}" ${Number(printCfg.paperWidthMm) === w ? 'selected' : ''}>${w} mm</option>`).join('')}
              </select>
            </div>
            <div class="flex items-end gap-3 pb-1">
              <label class="flex items-center gap-1.5"><input id="pf-phone" type="checkbox" ${printCfg.showShopPhone ? 'checked' : ''} /> Shop Phone</label>
              <label class="flex items-center gap-1.5"><input id="pf-addr" type="checkbox" ${printCfg.showShopAddress ? 'checked' : ''} /> Address</label>
            </div>
          </div>
          <div>
            <label class="text-slate-400">Custom Footer / Terms Note</label>
            <input id="pf-footer" value="${printCfg.footerNote || ''}" class="w-full mt-1 bg-slate-800 border border-slate-700 rounded px-2 py-1.5" />
          </div>
          <div class="flex gap-2">
            <button id="btn-save-pf" class="bg-sky-500 text-slate-950 font-bold px-3.5 py-1.5 rounded-lg">Save Print Format</button>
            <button id="btn-preview-pf" class="bg-slate-800 hover:bg-slate-700 border border-slate-700 px-3.5 py-1.5 rounded-lg">Test Print Preview</button>
          </div>
        </div>

        <!-- C. SMS / WHATSAPP & REMINDER SCHEDULER CONFIG -->
        <div class="border-t border-slate-800 pt-5 space-y-3">
          <h3 class="font-bold text-sm text-emerald-400">SMS / WhatsApp & Khata Reminder Scheduler</h3>
          <div class="grid grid-cols-1 md:grid-cols-3 gap-2">
            <div>
              <label class="text-slate-400">Dispatch Mode</label>
              <select id="msg-mode" class="w-full mt-1 bg-slate-800 border border-slate-700 rounded px-2 py-1.5">
                <option value="FREE_WA_ME" ${msgCfg.wa_mode === 'FREE_WA_ME' ? 'selected' : ''}>Free WhatsApp Link (wa.me)</option>
                <option value="WEBHOOK_API" ${msgCfg.wa_mode === 'WEBHOOK_API' ? 'selected' : ''}>Cloud WhatsApp / SMS Webhook API</option>
              </select>
            </div>
            <div>
              <label class="text-slate-400">Reminder Interval (Days)</label>
              <input id="msg-days" type="number" min="1" value="${msgCfg.reminder_interval_days || 7}" class="w-full mt-1 bg-slate-800 border border-slate-700 rounded px-2 py-1.5" />
            </div>
            <div>
              <label class="text-slate-400">SMS/WA Webhook URL (Optional)</label>
              <input id="msg-url" value="${msgCfg.sms_webhook_url || ''}" placeholder="https://api.provider.com/send" class="w-full mt-1 bg-slate-800 border border-slate-700 rounded px-2 py-1.5" />
            </div>
          </div>
          <div>
            <label class="text-slate-400">Reminder Template (Placeholders: {{shop_name}}, {{my_shop}}, {{balance}})</label>
            <input id="msg-tpl" value="${msgCfg.wa_reminder_template || ''}" class="w-full mt-1 bg-slate-800 border border-slate-700 rounded px-2 py-1.5" />
          </div>
          <div class="flex flex-wrap justify-between items-center gap-2">
            <button id="btn-save-msg" class="bg-emerald-500 text-slate-950 font-bold px-3.5 py-1.5 rounded-lg">Save Messaging Config</button>
            <span class="text-slate-400">Overdue Khata Accounts Due for Nudge: <strong class="text-amber-300">${dueReminders.length}</strong></span>
          </div>
          ${dueReminders.length > 0 ? `
            <div class="max-h-36 overflow-y-auto space-y-1 bg-slate-800/50 p-2 rounded-lg border border-slate-700">
              ${dueReminders.slice(0, 10).map((c) => `
                <div class="flex justify-between items-center px-2 py-1 bg-slate-900 rounded">
                  <span><strong>${c.shop_name}</strong> (${c.phone}) — Due: ₹${Number(c.current_balance).toFixed(2)}</span>
                  <button data-cid="${c.id}" class="btn-nudge-cust bg-emerald-950 border border-emerald-700 text-emerald-300 px-2 py-0.5 rounded">Send Reminder</button>
                </div>`).join('')}
            </div>` : ''}
        </div>

        <!-- D. PERIOD-END CARRY-FORWARD ROLLOVER (ADMIN DANGER ZONE) -->
        <div class="border-t border-rose-900/70 pt-5 space-y-3 bg-rose-950/20 p-4 rounded-xl border border-rose-900/50">
          <h3 class="font-bold text-sm text-rose-400">Period-End Carry-Forward Rollover & Archive Migration</h3>
          <p class="text-[11px] text-slate-300">
            Preserves all <strong>Active Pawn Tickets</strong> and <strong>Open Repair Job Cards</strong> while carrying forward non-zero Customer Khata, Supplier Payables, and Closing Stock into Day-1 <code>OPENING_BAL</code> entries. Always download the <strong>Executive Health Pack (.xlsx)</strong> first.
          </p>
          <div class="grid grid-cols-1 md:grid-cols-3 gap-2">
            <input id="ro-label" value="FY-2026-27" placeholder="New Period Label" class="bg-slate-900 border border-slate-700 rounded px-2.5 py-1.5" />
            <select id="ro-mode" class="bg-slate-900 border border-slate-700 rounded px-2.5 py-1.5">
              <option value="EXPORT_SEED_ONLY">Export Day-1 Seed Bundle Only (Safe — No Purge)</option>
              <option value="IN_PLACE_PURGE">In-Place Period Purge + Re-Seed Opening Balances</option>
            </select>
            <input id="ro-confirm" placeholder='Type "CONFIRM ROLLOVER" to purge' class="bg-slate-900 border border-rose-800 rounded px-2.5 py-1.5" />
          </div>
          <button id="btn-run-rollover" class="bg-rose-600 hover:bg-rose-500 text-white font-bold px-4 py-2 rounded-lg">
            Execute Carry-Forward Rollover
          </button>
        </div>
      </div>`;

    // Bind Price List Names
    container.querySelector('#btn-save-tier-names').addEventListener('click', async () => {
      try {
        const nextNames = {};
        container.querySelectorAll('.tier-name-inp').forEach((inp) => {
          nextNames[inp.dataset.tier] = inp.value.trim() || inp.dataset.tier;
        });
        const saved = await savePriceListNames(nextNames, appSettings);
        appSettings = { ...appSettings, price_list_names: saved };
        if (typeof onSettingsUpdated === 'function') onSettingsUpdated(appSettings);
        alert('Price list names saved!');
        draw();
      } catch (err) {
        alert(err.message);
      }
    });

    // Bind Customer Category Matrix
    container.querySelector('#pm-cust')?.addEventListener('change', async (e) => {
      selectedCustId = e.target.value;
      custMatrix = await loadCustomerCategoryMatrix(selectedCustId);
      draw();
    });

    container.querySelector('#btn-add-pm').addEventListener('click', async () => {
      try {
        await upsertCustomerCategoryPrice({
          customerId: container.querySelector('#pm-cust').value,
          itemCategory: container.querySelector('#pm-cat').value,
          priceTier: container.querySelector('#pm-tier').value
        });
        custMatrix = await loadCustomerCategoryMatrix(selectedCustId);
        draw();
      } catch (err) {
        alert(err.message);
      }
    });

    container.querySelectorAll('.del-pm').forEach((b) =>
      b.addEventListener('click', async () => {
        try {
          await deleteCustomerCategoryPrice(b.dataset.ovid);
          custMatrix = await loadCustomerCategoryMatrix(selectedCustId);
          draw();
        } catch (err) {
          alert(err.message);
        }
      })
    );

    // Bind Print Format Customizer
    container.querySelector('#pf-doc-type').addEventListener('change', (e) => {
      selectedPrintDoc = e.target.value;
      draw();
    });

    container.querySelector('#btn-save-pf').addEventListener('click', async () => {
      try {
        const saved = await savePrintFormatConfig(
          selectedPrintDoc,
          {
            headerTitle: container.querySelector('#pf-title').value,
            paperWidthMm: Number(container.querySelector('#pf-width').value || 80),
            showShopPhone: container.querySelector('#pf-phone').checked,
            showShopAddress: container.querySelector('#pf-addr').checked,
            footerNote: container.querySelector('#pf-footer').value
          },
          appSettings
        );
        appSettings = {
          ...appSettings,
          print_formats: { ...(appSettings.print_formats || {}), [selectedPrintDoc]: saved }
        };
        if (typeof onSettingsUpdated === 'function') onSettingsUpdated(appSettings);
        alert(`Saved ${selectedPrintDoc} print format!`);
      } catch (err) {
        alert(err.message);
      }
    });

    container.querySelector('#btn-preview-pf').addEventListener('click', () => {
      const html = renderCustomPrintHtml({
        docType: selectedPrintDoc,
        appSettings,
        data: {
          memo_no: 'PREVIEW-0001',
          gst_invoice_no: 'GST/26-27/PREVIEW',
          ticket_no: 'PWN-PREVIEW',
          pledge_date: new Date().toISOString().slice(0, 10),
          pledger_name: 'Sample Customer',
          pledger_phone: '9886000000',
          item_description: 'Sample Article / Display Combo',
          gross_weight_grams: 5.0,
          principal_amount: 10000,
          monthly_interest_rate: 1.5,
          customer_name: 'Sample Customer',
          gross: 1200,
          discount: 100,
          net_payable: 1100,
          paid_amount: 1100,
          gst_grand_total: 1180,
          items: [
            { name: 'Sample Display Combo', item_description: 'Sample Display Combo', hsn_code: '8517', qty: 1, actual_price: 1200, subtotal: 1200, taxable_value: 1000, line_total: 1180 }
          ]
        }
      });
      triggerPrintHtml(html);
    });

    // Bind Messaging Config & Reminder Dispatch
    container.querySelector('#btn-save-msg').addEventListener('click', async () => {
      try {
        const saved = await saveMessagingConfig(
          {
            wa_mode: container.querySelector('#msg-mode').value,
            reminder_interval_days: Number(container.querySelector('#msg-days').value || 7),
            sms_webhook_url: container.querySelector('#msg-url').value.trim(),
            wa_reminder_template: container.querySelector('#msg-tpl').value
          },
          appSettings
        );
        appSettings = { ...appSettings, messaging_config: saved };
        if (typeof onSettingsUpdated === 'function') onSettingsUpdated(appSettings);
        alert('Messaging & reminder settings saved!');
        draw();
      } catch (err) {
        alert(err.message);
      }
    });

    container.querySelectorAll('.btn-nudge-cust').forEach((btn) =>
      btn.addEventListener('click', async () => {
        const cust = customers.find((c) => String(c.id) === btn.dataset.cid);
        if (!cust) return;
        try {
          const text = renderMessageTemplate(msgCfg.wa_reminder_template, {
            shop_name: cust.shop_name,
            my_shop: appSettings.shop_name || 'VTEL Spares',
            balance: Number(cust.current_balance || 0).toFixed(2)
          });
          const res = await dispatchCustomerMessage({ phone: cust.phone, message: text, messagingConfig: msgCfg });
          if (res.url) window.open(res.url, '_blank');
          else alert('Reminder dispatched via API webhook!');
        } catch (err) {
          alert(err.message);
        }
      })
    );

    // Bind Period-End Carry-Forward Rollover
    container.querySelector('#btn-run-rollover').addEventListener('click', async () => {
      try {
        const mode = container.querySelector('#ro-mode').value;
        const periodLabel = container.querySelector('#ro-label').value.trim() || 'FY-ROLLOVER';
        const confirmPhrase = container.querySelector('#ro-confirm').value;
        const res = await runPeriodCarryForwardRollover({ mode, periodLabel, confirmPhrase });

        // Download JSON Day-1 Seed Bundle automatically
        const blob = new Blob([JSON.stringify(res.seed_bundle || {}, null, 2)], { type: 'application/json' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = `VTEL_DAY1_SEED_${periodLabel}.json`;
        a.click();

        alert(
          `Rollover (${res.mode}) completed! Preserved ${res.preserved_active_pawns} active pawn tickets & ${res.preserved_open_service_jobs} open service jobs.`
        );
      } catch (err) {
        alert(err.message);
      }
    });
  }

  draw();
}