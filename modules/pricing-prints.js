import { supabase, isConfigured } from '../config/supabase.js';

// ============================================================================
// 1. DEFAULT CONSTANTS & CONFIGURABLE LABELS (6 TIERS + PRINT TEMPLATES)
// ============================================================================

export const DEFAULT_PRICE_LIST_NAMES = {
  DEFAULT: 'Default Price',
  TRADE_A: 'Super Distributors',
  TRADE_B: 'Micro Distributors',
  TRADE_C: 'Gold Customers',
  TRADE_D: 'Silver Customers',
  RETAIL: 'Retail Customers'
};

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

export const DEFAULT_TAX_CATEGORIES = [
  { id: 'GST_18', name: 'GST 18% (Default)', rate: 18, is_default: true, active: true },
  { id: 'GST_5', name: 'GST 5%', rate: 5, is_default: false, active: true },
  { id: 'GST_12', name: 'GST 12%', rate: 12, is_default: false, active: true },
  { id: 'GST_28', name: 'GST 28%', rate: 28, is_default: false, active: true },
  { id: 'EXEMPT', name: 'Exempt / 0%', rate: 0, is_default: false, active: true }
];

export const DEFAULT_PRINT_TEMPLATES = {
  COUNTER_MEMO: {
    paper_width_mm: 80,
    title: 'ESTIMATE / CASH MEMO',
    show_phone: true,
    show_address: true,
    show_discount_col: true,
    show_savings_banner: true,
    footer_note: 'Goods once sold will be exchanged within 7 days only with intact seal.'
  },
  ESTIMATE: {
    paper_width_mm: 80,
    title: 'QUOTATION / ESTIMATE',
    show_phone: true,
    show_address: true,
    show_discount_col: true,
    show_savings_banner: true,
    footer_note: 'Non-posting estimate. Prices valid for 24 hours subject to stock.'
  },
  GST_TAX_INVOICE: {
    paper_width_mm: 210,
    title: 'TAX INVOICE',
    show_phone: true,
    show_address: true,
    show_discount_col: true,
    show_hsn_summary: true,
    footer_note: 'Subject to local jurisdiction. Certified that particulars given above are true and correct.'
  },
  PAWN_RECEIPT: {
    paper_width_mm: 148,
    title: 'PAWN PLEDGE RECEIPT',
    show_phone: true,
    show_address: true,
    footer_note: 'Original receipt must be surrendered at the time of article redemption.'
  }
};

export function getPriceListNames(appSettings = {}) {
  return {
    ...DEFAULT_PRICE_LIST_NAMES,
    ...(appSettings?.price_list_names || {})
  };
}

// ============================================================================
// 2. SMART ROUND-OFF & EDITABLE MARKUP % CALCULATOR
// ============================================================================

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
// 4. CUSTOMER CATEGORY-SPECIFIC PRICE MATRIX (customer_category_prices)
// ============================================================================

export async function loadCustomerCategoryPrices(customerId) {
  if (!customerId || !supabase || !isConfigured()) return [];
  const { data, error } = await supabase
    .from('customer_category_prices')
    .select('*')
    .eq('customer_id', Number(customerId))
    .order('item_category');
  if (error) throw error;
  return data || [];
}

export async function saveCustomerCategoryPrice({ customerId, itemCategory, priceTier }) {
  const cleanCat = String(itemCategory || '').trim().toUpperCase();
  const cleanTier = String(priceTier || 'DEFAULT').trim().toUpperCase();
  if (!customerId || !cleanCat) {
    throw new Error('Customer and Item Category are required.');
  }
  if (!supabase || !isConfigured()) {
    return { customer_id: Number(customerId), item_category: cleanCat, price_tier: cleanTier };
  }

  const { data, error } = await supabase
    .from('customer_category_prices')
    .upsert(
      { customer_id: Number(customerId), item_category: cleanCat, price_tier: cleanTier },
      { onConflict: 'customer_id,item_category' }
    )
    .select()
    .single();
  if (error) throw error;
  return data;
}

