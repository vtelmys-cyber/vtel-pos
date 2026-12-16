import { supabase, isConfigured } from '../config/supabase.js';

// --- 1. DEFAULT .XLSX TEMPLATE DEFINITIONS (6 TIERS + EDITABLE SUPPLIERS) ---
export const TEMPLATE_SCHEMAS = {
  PRODUCTS: {
    filename: 'VTEL_TEMPLATE_PRODUCTS.xlsx',
    sheetName: 'Products',
    headers: [
      'sku_barcode', 'category', 'company', 'model_name', 'variant_grade', 'colour',
      'tax_category', 'gst_full_price', 'gst_official_price', 'hsn_code', 'gst_rate',
      'cost_price', 'price_default', 'price_trade_a', 'price_trade_b', 'price_trade_c',
      'price_trade_d', 'price_retail', 'actual_stock_qty', 'statutory_stock_qty'
    ],
    sampleRow: {
      sku_barcode: 'SKU-1001',
      category: 'COMBO',
      company: 'SAMSUNG',
      model_name: 'M31 / M31S / F41',
      variant_grade: 'OLED',
      colour: '',
      tax_category: 'GST_PARTIAL',
      gst_full_price: 0,
      gst_official_price: 1180,
      hsn_code: '8517',
      gst_rate: 18,
      cost_price: 1450,
      price_default: 1800,
      price_trade_a: 1650,
      price_trade_b: 1700,
      price_trade_c: 1750,
      price_trade_d: 1780,
      price_retail: 2200,
      actual_stock_qty: 10,
      statutory_stock_qty: 6
    }
  },
  CUSTOMERS: {
    filename: 'VTEL_TEMPLATE_CUSTOMERS.xlsx',
    sheetName: 'Customers',
    headers: ['shop_name', 'phone', 'customer_type', 'gstin', 'state_code', 'credit_limit', 'opening_balance', 'address'],
    sampleRow: {
      shop_name: 'FixTech Mobiles',
      phone: '9876543210',
      customer_type: 'DEFAULT',
      gstin: '',
      state_code: '29',
      credit_limit: 10000,
      opening_balance: 0,
      address: 'Mysuru'
    }
  },
  SUPPLIERS: {
    filename: 'VTEL_TEMPLATE_SUPPLIERS.xlsx',
    sheetName: 'Suppliers',
    headers: ['name', 'phone', 'market_location', 'settlement_cycle', 'opening_payable', 'gstin', 'address', 'city', 'state', 'email', 'notes'],
    sampleRow: {
      name: 'National Spares Hub',
      phone: '9880011223',
      market_location: 'SP Road',
      settlement_cycle: 'WEEKLY',
      opening_payable: 0,
      gstin: '',
      address: '',
      city: 'Bengaluru',
      state: 'Karnataka',
      email: '',
      notes: ''
    }
  },
  OPENING_BALANCES: {
    filename: 'VTEL_TEMPLATE_OPENING_BALANCES.xlsx',
    sheetName: 'OpeningBalances',
    headers: ['account', 'group_name', 'dr', 'cr'],
    sampleRow: {
      account: 'Cash Drawer',
      group_name: 'ASSET',
      dr: 25000,
      cr: 0
    }
  }
};

export function downloadWorkbookXlsx(sheets = [], filename = 'export.xlsx', xlsxLib = globalThis.XLSX) {
  if (!xlsxLib || !xlsxLib.utils) {
    throw new Error('SheetJS (XLSX) library is not loaded in the browser.');
  }
  const wb = xlsxLib.utils.book_new();
  for (const s of sheets) {
    const ws = xlsxLib.utils.json_to_sheet(s.rows || [], s.headers ? { header: s.headers } : undefined);
    xlsxLib.utils.book_append_sheet(wb, ws, String(s.sheetName || 'Sheet1').slice(0, 31));
  }
  xlsxLib.writeFile(wb, filename);
  return { success: true, filename, sheetCount: sheets.length };
}

export function downloadTemplate(templateKey, xlsxLib = globalThis.XLSX) {
  const spec = TEMPLATE_SCHEMAS[String(templateKey || '').toUpperCase()];
  if (!spec) throw new Error(`Unknown template key: ${templateKey}`);
  return downloadWorkbookXlsx(
    [{ sheetName: spec.sheetName, headers: spec.headers, rows: [spec.sampleRow] }],
    spec.filename,
    xlsxLib
  );
}

