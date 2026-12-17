// ============================================================================
// VTEL POS — Godowns, Inter-Godown Transfers, Smart Auto-Reorder,
//            Business Health Reports (Scope & FY Aware) & Admin Price Matrix
// Unified Daylight / Midnight theme using index.html boxed CSS tokens
// ============================================================================
import { supabase, isConfigured } from '../config/supabase.js';
import {
  saveAppSettings,
  hasFeatureAccess,
  getEffectiveBookScope
} from '../modules/settings.js';

function esc(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function num(val, fallback = 0) {
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function round2(val) {
  return Math.round(num(val, 0) * 100) / 100;
}

function money(val) {
  return round2(val).toFixed(2);
}

function supName(s) {
  return String(s?.name || s?.supplier_name || 'Unnamed Supplier').trim();
}

function isValidGstin(raw) {
  return /^\d{2}[A-Z0-9]{13}$/.test(String(raw || '').trim().toUpperCase());
}

function normAlias(str) {
  return String(str || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function sanitizeBrand(raw, fallback = 'VTEL') {
  const s = String(raw || '').trim();
  return s ? s.replace(/mobix/gi, 'VTEL') : fallback;
}

function getFyBounds(fy = '2026-27') {
  const m = String(fy || '').match(/^(\d{4})-(\d{2})$/);
  const startYr = m
    ? parseInt(m[1], 10)
    : new Date().getMonth() >= 3
    ? new Date().getFullYear()
    : new Date().getFullYear() - 1;
  return {
    fy: `${startYr}-${String((startYr + 1) % 100).padStart(2, '0')}`,
    start: `${startYr}-04-01`,
    end: `${startYr + 1}-03-31`
  };
}

function inFy(dateStr, fyInfo) {
  const d = String(dateStr || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return true;
  return d >= fyInfo.start && d <= fyInfo.end;
}

function scopeLabel(scope) {
  if (scope === 'GST_STATUTORY') return 'GST Statutory Accounts (All)';
  if (scope === 'NON_GST') return 'Non-GST Accounts (Full)';
  return 'Combined Accounts (Full)';
}

function scopeBadgeClasses(scope) {
  if (scope === 'GST_STATUTORY') {
    return 'bg-emerald-50 text-emerald-700 border-emerald-300 dark:bg-emerald-950 dark:text-emerald-300 dark:border-emerald-800';
  }
  if (scope === 'NON_GST') {
    return 'bg-amber-50 text-amber-800 border-amber-300 dark:bg-amber-950 dark:text-amber-300 dark:border-amber-800';
  }
  return 'bg-indigo-50 text-indigo-700 border-indigo-300 dark:bg-indigo-950 dark:text-indigo-300 dark:border-indigo-800';
}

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

function searchCatalog(catalog, query, limit = 35) {
  const raw = String(query || '').trim().toLowerCase();
  if (!raw) return (catalog || []).slice(0, limit);
  const tokens = raw.split(/\s+/).filter(Boolean);
  const norm = normAlias(raw);
  const out = [];
  for (const p of catalog || []) {
    const hay = `${p.sku_barcode || ''} ${p.model_name || ''} ${p.company || ''} ${p.category || ''} ${p.variant_grade || ''} ${p.colour || ''}`.toLowerCase();
    const okTok = tokens.every((t) => hay.includes(t));
    const aliasArr = Array.isArray(p.model_aliases) ? p.model_aliases : [];
    const okAlias = norm.length >= 2 && aliasArr.some((a) => normAlias(a).includes(norm));
    if (okTok || okAlias) {
      out.push(p);
      if (out.length >= limit) break;
    }
  }
  return out;
}

function extractMissingCol(errMsg = '') {
  const msg = String(errMsg || '');
  let m = msg.match(/Could not find the '([^']+)' column/i);
  if (m) return m[1];
  m = msg.match(/column\s+(?:"?\w+"?\.)?"?([a-zA-Z0-9_]+)"?\s+does not exist/i);
  if (m) return m[1];
  return null;
}

async function safeInsert(tableName, payload) {
  const body = { ...payload };
  let tries = 0;
  while (tries < 10) {
    tries += 1;
    const { data, error } = await supabase.from(tableName).insert(body).select().single();
    if (!error) return { data, error: null };
    const missing = extractMissingCol(error.message);
    if (missing && Object.prototype.hasOwnProperty.call(body, missing)) {
      delete body[missing];
      continue;
    }
    return { data: null, error };
  }
  return { data: null, error: new Error(`Insert failed on ${tableName}`) };
}

async function safeUpdate(tableName, id, payload) {
  const body = { ...payload };
  let tries = 0;
  while (tries < 10) {
    tries += 1;
    if (!Object.keys(body).length) return { data: null, error: null };
    const { data, error } = await supabase.from(tableName).update(body).eq('id', id).select();
    if (!error) return { data: data?.[0] || null, error: null };
    const missing = extractMissingCol(error.message);
    if (missing && Object.prototype.hasOwnProperty.call(body, missing)) {
      delete body[missing];
      continue;
    }
    return { data: null, error };
  }
  return { data: null, error: new Error(`Update failed on ${tableName}`) };
}

// Floating live product dropdown (avoids table clipping & browser datalist limits)
function getFloatDropdown() {
  let el = document.getElementById('bb-float-dropdown');
  if (!el) {
    el = document.createElement('div');
    el.id = 'bb-float-dropdown';
    el.className = 'hidden surface-card rounded-xl shadow-2xl border-2 border-indigo-400 dark:border-indigo-600 text-xs';
    el.style.position = 'fixed';
    el.style.zIndex = '95';
    el.style.maxHeight = '260px';
    el.style.overflowY = 'auto';
    document.body.appendChild(el);
  }
  return el;
}

function hideFloatDropdown() {
  const el = document.getElementById('bb-float-dropdown');
  if (el) {
    el.classList.add('hidden');
    el.innerHTML = '';
  }
}

function bindLiveProductSearch(inputEl, catalog, onPick) {
  if (!inputEl) return;
  let hlIdx = 0;
  let matches = [];

  const draw = () => {
    const dd = getFloatDropdown();
    const q = inputEl.value.trim();
    matches = searchCatalog(catalog, q, 35);
    if (hlIdx >= matches.length) hlIdx = 0;
    if (hlIdx < 0) hlIdx = 0;

    const rect = inputEl.getBoundingClientRect();
    dd.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - 400))}px`;
    dd.style.top = `${Math.min(rect.bottom + 4, window.innerHeight - 170)}px`;
    dd.style.width = `${Math.min(Math.max(rect.width, 340), window.innerWidth - 16)}px`;
    dd.classList.remove('hidden');

    if (!matches.length) {
      dd.innerHTML = `<div class="p-3 text-slate-500 text-center">No catalog items match "${esc(q)}"</div>`;
      return;
    }

    dd.innerHTML = matches
      .map((p, idx) => {
        const stk = num(p.actual_stock_qty ?? p.stock_qty, 0);
        const isHl = idx === hlIdx;
        return `
          <div data-bb-idx="${idx}" class="bb-dd-row px-3 py-2 cursor-pointer border-b border-slate-200 dark:border-slate-700 last:border-b-0 flex items-center justify-between gap-2 ${
            isHl
              ? 'bg-indigo-100 dark:bg-indigo-950 text-indigo-900 dark:text-indigo-100'
              : 'hover:bg-slate-50 dark:hover:bg-slate-800/60'
          }">
            <div class="min-w-0">
              <div class="font-semibold truncate">${isHl ? '▸ ' : ''}${esc(p.model_name)}</div>
              <div class="text-[10px] text-slate-500 flex items-center gap-1.5">
                <span class="font-mono">${esc(p.sku_barcode || '-')}</span>
                <span class="px-1 rounded surface-muted">${esc(p.category || 'GEN')}</span>
                ${p.company ? `<span>${esc(p.company)}</span>` : ''}
              </div>
            </div>
            <span class="text-[11px] font-bold shrink-0 tabular-nums ${stk <= 0 ? 'text-rose-600' : 'text-emerald-600'}">Stk: ${stk}</span>
          </div>`;
      })
      .join('');

    dd.querySelectorAll('.bb-dd-row').forEach((rowEl) => {
      rowEl.addEventListener('mousedown', (e) => {
        e.preventDefault();
        const picked = matches[Number(rowEl.dataset.bbIdx)];
        if (picked) {
          hideFloatDropdown();
          onPick(picked);
        }
      });
    });

    const activeRow = dd.querySelector(`.bb-dd-row[data-bb-idx="${hlIdx}"]`);
    if (activeRow) activeRow.scrollIntoView({ block: 'nearest' });
  };

  inputEl.addEventListener('focus', draw);
  inputEl.addEventListener('input', () => { hlIdx = 0; draw(); });
  inputEl.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (matches.length) { hlIdx = (hlIdx + 1) % matches.length; draw(); }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (matches.length) { hlIdx = (hlIdx - 1 + matches.length) % matches.length; draw(); }
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const exact = matches.find((p) => String(p.sku_barcode || '').toLowerCase() === inputEl.value.trim().toLowerCase());
      const picked = exact || matches[hlIdx] || matches[0];
      if (picked) {
        hideFloatDropdown();
        onPick(picked);
      }
    } else if (e.key === 'Escape') {
      hideFloatDropdown();
    }
  });
}

function restoreInputFocus(id) {
  const inp = document.getElementById(id);
  if (inp) {
    inp.focus();
    const len = inp.value?.length || 0;
    try { inp.setSelectionRange(len, len); } catch {}
  }
}

// ============================================================================
// 1. GODOWNS & SMART AUTO-REORDER WORKSPACE
// ============================================================================
export async function renderGodownReorderWorkspace(
  ws,
  { session, appSettings = {}, catalog = [], refreshCatalog, onNavigate }
) {
  const isCounter = session?.role === 'COUNTER';
  const canViewGodowns = hasFeatureAccess(session, 'godowns.view', appSettings) || session?.role === 'ADMIN';
  const canCreateEditGodown = hasFeatureAccess(session, 'godowns.create_edit', appSettings);
  const canDeleteGodown = hasFeatureAccess(session, 'godowns.delete', appSettings);
  const canTransferCreate = hasFeatureAccess(session, 'godowns.transfer_create', appSettings);
  const canTransferReverse = hasFeatureAccess(session, 'godowns.transfer_reverse', appSettings);
  const canReorderView = !isCounter && (hasFeatureAccess(session, 'godowns.reorder_view', appSettings) || session?.role === 'ADMIN');
  const canReorderEditExport = !isCounter && (hasFeatureAccess(session, 'godowns.reorder_edit_export', appSettings) || session?.role === 'ADMIN');

  const TABS = [
    ...(canViewGodowns ? [{ id: 'GODOWNS', label: 'Godowns & Bulk Stock' }] : []),
    ...(canViewGodowns || canTransferCreate ? [{ id: 'TRANSFERS', label: 'Inter-Godown Transfers' }] : []),
    ...(canReorderView ? [{ id: 'REORDER', label: 'Smart Auto-Reorder Engine' }] : [])
  ];

  if (!TABS.length) {
    ws.innerHTML = `
      <div class="surface-card rounded-xl p-6 text-xs border-2 border-amber-300 dark:border-amber-700">
        <div class="font-bold text-amber-700 dark:text-amber-300 text-sm">Access Restricted</div>
        <p class="text-slate-600 dark:text-slate-300 mt-1">Your role (${esc(session?.role || 'GUEST')}) does not have permission to open Godowns &amp; Reorder.</p>
      </div>`;
    return;
  }

  if (window.__bbGlobalClickHandler) {
    document.removeEventListener('mousedown', window.__bbGlobalClickHandler);
  }
  window.__bbGlobalClickHandler = (e) => {
    const dd = document.getElementById('bb-float-dropdown');
    if (!dd || dd.classList.contains('hidden')) return;
    if (dd.contains(e.target) || e.target?.classList?.contains('bb-live-search')) return;
    hideFloatDropdown();
  };
  document.addEventListener('mousedown', window.__bbGlobalClickHandler);

  let activeTab = TABS[0].id;
  let godowns = [];
  let godownStock = [];
  let transfers = [];

  // Godown filters
  let gdQuery = '';
  let gdStockFilter = 'ALL'; // ALL | WITH_STOCK | EMPTY

  // Transfer form & filters
  let selectedTransferProd = null;
  let transferSearchText = '';
  let transferGodownId = '';
  let transferDirection = 'GODOWN_TO_SHELF';
  let transferQty = 1;
  let transferNote = '';
  let trQuery = '';
  let trGodownFilter = 'ALL';
  let trDirFilter = 'ALL';
  let trFrom = '';
  let trTo = '';

  // Reorder state & filters
  let excludedReorderIds = new Set();
  let includedManualIds = new Set();
  let customReorderOverrides = {}; // product_id -> { min_qty, order_qty }
  let reorderSearch = '';
  let reorderCatFilter = 'ALL';
  let reorderBrandFilter = 'ALL';
  let reorderStockFilter = 'ALL'; // ALL | OUT | LOW

  async function loadGodownData() {
    if (!supabase || !isConfigured()) {
      godowns = [{ id: 1, name: 'Main Backroom Godown', location: 'Shop Rear' }];
      godownStock = [];
      transfers = [];
      if (!transferGodownId) transferGodownId = '1';
      return;
    }

    try {
      const [gRes, gsRes, trRes] = await Promise.all([
        supabase.from('godowns').select('*').order('name'),
        supabase.from('godown_stock').select('*, godowns(name), products(model_name, sku_barcode, category)'),
        supabase.from('godown_transfers').select('*, godowns(name), products(model_name, sku_barcode)').order('created_at', { ascending: false }).limit(120)
      ]);
      godowns = gRes.data || [];

      if (gsRes.error) {
        const plainGs = await supabase.from('godown_stock').select('*');
        godownStock = (plainGs.data || []).map((r) => ({
          ...r,
          godowns: godowns.find((g) => Number(g.id) === Number(r.godown_id)) || null,
          products: catalog.find((p) => Number(p.id) === Number(r.product_id)) || null
        }));
      } else {
        godownStock = gsRes.data || [];
      }

      if (trRes.error) {
        const plainTr = await supabase.from('godown_transfers').select('*').order('created_at', { ascending: false }).limit(120);
        transfers = (plainTr.data || []).map((r) => ({
          ...r,
          godowns: godowns.find((g) => Number(g.id) === Number(r.godown_id)) || null,
          products: catalog.find((p) => Number(p.id) === Number(r.product_id)) || null
        }));
      } else {
        transfers = trRes.data || [];
      }
    } catch {
      godowns = [];
      godownStock = [];
      transfers = [];
    }

    if (!godowns.length) {
      godowns = [{ id: 1, name: 'Main Backroom Godown', location: 'Shop Rear' }];
    }
    if (!transferGodownId || !godowns.some((g) => String(g.id) === String(transferGodownId))) {
      transferGodownId = String(godowns[0].id);
    }
  }

  await loadGodownData();

  function openGodownFormModal(existing = null) {
    const isEdit = Boolean(existing);
    if (isEdit ? !canCreateEditGodown : !canCreateEditGodown) return alert('Permission denied.');
    window.vtelOpenModal(
      isEdit ? `Edit Godown: ${existing.name}` : 'Create New Godown / Storage Location',
      `
      <div class="space-y-3">
        <div>
          <label class="font-semibold">Godown / Warehouse Name *</label>
          <input id="gd-name" value="${esc(existing?.name || '')}" placeholder="e.g. Upstairs Bulk Store / Godown 2" class="w-full mt-1 p-2" />
        </div>
        <div>
          <label class="font-semibold">Location / Address</label>
          <input id="gd-loc" value="${esc(existing?.location || '')}" placeholder="e.g. 1st Floor, Main Shop" class="w-full mt-1 p-2" />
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
          ? await safeUpdate('godowns', existing.id, { name, location })
          : await safeInsert('godowns', { name, location });
        if (res.error) return alert(res.error.message);
      } else if (isEdit) {
        godowns = godowns.map((g) => (g.id === existing.id ? { ...g, name, location } : g));
      } else {
        godowns.push({ id: Date.now(), name, location });
      }
      window.vtelCloseModal();
      await loadGodownData();
      render();
    });
  }

  function openGodownViewModal(gd) {
    let q = '';
    const draw = () => {
      const baseRows = godownStock.filter((s) => Number(s.godown_id) === Number(gd.id) && num(s.qty) > 0);
      const rows = baseRows.filter((r) => {
        if (!q) return true;
        return `${r.products?.model_name || ''} ${r.products?.sku_barcode || ''} ${r.products?.category || ''}`
          .toLowerCase()
          .includes(q.toLowerCase());
      });
      const totalUnits = baseRows.reduce((s, r) => s + num(r.qty), 0);

      window.vtelOpenModal(
        `Godown Stock Inspection: ${gd.name}`,
        `
        <div class="section-box flex flex-wrap justify-between items-center gap-2">
          <div><strong>Location:</strong> ${esc(gd.location || 'Main Premises')}</div>
          <div><strong>Total Stored Units:</strong> <span class="font-bold text-indigo-600 dark:text-indigo-400">${totalUnits} pcs</span></div>
        </div>
        <input id="gv-search" value="${esc(q)}" placeholder="Filter items in this godown..." class="w-full px-3 py-1.5 text-xs" />
        <div class="table-shell max-h-[50vh] overflow-y-auto">
          <table class="text-xs text-left tabular-nums">
            <thead><tr><th>Barcode</th><th>Model Name</th><th>Category</th><th class="text-right">Godown Qty</th></tr></thead>
            <tbody>
              ${
                rows.length === 0
                  ? `<tr><td colspan="4" class="py-6 text-center text-slate-500">No matching stock in this godown.</td></tr>`
                  : rows
                      .map(
                        (r) => `<tr>
                          <td class="font-mono text-[11px]">${esc(r.products?.sku_barcode || '-')}</td>
                          <td class="font-semibold">${esc(r.products?.model_name || `SKU #${r.product_id}`)}</td>
                          <td>${esc(r.products?.category || '-')}</td>
                          <td class="text-right font-bold text-indigo-600 dark:text-indigo-400">${r.qty}</td>
                        </tr>`
                      )
                      .join('')
              }
            </tbody>
          </table>
        </div>`
      );
      document.getElementById('gv-search')?.addEventListener('input', (e) => {
        q = e.target.value;
        draw();
        restoreInputFocus('gv-search');
      });
    };
    draw();
  }

  function openAddManualReorderModal() {
    let pickedProd = null;
    window.vtelOpenModal(
      'Add Item to Reorder List',
      `
      <div class="space-y-3">
        <div>
          <label class="font-semibold">Search Catalog Item *</label>
          <input id="ro-add-item" placeholder="Type letters or scan barcode (↑/↓ + Enter)..." class="bb-live-search w-full mt-1 p-2" />
        </div>
        <div class="grid grid-cols-2 gap-3">
          <div><label class="font-semibold">Min Stock Level</label><input id="ro-add-min" type="number" min="0" value="5" class="w-full mt-1 p-2" /></div>
          <div><label class="font-semibold">Order Qty *</label><input id="ro-add-qty" type="number" min="1" value="10" class="w-full mt-1 p-2 font-bold" /></div>
        </div>
        <button id="ro-add-save" type="button" class="w-full bg-indigo-600 hover:bg-indigo-700 text-white font-bold py-2 rounded-lg">Add to Purchase Order List</button>
      </div>`
    );

    const inp = document.getElementById('ro-add-item');
    bindLiveProductSearch(inp, catalog, (prod) => {
      pickedProd = prod;
      inp.value = `${prod.model_name} [${prod.sku_barcode || ''}]`;
      document.getElementById('ro-add-qty')?.focus();
    });

    document.getElementById('ro-add-save')?.addEventListener('click', () => {
      if (!pickedProd) return alert('Select a valid item from the dropdown list.');
      const minQty = Math.max(0, parseInt(document.getElementById('ro-add-min').value, 10) || 0);
      const orderQty = Math.max(1, parseInt(document.getElementById('ro-add-qty').value, 10) || 1);
      excludedReorderIds.delete(Number(pickedProd.id));
      includedManualIds.add(Number(pickedProd.id));
      customReorderOverrides[pickedProd.id] = { min_qty: minQty, order_qty: orderQty };
      window.vtelCloseModal();
      render();
    });
  }

  function render() {
    hideFloatDropdown();
    const totalGodownUnits = godownStock.reduce((s, r) => s + Math.max(0, num(r.qty)), 0);

    ws.innerHTML = `
      <div class="surface-card rounded-xl p-5 space-y-4">
        <div class="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-slate-200 dark:border-slate-700">
          <div class="flex flex-wrap gap-1.5">
            ${TABS.map(
              (t) => `
              <button data-tab="${t.id}" type="button" class="gr-tab px-3.5 py-1.5 rounded-lg text-xs font-semibold border transition ${
                activeTab === t.id
                  ? 'bg-indigo-600 text-white border-indigo-600 shadow-2xs'
                  : 'surface-muted hover:border-indigo-400'
              }">${esc(t.label)}${t.id === 'GODOWNS' ? ` (${godowns.length})` : t.id === 'TRANSFERS' ? ` (${transfers.length})` : ''}</button>`
            ).join('')}
          </div>
          <span class="text-[11px] font-semibold px-2.5 py-1 rounded surface-muted tabular-nums">
            Counter SKUs: ${catalog.length} • Godown Units: ${totalGodownUnits}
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

    // =========================================================================
    // TAB 1: GODOWN LOCATIONS & BULK STOCK
    // =========================================================================
    if (activeTab === 'GODOWNS') {
      const enriched = godowns.map((gd) => {
        const rows = godownStock.filter((s) => Number(s.godown_id) === Number(gd.id) && num(s.qty) > 0);
        return {
          ...gd,
          skuCount: rows.length,
          totalUnits: rows.reduce((s, r) => s + num(r.qty), 0)
        };
      });

      const filtered = enriched.filter((gd) => {
        if (gdQuery && !`${gd.name} ${gd.location || ''}`.toLowerCase().includes(gdQuery.toLowerCase())) return false;
        if (gdStockFilter === 'WITH_STOCK' && gd.totalUnits <= 0) return false;
        if (gdStockFilter === 'EMPTY' && gd.totalUnits > 0) return false;
        return true;
      });

      body.innerHTML = `
        <div class="grid grid-cols-1 sm:grid-cols-3 gap-3 tabular-nums">
          <div class="kpi-box"><div class="text-[10px] font-bold uppercase text-slate-500">Total Godowns</div><div class="text-sm font-bold mt-0.5">${godowns.length} locations</div></div>
          <div class="kpi-box border-l-emerald-500"><div class="text-[10px] font-bold uppercase text-slate-500">Total Bulk Units</div><div class="text-sm font-bold text-emerald-600 mt-0.5">${totalGodownUnits} pcs</div></div>
          <div class="kpi-box border-l-amber-500"><div class="text-[10px] font-bold uppercase text-slate-500">Recent Transfers</div><div class="text-sm font-bold text-amber-600 mt-0.5">${transfers.length} moves</div></div>
        </div>

        <div class="section-box flex flex-wrap justify-between items-center gap-2">
          <div class="flex flex-wrap items-center gap-2">
            <input id="gd-q" value="${esc(gdQuery)}" placeholder="Search godown name / location..." class="px-3 py-1.5 text-xs w-60" />
            <select id="gd-stk-filter" class="px-2.5 py-1.5 text-xs font-semibold">
              <option value="ALL" ${gdStockFilter === 'ALL' ? 'selected' : ''}>All Locations</option>
              <option value="WITH_STOCK" ${gdStockFilter === 'WITH_STOCK' ? 'selected' : ''}>With Stock (&gt;0)</option>
              <option value="EMPTY" ${gdStockFilter === 'EMPTY' ? 'selected' : ''}>Empty (0 pcs)</option>
            </select>
          </div>
          ${canCreateEditGodown ? `<button id="btn-new-godown" type="button" class="bg-indigo-600 hover:bg-indigo-700 text-white font-bold px-3.5 py-1.5 rounded-lg">+ Add Godown</button>` : ''}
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
              ${
                filtered.length === 0
                  ? `<tr><td colspan="5" class="py-8 text-center text-slate-500">No godown locations match your filters.</td></tr>`
                  : filtered
                      .map(
                        (gd) => `
                        <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/50">
                          <td class="font-bold">${esc(gd.name)}</td>
                          <td>${esc(gd.location || '—')}</td>
                          <td class="text-center">${gd.skuCount}</td>
                          <td class="text-right font-bold text-indigo-600 dark:text-indigo-400">${gd.totalUnits} pcs</td>
                          <td class="text-right whitespace-nowrap space-x-1">
                            <button data-id="${gd.id}" type="button" class="gd-view surface-muted px-2 py-1 rounded font-semibold hover:border-indigo-400">View</button>
                            ${canCreateEditGodown ? `<button data-id="${gd.id}" type="button" class="gd-edit surface-muted px-2 py-1 rounded font-semibold text-amber-700 dark:text-amber-300">Edit</button>` : ''}
                            ${canDeleteGodown ? `<button data-id="${gd.id}" type="button" class="gd-del surface-muted px-2 py-1 rounded font-semibold text-rose-700 dark:text-rose-300">Delete</button>` : ''}
                          </td>
                        </tr>`
                      )
                      .join('')
              }
            </tbody>
          </table>
        </div>`;

      document.getElementById('gd-q')?.addEventListener('input', (e) => { gdQuery = e.target.value; render(); restoreInputFocus('gd-q'); });
      document.getElementById('gd-stk-filter')?.addEventListener('change', (e) => { gdStockFilter = e.target.value; render(); });
      document.getElementById('btn-new-godown')?.addEventListener('click', () => openGodownFormModal(null));
      body.querySelectorAll('.gd-view').forEach((b) => b.addEventListener('click', () => {
        const gd = godowns.find((x) => String(x.id) === String(b.dataset.id));
        if (gd) openGodownViewModal(gd);
      }));
      body.querySelectorAll('.gd-edit').forEach((b) => b.addEventListener('click', () => {
        const gd = godowns.find((x) => String(x.id) === String(b.dataset.id));
        if (gd) openGodownFormModal(gd);
      }));
      body.querySelectorAll('.gd-del').forEach((b) => b.addEventListener('click', async () => {
        const gd = godowns.find((x) => String(x.id) === String(b.dataset.id));
        if (!gd) return;
        const hasStock = godownStock.some((s) => Number(s.godown_id) === Number(gd.id) && num(s.qty) > 0);
        if (hasStock) return alert(`Cannot delete "${gd.name}" while it holds stock. Transfer stock out first.`);
        if (!confirm(`Delete godown "${gd.name}"?`)) return;
        if (supabase && isConfigured()) {
          const { error } = await supabase.from('godowns').delete().eq('id', gd.id);
          if (error) return alert(error.message);
        } else {
          godowns = godowns.filter((x) => x.id !== gd.id);
        }
        await loadGodownData();
        render();
      }));
    }

    // =========================================================================
    // TAB 2: INTER-GODOWN STOCK TRANSFERS (Live Search + Filters)
    // =========================================================================
    else if (activeTab === 'TRANSFERS') {
      const filtered = transfers.filter((tr) => {
        const d = String(tr.created_at || '').slice(0, 10);
        const hay = `${tr.products?.model_name || ''} ${tr.products?.sku_barcode || ''} ${tr.godowns?.name || ''} ${tr.notes || ''}`.toLowerCase();
        if (trQuery && !hay.includes(trQuery.toLowerCase())) return false;
        if (trGodownFilter !== 'ALL' && String(tr.godown_id) !== trGodownFilter) return false;
        if (trDirFilter !== 'ALL' && tr.direction !== trDirFilter) return false;
        if (trFrom && d < trFrom) return false;
        if (trTo && d > trTo) return false;
        return true;
      });

      body.innerHTML = `
        ${
          canTransferCreate
            ? `<div id="tr-create-box" class="section-box space-y-3">
                <div class="font-bold text-sm text-indigo-600 dark:text-indigo-400">Move Stock: Godown ↔ Counter Shelf</div>
                <div class="grid grid-cols-1 sm:grid-cols-6 gap-2.5 items-end">
                  <div class="sm:col-span-2">
                    <label class="font-semibold">Item / SKU (Live Search) *</label>
                    <input id="tr-item-inp" value="${esc(transferSearchText)}" placeholder="Type letters or scan barcode (↑/↓ + Enter)..." class="bb-live-search w-full mt-1 p-2" />
                  </div>
                  <div>
                    <label class="font-semibold">Godown *</label>
                    <select id="tr-gd-sel" class="w-full mt-1 p-2 font-semibold">
                      ${godowns.map((g) => `<option value="${g.id}" ${String(g.id) === String(transferGodownId) ? 'selected' : ''}>${esc(g.name)}</option>`).join('')}
                    </select>
                  </div>
                  <div>
                    <label class="font-semibold">Direction *</label>
                    <select id="tr-dir-sel" class="w-full mt-1 p-2 font-semibold">
                      <option value="GODOWN_TO_SHELF" ${transferDirection === 'GODOWN_TO_SHELF' ? 'selected' : ''}>Godown → Shelf (+Shelf)</option>
                      <option value="SHELF_TO_GODOWN" ${transferDirection === 'SHELF_TO_GODOWN' ? 'selected' : ''}>Shelf → Godown (-Shelf)</option>
                    </select>
                  </div>
                  <div>
                    <label class="font-semibold">Qty &amp; Note</label>
                    <div class="flex gap-1 mt-1">
                      <input id="tr-qty-inp" type="number" min="1" value="${transferQty}" class="w-16 p-2 text-center font-bold" />
                      <input id="tr-note-inp" value="${esc(transferNote)}" placeholder="Note (opt)" class="flex-1 min-w-0 p-2" />
                    </div>
                  </div>
                  <button id="btn-post-transfer" type="button" class="bg-indigo-600 hover:bg-indigo-700 text-white font-bold py-2 px-3 rounded-lg">Transfer</button>
                </div>
              </div>`
            : ''
        }

        <div class="section-box grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-2 items-center">
          <input id="tr-f-q" value="${esc(trQuery)}" placeholder="Search item / barcode / note..." class="lg:col-span-2 px-3 py-1.5 text-xs" />
          <select id="tr-f-gd" class="px-2 py-1.5 text-xs font-semibold">
            <option value="ALL">All Godowns</option>
            ${godowns.map((g) => `<option value="${g.id}" ${trGodownFilter === String(g.id) ? 'selected' : ''}>${esc(g.name)}</option>`).join('')}
          </select>
          <select id="tr-f-dir" class="px-2 py-1.5 text-xs font-semibold">
            <option value="ALL" ${trDirFilter === 'ALL' ? 'selected' : ''}>All Directions</option>
            <option value="GODOWN_TO_SHELF" ${trDirFilter === 'GODOWN_TO_SHELF' ? 'selected' : ''}>Godown → Shelf</option>
            <option value="SHELF_TO_GODOWN" ${trDirFilter === 'SHELF_TO_GODOWN' ? 'selected' : ''}>Shelf → Godown</option>
          </select>
          <input id="tr-f-from" type="date" value="${esc(trFrom)}" class="px-2 py-1.5 text-xs" />
          <input id="tr-f-to" type="date" value="${esc(trTo)}" class="px-2 py-1.5 text-xs" />
        </div>

        <div class="table-shell overflow-x-auto">
          <table class="text-xs text-left tabular-nums">
            <thead>
              <tr><th>Date</th><th>Item</th><th>Godown</th><th>Direction</th><th class="text-center">Qty</th><th>Notes</th><th class="text-right">Actions</th></tr>
            </thead>
            <tbody>
              ${
                filtered.length === 0
                  ? `<tr><td colspan="7" class="py-8 text-center text-slate-500">No inter-godown transfers match your filters.</td></tr>`
                  : filtered
                      .map(
                        (tr) => `
                        <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/50">
                          <td>${esc(String(tr.created_at || '').slice(0, 16).replace('T', ' '))}</td>
                          <td class="font-semibold">${esc(tr.products?.model_name || `SKU #${tr.product_id}`)}</td>
                          <td>${esc(tr.godowns?.name || '-')}</td>
                          <td><span class="px-2 py-0.5 rounded surface-muted text-[10px] font-bold">${esc(tr.direction)}</span></td>
                          <td class="text-center font-bold">${tr.qty}</td>
                          <td class="text-slate-500">${esc(tr.notes || '—')}</td>
                          <td class="text-right whitespace-nowrap space-x-1">
                            <button data-id="${tr.id}" type="button" class="tr-view surface-muted px-2 py-1 rounded font-semibold hover:border-indigo-400">View</button>
                            ${canTransferReverse ? `<button data-id="${tr.id}" type="button" class="tr-edit surface-muted px-2 py-1 rounded font-semibold text-amber-700 dark:text-amber-300">Edit</button><button data-id="${tr.id}" type="button" class="tr-del surface-muted px-2 py-1 rounded font-semibold text-rose-700 dark:text-rose-300">Delete</button>` : ''}
                          </td>
                        </tr>`
                      )
                      .join('')
              }
            </tbody>
          </table>
        </div>`;

      const trInp = document.getElementById('tr-item-inp');
      if (trInp) {
        trInp.addEventListener('input', () => { transferSearchText = trInp.value; selectedTransferProd = null; });
        bindLiveProductSearch(trInp, catalog, (prod) => {
          selectedTransferProd = prod;
          transferSearchText = `${prod.model_name} [${prod.sku_barcode || ''}]`;
          trInp.value = transferSearchText;
          document.getElementById('tr-qty-inp')?.focus();
          document.getElementById('tr-qty-inp')?.select();
        });
      }

      document.getElementById('tr-gd-sel')?.addEventListener('change', (e) => { transferGodownId = e.target.value; });
      document.getElementById('tr-dir-sel')?.addEventListener('change', (e) => { transferDirection = e.target.value; });
      document.getElementById('tr-qty-inp')?.addEventListener('change', (e) => { transferQty = Math.max(1, parseInt(e.target.value, 10) || 1); });
      document.getElementById('tr-note-inp')?.addEventListener('input', (e) => { transferNote = e.target.value; });

      document.getElementById('btn-post-transfer')?.addEventListener('click', async () => {
        const rawTxt = (document.getElementById('tr-item-inp')?.value || '').trim().toLowerCase();
        const prod = selectedTransferProd || catalog.find(
          (p) => `${p.model_name} [${p.sku_barcode}]`.toLowerCase() === rawTxt || String(p.sku_barcode || '').toLowerCase() === rawTxt || String(p.model_name || '').toLowerCase() === rawTxt
        );
        if (!prod) return alert('Select a valid item from the live search dropdown.');

        const gdId = Number(transferGodownId);
        const dir = transferDirection;
        const qty = Math.max(1, parseInt(document.getElementById('tr-qty-inp')?.value, 10) || 1);
        const note = (document.getElementById('tr-note-inp')?.value || '').trim() || `Transferred by ${session?.role || 'STAFF'}`;

        if (supabase && isConfigured()) {
          const { error } = await supabase.rpc('process_godown_transfer', {
            p_godown_id: gdId,
            p_product_id: prod.id,
            p_qty: qty,
            p_direction: dir,
            p_notes: note
          });
          if (error) return alert(`Transfer failed: ${error.message}`);
        }

        alert(`Transferred ${qty} pcs of ${prod.model_name} (${dir}).`);
        selectedTransferProd = null;
        transferSearchText = '';
        transferQty = 1;
        transferNote = '';
        if (typeof refreshCatalog === 'function') await refreshCatalog();
        await loadGodownData();
        render();
      });

      document.getElementById('tr-f-q')?.addEventListener('input', (e) => { trQuery = e.target.value; render(); restoreInputFocus('tr-f-q'); });
      document.getElementById('tr-f-gd')?.addEventListener('change', (e) => { trGodownFilter = e.target.value; render(); });
      document.getElementById('tr-f-dir')?.addEventListener('change', (e) => { trDirFilter = e.target.value; render(); });
      document.getElementById('tr-f-from')?.addEventListener('change', (e) => { trFrom = e.target.value; render(); });
      document.getElementById('tr-f-to')?.addEventListener('change', (e) => { trTo = e.target.value; render(); });

      body.querySelectorAll('.tr-view').forEach((b) => b.addEventListener('click', () => {
        const tr = transfers.find((x) => String(x.id) === String(b.dataset.id));
        if (!tr) return;
        window.vtelOpenModal(`Transfer #${tr.id}`, `
          <div class="section-box grid grid-cols-2 gap-2.5">
            <div><span class="text-slate-500">Item:</span> <strong>${esc(tr.products?.model_name || tr.product_id)}</strong></div>
            <div><span class="text-slate-500">Godown:</span> <strong>${esc(tr.godowns?.name || tr.godown_id)}</strong></div>
            <div><span class="text-slate-500">Direction:</span> <strong>${esc(tr.direction)}</strong></div>
            <div><span class="text-slate-500">Qty:</span> <strong>${tr.qty} pcs</strong></div>
            <div class="col-span-2"><span class="text-slate-500">Date:</span> <strong>${esc(String(tr.created_at || '').slice(0, 16).replace('T', ' '))}</strong></div>
            <div class="col-span-2"><span class="text-slate-500">Notes:</span> <strong>${esc(tr.notes || '—')}</strong></div>
          </div>`);
      }));
      body.querySelectorAll('.tr-edit').forEach((b) => b.addEventListener('click', async () => {
        const tr = transfers.find((x) => String(x.id) === String(b.dataset.id));
        if (!tr) return;
        const nextNote = prompt('Edit transfer reference note:', tr.notes || '');
        if (nextNote === null) return;
        if (supabase && isConfigured()) {
          const { error } = await safeUpdate('godown_transfers', tr.id, { notes: nextNote.trim() });
          if (error) return alert(error.message);
        }
        await loadGodownData();
        render();
      }));
      body.querySelectorAll('.tr-del').forEach((b) => b.addEventListener('click', async () => {
        const tr = transfers.find((x) => String(x.id) === String(b.dataset.id));
        if (!tr || !confirm(`Reverse & delete transfer #${tr.id} (${tr.qty} pcs)?`)) return;
        const reverseDir = tr.direction === 'GODOWN_TO_SHELF' ? 'SHELF_TO_GODOWN' : 'GODOWN_TO_SHELF';
        if (supabase && isConfigured()) {
          const { error: revErr } = await supabase.rpc('process_godown_transfer', {
            p_godown_id: tr.godown_id,
            p_product_id: tr.product_id,
            p_qty: tr.qty,
            p_direction: reverseDir,
            p_notes: `REVERSAL OF TRANSFER #${tr.id}`
          });
          if (revErr) return alert(`Reversal failed: ${revErr.message}`);
          await supabase.from('godown_transfers').delete().eq('id', tr.id);
        }
        if (typeof refreshCatalog === 'function') await refreshCatalog();
        await loadGodownData();
        render();
      }));
    }

    // =========================================================================
    // TAB 3: SMART AUTO-REORDER ENGINE (Category-Grouped + Filters)
    // =========================================================================
    else if (activeTab === 'REORDER') {
      const allBase = catalog
        .filter((p) => !excludedReorderIds.has(Number(p.id)))
        .map((p) => {
          const stk = num(p.actual_stock_qty ?? p.stock_qty, 0);
          const ov = customReorderOverrides[p.id];
          const minQty = ov?.min_qty ?? num(p.min_stock_level, 3);
          const orderQty = ov?.order_qty ?? Math.max(0, minQty * 2 - stk);
          const isManual = includedManualIds.has(Number(p.id));
          return { ...p, _stk: stk, _minQty: minQty, _orderQty: orderQty, _isManual: isManual };
        })
        .filter((p) => (p._isManual || p._stk <= p._minQty) && p._orderQty > 0);

      const allCats = Array.from(new Set(allBase.map((p) => String(p.category || 'UNCATEGORIZED').toUpperCase()))).sort();
      const allBrands = Array.from(new Set(allBase.map((p) => String(p.company || 'OTHER').toUpperCase()))).sort();

      const filtered = allBase.filter((p) => {
        if (reorderCatFilter !== 'ALL' && String(p.category || 'UNCATEGORIZED').toUpperCase() !== reorderCatFilter) return false;
        if (reorderBrandFilter !== 'ALL' && String(p.company || 'OTHER').toUpperCase() !== reorderBrandFilter) return false;
        if (reorderStockFilter === 'OUT' && p._stk > 0) return false;
        if (reorderStockFilter === 'LOW' && (p._stk <= 0 || p._stk > p._minQty)) return false;
        if (reorderSearch && !`${p.model_name} ${p.sku_barcode} ${p.company} ${p.category}`.toLowerCase().includes(reorderSearch.toLowerCase())) return false;
        return true;
      });

      const grouped = groupByCategory(filtered);
      const estPoCost = round2(filtered.reduce((s, p) => s + p._orderQty * num(p.cost_price), 0));

      body.innerHTML = `
        <div class="grid grid-cols-1 sm:grid-cols-3 gap-3 tabular-nums">
          <div class="kpi-box"><div class="text-[10px] font-bold uppercase text-slate-500">Items to Reorder</div><div class="text-sm font-bold mt-0.5">${filtered.length} SKUs</div></div>
          <div class="kpi-box border-l-rose-500"><div class="text-[10px] font-bold uppercase text-slate-500">Out of Stock (≤0)</div><div class="text-sm font-bold text-rose-600 mt-0.5">${filtered.filter((p) => p._stk <= 0).length} SKUs</div></div>
          <div class="kpi-box border-l-indigo-500"><div class="text-[10px] font-bold uppercase text-slate-500">Estimated PO Cost</div><div class="text-sm font-bold text-indigo-600 dark:text-indigo-400 mt-0.5">₹${money(estPoCost)}</div></div>
        </div>

        <div class="section-box grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-2 items-center">
          <input id="ro-search-inp" value="${esc(reorderSearch)}" placeholder="Search model / barcode / brand..." class="lg:col-span-2 px-3 py-1.5 text-xs" />
          <select id="ro-cat-sel" class="px-2 py-1.5 text-xs font-semibold">
            <option value="ALL">All Categories</option>
            ${allCats.map((c) => `<option value="${esc(c)}" ${reorderCatFilter === c ? 'selected' : ''}>${esc(c)}</option>`).join('')}
          </select>
          <select id="ro-brand-sel" class="px-2 py-1.5 text-xs font-semibold">
            <option value="ALL">All Brands</option>
            ${allBrands.map((b) => `<option value="${esc(b)}" ${reorderBrandFilter === b ? 'selected' : ''}>${esc(b)}</option>`).join('')}
          </select>
          <select id="ro-stk-sel" class="px-2 py-1.5 text-xs font-semibold">
            <option value="ALL" ${reorderStockFilter === 'ALL' ? 'selected' : ''}>All Low / Out</option>
            <option value="OUT" ${reorderStockFilter === 'OUT' ? 'selected' : ''}>Out of Stock (≤0)</option>
            <option value="LOW" ${reorderStockFilter === 'LOW' ? 'selected' : ''}>Low Stock Only</option>
          </select>
          <div class="flex gap-1.5">
            ${canReorderEditExport ? `<button id="btn-ro-add" type="button" class="surface-card px-2.5 py-1.5 rounded-lg font-semibold hover:border-indigo-400 shrink-0">+ Add</button>` : ''}
            ${canReorderEditExport ? `<button id="btn-export-po" type="button" class="flex-1 bg-indigo-600 hover:bg-indigo-700 text-white font-bold px-2.5 py-1.5 rounded-lg shrink-0">Export PO</button>` : ''}
          </div>
        </div>

        ${excludedReorderIds.size > 0 ? `<div class="text-right"><button id="btn-ro-restore" type="button" class="text-[11px] font-semibold text-indigo-600 dark:text-indigo-400 underline">Restore ${excludedReorderIds.size} excluded item(s)</button></div>` : ''}

        <div class="space-y-4">
          ${
            grouped.length === 0
              ? `<div class="section-box text-center text-slate-500 py-8">No items match your reorder filters!</div>`
              : grouped
                  .map(
                    (g) => `
                  <div class="table-shell overflow-x-auto">
                    <div class="px-3.5 py-2 bg-indigo-50/90 dark:bg-indigo-950/60 border-b border-slate-200 dark:border-slate-700 flex justify-between items-center">
                      <span class="font-bold text-indigo-700 dark:text-indigo-300">${esc(g.category)}</span>
                      <span class="text-[11px] font-semibold text-slate-500">${g.rows.length} item(s)</span>
                    </div>
                    <table class="text-xs text-left tabular-nums">
                      <thead>
                        <tr><th>Barcode</th><th>Model Name</th><th>Brand</th><th class="text-center">Current Stk</th><th class="text-center">Min Level</th><th class="text-center">Order Qty</th><th class="text-right">Est. Cost</th><th class="text-right">Actions</th></tr>
                      </thead>
                      <tbody>
                        ${g.rows
                          .map(
                            (p) => `
                            <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/50">
                              <td class="font-mono text-[11px]">${esc(p.sku_barcode || '-')}</td>
                              <td class="font-semibold">${esc(p.model_name)}</td>
                              <td>${esc(p.company || '—')}</td>
                              <td class="text-center font-bold ${p._stk <= 0 ? 'text-rose-600' : 'text-amber-600'}">${p._stk}</td>
                              <td class="text-center">${p._minQty}</td>
                              <td class="text-center font-bold text-indigo-600 dark:text-indigo-400">${p._orderQty}</td>
                              <td class="text-right">₹${money(p._orderQty * num(p.cost_price))}</td>
                              <td class="text-right whitespace-nowrap space-x-1">
                                <button data-id="${p.id}" type="button" class="ro-view surface-muted px-2 py-1 rounded font-semibold">View</button>
                                ${canReorderEditExport ? `<button data-id="${p.id}" type="button" class="ro-edit surface-muted px-2 py-1 rounded font-semibold text-amber-700 dark:text-amber-300">Edit</button><button data-id="${p.id}" type="button" class="ro-del surface-muted px-2 py-1 rounded font-semibold text-rose-700 dark:text-rose-300">Delete</button>` : ''}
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

      document.getElementById('ro-search-inp')?.addEventListener('input', (e) => { reorderSearch = e.target.value; render(); restoreInputFocus('ro-search-inp'); });
      document.getElementById('ro-cat-sel')?.addEventListener('change', (e) => { reorderCatFilter = e.target.value; render(); });
      document.getElementById('ro-brand-sel')?.addEventListener('change', (e) => { reorderBrandFilter = e.target.value; render(); });
      document.getElementById('ro-stk-sel')?.addEventListener('change', (e) => { reorderStockFilter = e.target.value; render(); });
      document.getElementById('btn-ro-add')?.addEventListener('click', openAddManualReorderModal);
      document.getElementById('btn-ro-restore')?.addEventListener('click', () => { excludedReorderIds.clear(); render(); });

      body.querySelectorAll('.ro-view').forEach((b) => b.addEventListener('click', () => {
        const p = filtered.find((x) => String(x.id) === String(b.dataset.id));
        if (!p) return;
        window.vtelOpenModal(`Reorder Item: ${p.model_name}`, `
          <div class="section-box grid grid-cols-2 gap-2.5">
            <div><span class="text-slate-500">Barcode:</span> <strong class="font-mono">${esc(p.sku_barcode || '-')}</strong></div>
            <div><span class="text-slate-500">Category:</span> <strong>${esc(p.category || 'UNCATEGORIZED')}</strong></div>
            <div><span class="text-slate-500">Current Stock:</span> <strong>${p._stk} pcs</strong></div>
            <div><span class="text-slate-500">Min Level:</span> <strong>${p._minQty} pcs</strong></div>
            <div><span class="text-slate-500">Suggested Order:</span> <strong class="text-indigo-600">${p._orderQty} pcs</strong></div>
            <div><span class="text-slate-500">Est. Line Cost:</span> <strong>₹${money(p._orderQty * num(p.cost_price))}</strong></div>
          </div>`);
      }));
      body.querySelectorAll('.ro-edit').forEach((b) => b.addEventListener('click', () => {
        const p = filtered.find((x) => String(x.id) === String(b.dataset.id));
        if (!p) return;
        window.vtelOpenModal(`Edit Reorder Target: ${p.model_name}`, `
          <div class="grid grid-cols-2 gap-3">
            <div><label class="font-semibold">Min Stock Level</label><input id="re-min" type="number" min="0" value="${p._minQty}" class="w-full mt-1 p-2" /></div>
            <div><label class="font-semibold">Order Qty *</label><input id="re-qty" type="number" min="1" value="${p._orderQty}" class="w-full mt-1 p-2 font-bold" /></div>
          </div>
          <button id="re-save" type="button" class="w-full bg-indigo-600 text-white font-bold py-2 rounded-lg">Update Order Qty</button>`);
        document.getElementById('re-save')?.addEventListener('click', () => {
          customReorderOverrides[p.id] = {
            min_qty: Math.max(0, parseInt(document.getElementById('re-min').value, 10) || 0),
            order_qty: Math.max(1, parseInt(document.getElementById('re-qty').value, 10) || 1)
          };
          window.vtelCloseModal();
          render();
        });
      }));
      body.querySelectorAll('.ro-del').forEach((b) => b.addEventListener('click', () => {
        const id = Number(b.dataset.id);
        excludedReorderIds.add(id);
        includedManualIds.delete(id);
        render();
      }));
      document.getElementById('btn-export-po')?.addEventListener('click', () => {
        if (!globalThis.XLSX) return alert('SheetJS library not loaded.');
        const rows = filtered.map((p) => ({
          Category: p.category,
          Brand: p.company || '',
          Barcode: p.sku_barcode,
          Model_Name: p.model_name,
          Current_Stock: p._stk,
          Min_Level: p._minQty,
          Order_Qty: p._orderQty,
          Unit_Cost: num(p.cost_price),
          Est_Total: round2(p._orderQty * num(p.cost_price))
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
// 2. BUSINESS HEALTH REPORTS & 5-SHEET EXECUTIVE PACK (Scope & FY Aware)
// ============================================================================
export async function renderCorporateReportsWorkspace(
  ws,
  { session, appSettings = {}, bookScope = null, activeFy = null, onSettingsUpdated, onNavigate }
) {
  const effectiveScope = bookScope || getEffectiveBookScope(session, appSettings);
  const fyInfo = getFyBounds(activeFy || appSettings.active_fy || '2026-27');

  const canHealthKpi = hasFeatureAccess(session, 'reports.health_kpi', appSettings) || session?.role === 'ADMIN';
  const canCatVal = hasFeatureAccess(session, 'reports.category_valuation', appSettings) || session?.role === 'ADMIN';
  const canExecXlsx = hasFeatureAccess(session, 'reports.executive_xlsx', appSettings) || session?.role === 'ADMIN';
  const canRolloverEdit =
    hasFeatureAccess(session, 'reports.fy_rollover_edit', appSettings) ||
    hasFeatureAccess(session, 'reports.fy_rollover_execute', appSettings) ||
    session?.role === 'ADMIN';

  if (!canHealthKpi && !canCatVal && !canExecXlsx && !canRolloverEdit) {
    ws.innerHTML = `
      <div class="surface-card rounded-xl p-6 text-xs border-2 border-amber-300 dark:border-amber-700">
        <div class="font-bold text-amber-700 dark:text-amber-300 text-sm">Access Restricted</div>
        <p class="text-slate-600 dark:text-slate-300 mt-1">Your role (${esc(session?.role || 'GUEST')}) does not have access to Business Health Reports.</p>
      </div>`;
    return;
  }

  let products = [];
  let customers = [];
  let suppliers = [];
  let invoices = [];
  let gstInvoices = [];
  let catSearch = '';
  let catStockSort = 'VAL_DESC';

  if (supabase && isConfigured()) {
    const [pRes, cRes, sRes, iRes, gRes] = await Promise.all([
      supabase.from('products').select('*').limit(10000),
      supabase.from('customers').select('*').limit(3000),
      supabase.from('suppliers').select('*').limit(1500),
      supabase.from('invoices').select('*').order('created_at', { ascending: false }).limit(1000),
      supabase.from('gst_invoices').select('*').order('invoice_date', { ascending: false }).limit(1000)
    ]);
    products = pRes.data || [];
    customers = cRes.data || [];
    suppliers = sRes.data || [];
    invoices = iRes.data || [];
    gstInvoices = gRes.data || [];
  }

  const getScopedQty = (p) => {
    const actual = Math.max(0, num(p.actual_stock_qty ?? p.stock_qty, 0));
    const hasStatCol = p.statutory_stock_qty !== undefined && p.statutory_stock_qty !== null;
    const stat = hasStatCol
      ? Math.max(0, num(p.statutory_stock_qty, 0))
      : String(p.tax_category || 'NON_GST').toUpperCase() !== 'NON_GST'
      ? actual
      : 0;
    if (effectiveScope === 'GST_STATUTORY') return stat;
    if (effectiveScope === 'NON_GST') return Math.max(0, actual - stat);
    return actual;
  };

  const activeSalesCombined = invoices.filter(
    (i) => !String(i.last_edit_reason || '').startsWith('VOIDED:') && inFy(i.created_at, fyInfo)
  );
  const activeSalesGst = gstInvoices.filter(
    (i) => i.status !== 'VOID' && inFy(i.invoice_date || i.created_at, fyInfo)
  );

  const combinedSalesTotal = round2(activeSalesCombined.reduce((s, i) => s + num(i.net_payable), 0));
  const gstSalesTotal = round2(activeSalesGst.reduce((s, i) => s + num(i.gst_grand_total), 0));
  const totalSales =
    effectiveScope === 'GST_STATUTORY'
      ? gstSalesTotal
      : effectiveScope === 'NON_GST'
      ? round2(Math.max(0, combinedSalesTotal - gstSalesTotal))
      : combinedSalesTotal;

  const totalStockValue = round2(products.reduce((s, p) => s + getScopedQty(p) * num(p.cost_price), 0));

  const scopedCustomers =
    effectiveScope === 'GST_STATUTORY'
      ? customers.filter((c) => isValidGstin(c.gstin))
      : effectiveScope === 'NON_GST'
      ? customers.filter((c) => !isValidGstin(c.gstin))
      : customers;
  const scopedSuppliers =
    effectiveScope === 'GST_STATUTORY'
      ? suppliers.filter((s) => isValidGstin(s.gstin))
      : effectiveScope === 'NON_GST'
      ? suppliers.filter((s) => !isValidGstin(s.gstin))
      : suppliers;

  const totalReceivables = round2(scopedCustomers.reduce((s, c) => s + Math.max(0, num(c.current_balance)), 0));
  const totalPayables = round2(scopedSuppliers.reduce((s, sp) => s + Math.max(0, num(sp.current_payable)), 0));

  const allCats = groupByCategory(products).map((g) => {
    const units = g.rows.reduce((s, p) => s + getScopedQty(p), 0);
    const val = round2(g.rows.reduce((s, p) => s + getScopedQty(p) * num(p.cost_price), 0));
    const lowCount = g.rows.filter((p) => getScopedQty(p) <= num(p.min_stock_level, 3)).length;
    return { category: g.category, skuCount: g.rows.length, units, val, lowCount, rows: g.rows };
  });

  const lowStockRows = products
    .filter((p) => num(p.actual_stock_qty ?? p.stock_qty, 0) <= num(p.min_stock_level, 3))
    .map((p) => ({
      Category: p.category || 'UNCATEGORIZED',
      Barcode: p.sku_barcode || '',
      Model_Name: p.model_name || '',
      Current_Stock: num(p.actual_stock_qty ?? p.stock_qty, 0),
      Min_Level: num(p.min_stock_level, 3),
      Unit_Cost: num(p.cost_price, 0)
    }));

  const draw = () => {
    const filteredCats = allCats
      .filter((c) => !catSearch || c.category.toLowerCase().includes(catSearch.toLowerCase()))
      .sort((a, b) => {
        if (catStockSort === 'NAME_ASC') return a.category.localeCompare(b.category);
        if (catStockSort === 'UNITS_DESC') return b.units - a.units;
        return b.val - a.val;
      });

    ws.innerHTML = `
      <div class="surface-card rounded-xl p-5 space-y-5 text-xs">
        <div class="flex flex-wrap justify-between items-center gap-2 pb-3 border-b border-slate-200 dark:border-slate-700">
          <div>
            <div class="flex flex-wrap items-center gap-2">
              <h2 class="font-bold text-base text-indigo-600 dark:text-indigo-400">Business Health Reports &amp; Period-End Rollover</h2>
              <span class="px-2 py-0.5 rounded border text-[10px] font-bold ${scopeBadgeClasses(effectiveScope)}">${esc(scopeLabel(effectiveScope))}</span>
              <span class="px-2 py-0.5 rounded surface-muted text-[10px] font-bold">FY ${esc(fyInfo.fy)}</span>
            </div>
            <p class="text-[11px] text-slate-500 mt-0.5">Live valuation, receivables/payables snapshot, and 5-sheet Executive Excel pack.</p>
          </div>
          <div class="flex flex-wrap gap-2">
            ${canExecXlsx ? `<button id="btn-exec-xlsx" type="button" class="bg-indigo-600 hover:bg-indigo-700 text-white font-bold px-3.5 py-2 rounded-lg">Download 5-Sheet Executive Pack (.xlsx)</button>` : ''}
            ${canRolloverEdit ? `<button id="btn-open-rollover" type="button" class="surface-muted font-semibold px-3 py-2 rounded-lg hover:border-indigo-400">Edit Statutory / FY Rollover</button>` : ''}
            ${canRolloverEdit ? `<button id="btn-period-lock" type="button" class="surface-muted font-semibold px-3 py-2 rounded-lg hover:border-amber-400">Lock Period Date</button>` : ''}
          </div>
        </div>

        ${
          canHealthKpi
            ? `<div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 tabular-nums">
                <div class="kpi-box">
                  <div class="text-[10px] font-bold uppercase text-slate-500">FY ${esc(fyInfo.fy)} Sales (${effectiveScope === 'NON_GST' ? 'Est. Split' : 'Active'})</div>
                  <div class="text-base font-extrabold mt-0.5">₹${money(totalSales)}</div>
                </div>
                <div class="kpi-box border-l-emerald-500">
                  <div class="text-[10px] font-bold uppercase text-slate-500">Closing Stock Valuation</div>
                  <div class="text-base font-extrabold text-emerald-600 mt-0.5">₹${money(totalStockValue)}</div>
                </div>
                <div class="kpi-box border-l-amber-500">
                  <div class="text-[10px] font-bold uppercase text-slate-500">Receivables (${scopedCustomers.length} Parties)</div>
                  <div class="text-base font-extrabold text-amber-600 mt-0.5">₹${money(totalReceivables)}</div>
                </div>
                <div class="kpi-box border-l-rose-500">
                  <div class="text-[10px] font-bold uppercase text-slate-500">Payables (${scopedSuppliers.length} Suppliers)</div>
                  <div class="text-base font-extrabold text-rose-600 mt-0.5">₹${money(totalPayables)}</div>
                </div>
              </div>`
            : ''
        }

        ${
          canCatVal
            ? `<div class="space-y-3">
                <div class="section-box flex flex-wrap justify-between items-center gap-2">
                  <div class="font-bold text-slate-700 dark:text-slate-200">Category-Wise Stock Valuation (${filteredCats.length})</div>
                  <div class="flex flex-wrap items-center gap-2">
                    <input id="rep-cat-search" value="${esc(catSearch)}" placeholder="Search category..." class="px-3 py-1.5 text-xs w-48" />
                    <select id="rep-cat-sort" class="px-2 py-1.5 text-xs font-semibold">
                      <option value="VAL_DESC" ${catStockSort === 'VAL_DESC' ? 'selected' : ''}>Value High → Low</option>
                      <option value="UNITS_DESC" ${catStockSort === 'UNITS_DESC' ? 'selected' : ''}>Units High → Low</option>
                      <option value="NAME_ASC" ${catStockSort === 'NAME_ASC' ? 'selected' : ''}>Category A → Z</option>
                    </select>
                  </div>
                </div>

                <div class="table-shell overflow-x-auto">
                  <table class="text-xs text-left tabular-nums">
                    <thead>
                      <tr>
                        <th>Product Category</th>
                        <th class="text-center">Active SKUs</th>
                        <th class="text-center">Scoped Units</th>
                        <th class="text-center">Low-Stock SKUs</th>
                        <th class="text-right">Stock Cost Value (₹)</th>
                        <th class="text-right">Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      ${
                        filteredCats.length === 0
                          ? `<tr><td colspan="6" class="py-6 text-center text-slate-500">No categories found.</td></tr>`
                          : filteredCats
                              .map(
                                (c) => `
                                <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/50">
                                  <td class="font-bold">${esc(c.category)}</td>
                                  <td class="text-center">${c.skuCount}</td>
                                  <td class="text-center">${c.units}</td>
                                  <td class="text-center ${c.lowCount > 0 ? 'text-rose-600 font-semibold' : ''}">${c.lowCount}</td>
                                  <td class="text-right font-bold">₹${money(c.val)}</td>
                                  <td class="text-right">
                                    <button data-cat="${esc(c.category)}" type="button" class="rep-cat-view surface-muted px-2.5 py-1 rounded font-semibold hover:border-indigo-400">View</button>
                                  </td>
                                </tr>`
                              )
                              .join('')
                      }
                    </tbody>
                  </table>
                </div>
              </div>`
            : ''
        }
      </div>`;

    document.getElementById('rep-cat-search')?.addEventListener('input', (e) => { catSearch = e.target.value; draw(); restoreInputFocus('rep-cat-search'); });
    document.getElementById('rep-cat-sort')?.addEventListener('change', (e) => { catStockSort = e.target.value; draw(); });

    ws.querySelectorAll('.rep-cat-view').forEach((b) =>
      b.addEventListener('click', () => {
        const cat = allCats.find((x) => x.category === b.dataset.cat);
        if (!cat) return;
        let q = '';
        const drawDrill = () => {
          const rows = cat.rows.filter((p) => !q || `${p.model_name} ${p.sku_barcode || ''}`.toLowerCase().includes(q.toLowerCase()));
          window.vtelOpenModal(
            `Category Stock Breakdown: ${cat.category} (${rows.length})`,
            `
            <input id="rep-drill-q" value="${esc(q)}" placeholder="Filter model or barcode..." class="w-full px-3 py-1.5 text-xs" />
            <div class="table-shell max-h-[55vh] overflow-y-auto">
              <table class="text-xs text-left tabular-nums">
                <thead><tr><th>Barcode</th><th>Model</th><th class="text-center">Qty</th><th class="text-right">Cost</th><th class="text-right">Valuation</th></tr></thead>
                <tbody>
                  ${rows.slice(0, 150).map((p) => {
                    const qty = getScopedQty(p);
                    const cost = num(p.cost_price, 0);
                    return `<tr><td class="font-mono text-[11px]">${esc(p.sku_barcode)}</td><td class="font-semibold">${esc(p.model_name)}</td><td class="text-center">${qty}</td><td class="text-right">₹${money(cost)}</td><td class="text-right font-bold">₹${money(qty * cost)}</td></tr>`;
                  }).join('')}
                </tbody>
              </table>
            </div>`
          );
          document.getElementById('rep-drill-q')?.addEventListener('input', (e) => { q = e.target.value; drawDrill(); restoreInputFocus('rep-drill-q'); });
        };
        drawDrill();
      })
    );

    document.getElementById('btn-exec-xlsx')?.addEventListener('click', () => {
      if (!globalThis.XLSX) return alert('SheetJS library not loaded.');
      const wb = globalThis.XLSX.utils.book_new();
      globalThis.XLSX.utils.book_append_sheet(
        wb,
        globalThis.XLSX.utils.json_to_sheet([
          { Metric: 'Book Scope', Value: scopeLabel(effectiveScope) },
          { Metric: 'Financial Year', Value: `FY ${fyInfo.fy}` },
          { Metric: 'FY Sales Volume', Value: totalSales },
          { Metric: 'Closing Stock Valuation', Value: totalStockValue },
          { Metric: 'Customer Receivables', Value: totalReceivables },
          { Metric: 'Supplier Payables', Value: totalPayables }
        ]),
        'Executive_KPIs'
      );
      globalThis.XLSX.utils.book_append_sheet(
        wb,
        globalThis.XLSX.utils.json_to_sheet(
          allCats.map((c) => ({ Category: c.category, Active_SKUs: c.skuCount, Units: c.units, Low_Stock_SKUs: c.lowCount, Cost_Value: c.val }))
        ),
        'Category_Valuation'
      );
      globalThis.XLSX.utils.book_append_sheet(
        wb,
        globalThis.XLSX.utils.json_to_sheet(lowStockRows.length ? lowStockRows : [{ Note: 'No low stock items' }]),
        'Low_Stock_Reorder'
      );
      globalThis.XLSX.utils.book_append_sheet(
        wb,
        globalThis.XLSX.utils.json_to_sheet(
          scopedCustomers.map((c) => ({ Shop_Name: c.shop_name, Phone: c.phone, Tier: c.customer_type, GSTIN: c.gstin || '', Balance: num(c.current_balance) }))
        ),
        'Customer_Receivables'
      );
      globalThis.XLSX.utils.book_append_sheet(
        wb,
        globalThis.XLSX.utils.json_to_sheet(
          scopedSuppliers.map((s) => ({ Supplier: supName(s), Location: s.market_location || '', GSTIN: s.gstin || '', Payable: num(s.current_payable) }))
        ),
        'Supplier_Payables'
      );
      globalThis.XLSX.writeFile(wb, `VTEL_EXECUTIVE_PACK_${effectiveScope}_${fyInfo.fy}.xlsx`);
    });

    document.getElementById('btn-open-rollover')?.addEventListener('click', () => {
      if (typeof onNavigate === 'function') {
        onNavigate('accounts', { initialTab: 'OPENING_ROLLOVER' });
      }
    });

    document.getElementById('btn-period-lock')?.addEventListener('click', async () => {
      const lockDate = prompt(
        'Set Period Lock Date (YYYY-MM-DD). Vouchers on or before this date will be locked:',
        appSettings.gst_filing_lock_date || new Date().toISOString().slice(0, 10)
      );
      if (!lockDate) return;
      const saved = await saveAppSettings({ gst_filing_lock_date: lockDate.trim() });
      if (typeof onSettingsUpdated === 'function') onSettingsUpdated({ ...appSettings, ...saved });
      alert(`Period locked through ${lockDate.trim()}.`);
    });
  };

  draw();
}

// ============================================================================
// 3. ADMIN SETTINGS EXTENSION PANEL (PRICE MATRIX & COUNTER PRINT CUSTOMIZER)
// ============================================================================
export async function renderAdminBatchBSettingsPanel(mountEl, { appSettings = {}, onSettingsUpdated }) {
  if (!mountEl) return;

  let matrixRows = [];
  let customers = [];
  let mxQuery = '';
  let mxCatFilter = 'ALL';

  async function loadMatrixData() {
    if (!supabase || !isConfigured()) return;
    try {
      const [mRes, cRes] = await Promise.all([
        supabase.from('customer_category_prices').select('*, customers(shop_name, phone)').order('id', { ascending: false }),
        supabase.from('customers').select('id, shop_name, phone').order('shop_name').limit(2000)
      ]);
      matrixRows = mRes.data || [];
      customers = cRes.data || [];
    } catch {}
  }

  await loadMatrixData();

  const priceNames = appSettings.price_list_names || {
    DEFAULT: 'Default Price',
    TRADE_A: 'Super Distributors',
    TRADE_B: 'Micro Distributors',
    TRADE_C: 'Gold Customers',
    TRADE_D: 'Silver Customers',
    RETAIL: 'Retail Customers'
  };

  function openMatrixFormModal(existing = null) {
    const isEdit = Boolean(existing);
    window.vtelOpenModal(
      isEdit ? 'Edit Customer-Category Price Override' : 'Add Customer-Category Price Override',
      `
      <div class="space-y-3">
        <div>
          <label class="font-semibold">Customer *</label>
          <select id="mx-cust" class="w-full mt-1 p-2" ${isEdit ? 'disabled' : ''}>
            ${customers.map((c) => `<option value="${c.id}" ${Number(existing?.customer_id) === Number(c.id) ? 'selected' : ''}>${esc(c.shop_name)} (${esc(c.phone)})</option>`).join('')}
          </select>
        </div>
        <div>
          <label class="font-semibold">Item Category *</label>
          <input id="mx-cat" value="${esc(existing?.item_category || 'COMBO')}" placeholder="e.g. COMBO / BATTERY / FRAME" class="w-full mt-1 p-2 uppercase" />
        </div>
        <div>
          <label class="font-semibold">Price List Tier *</label>
          <select id="mx-tier" class="w-full mt-1 p-2">
            ${['DEFAULT', 'TRADE_A', 'TRADE_B', 'TRADE_C', 'TRADE_D', 'RETAIL']
              .map((t) => `<option value="${t}" ${(existing?.price_tier || 'TRADE_A') === t ? 'selected' : ''}>${esc(priceNames[t] || t)}</option>`)
              .join('')}
          </select>
        </div>
        <button id="mx-save-btn" type="button" class="w-full bg-indigo-600 hover:bg-indigo-700 text-white font-bold py-2 rounded-lg">${isEdit ? 'Save Changes' : 'Save Price Rule'}</button>
      </div>`
    );

    document.getElementById('mx-save-btn')?.addEventListener('click', async () => {
      const customer_id = isEdit ? Number(existing.customer_id) : Number(document.getElementById('mx-cust').value);
      const item_category = document.getElementById('mx-cat').value.trim().toUpperCase();
      const price_tier = document.getElementById('mx-tier').value;
      if (!item_category) return alert('Item Category is required.');

      if (supabase && isConfigured()) {
        const res = isEdit
          ? await safeUpdate('customer_category_prices', existing.id, { item_category, price_tier })
          : await supabase.from('customer_category_prices').upsert({ customer_id, item_category, price_tier });
        if (res.error) return alert(res.error.message);
      }
      window.vtelCloseModal();
      await loadMatrixData();
      drawPanel();
    });
  }

  function drawPanel() {
    const mxCats = Array.from(new Set(matrixRows.map((r) => String(r.item_category || '').toUpperCase()).filter(Boolean))).sort();
    const filtered = matrixRows.filter((r) => {
      if (mxCatFilter !== 'ALL' && String(r.item_category || '').toUpperCase() !== mxCatFilter) return false;
      if (mxQuery && !`${r.customers?.shop_name || ''} ${r.item_category || ''} ${r.price_tier || ''}`.toLowerCase().includes(mxQuery.toLowerCase())) return false;
      return true;
    });

    mountEl.innerHTML = `
      <div class="space-y-4">
        <!-- CUSTOMER-CATEGORY PRICE MATRIX -->
        <div class="section-box space-y-3">
          <div class="flex flex-wrap justify-between items-center gap-2">
            <div>
              <h3 class="font-bold text-slate-700 dark:text-slate-200">Customer-Category Price Tier Matrix (${filtered.length})</h3>
              <p class="text-[11px] text-slate-500">Assign special category price lists to specific customers (e.g., Trade A for COMBO, Trade B for BATTERY).</p>
            </div>
            <div class="flex flex-wrap items-center gap-2">
              <input id="mx-q" value="${esc(mxQuery)}" placeholder="Search customer / category..." class="px-2.5 py-1.5 text-xs w-44" />
              <select id="mx-cat-f" class="px-2 py-1.5 text-xs font-semibold">
                <option value="ALL">All Categories</option>
                ${mxCats.map((c) => `<option value="${esc(c)}" ${mxCatFilter === c ? 'selected' : ''}>${esc(c)}</option>`).join('')}
              </select>
              <button id="btn-add-matrix" type="button" class="bg-indigo-600 hover:bg-indigo-700 text-white font-semibold px-3 py-1.5 rounded-lg">+ Add Rule</button>
            </div>
          </div>

          <div class="table-shell overflow-x-auto">
            <table class="text-xs text-left">
              <thead><tr><th>Customer</th><th>Item Category</th><th>Assigned Tier</th><th class="text-right">Actions</th></tr></thead>
              <tbody>
                ${
                  filtered.length === 0
                    ? `<tr><td colspan="4" class="py-4 text-center text-slate-500">No customer-category overrides configured.</td></tr>`
                    : filtered
                        .map(
                          (r) => `
                          <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/50">
                            <td class="font-semibold">${esc(r.customers?.shop_name || `Customer #${r.customer_id}`)}</td>
                            <td>${esc(r.item_category)}</td>
                            <td><span class="px-2 py-0.5 rounded surface-muted font-bold text-[10px]">${esc(priceNames[r.price_tier] || r.price_tier)}</span></td>
                            <td class="text-right whitespace-nowrap space-x-1">
                              <button data-id="${r.id}" type="button" class="mx-view surface-muted px-2 py-1 rounded font-semibold">View</button>
                              <button data-id="${r.id}" type="button" class="mx-edit surface-muted px-2 py-1 rounded font-semibold text-amber-700 dark:text-amber-300">Edit</button>
                              <button data-id="${r.id}" type="button" class="mx-del surface-muted px-2 py-1 rounded font-semibold text-rose-700 dark:text-rose-300">Delete</button>
                            </td>
                          </tr>`
                        )
                        .join('')
                }
              </tbody>
            </table>
          </div>
        </div>

        <!-- 80MM COUNTER MEMO QUICK CUSTOMIZER (Separate from GST Print Profile) -->
        <div class="section-box space-y-3">
          <div>
            <h3 class="font-bold text-slate-700 dark:text-slate-200">80mm Counter Memo Tagline &amp; Footer</h3>
            <p class="text-[11px] text-slate-500">Applies only to VTEL Counter Memos &amp; Estimates. Configure GST firm name, GSTIN, address &amp; bank details in Tab 1 (<strong>Shop, GST Print Profile &amp; Books</strong>).</p>
          </div>
          <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div>
              <label class="font-semibold">Counter Receipt Tagline</label>
              <input id="pr-tagline" value="${esc(sanitizeBrand(appSettings.print_header_tagline, 'Wholesale & Retail Mobile Spares'))}" class="w-full mt-1 p-2" />
            </div>
            <div>
              <label class="font-semibold">Counter Receipt Footer Note</label>
              <input id="pr-footer" value="${esc(sanitizeBrand(appSettings.print_footer_note, 'Check combo/display before pasting. No warranty after pasting.'))}" class="w-full mt-1 p-2" />
            </div>
          </div>
          <button id="btn-save-print-cfg" type="button" class="bg-indigo-600 hover:bg-indigo-700 text-white font-semibold px-3.5 py-1.5 rounded-lg">Save Counter Print Text</button>
        </div>
      </div>`;

    document.getElementById('mx-q')?.addEventListener('input', (e) => { mxQuery = e.target.value; drawPanel(); restoreInputFocus('mx-q'); });
    document.getElementById('mx-cat-f')?.addEventListener('change', (e) => { mxCatFilter = e.target.value; drawPanel(); });
    document.getElementById('btn-add-matrix')?.addEventListener('click', () => openMatrixFormModal(null));

    mountEl.querySelectorAll('.mx-view').forEach((b) =>
      b.addEventListener('click', () => {
        const r = matrixRows.find((x) => String(x.id) === String(b.dataset.id));
        if (!r) return;
        window.vtelOpenModal('Price Matrix Rule', `
          <div class="section-box space-y-1.5">
            <div><span class="text-slate-500">Customer:</span> <strong>${esc(r.customers?.shop_name || r.customer_id)}</strong></div>
            <div><span class="text-slate-500">Item Category:</span> <strong>${esc(r.item_category)}</strong></div>
            <div><span class="text-slate-500">Assigned Price Tier:</span> <strong>${esc(priceNames[r.price_tier] || r.price_tier)}</strong></div>
          </div>`);
      })
    );
    mountEl.querySelectorAll('.mx-edit').forEach((b) =>
      b.addEventListener('click', () => {
        const r = matrixRows.find((x) => String(x.id) === String(b.dataset.id));
        if (r) openMatrixFormModal(r);
      })
    );
    mountEl.querySelectorAll('.mx-del').forEach((b) =>
      b.addEventListener('click', async () => {
        if (!confirm('Delete this price matrix override?')) return;
        if (supabase && isConfigured()) {
          await supabase.from('customer_category_prices').delete().eq('id', b.dataset.id);
        }
        await loadMatrixData();
        drawPanel();
      })
    );

    document.getElementById('btn-save-print-cfg')?.addEventListener('click', async () => {
      const saved = await saveAppSettings({
        print_header_tagline: document.getElementById('pr-tagline').value.trim(),
        print_footer_note: document.getElementById('pr-footer').value.trim()
      });
      if (typeof onSettingsUpdated === 'function') onSettingsUpdated({ ...appSettings, ...saved });
      alert('Counter print text saved!');
    });
  }

  drawPanel();
}