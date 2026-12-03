import { supabase, isConfigured } from '../config/supabase.js';
import { cacheSafeCatalog, getCachedCatalog } from '../core/outbox.js';

export function normalizeModelToken(str) {
  return String(str || '')
    .replace(/\([^)]*\)/g, '')
    .replace(/\bW[-/]F\b/gi, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

export function extractTokensFromModel(modelName) {
  const cleaned = String(modelName || '')
    .replace(/\([^)]*\)/g, '')
    .replace(/\bW[-/]F\b/gi, '');
  return cleaned
    .split('/')
    .map((p) => normalizeModelToken(p))
    .filter(Boolean);
}

// Fetch catalog using staff-safe view for COUNTER, or full table for ADMIN/ACCOUNTANT
export async function loadCatalog(role = 'COUNTER') {
  const isPrivileged = role === 'ADMIN' || role === 'DELEGATE_ACCOUNTANT' || role === 'ACCOUNTANT';

  if (supabase && isConfigured() && navigator.onLine) {
    if (isPrivileged) {
      const { data, error } = await supabase.from('products').select('*').order('model_name');
      if (!error && data) {
        // Also cache stripped safe version for offline fallback
        const safeCopy = data.map((p) => ({
          id: p.id,
          item_type: p.item_type,
          sku_barcode: p.sku_barcode,
          company: p.company,
          model_name: p.model_name,
          model_aliases: p.model_aliases,
          variant_grade: p.variant_grade,
          price_trade_a: p.price_trade_a,
          price_trade_b: p.price_trade_b,
          price_trade_c: p.price_trade_c,
          price_retail: p.price_retail,
          stock_qty: p.actual_stock_qty,
          defective_stock_qty: p.defective_stock_qty,
          tax_category: p.tax_category,
          gst_official_price: p.gst_official_price
        }));
        await cacheSafeCatalog(safeCopy);
        return data.map((p) => ({ ...p, stock_qty: p.actual_stock_qty }));
      }
    } else {
      const { data, error } = await supabase.from('view_pos_catalog').select('*').order('model_name');
      if (!error && data) {
        await cacheSafeCatalog(data);
        return data;
      }
    }
  }

  return await getCachedCatalog();
}

// Group separate tax SKUs sharing '/' model aliases into unified counter cards
export function groupUnifiedCatalog(items, query = '') {
  const qNorm = normalizeModelToken(query);
  const qRaw = String(query || '').trim().toLowerCase();

  const filtered = !qRaw
    ? items
    : items.filter((item) => {
        const nameMatch = String(item.model_name || '').toLowerCase().includes(qRaw);
        const codeMatch = String(item.sku_barcode || '').toLowerCase().includes(qRaw);
        const aliases = Array.isArray(item.model_aliases) && item.model_aliases.length
          ? item.model_aliases
          : extractTokensFromModel(item.model_name);
        const aliasMatch = qNorm && aliases.some((t) => t.includes(qNorm));
        return nameMatch || codeMatch || aliasMatch;
      });

  const groups = new Map();

  for (const item of filtered) {
    const tokens = Array.isArray(item.model_aliases) && item.model_aliases.length
      ? [...item.model_aliases].sort()
      : extractTokensFromModel(item.model_name).sort();
    const groupKey = `${tokens.join('|')}::${String(item.variant_grade || 'STANDARD').toUpperCase()}`;

    if (!groups.has(groupKey)) {
      const cleanDisplayTitle = String(item.model_name || '').replace(/\([^)]*\)/g, '').trim();
      groups.set(groupKey, {
        groupKey,
        displayTitle: cleanDisplayTitle,
        company: item.company || '',
        variant_grade: item.variant_grade || 'STANDARD',
        price_trade_a: Number(item.price_trade_a || 0),
        price_trade_b: Number(item.price_trade_b || 0),
        price_trade_c: Number(item.price_trade_c || 0),
        price_retail: Number(item.price_retail || 0),
        combinedStock: 0,
        skus: []
      });
    }

    const g = groups.get(groupKey);
    g.combinedStock += Number(item.stock_qty ?? item.actual_stock_qty ?? 0);
    g.skus.push(item);
  }

  return Array.from(groups.values());
}

/**
 * Deterministic NON_GST-First Waterfall SKU Selector
 * - Direct barcode scan resolves to the exact scanned SKU immediately.
 * - Unified search card selects:
 *   1. Default: NON_GST (if stock > 0) -> GST_PARTIAL (if stock > 0) -> GST_FULL (if stock > 0) -> first available SKU (allows negative stock).
 *   2. Prefer GST (when NEFT auto-match or customer B2B GSTIN is active): GST_PARTIAL -> GST_FULL -> NON_GST.
 */
export function selectWaterfallSku(skus, { preferGst = false } = {}) {
  if (!Array.isArray(skus) || skus.length === 0) return null;
  if (skus.length === 1) return skus[0];

  const getStock = (s) => Number(s.stock_qty ?? s.actual_stock_qty ?? 0);
  const priorityOrder = preferGst
    ? ['GST_PARTIAL', 'GST_FULL', 'NON_GST']
    : ['NON_GST', 'GST_PARTIAL', 'GST_FULL'];

  for (const cat of priorityOrder) {
    const matchWithStock = skus.find((s) => (s.tax_category || 'NON_GST') === cat && getStock(s) > 0);
    if (matchWithStock) return matchWithStock;
  }

  // Fallback when all buckets are <= 0 (negative-stock billing allowed)
  for (const cat of priorityOrder) {
    const fallbackSku = skus.find((s) => (s.tax_category || 'NON_GST') === cat);
    if (fallbackSku) return fallbackSku;
  }

  return skus[0];
}

export async function quickAddLocalItem(payload) {
  if (!supabase || !isConfigured()) {
    throw new Error('Database not configured.');
  }
  const { data, error } = await supabase.rpc('quick_add_local_product', {
    p_model_name: payload.model_name,
    p_sku_barcode: payload.sku_barcode || '',
    p_company: payload.company || 'Local / Market',
    p_variant_grade: payload.variant_grade || 'STANDARD',
    p_selling_price: Number(payload.selling_price || 0),
    p_cost_price: Number(payload.cost_price || 0),
    p_opening_qty: Number(payload.opening_qty || 0),
    p_tax_category: payload.tax_category || 'NON_GST',
    p_gst_official_price: Number(payload.gst_official_price || 0)
  });
  if (error) throw error;
  return data;
}

export async function transferInternalStock({ productId, qty, fromBin, toBin, reason, user = 'STAFF' }) {
  const { data, error } = await supabase.rpc('process_internal_stock_transfer', {
    p_product_id: productId,
    p_qty: Number(qty),
    p_from_bin: fromBin,
    p_to_bin: toBin,
    p_reason: reason,
    p_user: user
  });
  if (error) throw error;
  return data;
}