// --- 2. DRY-RUN VALIDATOR (9/10-DIGIT PHONES, 6 PRICE TIERS & HEADER GUARD) ---
const VALID_CUSTOMER_TIERS = ['DEFAULT', 'TRADE_A', 'TRADE_B', 'TRADE_C', 'TRADE_D', 'RETAIL'];

export function dryRunValidateImport(entityType, rawRows = []) {
  const type = String(entityType || '').toUpperCase();
  const validRows = [];
  const errors = [];

  if (!Array.isArray(rawRows) || !rawRows.length) {
    return { validRows: [], errors: ['Uploaded file contains no data rows.'], suspenseLine: null, isBalanced: true };
  }

  // Catch wrong dropdown selection immediately before validating every row
  const sampleKeys = Object.keys(rawRows[0] || {});
  if (type === 'PRODUCTS' && !sampleKeys.includes('model_name')) {
    if (sampleKeys.includes('settlement_cycle') || (sampleKeys.includes('name') && !sampleKeys.includes('sku_barcode'))) {
      return {
        validRows: [],
        errors: ['Wrong Import Type selected: This is a Suppliers file. Please select "Suppliers" in the dropdown above and re-upload.'],
        suspenseLine: null,
        isBalanced: true
      };
    }
    if (sampleKeys.includes('shop_name')) {
      return {
        validRows: [],
        errors: ['Wrong Import Type selected: This is a Customers file. Please select "Customers" in the dropdown above and re-upload.'],
        suspenseLine: null,
        isBalanced: true
      };
    }
  }

  rawRows.forEach((row, idx) => {
    const rowNo = idx + 2;

    if (type === 'PRODUCTS') {
      const model = String(row.model_name || '').trim();
      const barcode = String(row.sku_barcode || '').trim();
      if (!model) {
        errors.push(`Row ${rowNo}: model_name is required.`);
        return;
      }
      const defPrice = Number(row.price_default ?? row.price_trade_b ?? 0);
      validRows.push({
        item_type: 'PART',
        sku_barcode: barcode || `IMP-${Date.now().toString().slice(-5)}-${rowNo}`,
        category: String(row.category || 'COMBO').trim().toUpperCase(),
        company: String(row.company || '').trim() || 'GENERIC',
        model_name: model,
        variant_grade: String(row.variant_grade || 'STANDARD').trim(),
        colour: String(row.colour || '').trim(),
        tax_category: ['GST_FULL', 'GST_PARTIAL', 'NON_GST'].includes(String(row.tax_category || '').toUpperCase())
          ? String(row.tax_category).toUpperCase()
          : 'NON_GST',
        gst_full_price: Number(row.gst_full_price || 0),
        gst_official_price: Number(row.gst_official_price || 0),
        hsn_code: String(row.hsn_code || '8517').trim(),
        gst_rate: Number(row.gst_rate ?? 18),
        cost_price: Number(row.cost_price || 0),
        price_default: defPrice,
        price_trade_a: Number(row.price_trade_a ?? defPrice),
        price_trade_b: Number(row.price_trade_b ?? defPrice),
        price_trade_c: Number(row.price_trade_c ?? defPrice),
        price_trade_d: Number(row.price_trade_d ?? defPrice),
        price_retail: Number(row.price_retail ?? defPrice),
        actual_stock_qty: Math.round(Number(row.actual_stock_qty || 0)),
        statutory_stock_qty: Math.round(Number(row.statutory_stock_qty || 0)),
        is_active: true
      });
    } else if (type === 'CUSTOMERS') {
      const name = String(row.shop_name || '').trim();
      const rawPhone = String(row.phone || '').trim();
      const digitsOnly = rawPhone.replace(/\D/g, '');
      const isPlaceholder = rawPhone.toUpperCase().startsWith('NO-PHONE-');
      const phone = isPlaceholder ? rawPhone : digitsOnly;

      if (!name || (!isPlaceholder && phone.length < 9)) {
        errors.push(`Row ${rowNo}: Valid shop_name and 9-to-10 digit phone are required.`);
        return;
      }
      const rawTier = String(row.customer_type || 'DEFAULT').trim().toUpperCase();
      const gstin = String(row.gstin || '').trim().toUpperCase();
      validRows.push({
        shop_name: name,
        phone,
        customer_type: VALID_CUSTOMER_TIERS.includes(rawTier) ? rawTier : 'DEFAULT',
        gstin: gstin && gstin !== 'NAN' ? gstin : null,
        state_code: String(row.state_code || '29').trim() || '29',
        credit_limit: Number(row.credit_limit || 10000),
        current_balance: Number(row.opening_balance || 0),
        address: String(row.address || '').trim(),
        hdpos_customer_code: String(row.hdpos_customer_code || '').trim() || null
      });
    } else if (type === 'SUPPLIERS') {
      const name = String(row.name || '').trim();
      if (!name) {
        errors.push(`Row ${rowNo}: Supplier name is required.`);
        return;
      }
      const gstin = String(row.gstin || '').trim().toUpperCase();
      validRows.push({
        name,
        phone: String(row.phone || '').trim() || '',
        market_location: String(row.market_location || '').trim(),
        settlement_cycle: ['DAILY', 'WEEKLY', 'MONTHLY'].includes(String(row.settlement_cycle || '').toUpperCase())
          ? String(row.settlement_cycle).toUpperCase()
          : 'WEEKLY',
        current_payable: Number(row.opening_payable || 0),
        gstin: gstin && gstin !== 'NAN' ? gstin : null,
        address: String(row.address || '').trim(),
        city: String(row.city || '').trim(),
        state: String(row.state || '').trim(),
        email: String(row.email || '').trim(),
        notes: String(row.notes || '').trim()
      });
    } else if (type === 'OPENING_BALANCES') {
      const account = String(row.account || '').trim();
      const dr = Number(row.dr || 0);
      const cr = Number(row.cr || 0);
      if (!account || (dr === 0 && cr === 0)) {
        errors.push(`Row ${rowNo}: Account name and a non-zero Dr or Cr value are required.`);
        return;
      }
      validRows.push({
        account,
        group_name: String(row.group_name || 'ASSET').trim().toUpperCase(),
        dr: Number(dr.toFixed(2)),
        cr: Number(cr.toFixed(2))
      });
    }
  });

  let suspenseLine = null;
  let sumDr = 0;
  let sumCr = 0;
  let isBalanced = true;

  if (type === 'OPENING_BALANCES' && validRows.length > 0) {
    sumDr = Number(validRows.reduce((s, r) => s + r.dr, 0).toFixed(2));
    sumCr = Number(validRows.reduce((s, r) => s + r.cr, 0).toFixed(2));
    const diff = Number((sumDr - sumCr).toFixed(2));

    if (diff !== 0) {
      isBalanced = false;
      suspenseLine = {
        account: 'Opening Balance Suspense',
        group_name: diff > 0 ? 'LIABILITY' : 'ASSET',
        dr: diff < 0 ? Math.abs(diff) : 0,
        cr: diff > 0 ? diff : 0
      };
    }
  }

  return {
    entityType: type,
    validRows,
    errors,
    sumDr,
    sumCr,
    isBalanced,
    suspenseLine
  };
}

