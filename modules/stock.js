import { supabase, isConfigured, SUPABASE_URL, SUPABASE_ANON_KEY } from '../config/supabase.js';

// Normalize text for '/' compatible model alias matching
export function normalizeAliasToken(text) {
  return String(text || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

// --- 1. PAGINATED FULL CATALOG LOADER (BYPASSES SUPABASE 1,000-ROW CAP) ---
export async function loadCatalog(role = 'COUNTER') {
  const isStaff = role === 'COUNTER';
  const tableOrView = isStaff ? 'view_pos_catalog' : 'products';
  const PAGE_SIZE = 1000;
  let allRows = [];
  let from = 0;

  if (supabase && isConfigured()) {
    while (true) {
      const { data, error } = await supabase
        .from(tableOrView)
        .select('*')
        .order('model_name', { ascending: true })
        .range(from, from + PAGE_SIZE - 1);

      if (error) throw error;
      const batch = data || [];
      allRows = allRows.concat(batch);
      if (batch.length < PAGE_SIZE) break;
      from += PAGE_SIZE;
    }
    return allRows;
  }

  // Direct REST fallback if SDK client is unavailable
  while (true) {
    const res = await fetch(
      `${SUPABASE_URL}/rest/v1/${tableOrView}?select=*&order=model_name.asc`,
      {
        headers: {
          apikey: SUPABASE_ANON_KEY,
          Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
          Range: `${from}-${from + PAGE_SIZE - 1}`
        }
      }
    );
    if (!res.ok) throw new Error(`Catalog fetch failed: HTTP ${res.status}`);
    const batch = await res.json();
    if (!Array.isArray(batch)) break;
    allRows = allRows.concat(batch);
    if (batch.length < PAGE_SIZE) break;
    from += PAGE_SIZE;
  }

  return allRows;
}

// 1:1 Exact Barcode Resolution (used by Unified Omnibox <45ms USB burst)
export function findProductByBarcode(catalog, barcode) {
  const clean = String(barcode || '').trim().toLowerCase();
  if (!clean) return null;
  return (catalog || []).find(
    (p) => String(p.sku_barcode || '').trim().toLowerCase() === clean
  ) || null;
}

// Direct SKU Text & Alias Search
export function searchDirectSkuCatalog(catalog, query, limit = 30) {
  const raw = String(query || '').trim().toLowerCase();
  if (!raw) return (catalog || []).slice(0, limit);
  const norm = normalizeAliasToken(raw);
  const tokens = raw.split(/\s+/).filter(Boolean);

  return (catalog || [])
    .filter((p) => {
      const hay = `${p.sku_barcode || ''} ${p.model_name || ''} ${p.company || ''} ${p.variant_grade || ''}`.toLowerCase();
      const tokenMatch = tokens.every((t) => hay.includes(t));
      const aliasMatch = Array.isArray(p.model_aliases) && p.model_aliases.some((a) => a.includes(norm));
      return tokenMatch || aliasMatch;
    })
    .slice(0, limit);
}

// --- 2. READ-ONLY QUICK PRICE & STOCK LOOKUP BAR ---
export function quickLookupProducts(catalog, query, limit = 15) {
  return searchDirectSkuCatalog(catalog, query, limit).map((p) => ({
    id: p.id,
    sku_barcode: p.sku_barcode,
    category: p.category || 'COMBO',
    company: p.company || '',
    model_name: p.model_name,
    variant_grade: p.variant_grade || '',
    colour: p.colour || '',
    stock_qty: Number(p.actual_stock_qty ?? p.stock_qty ?? 0),
    price_default: Number(p.price_default ?? p.price_trade_b ?? 0),
    price_trade_a: Number(p.price_trade_a || 0),
    price_trade_b: Number(p.price_trade_b || 0),
    price_trade_c: Number(p.price_trade_c || 0),
    price_trade_d: Number(p.price_trade_d || 0),
    price_retail: Number(p.price_retail || 0)
  }));
}

// --- 3. COMPLETE ITEM & ATTRIBUTE EDITOR (6 PRICE TIERS) ---
export function sanitizeProductPayload(item) {
  if (!String(item.model_name || '').trim()) {
    throw new Error('Model / Item Name is required.');
  }
  const defPrice = Number(item.price_default ?? item.price_trade_b ?? 0);
  return {
    ...(item.id ? { id: Number(item.id) } : {}),
    sku_barcode: String(item.sku_barcode || '').trim() || `SKU-${Date.now().toString().slice(-6)}`,
    category: String(item.category || 'COMBO').trim().toUpperCase(),
    company: String(item.company || '').trim(),
    model_name: String(item.model_name).trim(),
    variant_grade: String(item.variant_grade || '').trim(),
    colour: String(item.colour || '').trim(),
    tax_category: ['GST_FULL', 'GST_PARTIAL', 'NON_GST'].includes(item.tax_category) ? item.tax_category : 'NON_GST',
    gst_full_price: Number(item.gst_full_price || 0),
    gst_official_price: Number(item.gst_official_price || 0),
    hsn_code: String(item.hsn_code || '8517').trim(),
    gst_rate: Number(item.gst_rate ?? 18),
    cost_price: Number(item.cost_price || 0),
    price_default: defPrice,
    price_trade_a: Number(item.price_trade_a ?? defPrice),
    price_trade_b: Number(item.price_trade_b ?? defPrice),
    price_trade_c: Number(item.price_trade_c ?? defPrice),
    price_trade_d: Number(item.price_trade_d ?? defPrice),
    price_retail: Number(item.price_retail ?? defPrice),
    actual_stock_qty: Number(item.actual_stock_qty ?? 0),
    statutory_stock_qty: Number(item.statutory_stock_qty ?? 0),
    is_active: true
  };
}

export async function saveProductItem(item) {
  const payload = sanitizeProductPayload(item);
  if (!supabase || !isConfigured()) return { success: true, offlineMock: true, data: payload };

  const { data, error } = await supabase
    .from('products')
    .upsert(payload, { onConflict: 'sku_barcode' })
    .select()
    .single();
  if (error) throw error;
  return { success: true, data };
}

export async function bulkUpdateProducts(itemsArray) {
  if (!Array.isArray(itemsArray) || !itemsArray.length) {
    throw new Error('No product rows provided for bulk update.');
  }
  const payloads = itemsArray.map(sanitizeProductPayload);
  if (!supabase || !isConfigured()) return { success: true, offlineMock: true, count: payloads.length };

  const { data, error } = await supabase
    .from('products')
    .upsert(payloads, { onConflict: 'sku_barcode' })
    .select();
  if (error) throw error;
  return { success: true, count: (data || []).length, data };
}

// --- 4. P&L STOCK AUDIT (PHYSICAL VS SYSTEM VARIANCE) ---
export function computeStockAuditPreview(entries) {
  let totalShortageLoss = 0;
  let totalSurplusGain = 0;
  const rows = [];

  for (const e of entries) {
    const sysQty = Number(e.system_qty ?? e.actual_stock_qty ?? 0);
    const phyQty = Number(e.physical_qty);
    const cost = Number(e.cost_price || 0);
    if (Number.isNaN(phyQty)) continue;

    const varianceQty = phyQty - sysQty;
    if (varianceQty === 0) continue;

    const varianceValue = Number((Math.abs(varianceQty) * cost).toFixed(2));
    const pnlAccount = varianceQty < 0 ? 'Stock Shortage Loss' : 'Stock Surplus Gain';

    if (varianceQty < 0) totalShortageLoss += varianceValue;
    else totalSurplusGain += varianceValue;

    rows.push({
      product_id: Number(e.product_id ?? e.id),
      model_name: e.model_name || '',
      system_qty: sysQty,
      physical_qty: phyQty,
      variance_qty: varianceQty,
      unit_cost: cost,
      variance_value: varianceValue,
      pnl_account: pnlAccount
    });
  }

  return {
    rows,
    totalShortageLoss: Number(totalShortageLoss.toFixed(2)),
    totalSurplusGain: Number(totalSurplusGain.toFixed(2)),
    netPnlImpact: Number((totalSurplusGain - totalShortageLoss).toFixed(2))
  };
}

export async function submitStockAudit(entries, notes = 'Physical Stock Audit') {
  const preview = computeStockAuditPreview(entries);
  if (!preview.rows.length) {
    throw new Error('No stock variances detected between physical count and system stock.');
  }

  const rpcPayload = preview.rows.map((r) => ({
    product_id: r.product_id,
    physical_qty: r.physical_qty
  }));

  if (!supabase || !isConfigured()) {
    return { success: true, offlineMock: true, ...preview };
  }

  const { data, error } = await supabase.rpc('process_stock_audit', {
    p_entries: rpcPayload,
    p_notes: notes
  });
  if (error) throw error;
  return data;
}

// --- 5. INTERNAL BIN TRANSFER & QUICK-ADD LOCAL ITEM ---
export async function transferStockBin({ productId, qty, fromBin, toBin, reason, user = 'STAFF' }) {
  if (!productId || Number(qty) <= 0) throw new Error('Valid product and positive quantity required.');
  if (fromBin === toBin) throw new Error('Source and destination bins cannot be the same.');

  if (!supabase || !isConfigured()) return { success: true, offlineMock: true };
  const { data, error } = await supabase.rpc('process_internal_stock_transfer', {
    p_product_id: Number(productId),
    p_qty: Number(qty),
    p_from_bin: fromBin,
    p_to_bin: toBin,
    p_reason: reason || 'Bin transfer',
    p_user: user
  });
  if (error) throw error;
  return data;
}

export async function quickAddLocalItem({ modelName, company = 'LOCAL', variantGrade = 'STD', sellPrice, costPrice = 0 }) {
  if (!String(modelName || '').trim()) throw new Error('Model name is required.');
  if (!supabase || !isConfigured()) return { success: true, offlineMock: true };
  const { data, error } = await supabase.rpc('quick_add_local_product', {
    p_model_name: String(modelName).trim(),
    p_company: company,
    p_variant_grade: variantGrade,
    p_sell_price: Number(sellPrice || 0),
    p_cost_price: Number(costPrice || 0)
  });
  if (error) throw error;
  return data;
}