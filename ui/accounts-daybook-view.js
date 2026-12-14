import { supabase, isConfigured } from '../config/supabase.js';
import { loadDayBook, loadSecurityStrip, exportDayBookCsv } from '../modules/daybook.js';
import {
  loadLedgerStatement,
  exportLedgerCsv,
  buildLedgerPrintHtml,
  buildCustomerLedgerWhatsAppUrl,
  submitContraTransfer,
  submitJournalVoucher,
  submitCustomerReceipt
} from '../modules/ledger.js';
import {
  downloadTemplate,
  dryRunValidateImport,
  commitBulkImport,
  exportReorderEngineFiles
} from '../modules/import-export.js';
import { triggerPrintHtml } from '../prints/thermal-80mm.js';

function downloadCsvText(csvText, filename) {
  const blob = new Blob([csvText], { type: 'text/csv;charset=utf-8;' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
}

export async function renderAccountsDayBookWorkspace(container, { session, appSettings, initialTab = 'daybook' }) {
  let activeSubTab = initialTab; // 'daybook' | 'ledger' | 'contra-jv' | 'import-export'
  let customers = [];
  let suppliers = [];
  let dryRunPreview = null;

  if (supabase && isConfigured()) {
    const [{ data: custs }, { data: sups }] = await Promise.all([
      supabase.from('customers').select('id, shop_name, phone, current_balance').order('shop_name'),
      supabase.from('suppliers').select('id, name, current_payable').order('name')
    ]);
    customers = custs || [];
    suppliers = sups || [];
  }

  function draw() {
    container.innerHTML = `
      <div class="space-y-4">
        <div class="flex flex-wrap gap-2 border-b border-slate-800 pb-3">
          ${[
            ['daybook', 'Day Book & Security Strip'],
            ['ledger', 'Complete Ledger Explorer'],
            ['contra-jv', 'Receipts, Contra & Journal'],
            ['import-export', 'Excel Import / Reorder Export']
          ].map(([k, lbl]) => `
            <button data-sub="${k}" class="acc-sub px-3 py-1.5 rounded-lg text-xs font-semibold ${activeSubTab === k ? 'bg-emerald-500 text-slate-950' : 'bg-slate-900 border border-slate-800 text-slate-300'}">${lbl}</button>
          `).join('')}
        </div>
        <div id="acc-body"></div>
      </div>`;

    container.querySelectorAll('.acc-sub').forEach((b) =>
      b.addEventListener('click', () => { activeSubTab = b.dataset.sub; draw(); })
    );

    const body = container.querySelector('#acc-body');
    if (activeSubTab === 'daybook') drawDayBook(body);
    else if (activeSubTab === 'ledger') drawLedgerExplorer(body);
    else if (activeSubTab === 'contra-jv') drawContraAndJv(body);
    else drawImportExport(body);
  }

  // --- SUB-TAB 1: CHRONOLOGICAL DAY BOOK + ADMIN SECURITY STRIP ---
  async function drawDayBook(body) {
    const today = new Date().toISOString().slice(0, 10);
    body.innerHTML = `
      <div class="space-y-4 text-xs">
        <div id="sec-strip-box"></div>
        <div class="bg-slate-900 border border-slate-800 rounded-xl p-4 space-y-3">
          <div class="flex flex-wrap justify-between items-center gap-2">
            <h3 class="font-bold text-sm text-emerald-400">Chronological Day Book</h3>
            <div class="flex flex-wrap items-center gap-2">
              <input id="db-from" type="date" value="${today}" class="bg-slate-800 border border-slate-700 rounded px-2 py-1" />
              <span>to</span>
              <input id="db-to" type="date" value="${today}" class="bg-slate-800 border border-slate-700 rounded px-2 py-1" />
              <button id="btn-load-db" class="bg-emerald-500 text-slate-950 font-bold px-3 py-1 rounded">Load</button>
              <button id="btn-csv-db" class="bg-slate-800 border border-slate-700 px-3 py-1 rounded">Export CSV</button>
            </div>
          </div>
          <div id="db-totals" class="grid grid-cols-2 md:grid-cols-4 gap-2"></div>
          <div id="db-table" class="overflow-x-auto max-h-[380px] overflow-y-auto"></div>
        </div>
      </div>`;

    if (session.role === 'ADMIN') {
      const sec = await loadSecurityStrip(15);
      body.querySelector('#sec-strip-box').innerHTML = `
        <div class="rounded-xl p-3 border ${sec.hasAlerts ? 'bg-rose-950/50 border-rose-700 text-rose-200' : 'bg-slate-900 border-slate-800 text-slate-300'} flex flex-wrap justify-between items-center gap-2">
          <div>
            <strong>Admin Security Strip:</strong>
            Unknown Devices: <strong>${sec.unknownDeviceCount}</strong> |
            Off-Hours Logins: <strong>${sec.offHoursCount}</strong> |
            Lockouts: <strong>${sec.lockoutCount}</strong>
          </div>
          <span class="text-[11px] text-slate-400">Last ${sec.totalEvents} security events monitored</span>
        </div>`;
    }

    let lastDayBook = null;
    const refreshDb = async () => {
      const fromDate = body.querySelector('#db-from').value;
      const toDate = body.querySelector('#db-to').value;
      lastDayBook = await loadDayBook({ fromDate, toDate, role: session.role });
      const t = lastDayBook.totals;

      body.querySelector('#db-totals').innerHTML = `
        <div class="bg-slate-800/80 p-2.5 rounded-lg"><div class="text-slate-400">Cumulative Sales</div><div class="text-sm font-bold text-white">₹${t.cumulativeSales.toFixed(2)}</div></div>
        <div class="bg-slate-800/80 p-2.5 rounded-lg"><div class="text-slate-400">Cash/UPI Paid Sales</div><div class="text-sm font-bold text-emerald-400">₹${t.cashBankSales.toFixed(2)}</div></div>
        <div class="bg-slate-800/80 p-2.5 rounded-lg"><div class="text-slate-400">Credit (Khata) Sales</div><div class="text-sm font-bold text-amber-400">₹${t.creditSales.toFixed(2)}</div></div>
        <div class="bg-slate-800/80 p-2.5 rounded-lg"><div class="text-slate-400">Receipts / Purchases</div><div class="text-sm font-bold text-sky-400">₹${t.totalReceipts.toFixed(0)} / ₹${t.totalPurchases.toFixed(0)}</div></div>`;

      body.querySelector('#db-table').innerHTML = `
        <table class="w-full text-left border-collapse">
          <thead><tr class="border-b border-slate-800 text-slate-400">
            <th class="py-1.5">Type</th><th>Ref No</th><th>Party</th><th class="text-right">Voucher Amt</th><th class="text-right">Paid In</th><th class="text-right">Credit</th><th>Notes</th>
          </tr></thead>
          <tbody>
            ${(lastDayBook.entries || []).length === 0
              ? `<tr><td colspan="7" class="py-6 text-center text-slate-500">No vouchers found for this date range.</td></tr>`
              : lastDayBook.entries.map((e) => `
                <tr class="border-b border-slate-800/60">
                  <td class="py-1.5 font-semibold">${e.voucher_type}</td>
                  <td>${e.ref_no}</td>
                  <td>${e.party}</td>
                  <td class="text-right">₹${Number(e.voucher_amount).toFixed(2)}</td>
                  <td class="text-right text-emerald-400">${e.inflow ? '₹' + e.inflow.toFixed(2) : ''}</td>
                  <td class="text-right text-amber-400">${e.credit_amount ? '₹' + e.credit_amount.toFixed(2) : ''}</td>
                  <td class="text-slate-400">${e.notes}</td>
                </tr>`).join('')}
          </tbody>
        </table>`;
    };

    body.querySelector('#btn-load-db').addEventListener('click', refreshDb);
    body.querySelector('#btn-csv-db').addEventListener('click', () => {
      if (lastDayBook) downloadCsvText(exportDayBookCsv(lastDayBook), `VTEL_DAYBOOK_${body.querySelector('#db-from').value}.csv`);
    });
    await refreshDb();
  }

  // --- SUB-TAB 2: COMPLETE LEDGER EXPLORER ---
  function drawLedgerExplorer(body) {
    const today = new Date().toISOString().slice(0, 10);
    const monthStart = today.slice(0, 8) + '01';
    let lastStatement = null;

    body.innerHTML = `
      <div class="bg-slate-900 border border-slate-800 rounded-xl p-4 space-y-3 text-xs">
        <h3 class="font-bold text-sm text-emerald-400">Complete Ledger Explorer (Date-Filtered CSV, Print & WhatsApp Share)</h3>
        <div class="grid grid-cols-1 md:grid-cols-6 gap-2">
          <select id="ldg-type" class="bg-slate-800 border border-slate-700 rounded px-2 py-1.5">
            <option value="CUSTOMER">Customer Khata</option>
            <option value="SUPPLIER">Supplier Payable</option>
            <option value="ACCOUNT">General Account Head</option>
          </select>
          <select id="ldg-entity" class="md:col-span-2 bg-slate-800 border border-slate-700 rounded px-2 py-1.5"></select>
          <input id="ldg-from" type="date" value="${monthStart}" class="bg-slate-800 border border-slate-700 rounded px-2 py-1.5" />
          <input id="ldg-to" type="date" value="${today}" class="bg-slate-800 border border-slate-700 rounded px-2 py-1.5" />
          <button id="btn-load-ldg" class="bg-emerald-500 text-slate-950 font-bold rounded py-1.5">View Ledger</button>
        </div>
        <div class="flex flex-wrap gap-2">
          <button id="btn-ldg-csv" class="bg-slate-800 border border-slate-700 px-3 py-1 rounded">Download CSV</button>
          <button id="btn-ldg-print" class="bg-slate-800 border border-slate-700 px-3 py-1 rounded">Print Statement</button>
          <button id="btn-ldg-wa" class="bg-emerald-950 border border-emerald-700 text-emerald-300 px-3 py-1 rounded">Share on WhatsApp</button>
        </div>
        <div id="ldg-output" class="overflow-x-auto max-h-[380px] overflow-y-auto"></div>
      </div>`;

    const typeSel = body.querySelector('#ldg-type');
    const entSel = body.querySelector('#ldg-entity');
    const populateEntities = () => {
      if (typeSel.value === 'CUSTOMER') {
        entSel.innerHTML = customers.map((c) => `<option value="${c.id}">${c.shop_name} (${c.phone}) — Bal: ₹${Number(c.current_balance || 0).toFixed(0)}</option>`).join('');
      } else if (typeSel.value === 'SUPPLIER') {
        entSel.innerHTML = suppliers.map((s) => `<option value="${s.id}">${s.name} — Due: ₹${Number(s.current_payable || 0).toFixed(0)}</option>`).join('');
      } else {
        entSel.innerHTML = [
          'Cash Drawer', 'Bank / UPI QR Account', 'Bank / Payment Gateway Charges',
          'Stock Shortage Loss', 'Stock Surplus Gain', 'Opening Balance Suspense',
          'Freight / Packing / Hamali Expenses', 'Shop Rent Expense', 'Owner Capital'
        ].map((a) => `<option value="${a}">${a}</option>`).join('');
      }
    };
    typeSel.addEventListener('change', populateEntities);
    populateEntities();

    body.querySelector('#btn-load-ldg').addEventListener('click', async () => {
      lastStatement = await loadLedgerStatement({
        accountType: typeSel.value,
        entityId: typeSel.value !== 'ACCOUNT' ? entSel.value : null,
        accountHead: typeSel.value === 'ACCOUNT' ? entSel.value : '',
        fromDate: body.querySelector('#ldg-from').value,
        toDate: body.querySelector('#ldg-to').value
      });

      body.querySelector('#ldg-output').innerHTML = `
        <div class="mb-2 text-slate-300">
          Opening: <strong>₹${lastStatement.openingBalance.toFixed(2)}</strong> |
          Total Dr: <strong>₹${lastStatement.totalDr.toFixed(2)}</strong> |
          Total Cr: <strong>₹${lastStatement.totalCr.toFixed(2)}</strong> |
          Closing: <strong class="text-emerald-400">₹${lastStatement.closingBalance.toFixed(2)}</strong>
        </div>
        <table class="w-full text-left border-collapse">
          <thead><tr class="border-b border-slate-800 text-slate-400">
            <th class="py-1.5">Date</th><th>Ref</th><th>Type</th><th>Notes</th><th class="text-right">Debit</th><th class="text-right">Credit</th><th class="text-right">Balance</th>
          </tr></thead>
          <tbody>
            ${(lastStatement.rows || []).map((r) => `
              <tr class="border-b border-slate-800/60">
                <td class="py-1.5">${r.date}</td><td>${r.ref_no}</td><td>${r.txn_type}</td><td class="text-slate-400">${r.notes}</td>
                <td class="text-right">${r.dr ? '₹' + r.dr.toFixed(2) : ''}</td>
                <td class="text-right">${r.cr ? '₹' + r.cr.toFixed(2) : ''}</td>
                <td class="text-right font-semibold">₹${r.running_balance.toFixed(2)}</td>
              </tr>`).join('')}
          </tbody>
        </table>`;
    });

    body.querySelector('#btn-ldg-csv').addEventListener('click', () => {
      if (lastStatement) downloadCsvText(exportLedgerCsv(lastStatement), `VTEL_LEDGER_${Date.now()}.csv`);
    });
    body.querySelector('#btn-ldg-print').addEventListener('click', () => {
      if (lastStatement) triggerPrintHtml(buildLedgerPrintHtml(lastStatement, appSettings));
    });
    body.querySelector('#btn-ldg-wa').addEventListener('click', () => {
      if (!lastStatement || typeSel.value !== 'CUSTOMER') return alert('Load a Customer Ledger first to share on WhatsApp.');
      const cust = customers.find((c) => String(c.id) === entSel.value);
      if (!cust?.phone) return alert('Customer phone number missing.');
      window.open(buildCustomerLedgerWhatsAppUrl(cust, lastStatement, appSettings), '_blank');
    });
  }

  // --- SUB-TAB 3: RECEIPTS (OPTIONAL UTR), CONTRA TRANSFERS & JOURNAL ENTRY ---
  function drawContraAndJv(body) {
    body.innerHTML = `
      <div class="grid grid-cols-1 lg:grid-cols-2 gap-4 text-xs">
        <!-- Customer Receipt (Optional UTR) -->
        <div class="bg-slate-900 border border-slate-800 rounded-xl p-4 space-y-2.5">
          <h3 class="font-bold text-sm text-emerald-400">Customer Receipt (Optional UTR)</h3>
          <select id="rcpt-cust" class="w-full bg-slate-800 border border-slate-700 rounded px-2.5 py-2">
            ${customers.map((c) => `<option value="${c.id}">${c.shop_name} (Bal: ₹${Number(c.current_balance || 0).toFixed(0)})</option>`).join('')}
          </select>
          <div class="grid grid-cols-3 gap-2">
            <input id="rcpt-amt" type="number" placeholder="Amount ₹ *" class="bg-slate-800 border border-slate-700 rounded px-2 py-1.5" />
            <select id="rcpt-mode" class="bg-slate-800 border border-slate-700 rounded px-2 py-1.5">
              <option value="CASH">CASH</option><option value="UPI">UPI</option><option value="NEFT">NEFT</option>
            </select>
            <input id="rcpt-utr" placeholder="UTR (Optional)" class="bg-slate-800 border border-slate-700 rounded px-2 py-1.5" />
          </div>
          <button id="btn-save-rcpt" class="w-full bg-emerald-500 text-slate-950 font-bold py-2 rounded-lg">Save Receipt</button>
        </div>

        <!-- Inter-Account Transfer (Contra) -->
        <div class="bg-slate-900 border border-slate-800 rounded-xl p-4 space-y-2.5">
          <h3 class="font-bold text-sm text-sky-400">Inter-Account Transfer (Contra Voucher)</h3>
          <div class="grid grid-cols-2 gap-2">
            <input id="ct-from" value="Cash Drawer" placeholder="From Account" class="bg-slate-800 border border-slate-700 rounded px-2 py-1.5" />
            <input id="ct-to" value="Bank / UPI QR Account" placeholder="To Account" class="bg-slate-800 border border-slate-700 rounded px-2 py-1.5" />
          </div>
          <div class="grid grid-cols-2 gap-2">
            <input id="ct-amt" type="number" placeholder="Amount ₹ *" class="bg-slate-800 border border-slate-700 rounded px-2 py-1.5" />
            <input id="ct-note" placeholder="Narration" class="bg-slate-800 border border-slate-700 rounded px-2 py-1.5" />
          </div>
          <button id="btn-save-contra" class="w-full bg-sky-500 text-slate-950 font-bold py-2 rounded-lg">Post Contra Transfer</button>
        </div>

        <!-- Double-Entry Journal Voucher -->
        <div class="lg:col-span-2 bg-slate-900 border border-slate-800 rounded-xl p-4 space-y-2.5">
          <h3 class="font-bold text-sm text-amber-400">Double-Entry Journal Voucher (Dr == Cr)</h3>
          <div class="grid grid-cols-1 md:grid-cols-3 gap-2">
            <input id="jv-dr-acc" placeholder="Debit Account (e.g. Shop Rent Expense)" class="bg-slate-800 border border-slate-700 rounded px-2.5 py-1.5" />
            <input id="jv-cr-acc" placeholder="Credit Account (e.g. Cash Drawer)" class="bg-slate-800 border border-slate-700 rounded px-2.5 py-1.5" />
            <input id="jv-amt" type="number" placeholder="Amount ₹ *" class="bg-slate-800 border border-slate-700 rounded px-2.5 py-1.5" />
          </div>
          <div class="flex gap-2">
            <input id="jv-note" placeholder="Narration *" class="flex-1 bg-slate-800 border border-slate-700 rounded px-2.5 py-1.5" />
            <button id="btn-save-jv" class="bg-amber-500 text-slate-950 font-bold px-4 py-1.5 rounded-lg">Post Journal</button>
          </div>
        </div>
      </div>`;

    body.querySelector('#btn-save-rcpt').addEventListener('click', async () => {
      try {
        await submitCustomerReceipt({
          customerId: body.querySelector('#rcpt-cust').value,
          amountReceived: body.querySelector('#rcpt-amt').value,
          paymentMode: body.querySelector('#rcpt-mode').value,
          utrRef: body.querySelector('#rcpt-utr').value || null
        });
        alert('Receipt saved!');
      } catch (err) { alert(err.message); }
    });

    body.querySelector('#btn-save-contra').addEventListener('click', async () => {
      try {
        await submitContraTransfer({
          fromAccount: body.querySelector('#ct-from').value,
          toAccount: body.querySelector('#ct-to').value,
          amount: body.querySelector('#ct-amt').value,
          narration: body.querySelector('#ct-note').value
        });
        alert('Contra transfer posted!');
      } catch (err) { alert(err.message); }
    });

    body.querySelector('#btn-save-jv').addEventListener('click', async () => {
      try {
        const amt = Number(body.querySelector('#jv-amt').value || 0);
        await submitJournalVoucher({
          narration: body.querySelector('#jv-note').value,
          lines: [
            { account: body.querySelector('#jv-dr-acc').value, group_name: 'EXPENSE', dr: amt, cr: 0 },
            { account: body.querySelector('#jv-cr-acc').value, group_name: 'ASSET', dr: 0, cr: amt }
          ]
        });
        alert('Journal Voucher posted!');
      } catch (err) { alert(err.message); }
    });
  }

  // --- SUB-TAB 4: EXCEL TEMPLATES, BULK IMPORT & REORDER ENGINE EXPORT ---
  function drawImportExport(body) {
    body.innerHTML = `
      <div class="grid grid-cols-1 lg:grid-cols-2 gap-4 text-xs">
        <div class="bg-slate-900 border border-slate-800 rounded-xl p-4 space-y-3">
          <h3 class="font-bold text-sm text-emerald-400">1. Download Default .xlsx Templates</h3>
          <div class="grid grid-cols-2 gap-2">
            <button data-tpl="PRODUCTS" class="btn-tpl bg-slate-800 hover:bg-slate-700 border border-slate-700 py-2 rounded-lg">Products Template</button>
            <button data-tpl="CUSTOMERS" class="btn-tpl bg-slate-800 hover:bg-slate-700 border border-slate-700 py-2 rounded-lg">Customers Template</button>
            <button data-tpl="SUPPLIERS" class="btn-tpl bg-slate-800 hover:bg-slate-700 border border-slate-700 py-2 rounded-lg">Suppliers Template</button>
            <button data-tpl="OPENING_BALANCES" class="btn-tpl bg-slate-800 hover:bg-slate-700 border border-slate-700 py-2 rounded-lg">Opening Balances</button>
          </div>

          <div class="pt-3 border-t border-slate-800 space-y-2">
            <h3 class="font-bold text-sm text-sky-400">2. Export for Master_reorder_engine (V5).py</h3>
            <p class="text-slate-400">Downloads <strong>VTEL_STOCK_EXPORT.xlsx</strong> & <strong>VTEL_SALES_30D_EXPORT.xlsx</strong> formatted for your Python reorder script.</p>
            <button id="btn-reorder-exp" class="w-full bg-sky-500 hover:bg-sky-400 text-slate-950 font-bold py-2 rounded-lg">Export Stock + 30-Day Sales (.xlsx)</button>
          </div>
        </div>

        <div class="bg-slate-900 border border-slate-800 rounded-xl p-4 space-y-3">
          <h3 class="font-bold text-sm text-amber-400">3. Bulk Upload & Dry-Run Validation</h3>
          <div class="flex gap-2">
            <select id="imp-type" class="bg-slate-800 border border-slate-700 rounded px-2.5 py-1.5">
              <option value="PRODUCTS">Products</option>
              <option value="CUSTOMERS">Customers</option>
              <option value="SUPPLIERS">Suppliers</option>
              <option value="OPENING_BALANCES">Opening Balances (Auto-Suspense)</option>
            </select>
            <input id="imp-file" type="file" accept=".xlsx,.xls,.csv" class="flex-1 text-slate-300" />
          </div>
          <div id="imp-preview" class="bg-slate-800/60 border border-slate-700 rounded-lg p-3 text-slate-300 min-h-[90px]">
            Choose a filled .xlsx or .csv file to run dry-run validation.
          </div>
          <button id="btn-commit-imp" class="hidden w-full bg-emerald-500 text-slate-950 font-bold py-2 rounded-lg">Commit Validated Rows to Database</button>
        </div>
      </div>`;

    body.querySelectorAll('.btn-tpl').forEach((b) =>
      b.addEventListener('click', () => {
        try { downloadTemplate(b.dataset.tpl); } catch (err) { alert(err.message); }
      })
    );

    body.querySelector('#btn-reorder-exp').addEventListener('click', async () => {
      try {
        const res = await exportReorderEngineFiles();
        alert(`Exported ${res.stockCount} stock SKUs and ${res.salesSkuCount} active 30-day sales SKUs!`);
      } catch (err) { alert(err.message); }
    });

    body.querySelector('#imp-file').addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (!file || !window.XLSX) return alert('SheetJS (XLSX) not loaded.');
      const buf = await file.arrayBuffer();
      const wb = window.XLSX.read(buf, { type: 'array' });
      const rows = window.XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]]);
      dryRunPreview = dryRunValidateImport(body.querySelector('#imp-type').value, rows);

      const prevBox = body.querySelector('#imp-preview');
      prevBox.innerHTML = `
        <div>Valid Rows: <strong class="text-emerald-400">${dryRunPreview.validRows.length}</strong> | Errors: <strong class="text-rose-400">${dryRunPreview.errors.length}</strong></div>
        ${dryRunPreview.suspenseLine ? `<div class="text-amber-300 mt-1">Unbalanced Opening Entry detected — auto-routing ₹${Math.max(dryRunPreview.suspenseLine.dr, dryRunPreview.suspenseLine.cr)} to <strong>Opening Balance Suspense</strong>.</div>` : ''}
        ${dryRunPreview.errors.length ? `<div class="text-rose-400 mt-1">${dryRunPreview.errors.slice(0, 5).join('<br/>')}</div>` : ''}`;

      const commitBtn = body.querySelector('#btn-commit-imp');
      if (dryRunPreview.validRows.length > 0) commitBtn.classList.remove('hidden');
      else commitBtn.classList.add('hidden');
    });

    body.querySelector('#btn-commit-imp').addEventListener('click', async () => {
      try {
        const res = await commitBulkImport(dryRunPreview);
        alert(`Imported ${res.importedCount} rows successfully!`);
        dryRunPreview = null;
        draw();
      } catch (err) { alert(err.message); }
    });
  }

  draw();
}