// --- 3. COMMIT VALIDATED BULK IMPORT TO SUPABASE (250-ROW BATCHES) ---
export async function commitBulkImport(dryRunResult, { isStatutory = false, openingDate = new Date().toISOString().slice(0, 10) } = {}) {
  if (!dryRunResult?.validRows?.length) {
    throw new Error('No valid rows available to import.');
  }

  const { entityType, validRows, suspenseLine } = dryRunResult;
  if (!supabase || !isConfigured()) {
    return {
      success: true,
      offlineMock: true,
      importedCount: validRows.length,
      suspenseApplied: Boolean(suspenseLine)
    };
  }

  const BATCH_SIZE = 250;

  if (entityType === 'PRODUCTS') {
    for (let i = 0; i < validRows.length; i += BATCH_SIZE) {
      const chunk = validRows.slice(i, i + BATCH_SIZE);
      const { error } = await supabase.from('products').upsert(chunk, { onConflict: 'sku_barcode' });
      if (error) throw error;
    }
    return { success: true, importedCount: validRows.length };
  }

  if (entityType === 'CUSTOMERS') {
    for (let i = 0; i < validRows.length; i += BATCH_SIZE) {
      const chunk = validRows.slice(i, i + BATCH_SIZE);
      const { error } = await supabase.from('customers').upsert(chunk, { onConflict: 'phone' });
      if (error) throw error;
    }
    return { success: true, importedCount: validRows.length };
  }

  if (entityType === 'SUPPLIERS') {
    const { data: existing } = await supabase.from('suppliers').select('name');
    const existingSet = new Set((existing || []).map((s) => String(s.name || '').trim().toUpperCase()));
    const freshRows = validRows.filter((r) => !existingSet.has(r.name.toUpperCase()));
    for (let i = 0; i < freshRows.length; i += BATCH_SIZE) {
      const chunk = freshRows.slice(i, i + BATCH_SIZE);
      const { error } = await supabase.from('suppliers').insert(chunk);
      if (error) throw error;
    }
    return { success: true, importedCount: freshRows.length };
  }

  if (entityType === 'OPENING_BALANCES') {
    const finalLines = suspenseLine ? [...validRows, suspenseLine] : validRows;
    const { data, error } = await supabase.rpc('process_journal_voucher', {
      p_voucher_date: openingDate,
      p_narration: suspenseLine
        ? 'Opening Balances Import (Auto-balanced via Opening Balance Suspense)'
        : 'Opening Balances Import',
      p_is_statutory: Boolean(isStatutory),
      p_lines: finalLines
    });
    if (error) throw error;
    return { success: true, importedCount: finalLines.length, suspenseApplied: Boolean(suspenseLine), rpcResult: data };
  }

  throw new Error(`Unsupported import entity type: ${entityType}`);
}

