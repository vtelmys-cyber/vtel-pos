import { supabase, isConfigured } from '../config/supabase.js';
import { saveAppSettings } from './settings.js';

// ============================================================================
// 1. EDITABLE 6-TIER PRICE LIST NAMES (INCL. DEFAULT PRICE)
// ============================================================================

export const DEFAULT_PRICE_LIST_NAMES = {
  DEFAULT: 'Default Price',
  TRADE_A: 'Super Distributors',
  TRADE_B: 'Micro Distributors',
  TRADE_C: 'Gold Customers',
  TRADE_D: 'Silver Customers',
  RETAIL: 'Retail Customers'
};

export function getPriceListNames(appSettings = {}) {
  return {
    ...DEFAULT_PRICE_LIST_NAMES,
    ...(appSettings?.price_list_names || {})
  };
}

export async function savePriceListNames(newNames = {}, currentSettings = {}) {
  const merged = {
    ...getPriceListNames(currentSettings),
    ...newNames
  };
  const updated = await saveAppSettings({ price_list_names: merged });
  return updated?.price_list_names || merged;
}

// ============================================================================
// 2. EDITABLE MARKUP % & SMART ROUND-OFF ENGINE
// ============================================================================

export const DEFAULT_TIER_MARKUP_RULES = {
  mode: 'MARKUP_ON_COST',
  round_off: 'SMART_50',
  default_pct: {
    DEFAULT: 25,
    TRADE_A: 8,
    TRADE_B: 12,
    TRADE_C: 15,
    TRADE_D: 20,
    RETAIL: 45
  },
  category_overrides: {}
};

export function roundSellingPrice(rawAmount, rule = 'SMART_50') {
  const v = Number(rawAmount || 0);
  if (!Number.isFinite(v) || v <= 0) return 0;

  switch (rule) {
    case 'NONE':
      return Math.round(v * 100) / 100;
    case 'ROUND_1':
      return Math.round(v);
    case 'ROUND_5':
      return Math.round(v / 5) * 5;
    case 'ROUND_10':
      return Math.round(v / 10) * 10;
    case 'CEIL_5':
      return Math.ceil(v / 5) * 5;
    case 'SMART_50':
    default:
      // Nearest ₹1 under ₹50; Nearest ₹5 at ₹50 and above
      return v < 50 ? Math.round(v) : Math.round(v / 5) * 5;
  }
}

export function calculateTierPricesFromCost({
  costAfterTax,
  category = 'COMBO',
  markupRules = {}
}) {
  const cost = Number(costAfterTax || 0);
  const roundRule = markupRules?.round_off || DEFAULT_TIER_MARKUP_RULES.round_off;
  const basePct = {
    ...DEFAULT_TIER_MARKUP_RULES.default_pct,
    ...(markupRules?.default_pct || {})
  };
  const catPct = markupRules?.category_overrides?.[String(category || '').toUpperCase()] || {};
  const pct = { ...basePct, ...catPct };

  const compute = (tierKey) => {
    const p = Number(pct[tierKey] ?? 0);
    return roundSellingPrice(cost * (1 + p / 100), roundRule);
  };

  return {
    price_default: compute('DEFAULT'),
    price_trade_a: compute('TRADE_A'),
    price_trade_b: compute('TRADE_B'),
    price_trade_c: compute('TRADE_C'),
    price_trade_d: compute('TRADE_D'),
    price_retail: compute('RETAIL')
  };
}

// ============================================================================
// 3. CUSTOM TAX CATEGORY / SLAB HELPERS (18% DEFAULT + ADD/EDIT)
// ============================================================================

export const DEFAULT_TAX_CATEGORIES = [
  { id: 'GST_18', name: 'GST 18% (Default)', rate: 18, is_default: true, active: true },
  { id: 'GST_5', name: 'GST 5%', rate: 5, is_default: false, active: true },
  { id: 'GST_12', name: 'GST 12%', rate: 12, is_default: false, active: true },
  { id: 'GST_28', name: 'GST 28%', rate: 28, is_default: false, active: true },
  { id: 'EXEMPT', name: 'Exempt / 0%', rate: 0, is_default: false, active: true }
];

export function getActiveTaxCategories(appSettings = {}) {
  const list =
    Array.isArray(appSettings?.tax_categories) && appSettings.tax_categories.length
      ? appSettings.tax_categories
      : DEFAULT_TAX_CATEGORIES;
  return list.filter((t) => t.active !== false);
}