export async function deleteCustomerCategoryPrice(id) {
  if (!id || !supabase || !isConfigured()) return { success: true };
  const { error } = await supabase.from('customer_category_prices').delete().eq('id', Number(id));
  if (error) throw error;
  return { success: true };
}

/**
 * Deterministic Unit Price Resolver:
 * 1. Check customer's category-specific override (e.g. Gold on COMBO, Micro on BATTERY)
 * 2. Fallback to customer's primary customer_type
 * 3. Fallback to DEFAULT price (price_default)
 */
export function resolveEffectiveUnitPrice({ product, customer = null, categoryOverrides = [] }) {
  const itemCat = String(product?.category || '').trim().toUpperCase();
  const override = (categoryOverrides || []).find(
    (o) =>
      (!customer?.id || Number(o.customer_id) === Number(customer.id)) &&
      String(o.item_category || '').trim().toUpperCase() === itemCat
  );

  const effectiveTier = String(
    override?.price_tier || customer?.customer_type || 'DEFAULT'
  ).toUpperCase();

  const defaultRate = Number(product?.price_default ?? product?.price_trade_b ?? 0);
  const tierMap = {
    DEFAULT: defaultRate,
    TRADE_A: Number(product?.price_trade_a || defaultRate),
    TRADE_B: Number(product?.price_trade_b || defaultRate),
    TRADE_C: Number(product?.price_trade_c || defaultRate),
    TRADE_D: Number(product?.price_trade_d || defaultRate),
    RETAIL: Number(product?.price_retail || defaultRate)
  };

  const unitPrice = tierMap[effectiveTier] ?? defaultRate;
  const benchmarkRegular = Math.max(defaultRate, Number(product?.price_retail || 0));
  const groupSavingsPerUnit = Math.max(0, Number((benchmarkRegular - unitPrice).toFixed(2)));

  return {
    effectiveTier,
    unitPrice,
    benchmarkRegular,
    groupSavingsPerUnit,
    isCategoryOverride: Boolean(override)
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

    // Enter advances horizontally to the next enabled column just like Tab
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

    // Tab at the last enabled cell of the last row auto-appends a new row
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
// 6. CONFIG-DRIVEN ZERO-LEAKAGE PRINT TEMPLATE RENDERER
// ============================================================================

function escHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function getMergedPrintConfig(docType, appSettings = {}) {
  const base = DEFAULT_PRINT_TEMPLATES[docType] || DEFAULT_PRINT_TEMPLATES.COUNTER_MEMO;
  const custom = appSettings?.print_templates?.[docType] || {};
  return { ...base, ...custom };
}

/**
 * Renders configurable print HTML while strictly enforcing Zero-Leakage boundaries:
 * - COUNTER_MEMO: NO GSTIN, NO HSN, NO CGST/SGST/IGST, NO Previous/Closing Khata balance.
 * - ESTIMATE: Non-posting quotation; NO tax columns or Khata balance.
 * - GST_TAX_INVOICE: Statutory tax invoice (Accountant/Admin only) with GSTIN, HSN & tax split.
 * - PAWN_RECEIPT: Non-GST pledge receipt; NO GSTIN or tax slabs.
 */
export function renderCustomPrintHtml({ docType = 'COUNTER_MEMO', appSettings = {}, data = {} }) {
  const cfg = getMergedPrintConfig(docType, appSettings);
  const shopName = escHtml(appSettings?.shop_name || 'VTEL Spares & Service');
  const shopAddress = escHtml(appSettings?.shop_address || '');
  const shopPhone = escHtml(appSettings?.shop_phone || '');
  const widthCss = `${Number(cfg.paper_width_mm || 80)}mm`;
  const nowStr = escHtml(data.date_str || new Date().toLocaleString('en-IN'));

  // --- A. COUNTER MEMO & ESTIMATE (ZERO TAX / ZERO KHATA BALANCE LEAK) ---
  if (docType === 'COUNTER_MEMO' || docType === 'ESTIMATE') {
    const isEstimate = docType === 'ESTIMATE';
    const refNo = escHtml(isEstimate ? data.estimate_no || 'EST' : data.memo_no || 'MEMO');
    const items = Array.isArray(data.items) ? data.items : [];

    let groupSavingsTotal = 0;
    const rowsHtml = items
      .map((item, idx) => {
        const qty = Number(item.qty || 0);
        const rate = Number(item.actual_price ?? item.unit_price ?? 0);
        const regRate = Number(item.default_price ?? item.benchmark_regular ?? rate);
        const lineDisc = Number(item.computed_line_discount ?? item.line_discount ?? 0);
        const sub = Number(item.subtotal ?? qty * rate - lineDisc);
        const tierSaved = regRate > rate && qty > 0 ? (regRate - rate) * qty : 0;
        groupSavingsTotal += tierSaved;
        const combinedLineSaved = tierSaved + Math.max(0, lineDisc);

        return `
          <tr>
            <td style="padding:3px 2px;vertical-align:top;">
              <div style="font-weight:600;">${idx + 1}. ${escHtml(item.name || item.product_name)}</div>
              ${
                cfg.show_discount_col && combinedLineSaved > 0
                  ? `<div style="font-size:10px;color:#333;">Reg: ₹${regRate.toFixed(0)} | Saved: ₹${combinedLineSaved.toFixed(2)}</div>`
                  : ''
              }
            </td>
            <td style="padding:3px 2px;text-align:center;vertical-align:top;">${qty}</td>
            <td style="padding:3px 2px;text-align:right;vertical-align:top;">${rate.toFixed(0)}</td>
            <td style="padding:3px 2px;text-align:right;font-weight:600;vertical-align:top;">${sub.toFixed(2)}</td>
          </tr>`;
      })
      .join('');

    const gross = Number(data.gross ?? data.gross_amount ?? 0);
    const manualDiscount = Number(data.discount ?? 0);
    const netPayable = Number(data.net_payable ?? data.net_amount ?? 0);
    const paidAmount = Number(data.paid_amount ?? 0);
    const totalCustomerSavings = Number((groupSavingsTotal + manualDiscount).toFixed(2));

    return `<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8" />
  <style>
    @page { size: ${widthCss} auto; margin: 3mm; }
    body { width: ${widthCss}; margin: 0 auto; font-family: Arial, sans-serif; font-size: 11px; color: #000; }
    .center { text-align: center; }
    .bold { font-weight: 700; }
    .line { border-top: 1px dashed #000; margin: 5px 0; }
    table { width: 100%; border-collapse: collapse; }
    th { border-top: 1px dashed #000; border-bottom: 1px dashed #000; padding: 4px 2px; font-size: 10px; }
    .savings-box { border: 1.5px solid #000; padding: 5px; text-align: center; font-weight: 700; margin: 6px 0; font-size: 11px; }
  </style>
</head>
<body>
  <div class="center">
    <div class="bold" style="font-size:14px;">${shopName}</div>
    ${cfg.show_address && shopAddress ? `<div style="font-size:10px;">${shopAddress}</div>` : ''}
    ${cfg.show_phone && shopPhone ? `<div style="font-size:10px;">Ph: ${shopPhone}</div>` : ''}
    <div class="bold" style="margin-top:4px;font-size:12px;">${escHtml(cfg.title)}</div>
  </div>
  <div class="line"></div>
  <div style="font-size:10px;">
    <div><strong>No:</strong> ${refNo} &nbsp;|&nbsp; <strong>Date:</strong> ${nowStr}</div>
    <div><strong>Party:</strong> ${escHtml(data.customer_name || 'Walk-in')}</div>
  </div>
  <div class="line"></div>
  <table>
    <thead>
      <tr>
        <th style="text-align:left;">Item</th>
        <th style="text-align:center;">Qty</th>
        <th style="text-align:right;">Rate</th>
        <th style="text-align:right;">Amt</th>
      </tr>
    </thead>
    <tbody>${rowsHtml}</tbody>
  </table>
  <div class="line"></div>
  <table style="font-size:11px;">
    <tr><td>Gross Total:</td><td style="text-align:right;">₹${gross.toFixed(2)}</td></tr>
    ${
      manualDiscount > 0
        ? `<tr><td>Bill Discount:</td><td style="text-align:right;">-₹${manualDiscount.toFixed(2)}</td></tr>`
        : ''
    }
    <tr class="bold" style="font-size:13px;">
      <td style="padding-top:3px;">NET PAYABLE:</td>
      <td style="text-align:right;padding-top:3px;">₹${netPayable.toFixed(2)}</td>
    </tr>
    ${
      !isEstimate
        ? `<tr><td>Paid Now:</td><td style="text-align:right;">₹${paidAmount.toFixed(2)}</td></tr>`
        : ''
    }
  </table>
  ${
    cfg.show_savings_banner && totalCustomerSavings > 0
      ? `<div class="savings-box">★ YOU SAVED ₹${totalCustomerSavings.toFixed(2)} ON THIS BILL! ★</div>`
      : ''
  }
  <div class="line"></div>
  <div class="center" style="font-size:9.5px;">${escHtml(cfg.footer_note || '')}</div>
</body>
</html>`;
  }

  // --- B. STATUTORY GST TAX INVOICE (ACCOUNTANT / ADMIN ON-DEMAND) ---
  if (docType === 'GST_TAX_INVOICE') {
    const shopGstin = escHtml(appSettings?.shop_gstin || '');
    const custGstin = escHtml(data.customer_gstin || 'Unregistered / B2C');
    const items = Array.isArray(data.items) ? data.items : [];
    const isInterstate = Boolean(data.is_interstate);
    const hsnMap = new Map();

    const rowsHtml = items
      .map((it, idx) => {
        const qty = Number(it.qty || 0);
        const taxable = Number(it.taxable_value || 0);
        const rate = qty ? taxable / qty : Number(it.taxable_rate || 0);
        const cgst = Number(it.cgst_amount || 0);
        const sgst = Number(it.sgst_amount || 0);
        const igst = Number(it.igst_amount || 0);
        const lineTotal = Number(it.line_total ?? taxable + cgst + sgst + igst);
        const hsn = String(it.hsn_code || '8517');
        const gstPct = Number(it.gst_rate || 18);

        const hKey = `${hsn}_${gstPct}`;
        const prev = hsnMap.get(hKey) || { hsn, gstPct, taxable: 0, cgst: 0, sgst: 0, igst: 0 };
        prev.taxable += taxable;
        prev.cgst += cgst;
        prev.sgst += sgst;
        prev.igst += igst;
        hsnMap.set(hKey, prev);

        return `
          <tr>
            <td>${idx + 1}</td>
            <td>${escHtml(it.product_name || it.name)}</td>
            <td>${escHtml(hsn)}</td>
            <td style="text-align:center;">${qty}</td>
            <td style="text-align:right;">${rate.toFixed(2)}</td>
            <td style="text-align:right;">${taxable.toFixed(2)}</td>
            ${
              isInterstate
                ? `<td style="text-align:right;">${igst.toFixed(2)} (${gstPct}%)</td>`
                : `<td style="text-align:right;">${cgst.toFixed(2)}</td><td style="text-align:right;">${sgst.toFixed(2)}</td>`
            }
            <td style="text-align:right;font-weight:600;">${lineTotal.toFixed(2)}</td>
          </tr>`;
      })
      .join('');

    const hsnRowsHtml = Array.from(hsnMap.values())
      .map(
        (h) => `
        <tr>
          <td>${escHtml(h.hsn)}</td>
          <td style="text-align:right;">₹${h.taxable.toFixed(2)}</td>
          <td style="text-align:center;">${h.gstPct}%</td>
          ${
            isInterstate
              ? `<td style="text-align:right;">₹${h.igst.toFixed(2)}</td>`
              : `<td style="text-align:right;">₹${h.cgst.toFixed(2)}</td><td style="text-align:right;">₹${h.sgst.toFixed(2)}</td>`
          }
          <td style="text-align:right;">₹${(h.cgst + h.sgst + h.igst).toFixed(2)}</td>
        </tr>`
      )
      .join('');

    return `<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8" />
  <style>
    @page { size: A4; margin: 10mm; }
    body { font-family: Arial, sans-serif; font-size: 11px; color: #111; }
    table { width: 100%; border-collapse: collapse; margin-top: 8px; }
    th, td { border: 1px solid #333; padding: 5px 6px; }
    th { background: #f1f5f9; font-size: 10px; }
    .hdr { display: flex; justify-content: space-between; border: 1px solid #333; padding: 10px; }
  </style>
</head>
<body>
  <div style="text-align:center;font-weight:700;font-size:15px;margin-bottom:6px;">${escHtml(cfg.title)}</div>
  <div class="hdr">
    <div>
      <div style="font-weight:700;font-size:13px;">${shopName}</div>
      <div>${shopAddress}</div>
      <div>Phone: ${shopPhone}</div>
      <div><strong>GSTIN:</strong> ${shopGstin}</div>
    </div>
    <div style="text-align:right;">
      <div><strong>Invoice No:</strong> ${escHtml(data.gst_invoice_no || '')}</div>
      <div><strong>Date:</strong> ${escHtml(data.invoice_date || nowStr.slice(0, 10))}</div>
      <div><strong>Billed To:</strong> ${escHtml(data.customer_name || '')}</div>
      <div><strong>Customer GSTIN:</strong> ${custGstin}</div>
    </div>
  </div>
  <table>
    <thead>
      <tr>
        <th>#</th><th>Description</th><th>HSN</th><th>Qty</th><th>Rate</th><th>Taxable</th>
        ${isInterstate ? '<th>IGST</th>' : '<th>CGST</th><th>SGST</th>'}
        <th>Total</th>
      </tr>
    </thead>
    <tbody>${rowsHtml}</tbody>
  </table>
  <div style="margin-top:10px;text-align:right;font-size:12px;">
    <div>Taxable Value: <strong>₹${Number(data.taxable_total || 0).toFixed(2)}</strong></div>
    <div>Total GST: <strong>₹${Number((data.cgst_total || 0) + (data.sgst_total || 0) + (data.igst_total || 0)).toFixed(2)}</strong></div>
    <div style="font-size:14px;margin-top:4px;">Grand Total: <strong>₹${Number(data.gst_grand_total || 0).toFixed(2)}</strong></div>
  </div>
  ${
    cfg.show_hsn_summary
      ? `<table>
          <thead>
            <tr><th>HSN/SAC</th><th>Taxable Value</th><th>GST %</th>${isInterstate ? '<th>IGST</th>' : '<th>CGST</th><th>SGST</th>'}<th>Total Tax</th></tr>
          </thead>
          <tbody>${hsnRowsHtml}</tbody>
        </table>`
      : ''
  }
  <div style="margin-top:14px;font-size:10px;color:#444;">${escHtml(cfg.footer_note || '')}</div>
</body>
</html>`;
  }

  // --- C. NON-GST PAWN PLEDGE RECEIPT (ZERO GSTIN / TAX FIELDS) ---
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8" />
  <style>
    @page { size: A5; margin: 8mm; }
    body { font-family: Arial, sans-serif; font-size: 11px; color: #111; }
    .box { border: 1.5px solid #000; padding: 10px; }
  </style>
</head>
<body>
  <div class="box">
    <div style="text-align:center;font-weight:700;font-size:14px;">${shopName} — ${escHtml(cfg.title)}</div>
    <div style="text-align:center;font-size:10px;">${shopAddress} ${shopPhone ? '| Ph: ' + shopPhone : ''}</div>
    <hr />
    <p><strong>Ticket No:</strong> ${escHtml(data.ticket_no || '')} &nbsp;|&nbsp; <strong>Date:</strong> ${escHtml(data.pledge_date || nowStr.slice(0, 10))}</p>
    <p><strong>Pledger:</strong> ${escHtml(data.pledger_name || '')} (${escHtml(data.pledger_phone || '')})</p>
    <p><strong>Article Description:</strong> ${escHtml(data.item_description || '')} (${Number(data.gross_weight_grams || 0).toFixed(2)} g)</p>
    <p><strong>Principal Advanced:</strong> ₹${Number(data.principal_amount || 0).toFixed(2)} @ ${Number(data.monthly_interest_rate || 0)}% / month</p>
    <hr />
    <div style="font-size:10px;">${escHtml(cfg.footer_note || '')}</div>
  </div>
</body>
</html>`;
}