// --- 4. 1-CLICK EXPORT FOR Master_reorder_engine (V5).py ---
export function buildReorderEngineStockRows(products = []) {
  return (products || []).map((p) => ({
    CATEGORY: String(p.category || 'COMBO').trim().toUpperCase(),
    BARCODE: String(p.sku_barcode || '').trim(),
    ITEMNAME: String(p.model_name || '').trim(),
    STOCK: Number(p.actual_stock_qty ?? 0),
    SALESPRICE: Number(p.price_default ?? p.price_trade_b ?? p.price_retail ?? 0),
    COSTPRICE: Number(p.cost_price ?? 0),
    UNIQUEITEMNAME: String(p.model_name || '').trim(),
    UFTYPE: String(p.variant_grade || '').trim(),
    UFBRAND: String(p.variant_grade || '').trim(),
    UFCOLOUR: String(p.colour || '').trim()
  }));
}

export function buildReorderEngineSalesRows(invoiceItems = []) {
  const byBarcode = new Map();

  for (const row of invoiceItems || []) {
    const barcode = String(row.sku_barcode || row.products?.sku_barcode || '').trim();
    if (!barcode) continue;
    const category = String(row.category || row.products?.category || 'COMBO').trim().toUpperCase();
    const qty = Number(row.qty || 0);

    if (!byBarcode.has(barcode)) {
      byBarcode.set(barcode, {
        Category: category,
        Barcode: barcode,
        'Sales Quantity': 0,
        'Return Quantity': 0,
        'Total Quantity': 0
      });
    }

    const agg = byBarcode.get(barcode);
    if (qty > 0) agg['Sales Quantity'] += qty;
    else if (qty < 0) agg['Return Quantity'] += Math.abs(qty);
    agg['Total Quantity'] = Math.max(0, agg['Sales Quantity'] - agg['Return Quantity']);
  }

  return Array.from(byBarcode.values());
}

export async function exportReorderEngineFiles(xlsxLib = globalThis.XLSX) {
  if (!supabase || !isConfigured()) {
    throw new Error('Connect to Supabase before exporting live Reorder Engine files.');
  }

  const sinceIso = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();

  const [{ data: products, error: pErr }, { data: invItems, error: sErr }] = await Promise.all([
    supabase.from('products').select('sku_barcode, category, model_name, variant_grade, colour, actual_stock_qty, price_default, price_trade_b, price_retail, cost_price'),
    supabase.from('invoice_items').select('qty, products(sku_barcode, category), invoices!inner(created_at, status)').gte('invoices.created_at', sinceIso).neq('invoices.status', 'VOID')
  ]);

  if (pErr) throw pErr;
  if (sErr) throw sErr;

  const stockRows = buildReorderEngineStockRows(products || []);
  const salesRows = buildReorderEngineSalesRows(invItems || []);

  downloadWorkbookXlsx([{ sheetName: 'Stock', rows: stockRows }], 'VTEL_STOCK_EXPORT.xlsx', xlsxLib);
  downloadWorkbookXlsx([{ sheetName: 'Sales_30D', rows: salesRows }], 'VTEL_SALES_30D_EXPORT.xlsx', xlsxLib);

  return { success: true, stockCount: stockRows.length, salesSkuCount: salesRows.length };
}