export function getDefaultTaxSlab(appSettings = {}) {
  const active = getActiveTaxCategories(appSettings);
  return active.find((t) => t.is_default) || active[0] || DEFAULT_TAX_CATEGORIES[0];
}

// ============================================================================
// 4. CUSTOMER CATEGORY-SPECIFIC PRICE MATRIX (6 TIERS)
// ============================================================================

const ALLOWED_TIERS = ['DEFAULT', 'TRADE_A', 'TRADE_B', 'TRADE_C', 'TRADE_D', 'RETAIL'];

export async function loadCustomerCategoryMatrix(customerId) {
  if (!customerId || !supabase || !isConfigured()) return [];
  const { data, error } = await supabase
    .from('customer_category_prices')
    .select('*')
    .eq('customer_id', Number(customerId))
    .order('item_category');
  if (error) throw error;
  return data || [];
}

export const loadCustomerCategoryPrices = loadCustomerCategoryMatrix;

export async function upsertCustomerCategoryPrice({ customerId, itemCategory, priceTier }) {
  const cleanCat = String(itemCategory || '').trim().toUpperCase();
  const cleanTier = String(priceTier || 'DEFAULT').trim().toUpperCase();
  if (!customerId || !cleanCat) {
    throw new Error('Customer and Item Category are required.');
  }
  if (!ALLOWED_TIERS.includes(cleanTier)) {
    throw new Error(`Invalid price tier: ${cleanTier}`);
  }

  const payload = {
    customer_id: Number(customerId),
    item_category: cleanCat,
    price_tier: cleanTier,
    updated_at: new Date().toISOString()
  };

  if (!supabase || !isConfigured()) {
    return { success: true, offlineMock: true, data: { id: Date.now(), ...payload } };
  }

  const { data, error } = await supabase
    .from('customer_category_prices')
    .upsert(payload, { onConflict: 'customer_id,item_category' })
    .select()
    .single();
  if (error) throw error;
  return { success: true, data };
}

export const saveCustomerCategoryPrice = upsertCustomerCategoryPrice;

export async function deleteCustomerCategoryPrice(overrideId) {
  if (!overrideId) throw new Error('Override ID is required.');
  if (!supabase || !isConfigured()) return { success: true, offlineMock: true };
  const { error } = await supabase
    .from('customer_category_prices')
    .delete()
    .eq('id', Number(overrideId));
  if (error) throw error;
  return { success: true };
}

export function resolveEffectiveUnitPrice({
  product,
  customer = {},
  categoryOverrides = [],
  priceListNames = DEFAULT_PRICE_LIST_NAMES
}) {
  const labels = { ...DEFAULT_PRICE_LIST_NAMES, ...(priceListNames || {}) };
  if (!product) {
    return {
      unitPrice: 0,
      appliedTier: 'DEFAULT',
      effectiveTier: 'DEFAULT',
      tierLabel: labels.DEFAULT,
      isCategoryOverride: false,
      benchmarkRegular: 0,
      groupSavingsPerUnit: 0
    };
  }

  const prodCat = String(product.category || 'COMBO').trim().toUpperCase();
  const match = (categoryOverrides || []).find(
    (ov) =>
      (!ov.customer_id || Number(ov.customer_id) === Number(customer?.id)) &&
      String(ov.item_category || '').trim().toUpperCase() === prodCat
  );

  const fallbackTier = String(customer?.customer_type || 'DEFAULT').toUpperCase();
  const appliedTier = match ? String(match.price_tier).toUpperCase() : fallbackTier;
  const defaultRate = Number(product.price_default ?? product.price_trade_b ?? 0);

  const rateMap = {
    DEFAULT: defaultRate,
    TRADE_A: Number(product.price_trade_a || defaultRate),
    TRADE_B: Number(product.price_trade_b || defaultRate),
    TRADE_C: Number(product.price_trade_c || defaultRate),
    TRADE_D: Number(product.price_trade_d || defaultRate),
    RETAIL: Number(product.price_retail || defaultRate)
  };

  const unitPrice = rateMap[appliedTier] ?? defaultRate;
  const benchmarkRegular = Math.max(defaultRate, Number(product.price_retail || 0));
  const groupSavingsPerUnit = Math.max(0, Number((benchmarkRegular - unitPrice).toFixed(2)));

  return {
    unitPrice,
    appliedTier,
    effectiveTier: appliedTier,
    tierLabel: labels[appliedTier] || appliedTier,
    isCategoryOverride: Boolean(match),
    benchmarkRegular,
    groupSavingsPerUnit
  };
}

