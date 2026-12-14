import { supabase, isConfigured } from '../config/supabase.js';
import { saveAppSettings } from './settings.js';

// --- 1. EDITABLE PRICE LIST NAMES ---
export const DEFAULT_PRICE_LIST_NAMES = {
  TRADE_A: 'Super Wholesale',
  TRADE_B: 'Technician Regular',
  TRADE_C: 'Walk-in Trade',
  RETAIL: 'MRP / Fitted'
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

// --- 2. CUSTOMER CATEGORY-SPECIFIC PRICE MATRIX ---
export async function loadCustomerCategoryMatrix(customerId) {
  if (!customerId) return [];
  if (!supabase || !isConfigured()) return [];
  const { data, error } = await supabase
    .from('customer_category_prices')
    .select('*')
    .eq('customer_id', Number(customerId))
    .order('item_category');
  if (error) throw error;
  return data || [];
}

export async function upsertCustomerCategoryPrice({ customerId, itemCategory, priceTier }) {
  const cleanCat = String(itemCategory || '').trim().toUpperCase();
  const cleanTier = String(priceTier || '').trim().toUpperCase();
  if (!customerId || !cleanCat) {
    throw new Error('Customer and Item Category are required.');
  }
  if (!['TRADE_A', 'TRADE_B', 'TRADE_C', 'RETAIL'].includes(cleanTier)) {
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

// Deterministic price resolver: checks customer category override first, then customer default tier
export function resolveEffectiveUnitPrice({
  product,
  customer = {},
  categoryOverrides = [],
  priceListNames = DEFAULT_PRICE_LIST_NAMES
}) {
  if (!product) {
    return { unitPrice: 0, appliedTier: 'TRADE_B', tierLabel: priceListNames.TRADE_B, isCategoryOverride: false };
  }

  const prodCat = String(product.category || 'COMBO').trim().toUpperCase();
  const match = (categoryOverrides || []).find(
    (ov) =>
      (!ov.customer_id || Number(ov.customer_id) === Number(customer?.id)) &&
      String(ov.item_category || '').trim().toUpperCase() === prodCat
  );

  const fallbackTier = String(customer?.customer_type || 'TRADE_B').toUpperCase();
  const appliedTier = match ? String(match.price_tier).toUpperCase() : fallbackTier;

  const rateMap = {
    TRADE_A: Number(product.price_trade_a || 0),
    TRADE_B: Number(product.price_trade_b || 0),
    TRADE_C: Number(product.price_trade_c || 0),
    RETAIL: Number(product.price_retail || 0)
  };

  const unitPrice = rateMap[appliedTier] ?? Number(product.price_trade_b || 0);
  const labels = { ...DEFAULT_PRICE_LIST_NAMES, ...(priceListNames || {}) };

  return {
    unitPrice,
    appliedTier,
    tierLabel: labels[appliedTier] || appliedTier,
    isCategoryOverride: Boolean(match)
  };
}

// --- 3. MODIFIABLE & EDITABLE PRINT FORMATS ---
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

// Config-driven HTML renderer honoring custom toggles while preserving strict zero-leakage rules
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
          <tbody>
            ${items.map((it) => `
              <tr>
                <td style="padding:2px 0;">${it.name}${cfg.showBarcode && it.sku_barcode ? ` [${it.sku_barcode}]` : ''}</td>
                <td style="text-align:center;">${it.qty}</td>
                <td style="text-align:right;">${Number(it.actual_price ?? it.unit_price ?? 0).toFixed(0)}</td>
                <td style="text-align:right;">${Number(it.subtotal || 0).toFixed(0)}</td>
              </tr>`).join('')}
          </tbody>
        </table>
        <div style="margin-top:4px;font-size:12px;">
          <div style="display:flex;justify-content:space-between;"><span>Gross:</span><span>₹${gross.toFixed(2)}</span></div>
          ${discount > 0 ? `<div style="display:flex;justify-content:space-between;"><span>Discount:</span><span>-₹${discount.toFixed(2)}</span></div>` : ''}
          <div style="display:flex;justify-content:space-between;font-weight:bold;font-size:13px;border-top:1px dashed #000;padding-top:2px;">
            <span>Net Total:</span><span>₹${net.toFixed(2)}</span>
          </div>
          ${docType === 'COUNTER_MEMO' ? `<div style="display:flex;justify-content:space-between;"><span>Paid Now:</span><span>₹${paid.toFixed(2)}</span></div>` : ''}
          ${cfg.showSavings && discount > 0 ? `<div style="text-align:center;font-weight:bold;margin-top:4px;border:1px solid #000;padding:2px;">YOU SAVED ₹${discount.toFixed(2)}</div>` : ''}
        </div>
        <div style="margin-top:6px;font-size:10px;text-align:center;border-top:1px dashed #000;padding-top:4px;">
          ${cfg.footerNote || appSettings.memo_footer_text || ''}
        </div>
      </div>`;
  }

  if (docType === 'PAWN_PLEDGE') {
    // Strict Non-GST Pawn Isolation: Zero GSTIN or tax fields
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