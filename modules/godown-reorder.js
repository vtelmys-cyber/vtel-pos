import { supabase, isConfigured } from '../config/supabase.js';
import { saveAppSettings } from './settings.js';

// --- 1. INTER-GODOWN STOCK TRACKING & TRANSFERS ---
export const DEFAULT_GODOWNS = ['MAIN_COUNTER', 'GODOWN_1', 'SERVICE_BENCH', 'DEFECTIVE_RTV'];

export async function loadGodownStock(productId = null) {
  if (!supabase || !isConfigured()) return [];
  let query = supabase
    .from('product_godown_stock')
    .select('id, product_id, godown_code, qty, updated_at, products(model_name, sku_barcode, actual_stock_qty, defective_stock_qty)')
    .order('godown_code');
  if (productId) {
    query = query.eq('product_id', Number(productId));
  }
  const { data, error } = await query;
  if (error) throw error;
  return data || [];
}

export async function loadRecentGodownTransfers(limit = 30) {
  if (!supabase || !isConfigured()) return [];
  const { data, error } = await supabase
    .from('godown_transfers')
    .select('id, transfer_no, product_id, from_godown, to_godown, qty, notes, created_at, products(model_name, sku_barcode)')
    .order('id', { ascending: false })
    .limit(limit);
  if (error) throw error;
  return data || [];
}

export async function submitGodownTransfer({
  productId,
  fromGodown,
  toGodown,
  qty,
  notes = ''
}) {
  const from = String(fromGodown || '').trim().toUpperCase();
  const to = String(toGodown || '').trim().toUpperCase();
  const numQty = Number(qty || 0);

  if (!productId || !from || !to) {
    throw new Error('Product, source godown, and destination godown are required.');
  }
  if (from === to) {
    throw new Error('Source and destination godowns must be different.');
  }
  if (numQty <= 0) {
    throw new Error('Transfer quantity must be greater than zero.');
  }

  if (!supabase || !isConfigured()) {
    return {
      success: true,
      offlineMock: true,
      transfer_no: `TRF-OFFLINE-${Date.now().toString().slice(-4)}`,
      product_id: Number(productId),
      from_godown: from,
      to_godown: to,
      qty: numQty
    };
  }

  const { data, error } = await supabase.rpc('process_godown_transfer', {
    p_product_id: Number(productId),
    p_from_godown: from,
    p_to_godown: to,
    p_qty: numQty,
    p_notes: String(notes || '').trim()
  });
  if (error) throw error;
  return data;
}

// --- 2. AUTO-REORDER ENGINE (MIN-MAX + CATEGORY LEAD-TIME DAYS) ---
export const DEFAULT_CATEGORY_REORDER_DAYS = {
  COMBO: 4,
  BATTERY: 12,
  CHARGING_STRIP: 15,
  DEFAULT: 7
};

function normalizeCategoryKey(rawCategory) {
  const clean = String(rawCategory || 'DEFAULT').trim().toUpperCase();
  if (clean === 'C/C ST' || clean === 'CC STRIP') return 'CHARGING_STRIP';
  return clean || 'DEFAULT';
}

export async function saveCategoryReorderDays(daysMap = {}, currentSettings = {}) {
  const merged = {
    ...DEFAULT_CATEGORY_REORDER_DAYS,
    ...(currentSettings?.category_reorder_days || {}),
    ...daysMap
  };
  const updated = await saveAppSettings({ category_reorder_days: merged });
  return updated?.category_reorder_days || merged;
}

export function computeAutoReorderSuggestions({
  products = [],
  salesLast30Days = [],
  categoryLeadDays = DEFAULT_CATEGORY_REORDER_DAYS,
  safetyBufferDays = 3
}) {
  const leadMap = { ...DEFAULT_CATEGORY_REORDER_DAYS, ...(categoryLeadDays || {}) };
  const soldByProduct = new Map();

  for (const row of salesLast30Days) {
    const pid = Number(row.product_id);
    const qty = Number(row.qty_sold ?? row.qty ?? 0);
    if (pid && qty > 0) {
      soldByProduct.set(pid, (soldByProduct.get(pid) || 0) + qty);
    }
  }

  const suggestions = [];

  for (const p of products) {
    const pid = Number(p.id);
    const currentStock = Number(p.actual_stock_qty ?? p.stock_qty ?? 0);
    const sold30d = soldByProduct.get(pid) || 0;
    const dailyVelocity = sold30d / 30;

    const catKey = normalizeCategoryKey(p.category);
    const leadDays = Number(leadMap[catKey] ?? leadMap.DEFAULT ?? 7);

    const configuredMin = Number(p.min_stock_level || 0);
    const configuredMax = Number(p.max_stock_level || 0);

    const velocityReorderPoint = Math.ceil(dailyVelocity * (leadDays + Number(safetyBufferDays || 0)));
    const reorderPoint = Math.max(configuredMin, velocityReorderPoint);

    const velocityMax = Math.ceil(dailyVelocity * (leadDays * 2 + Number(safetyBufferDays || 0)));
    const targetMax = Math.max(configuredMax, velocityMax, reorderPoint);

    if (currentStock < 0 || (reorderPoint > 0 && currentStock <= reorderPoint)) {
      const deficitToMax = targetMax - Math.max(0, currentStock);
      const backorderCoverage = currentStock < 0 ? Math.abs(currentStock) : 0;
      const suggestedOrderQty = Math.max(1, deficitToMax + backorderCoverage);

      const daysOfCover =
        dailyVelocity > 0
          ? Number((Math.max(0, currentStock) / dailyVelocity).toFixed(1))
          : currentStock <= 0
            ? 0
            : 999;

      let urgency = 'REORDER_DUE';
      if (currentStock < 0) urgency = 'CRITICAL_NEGATIVE';
      else if (currentStock === 0) urgency = 'OUT_OF_STOCK';

      suggestions.push({
        product_id: pid,
        sku_barcode: p.sku_barcode || '',
        model_name: p.model_name || '',
        category: p.category || 'COMBO',
        current_stock: currentStock,
        sold_30d: sold30d,
        daily_velocity: Number(dailyVelocity.toFixed(2)),
        lead_time_days: leadDays,
        reorder_point: reorderPoint,
        target_max_stock: targetMax,
        suggested_order_qty: suggestedOrderQty,
        days_of_cover: daysOfCover,
        cost_price: Number(p.cost_price || 0),
        estimated_po_value: Number((suggestedOrderQty * Number(p.cost_price || 0)).toFixed(2)),
        urgency
      });
    }
  }

  const rank = { CRITICAL_NEGATIVE: 0, OUT_OF_STOCK: 1, REORDER_DUE: 2 };
  return suggestions.sort((a, b) => {
    if (rank[a.urgency] !== rank[b.urgency]) return rank[a.urgency] - rank[b.urgency];
    return a.days_of_cover - b.days_of_cover;
  });
}