// ============================================================================
// 5. KEYBOARD TAB & ENTER NAVIGATION ACROSS PURCHASE GRID COLUMNS
// ============================================================================

export function attachTabGridNavigation(tableEl, { onAddNewRow } = {}) {
  if (!tableEl) return;

  tableEl.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab' && e.key !== 'Enter') return;
    const target = e.target;
    if (!target.matches('input:not([disabled]), select:not([disabled])')) return;

    const focusables = Array.from(
      tableEl.querySelectorAll(
        'input:not([disabled]):not([tabindex="-1"]), select:not([disabled]):not([tabindex="-1"])'
      )
    );
    const idx = focusables.indexOf(target);
    if (idx === -1) return;

    if (e.key === 'Enter') {
      e.preventDefault();
      if (idx + 1 < focusables.length) {
        focusables[idx + 1].focus();
        if (focusables[idx + 1].select) focusables[idx + 1].select();
      } else if (typeof onAddNewRow === 'function') {
        onAddNewRow();
      }
      return;
    }

    if (
      e.key === 'Tab' &&
      !e.shiftKey &&
      idx === focusables.length - 1 &&
      typeof onAddNewRow === 'function'
    ) {
      e.preventDefault();
      onAddNewRow();
    }
  });
}

// ============================================================================
// 6. MODIFIABLE & EDITABLE PRINT FORMATS (ZERO-LEAKAGE BOUNDARIES)
// ============================================================================

export const DEFAULT_PRINT_FORMATS = {
  COUNTER_MEMO: {
    paperWidthMm: 80,
    headerTitle: 'ESTIMATE / COUNTER MEMO',
    showShopPhone: true,
    showShopAddress: true,
    showCustomerPhone: true,
    showBarcode: false,
    showSavings: true,
    showBatchStamp: true,
    footerNote: 'Goods once sold will be exchanged within 7 days only if seal & flex are intact.'
  },
  GST_TAX_INVOICE: {
    paperWidthMm: 210,
    headerTitle: 'TAX INVOICE',
    showShopPhone: true,
    showShopAddress: true,
    showHsnColumn: true,
    showUtrRef: true,
    footerNote: 'Subject to local jurisdiction. Certified that particulars given above are true and correct.'
  },
  ESTIMATE: {
    paperWidthMm: 80,
    headerTitle: 'QUOTATION / PROFORMA ESTIMATE',
    showShopPhone: true,
    showCustomerPhone: true,
    showValidityDays: 3,
    footerNote: 'Non-posting quotation. Prices valid subject to stock availability.'
  },
  PAWN_PLEDGE: {
    paperWidthMm: 140,
    headerTitle: 'PAWN PLEDGE RECEIPT',
    showShopPhone: true,
    showShopAddress: true,
    showLicenseNo: true,
    showWeight: true,
    footerNote: 'Article pledged against cash advance. Present original receipt at redemption.'
  }
};

export const DEFAULT_PRINT_TEMPLATES = DEFAULT_PRINT_FORMATS;

export function getPrintFormatConfig(appSettings = {}, docType = 'COUNTER_MEMO') {
  const base = DEFAULT_PRINT_FORMATS[docType] || DEFAULT_PRINT_FORMATS.COUNTER_MEMO;
  const custom = appSettings?.print_formats?.[docType] || {};
  return { ...base, ...custom };
}

export async function savePrintFormatConfig(docType, updates = {}, appSettings = {}) {
  if (!DEFAULT_PRINT_FORMATS[docType]) {
    throw new Error(`Unsupported print format type: ${docType}`);
  }
  const mergedDoc = {
    ...getPrintFormatConfig(appSettings, docType),
    ...updates
  };
  const nextFormats = {
    ...(appSettings?.print_formats || {}),
    [docType]: mergedDoc
  };
  const updated = await saveAppSettings({ print_formats: nextFormats });
  return updated?.print_formats?.[docType] || mergedDoc;
}

export function renderCustomPrintHtml({ docType = 'COUNTER_MEMO', data = {}, appSettings = {} }) {
  const cfg = getPrintFormatConfig(appSettings, docType);
  const shopName = appSettings.shop_name || 'VTEL Spares & Service';
  const widthCss = `${Number(cfg.paperWidthMm || 80)}mm`;

  if (docType === 'COUNTER_MEMO' || docType === 'ESTIMATE') {
    const items = data.items || [];
    const gross = Number(data.gross || 0);
    const discount = Number(data.discount || 0);
    const net = Number(data.net_payable ?? data.net_amount ?? gross - discount);
    const paid = Number(data.paid_amount || 0);
    const d = new Date();
    const batchCode = `${String(d.getDate()).padStart(2, '0')}${d.toLocaleString('en-US', { month: 'short' })[0].toUpperCase()}`;

    let tierSavings = 0;
    const rowsHtml = items
      .map((it) => {
        const qty = Number(it.qty || 0);
        const rate = Number(it.actual_price ?? it.unit_price ?? 0);
        const reg = Number(it.default_price ?? rate);
        if (reg > rate && qty > 0) tierSavings += (reg - rate) * qty;
        return `
          <tr>
            <td style="padding:2px 0;">${it.name}${cfg.showBarcode && it.sku_barcode ? ` [${it.sku_barcode}]` : ''}</td>
            <td style="text-align:center;">${qty}</td>
            <td style="text-align:right;">${rate.toFixed(0)}</td>
            <td style="text-align:right;">${Number(it.subtotal || 0).toFixed(0)}</td>
          </tr>`;
      })
      .join('');

    const totalSaved = Number((tierSavings + discount).toFixed(2));

    // Strict Zero-Leakage: Never prints old/closing Khata balance, GSTIN, or tax slabs
    return `
      <div style="width:${widthCss};font-family:'Courier New',monospace;font-size:12px;color:#000;padding:6px;">
        <div style="text-align:center;border-bottom:1px dashed #000;padding-bottom:4px;">
          <strong style="font-size:14px;">${shopName}</strong><br/>
          ${cfg.showShopAddress && appSettings.shop_address ? `<span>${appSettings.shop_address}</span><br/>` : ''}
          ${cfg.showShopPhone && appSettings.shop_phone ? `<span>Ph: ${appSettings.shop_phone}</span><br/>` : ''}
          <strong>${cfg.headerTitle}</strong>
        </div>
        <div style="margin:4px 0;font-size:11px;">
          <div>Ref: <strong>${data.memo_no || data.estimate_no || 'DOC'}</strong> ${cfg.showBatchStamp ? `| Stamp: <strong>${batchCode}</strong>` : ''}</div>
          <div>Party: ${data.customer_name || 'Walk-in'} ${cfg.showCustomerPhone && data.customer_phone ? `(${data.customer_phone})` : ''}</div>
          <div>Date: ${d.toLocaleString()}</div>
        </div>
        <table style="width:100%;border-collapse:collapse;border-top:1px dashed #000;border-bottom:1px dashed #000;font-size:11px;">
          <thead>
            <tr style="border-bottom:1px dashed #000;">
              <th style="text-align:left;padding:3px 0;">Item</th>
              <th style="text-align:center;">Qty</th>
              <th style="text-align:right;">Rate</th>
              <th style="text-align:right;">Amt</th>
            </tr>
          </thead>
          <tbody>${rowsHtml}</tbody>
        </table>
        <div style="margin-top:4px;font-size:12px;">
          <div style="display:flex;justify-content:space-between;"><span>Gross:</span><span>₹${gross.toFixed(2)}</span></div>
          ${discount > 0 ? `<div style="display:flex;justify-content:space-between;"><span>Discount:</span><span>-₹${discount.toFixed(2)}</span></div>` : ''}
          <div style="display:flex;justify-content:space-between;font-weight:bold;font-size:13px;border-top:1px dashed #000;padding-top:2px;">
            <span>Net Total:</span><span>₹${net.toFixed(2)}</span>
          </div>
          ${docType === 'COUNTER_MEMO' ? `<div style="display:flex;justify-content:space-between;"><span>Paid Now:</span><span>₹${paid.toFixed(2)}</span></div>` : ''}
          ${cfg.showSavings && totalSaved > 0 ? `<div style="text-align:center;font-weight:bold;margin-top:4px;border:1px solid #000;padding:2px;">YOU SAVED ₹${totalSaved.toFixed(2)}</div>` : ''}
        </div>
        <div style="margin-top:6px;font-size:10px;text-align:center;border-top:1px dashed #000;padding-top:4px;">
          ${cfg.footerNote || appSettings.memo_footer_text || ''}
        </div>
      </div>`;
  }

  if (docType === 'PAWN_PLEDGE') {
    return `
      <div style="width:${widthCss};font-family:Arial,sans-serif;font-size:12px;color:#000;padding:12px;border:2px solid #000;">
        <div style="text-align:center;border-bottom:1px solid #000;padding-bottom:6px;">
          <strong style="font-size:16px;">${shopName}</strong><br/>
          ${cfg.showShopAddress && appSettings.shop_address ? `<span>${appSettings.shop_address}</span><br/>` : ''}
          ${cfg.showShopPhone && appSettings.shop_phone ? `<span>Ph: ${appSettings.shop_phone}</span><br/>` : ''}
          ${cfg.showLicenseNo && appSettings.pawn_license_no ? `<span>License No: ${appSettings.pawn_license_no}</span><br/>` : ''}
          <strong style="display:inline-block;margin-top:4px;padding:2px 8px;border:1px solid #000;">${cfg.headerTitle}</strong>
        </div>
        <div style="display:flex;justify-content:space-between;margin:8px 0;font-weight:bold;">
          <span>Ticket No: ${data.ticket_no || ''}</span>
          <span>Date: ${data.pledge_date || ''}</span>
        </div>
        <div style="border:1px solid #000;padding:8px;margin-bottom:8px;">
          <div><strong>Pledger:</strong> ${data.pledger_name || ''} (${data.pledger_phone || ''})</div>
          <div><strong>Article:</strong> ${data.item_description || ''} ${cfg.showWeight ? `| Weight: ${Number(data.gross_weight_grams || 0).toFixed(3)} g` : ''}</div>
          <div style="margin-top:4px;"><strong>Principal Advanced:</strong> ₹${Number(data.principal_amount || 0).toFixed(2)} @ ${Number(data.monthly_interest_rate || 0).toFixed(2)}%/mo</div>
        </div>
        <div style="font-size:10px;text-align:center;">${cfg.footerNote || ''}</div>
      </div>`;
  }

  // GST_TAX_INVOICE
  const gstItems = data.items || [];
  return `
    <div style="width:${widthCss};font-family:Arial,sans-serif;font-size:12px;color:#000;padding:10px;border:1px solid #000;">
      <div style="text-align:center;border-bottom:1px solid #000;padding-bottom:6px;">
        <strong style="font-size:16px;">${shopName}</strong><br/>
        <span>GSTIN: ${appSettings.shop_gstin || ''}</span><br/>
        <strong>${cfg.headerTitle}</strong>
      </div>
      <div style="display:flex;justify-content:space-between;margin:6px 0;">
        <span>Invoice No: <strong>${data.gst_invoice_no || ''}</strong></span>
        <span>Customer: <strong>${data.customer_name || ''}</strong> (${data.customer_gstin || 'B2C'})</span>
      </div>
      ${cfg.showUtrRef && data.neft_utr_ref ? `<div>Bank / UTR Ref: ${data.neft_utr_ref}</div>` : ''}
      <table style="width:100%;border-collapse:collapse;margin-top:6px;" border="1" cellpadding="4">
        <thead><tr><th>Description</th>${cfg.showHsnColumn ? '<th>HSN</th>' : ''}<th>Qty</th><th>Taxable</th><th>Total</th></tr></thead>
        <tbody>
          ${gstItems.map((it) => `<tr><td>${it.item_description}</td>${cfg.showHsnColumn ? `<td>${it.hsn_code}</td>` : ''}<td>${it.qty}</td><td>₹${Number(it.taxable_value || 0).toFixed(2)}</td><td>₹${Number(it.line_total || 0).toFixed(2)}</td></tr>`).join('')}
        </tbody>
      </table>
      <div style="text-align:right;font-weight:bold;margin-top:6px;">Grand Total: ₹${Number(data.gst_grand_total || 0).toFixed(2)}</div>
      <div style="margin-top:8px;font-size:10px;">${cfg.footerNote || ''}</div>
    </div>`;
}