export async function fetchLiveAutoReorderReport(appSettings = {}) {
  if (!supabase || !isConfigured()) return [];

  const sinceIso = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
  const [{ data: products, error: pErr }, { data: items, error: iErr }] = await Promise.all([
    supabase.from('products').select('*').order('model_name'),
    supabase.from('invoice_items').select('product_id, qty, created_at').gte('created_at', sinceIso)
  ]);

  if (pErr) throw pErr;
  if (iErr) throw iErr;

  return computeAutoReorderSuggestions({
    products: products || [],
    salesLast30Days: items || [],
    categoryLeadDays: appSettings?.category_reorder_days || DEFAULT_CATEGORY_REORDER_DAYS
  });
}

// --- 3. SMS / WHATSAPP & AUTOMATED REMINDER SCHEDULER CONFIG ---
export const DEFAULT_MESSAGING_CONFIG = {
  wa_mode: 'FREE_WA_ME', // 'FREE_WA_ME' | 'WEBHOOK_API'
  sms_webhook_url: '',
  sms_api_key: '',
  auto_send_on_bill: false,
  reminder_interval_days: 7,
  wa_reminder_template:
    'Hello {{shop_name}}, gentle reminder from {{my_shop}}: your pending balance is Rs. {{balance}}.'
};

export function getMessagingConfig(appSettings = {}) {
  return {
    ...DEFAULT_MESSAGING_CONFIG,
    ...(appSettings?.messaging_config || {})
  };
}

export async function saveMessagingConfig(updates = {}, appSettings = {}) {
  const merged = {
    ...getMessagingConfig(appSettings),
    ...updates
  };
  const updated = await saveAppSettings({ messaging_config: merged });
  return updated?.messaging_config || merged;
}

export function renderMessageTemplate(template, vars = {}) {
  let out = String(template || DEFAULT_MESSAGING_CONFIG.wa_reminder_template);
  for (const [k, v] of Object.entries(vars)) {
    const token = new RegExp(`{{\\s*${k}\\s*}}`, 'gi');
    out = out.replace(token, v ?? '');
  }
  return out;
}

export function filterCustomersDueForReminder(customers = [], intervalDays = 7) {
  const cutoffMs = Number(intervalDays || 7) * 24 * 60 * 60 * 1000;
  const now = Date.now();

  return (customers || [])
    .filter((c) => Number(c.current_balance || 0) > 0)
    .filter((c) => {
      if (!c.last_reminded_at) return true;
      const lastMs = new Date(c.last_reminded_at).getTime();
      return Number.isNaN(lastMs) || now - lastMs >= cutoffMs;
    })
    .sort((a, b) => Number(b.current_balance || 0) - Number(a.current_balance || 0));
}

export async function dispatchCustomerMessage({ phone, message, messagingConfig = DEFAULT_MESSAGING_CONFIG }) {
  const digits = String(phone || '').replace(/\D/g, '');
  const fullPhone = digits.length === 10 ? `91${digits}` : digits;
  if (!fullPhone) throw new Error('Valid customer phone number is required.');

  if (messagingConfig.wa_mode === 'WEBHOOK_API' && messagingConfig.sms_webhook_url) {
    const headers = { 'Content-Type': 'application/json' };
    if (messagingConfig.sms_api_key) {
      headers.Authorization = `Bearer ${messagingConfig.sms_api_key}`;
    }
    const resp = await fetch(messagingConfig.sms_webhook_url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ phone: fullPhone, message })
    });
    if (!resp.ok) {
      throw new Error(`Messaging webhook failed with status ${resp.status}`);
    }
    return { dispatched: true, mode: 'WEBHOOK_API', phone: fullPhone };
  }

  return {
    dispatched: true,
    mode: 'FREE_WA_ME',
    phone: fullPhone,
    url: `https://wa.me/${fullPhone}?text=${encodeURIComponent(message)}`
  };
}