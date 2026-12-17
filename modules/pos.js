// ============================================================================
// VTEL POS — Core Cart Engine, Per-Piece Discount, Hold/Recall & Auto GST Split
// ============================================================================
import { supabase, isConfigured } from '../config/supabase.js';
import { queueOfflineSale } from '../core/outbox.js';

const HELD_KEY = 'vtel_held_invoices';
const ESTIMATES_KEY = 'vtel_local_estimates_v1';
const LOCAL_SALES_KEY = 'vtel_local_sales_invoices_v1';
const LOCAL_GST_KEY = 'vtel_local_gst_invoices_v1';

function round2(n) {
  const v = Number(n);
  return Number.isFinite(v) ? Math.round(v * 100) / 100 : 0;
}

function deepClone(obj) {
  return obj ? JSON.parse(JSON.stringify(obj)) : obj;
}

function readJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(key, val) {
  try {
    localStorage.setItem(key, JSON.stringify(val));
  } catch {}
}

function extractMissingCol(errMsg = '') {
  const msg = String(errMsg || '');
  let m = msg.match(/Could not find the '([^']+)' column/i);
  if (m) return m[1];
  m = msg.match(/column\s+(?:"?\w+"?\.)?"?([a-zA-Z0-9_]+)"?\s+does not exist/i);
  if (m) return m[1];
  return null;
}

async function safeInsertSingle(tableName, payload) {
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
  return { data: null, error: new Error(`Failed inserting into ${tableName}`) };
}

function genUuid() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'vtel-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}

function getFyShort(settings = {}) {
  const fy = String(settings?.active_fy || '');
  if (/^\d{4}-\d{2}$/.test(fy)) {
    return `${fy.slice(2, 4)}-${fy.slice(5, 7)}`;
  }
  const now = new Date();
  const y = now.getFullYear();
  const start = now.getMonth() >= 3 ? y : y - 1;
  return `${String(start % 100).padStart(2, '0')}-${String((start + 1) % 100).padStart(2, '0')}`;
}

function extractGstinStateCode(gstin = '') {
  const clean = String(gstin || '').trim().toUpperCase();
  if (/^\d{2}[A-Z0-9]{13}$/.test(clean)) return clean.slice(0, 2);
  return null;
}

function normalizeTaxCategory(raw = '') {
  const t = String(raw || '').trim().toUpperCase().replace(/\s+/g, '_');
  if (t === 'GST_FULL' || t === 'FULL_GST' || t === 'GST') return 'GST_FULL';
  if (t === 'GST_PARTIAL' || t === 'PARTIAL_GST' || t === 'PARTIAL') return 'GST_PARTIAL';
  return 'NON_GST';
}

// ============================================================================
// EXPORTED UTILITY HELPERS (Backward-compatible with Batch A & QA Tests)
// ============================================================================
export function getTierPrice(product, tier = 'DEFAULT') {
  if (!product) return 0;
  const key = String(tier || 'DEFAULT').toUpperCase();
  const map = {
    DEFAULT: product.price_default ?? product.price_trade_b ?? product.price_retail,
    TRADE_A: product.price_trade_a ?? product.price_default ?? product.price_trade_b,
    TRADE_B: product.price_trade_b ?? product.price_default ?? product.price_retail,
    TRADE_C: product.price_trade_c ?? product.price_default ?? product.price_trade_b,
    TRADE_D: product.price_trade_d ?? product.price_default ?? product.price_trade_b,
    RETAIL: product.price_retail ?? product.price_default ?? product.price_trade_b
  };
  const v = Number(map[key]);
  if (Number.isFinite(v) && v > 0) return v;
  return Number(product.price_default ?? product.price_trade_b ?? product.price_retail ?? 0) || 0;
}

export function isScannerBurst(intervalsMs = [], thresholdMs = 45) {
  if (!Array.isArray(intervalsMs) || intervalsMs.length < 3) return false;
  const avg = intervalsMs.reduce((s, n) => s + Number(n || 0), 0) / intervalsMs.length;
  return avg < thresholdMs;
}

export function buildUpiSplitSummary(upiSplits = []) {
  let totalUpi = 0;
  let totalCommission = 0;
  const normalized = [];

  for (const row of upiSplits || []) {
    const amount = round2(Math.max(0, Number(row?.amount) || 0));
    if (amount <= 0) continue;
    const commType = row?.comm_type === 'PCT' ? 'PCT' : 'AMT';
    const commVal = Math.max(0, Number(row?.comm_val) || 0);
    const commission = round2(commType === 'PCT' ? amount * (commVal / 100) : commVal);
    totalUpi = round2(totalUpi + amount);
    totalCommission = round2(totalCommission + commission);
    normalized.push({
      account: String(row?.account || 'Primary UPI QR').trim(),
      amount,
      comm_type: commType,
      comm_val: commVal,
      commission,
      net_credit: round2(amount - commission)
    });
  }

  return { totalUpi, totalCommission, netCredit: round2(totalUpi - totalCommission), splits: normalized };
}

export function buildBalanceWhatsAppUrl({ phone = '', shopName = 'VTEL', customerName = '', balance = 0, memoNo = '' }) {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.length < 10) return '';
  const intl = digits.length === 10 ? `91${digits}` : digits;
  const bal = Number(balance || 0);
  const statusTxt =
    bal > 0.009
      ? `Pending Balance: Rs. ${bal.toFixed(2)}`
      : bal < -0.009
      ? `Advance Credit: Rs. ${Math.abs(bal).toFixed(2)}`
      : 'Balance Settled (Rs. 0.00)';
  const msg = `Hello ${customerName || 'Customer'}, update from ${shopName}${memoNo ? ` (Memo ${memoNo})` : ''}: ${statusTxt}. Thank you!`;
  return `https://wa.me/${intl}?text=${encodeURIComponent(msg)}`;
}

export function loadLocalSavedInvoices() {
  return readJson(LOCAL_SALES_KEY, []);
}

export function loadLocalSavedGstInvoices() {
  return readJson(LOCAL_GST_KEY, []);
}

function mirrorLocalInvoice(record, key = LOCAL_SALES_KEY, maxRows = 250) {
  const list = readJson(key, []);
  const idKey = key === LOCAL_GST_KEY ? 'gst_invoice_no' : 'invoice_no';
  const filtered = list.filter((x) => String(x?.[idKey] || '') !== String(record?.[idKey] || ''));
  filtered.unshift(record);
  writeJson(key, filtered.slice(0, maxRows));
}

export function saveNonPostingEstimate({ customer, items, invoiceDiscType = 'AMT', invoiceDiscVal = 0, netAmount = 0 }) {
  const now = new Date();
  const estNo =
    'EST-' +
    now.toISOString().slice(0, 10).replace(/-/g, '') +
    '-' +
    String(Math.floor(1000 + Math.random() * 9000));
  const record = {
    estimate_no: estNo,
    created_at: now.toISOString(),
    customer: deepClone(customer),
    items: deepClone(items),
    invoiceDiscType,
    invoiceDiscVal,
    net_amount: round2(netAmount)
  };
  const list = readJson(ESTIMATES_KEY, []);
  list.unshift(record);
  writeJson(ESTIMATES_KEY, list.slice(0, 150));
  return record;
}

export function convertEstimateToCart(cartEngine, estimate) {
  if (!cartEngine || !estimate) return false;
  cartEngine.customer = deepClone(estimate.customer) || cartEngine.defaultCustomer;
  cartEngine.items = deepClone(estimate.items || []);
  cartEngine.invoiceDiscType = estimate.invoiceDiscType || 'AMT';
  cartEngine.invoiceDiscVal = Number(estimate.invoiceDiscVal || 0);
  cartEngine.selectedIndex = cartEngine.items.length - 1;
  return true;
}

export async function editSavedInvoice({
  invoiceId,
  newItems = [],
  newDiscount = 0,
  newPaidAmount = 0,
  editReason = '',
  editedByRole = 'ADMIN'
}) {
  if (!editReason || !String(editReason).trim()) {
    throw new Error('Mandatory edit reason is required.');
  }
  if (!supabase || !isConfigured()) {
    return { success: true, offlineMock: true };
  }
  const { data, error } = await supabase.rpc('edit_saved_invoice', {
    p_invoice_id: invoiceId,
    p_new_items: newItems,
    p_new_discount: round2(newDiscount),
    p_new_paid_amount: round2(newPaidAmount),
    p_edit_reason: String(editReason).trim(),
    p_edited_by_role: editedByRole
  });
  if (error) throw error;
  return data;
}

// ============================================================================
// PURE GST SPLIT CALCULATOR (Mixed NON_GST + GST_PARTIAL + GST_FULL Carts)
// ============================================================================
export function computeGstSplitFromLines({
  computedLines = [],
  taxMetaById = {},
  invoiceDiscount = 0,
  afterLineDisc = 0,
  sellerStateCode = '29',
  customerGstin = ''
}) {
  const cleanCustGstin = String(customerGstin || '').trim().toUpperCase();
  const validCustGstin = /^\d{2}[A-Z0-9]{13}$/.test(cleanCustGstin) ? cleanCustGstin : '';
  const custStateCode = extractGstinStateCode(validCustGstin);
  const isInterState = Boolean(custStateCode && sellerStateCode && custStateCode !== String(sellerStateCode).trim());

  const invDiscRatio = afterLineDisc > 0 && invoiceDiscount > 0 ? Math.min(1, invoiceDiscount / afterLineDisc) : 0;

  const gstItems = [];
  let taxableTotal = 0;
  let cgstTotal = 0;
  let sgstTotal = 0;
  let igstTotal = 0;
  let grandTotal = 0;

  for (const line of computedLines) {
    const qty = Number(line.qty || 0);
    if (qty === 0) continue;

    const meta = taxMetaById[String(line.product_id)] || line._rawProduct || line;
    const taxCat = normalizeTaxCategory(meta.tax_category);
    if (taxCat === 'NON_GST') continue;

    // Effective actual billed net after per-piece discount AND proportional invoice discount
    const lineAfterInvDisc = round2(Number(line.netLine || 0) * (1 - invDiscRatio));

    let inclusiveValue = 0;
    if (taxCat === 'GST_FULL') {
      const fullOfficial = Number(meta.gst_full_price || 0);
      inclusiveValue = fullOfficial > 0 ? round2(fullOfficial * qty) : lineAfterInvDisc;
    } else if (taxCat === 'GST_PARTIAL') {
      const partialCap = Number(meta.gst_official_price || 0);
      if (partialCap > 0) {
        const cappedAbs = Math.min(Math.abs(lineAfterInvDisc), round2(partialCap * Math.abs(qty)));
        inclusiveValue = round2(cappedAbs * Math.sign(qty));
      } else {
        inclusiveValue = lineAfterInvDisc;
      }
    }

    if (Math.abs(inclusiveValue) < 0.01) continue;

    const gstRate = Number(meta.gst_rate ?? 18);
    const safeRate = Number.isFinite(gstRate) && gstRate >= 0 ? gstRate : 18;
    const taxable = round2(inclusiveValue / (1 + safeRate / 100));
    const totalGst = round2(inclusiveValue - taxable);

    const cgst = isInterState ? 0 : round2(totalGst / 2);
    const sgst = isInterState ? 0 : round2(totalGst - cgst);
    const igst = isInterState ? totalGst : 0;

    taxableTotal = round2(taxableTotal + taxable);
    cgstTotal = round2(cgstTotal + cgst);
    sgstTotal = round2(sgstTotal + sgst);
    igstTotal = round2(igstTotal + igst);
    grandTotal = round2(grandTotal + inclusiveValue);

    gstItems.push({
      product_id: line.product_id,
      item_description: line.name,
      hsn_code: String(meta.hsn_code || '8517').trim() || '8517',
      qty,
      gst_rate: safeRate,
      taxable_value: taxable,
      cgst_amount: cgst,
      sgst_amount: sgst,
      igst_amount: igst,
      line_total: inclusiveValue
    });
  }

  return {
    hasGstItems: gstItems.length > 0,
    isInterState,
    customerGstin: validCustGstin || null,
    taxableTotal,
    cgstTotal,
    sgstTotal,
    igstTotal,
    grandTotal,
    gstItems
  };
}

// ============================================================================
// POS CART ENGINE
// ============================================================================
export class PosCartEngine {
  constructor() {
    this.defaultCustomer = {
      id: 1,
      shop_name: 'Walk-in Customer',
      phone: '0000000000',
      customer_type: 'DEFAULT',
      current_balance: 0,
      gstin: null
    };
    this.customer = deepClone(this.defaultCustomer);
    this.items = [];
    this.invoiceDiscType = 'AMT'; // 'AMT' | 'PCT'
    this.invoiceDiscVal = 0;
    this.selectedIndex = -1;
  }

  setDefaultCustomer(cust) {
    if (cust && cust.id) {
      this.defaultCustomer = deepClone(cust);
    }
  }

  setCustomer(cust) {
    if (!cust) return;
    this.customer = deepClone(cust);
  }

  addExactSku(product, qty = 1) {
    if (!product || !product.id) return;
    const addQty = parseInt(qty, 10) || 1;
    const existingIdx = this.items.findIndex((x) => Number(x.product_id) === Number(product.id));

    if (existingIdx >= 0) {
      this.items[existingIdx].qty += addQty;
      this.selectedIndex = existingIdx;
      return;
    }

    const rate = getTierPrice(product, this.customer?.customer_type || 'DEFAULT');
    this.items.push({
      product_id: product.id,
      sku_barcode: product.sku_barcode || '',
      name: product.model_name || product.name || 'Item',
      category: product.category || 'UNCATEGORIZED',
      available_stock: Number(product.actual_stock_qty ?? product.stock_qty ?? 0),
      qty: addQty,
      unit_price: rate,
      disc_type: 'AMT', // Per-piece discount type: 'AMT' (₹/pc) | 'PCT' (%/pc)
      disc_val: 0,      // Per-piece discount value
      _rawProduct: deepClone(product)
    });
    this.selectedIndex = this.items.length - 1;
  }

  updateLineQty(index, qty) {
    if (!this.items[index]) return;
    const q = parseInt(qty, 10);
    if (Number.isNaN(q) || q === 0) return;
    this.items[index].qty = q; // Allows negative qty (-1) for instant exchange return
    this.selectedIndex = index;
  }

  updateLinePrice(index, price) {
    if (!this.items[index]) return;
    const p = parseFloat(price);
    if (Number.isNaN(p) || p < 0) return;
    this.items[index].unit_price = round2(p);
    this.selectedIndex = index;
  }

  // Per-piece discount setter (used by inline inputs & F8 shortcut)
  updateLineDiscount(index, discType = 'AMT', discVal = 0) {
    if (!this.items[index]) return;
    this.items[index].disc_type = discType === 'PCT' ? 'PCT' : 'AMT';
    this.items[index].disc_val = Math.max(0, parseFloat(discVal) || 0);
    this.selectedIndex = index;
  }

  removeLine(index) {
    if (index < 0 || index >= this.items.length) return;
    this.items.splice(index, 1);
    if (this.selectedIndex >= this.items.length) {
      this.selectedIndex = this.items.length - 1;
    }
  }

  computeTotals() {
    let rawSubtotal = 0;
    let totalLineDiscount = 0;
    let totalUnits = 0;

    const lines = this.items.map((item) => {
      const qty = Number(item.qty || 0);
      const unitPrice = Number(item.unit_price || 0);
      const discType = item.disc_type === 'PCT' ? 'PCT' : 'AMT';
      const discVal = Math.max(0, Number(item.disc_val || 0));

      // PER-PIECE DISCOUNT CALCULATION
      let unitDisc = discType === 'PCT' ? unitPrice * (discVal / 100) : discVal;
      unitDisc = round2(Math.min(Math.max(0, unitDisc), unitPrice));
      const effectiveUnitPrice = round2(unitPrice - unitDisc);

      const grossLine = round2(qty * unitPrice);
      const lineDiscount = round2(qty * unitDisc); // negative on return qty (-1)
      const netLine = round2(qty * effectiveUnitPrice);

      rawSubtotal = round2(rawSubtotal + grossLine);
      totalLineDiscount = round2(totalLineDiscount + lineDiscount);
      totalUnits += qty;

      return {
        ...item,
        qty,
        unit_price: unitPrice,
        disc_type: discType,
        disc_val: discVal,
        unit_disc: unitDisc,
        per_piece_disc: unitDisc,
        effective_unit_price: effectiveUnitPrice,
        grossLine,
        lineDiscount,
        netLine
      };
    });

    const afterLineDisc = round2(rawSubtotal - totalLineDiscount);
    let invoiceDiscount =
      this.invoiceDiscType === 'PCT'
        ? round2(afterLineDisc * (Math.max(0, Number(this.invoiceDiscVal || 0)) / 100))
        : round2(Math.max(0, Number(this.invoiceDiscVal || 0)));

    if (afterLineDisc > 0) {
      invoiceDiscount = Math.min(afterLineDisc, invoiceDiscount);
    } else if (afterLineDisc < 0) {
      invoiceDiscount = 0;
    }

    const netPayable = round2(afterLineDisc - invoiceDiscount);
    const totalSavings = round2(totalLineDiscount + invoiceDiscount);

    return {
      lines,
      totalUnits,
      rawSubtotal,
      totalLineDiscount,
      afterLineDisc,
      invoiceDiscount,
      totalSavings,
      netPayable
    };
  }

  getHeldBills() {
    return readJson(HELD_KEY, []);
  }

  holdCurrentBill() {
    if (!this.items.length) return null;
    const heldList = this.getHeldBills();
    const ticket = {
      holdId: 'HOLD-' + new Date().toTimeString().slice(0, 8).replace(/:/g, '') + '-' + Math.floor(10 + Math.random() * 90),
      heldAt: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      customer: deepClone(this.customer),
      items: deepClone(this.items),
      invoiceDiscType: this.invoiceDiscType,
      invoiceDiscVal: this.invoiceDiscVal
    };
    heldList.unshift(ticket);
    writeJson(HELD_KEY, heldList.slice(0, 40));

    // Reset active cart & customer cleanly back to default walk-in customer
    this.clear();
    return ticket;
  }

  restoreHeldBill(holdId) {
    const heldList = this.getHeldBills();
    const idx = heldList.findIndex((h) => h.holdId === holdId);
    if (idx < 0) return null;
    const [ticket] = heldList.splice(idx, 1);
    writeJson(HELD_KEY, heldList);

    this.customer = deepClone(ticket.customer) || deepClone(this.defaultCustomer);
    this.items = deepClone(ticket.items || []);
    this.invoiceDiscType = ticket.invoiceDiscType || 'AMT';
    this.invoiceDiscVal = Number(ticket.invoiceDiscVal || 0);
    this.selectedIndex = this.items.length - 1;
    return ticket;
  }

  deleteHeldBill(holdId) {
    const next = this.getHeldBills().filter((h) => h.holdId !== holdId);
    writeJson(HELD_KEY, next);
  }

  clear() {
    this.items = [];
    this.invoiceDiscType = 'AMT';
    this.invoiceDiscVal = 0;
    this.selectedIndex = -1;
    this.customer = deepClone(this.defaultCustomer);
  }

  // ==========================================================================
  // CHECKOUT — SAVES 1 COUNTER MEMO + AUTO-GENERATES STATUTORY GST INVOICE
  // ==========================================================================
  async checkout({
    cashPaid = 0,
    upiPaid = 0,
    upiSplits = [],
    neftPaid = 0,
    neftUtr = null,
    pointsRedeemed = 0,
    appSettings = {},
    sellerStateCode = null
  } = {}) {
    if (!this.items.length) throw new Error('Cart is empty.');

    const totals = this.computeTotals();
    const cust = this.customer || this.defaultCustomer;
    const custId = Number(cust.id || 1);

    const upiSummary = Array.isArray(upiSplits) && upiSplits.length > 0
      ? buildUpiSplitSummary(upiSplits)
      : { totalUpi: round2(Math.max(0, Number(upiPaid) || 0)), totalCommission: 0, splits: [] };

    const cleanCash = round2(Math.max(0, Number(cashPaid) || 0));
    const cleanUpi = round2(Math.max(0, Number(upiPaid) || 0)) || upiSummary.totalUpi;
    const cleanNeft = round2(Math.max(0, Number(neftPaid) || 0));
    const cleanPts = round2(Math.max(0, Number(pointsRedeemed) || 0));
    const totalPaid = round2(cleanCash + cleanUpi + cleanNeft + cleanPts);
    const clientUuid = genUuid();
    const nowIso = new Date().toISOString();
    const memoNo =
      'MEM-' +
      nowIso.slice(2, 10).replace(/-/g, '') +
      '-' +
      String(Math.floor(1000 + Math.random() * 9000));

    const resolvedStateCode =
      sellerStateCode ||
      appSettings?.gst_print_profile?.state_code ||
      appSettings?.shop_state_code ||
      '29';

    // Always fetch authoritative tax metadata directly from public.products (works even for COUNTER 1111)
    const taxMetaById = {};
    const productIds = Array.from(new Set(totals.lines.map((l) => Number(l.product_id)).filter((n) => Number.isFinite(n) && n > 0)));
    if (supabase && isConfigured() && navigator.onLine !== false && productIds.length > 0) {
      try {
        const { data: prodRows } = await supabase
          .from('products')
          .select('id, sku_barcode, model_name, tax_category, gst_rate, hsn_code, gst_full_price, gst_official_price, actual_stock_qty, statutory_stock_qty')
          .in('id', productIds);
        for (const row of prodRows || []) {
          taxMetaById[String(row.id)] = row;
        }
      } catch {}
    }

    const gstSplit = computeGstSplitFromLines({
      computedLines: totals.lines,
      taxMetaById,
      invoiceDiscount: totals.invoiceDiscount,
      afterLineDisc: totals.afterLineDisc,
      sellerStateCode: resolvedStateCode,
      customerGstin: cust.gstin || ''
    });

    const rpcItems = totals.lines.map((l) => ({
      product_id: l.product_id,
      name: l.name,
      qty: l.qty,
      unit_price: l.unit_price,
      unit_disc: l.unit_disc,
      actual_price: l.effective_unit_price,
      subtotal: l.netLine
    }));

    const rpcPayload = {
      p_client_txn_uuid: clientUuid,
      p_customer_id: custId,
      p_cash_paid: cleanCash,
      p_upi_paid: cleanUpi,
      p_neft_paid: cleanNeft,
      p_neft_utr: neftUtr || null,
      p_discount: totals.totalSavings,
      p_items: rpcItems
    };

    let savedInvoice = null;
    let usedRpc = false;
    let rpcGstAlreadyCreated = false;
    let gstInvoiceSaved = null;
    let queuedOffline = false;

    if (supabase && isConfigured() && navigator.onLine !== false) {
      // 1. Try atomic dual-track RPC first
      try {
        const { data: rpcRes, error: rpcErr } = await supabase.rpc('process_dual_track_sale', rpcPayload);
        if (!rpcErr && rpcRes && rpcRes.success !== false) {
          usedRpc = true;
          savedInvoice = {
            id: rpcRes.invoice_id || null,
            invoice_no: rpcRes.invoice_no || memoNo,
            customer_id: custId,
            gross_amount: totals.rawSubtotal,
            discount: totals.totalSavings,
            net_payable: totals.netPayable,
            paid_amount: totalPaid,
            created_at: nowIso,
            customers: { shop_name: cust.shop_name, phone: cust.phone },
            invoice_items: totals.lines.map((l) => ({
              product_id: l.product_id,
              product_name: l.name,
              qty: l.qty,
              unit_price: l.unit_price,
              unit_disc: l.unit_disc,
              subtotal: l.netLine
            }))
          };
          if (rpcRes.gst_invoice_id || rpcRes.gst_invoice_no) {
            rpcGstAlreadyCreated = true;
            gstInvoiceSaved = {
              id: rpcRes.gst_invoice_id,
              gst_invoice_no: rpcRes.gst_invoice_no
            };
          }
        }
      } catch {}

      // 2. Direct fallback save into invoices + invoice_items + stock + customer Khata
      if (!usedRpc) {
        const { data: invRow, error: invErr } = await safeInsertSingle('invoices', {
          invoice_no: memoNo,
          customer_id: custId,
          gross_amount: totals.rawSubtotal,
          discount: totals.totalSavings,
          net_payable: totals.netPayable,
          paid_amount: totalPaid,
          cash_paid: cleanCash,
          upi_paid: cleanUpi,
          neft_paid: cleanNeft,
          neft_utr: neftUtr || null,
          client_txn_uuid: clientUuid,
          revision_no: 0,
          created_at: nowIso
        });

        if (invErr) {
          // If network/schema rejects, queue offline cleanly rather than losing the bill
          await queueOfflineSale(rpcPayload);
          queuedOffline = true;
        } else if (invRow) {
          savedInvoice = {
            ...invRow,
            customers: { shop_name: cust.shop_name, phone: cust.phone },
            invoice_items: []
          };

          for (const l of totals.lines) {
            const { data: itemRow } = await safeInsertSingle('invoice_items', {
              invoice_id: invRow.id,
              product_id: l.product_id,
              product_name: l.name,
              qty: l.qty,
              unit_price: l.unit_price,
              subtotal: l.netLine
            });
            savedInvoice.invoice_items.push(
              itemRow || { product_id: l.product_id, product_name: l.name, qty: l.qty, unit_price: l.unit_price, subtotal: l.netLine }
            );

            // Decrement shelf stock (and statutory stock if GST item)
            const meta = taxMetaById[String(l.product_id)] || {};
            const nextActual = Number(meta.actual_stock_qty ?? l.available_stock ?? 0) - l.qty;
            const prodUpdates = { actual_stock_qty: nextActual };
            if (normalizeTaxCategory(meta.tax_category) !== 'NON_GST' && meta.statutory_stock_qty !== undefined) {
              prodUpdates.statutory_stock_qty = Number(meta.statutory_stock_qty || 0) - l.qty;
            }
            try {
              await supabase.from('products').update(prodUpdates).eq('id', l.product_id);
            } catch {}
          }

          // Update customer Khata balance & customer_ledger on credit/partial bills
          const balDue = round2(totals.netPayable - totalPaid);
          if (custId > 1 && Math.abs(balDue) > 0.009) {
            const nextBal = round2(Number(cust.current_balance || 0) + balDue);
            try {
              await supabase.from('customers').update({ current_balance: nextBal }).eq('id', custId);
              await safeInsertSingle('customer_ledger', {
                customer_id: custId,
                txn_type: 'SALE',
                reference_no: invRow.invoice_no,
                debit_amount: balDue > 0 ? balDue : 0,
                credit_amount: balDue < 0 ? Math.abs(balDue) : 0,
                running_balance: nextBal,
                payment_mode: cleanCash > 0 ? 'CASH' : cleanUpi > 0 ? 'UPI' : cleanNeft > 0 ? 'NEFT' : 'CREDIT',
                notes: `Counter Memo ${invRow.invoice_no}`
              });
              cust.current_balance = nextBal;
            } catch {}
          }
        }
      }

      // 3. GUARANTEE STATUTORY GST TAX INVOICE SAVE (fixes missing GST bills like 'dc 101..' & mixed carts)
      if (gstSplit.hasGstItems && !rpcGstAlreadyCreated && savedInvoice) {
        let alreadyExists = false;
        if (savedInvoice.id) {
          try {
            const { data: existingGst } = await supabase
              .from('gst_invoices')
              .select('id, gst_invoice_no')
              .eq('internal_invoice_id', savedInvoice.id)
              .limit(1);
            if (Array.isArray(existingGst) && existingGst[0]) {
              alreadyExists = true;
              gstInvoiceSaved = existingGst[0];
            }
          } catch {}
        }

        if (!alreadyExists) {
          const fyShort = getFyShort(appSettings);
          let nextNum = 1;
          try {
            const { data: latestGst } = await supabase
              .from('gst_invoices')
              .select('gst_invoice_no')
              .ilike('gst_invoice_no', `GST/${fyShort}/%`)
              .order('id', { ascending: false })
              .limit(1);
            if (latestGst?.[0]?.gst_invoice_no) {
              const m = String(latestGst[0].gst_invoice_no).match(/(\d+)$/);
              if (m) nextNum = parseInt(m[1], 10) + 1;
            }
          } catch {}

          const gstInvNo = `GST/${fyShort}/${String(nextNum).padStart(4, '0')}`;
          const todayDate = nowIso.slice(0, 10);
          const posLabel = gstSplit.isInterState
            ? `Inter-State (${extractGstinStateCode(gstSplit.customerGstin)})`
            : `${appSettings?.gst_print_profile?.state_name || 'Karnataka'} (${resolvedStateCode})`;

          const { data: gstRow, error: gstErr } = await safeInsertSingle('gst_invoices', {
            gst_invoice_no: gstInvNo,
            internal_invoice_id: savedInvoice.id || null,
            customer_id: custId,
            invoice_date: todayDate,
            customer_name: cust.shop_name || 'B2C Customer',
            customer_gstin: gstSplit.customerGstin,
            place_of_supply: posLabel,
            taxable_total: gstSplit.taxableTotal,
            cgst_total: gstSplit.cgstTotal,
            sgst_total: gstSplit.sgstTotal,
            igst_total: gstSplit.igstTotal,
            gst_grand_total: gstSplit.grandTotal,
            status: 'ACTIVE',
            created_at: nowIso
          });

          if (!gstErr && gstRow) {
            const savedGstItems = [];
            for (const gi of gstSplit.gstItems) {
              const { data: giRow } = await safeInsertSingle('gst_invoice_items', {
                gst_invoice_id: gstRow.id,
                product_id: gi.product_id,
                item_description: gi.item_description,
                hsn_code: gi.hsn_code,
                qty: gi.qty,
                gst_rate: gi.gst_rate,
                taxable_value: gi.taxable_value,
                cgst_amount: gi.cgst_amount,
                sgst_amount: gi.sgst_amount,
                igst_amount: gi.igst_amount,
                line_total: gi.line_total
              });
              savedGstItems.push(giRow || gi);
            }
            gstInvoiceSaved = { ...gstRow, gst_invoice_items: savedGstItems };
            mirrorLocalInvoice(gstInvoiceSaved, LOCAL_GST_KEY);
          } else {
            // Local safety mirror even if DB rejected optional columns
            gstInvoiceSaved = {
              id: `LOCAL-${Date.now()}`,
              gst_invoice_no: gstInvNo,
              invoice_date: todayDate,
              customer_name: cust.shop_name || 'B2C Customer',
              customer_gstin: gstSplit.customerGstin,
              taxable_total: gstSplit.taxableTotal,
              cgst_total: gstSplit.cgstTotal,
              sgst_total: gstSplit.sgstTotal,
              igst_total: gstSplit.igstTotal,
              gst_grand_total: gstSplit.grandTotal,
              status: 'ACTIVE',
              gst_invoice_items: gstSplit.gstItems,
              _localOnly: true
            };
            mirrorLocalInvoice(gstInvoiceSaved, LOCAL_GST_KEY);
          }
        }
      }
    } else {
      // Offline / Mock checkout
      try {
        await queueOfflineSale(rpcPayload);
        queuedOffline = true;
      } catch {}

      if (gstSplit.hasGstItems) {
        const fyShort = getFyShort(appSettings);
        gstInvoiceSaved = {
          id: `OFF-${Date.now()}`,
          gst_invoice_no: `GST/${fyShort}/OFF-${String(Date.now()).slice(-4)}`,
          invoice_date: nowIso.slice(0, 10),
          customer_name: cust.shop_name || 'B2C Customer',
          customer_gstin: gstSplit.customerGstin,
          taxable_total: gstSplit.taxableTotal,
          cgst_total: gstSplit.cgstTotal,
          sgst_total: gstSplit.sgstTotal,
          igst_total: gstSplit.igstTotal,
          gst_grand_total: gstSplit.grandTotal,
          status: 'ACTIVE',
          gst_invoice_items: gstSplit.gstItems,
          _offlineQueued: true
        };
        mirrorLocalInvoice(gstInvoiceSaved, LOCAL_GST_KEY);
      }
    }

    // Mirror final Sales Invoice record locally so Saved Sales Invoices always reflects it immediately
    const finalInvoiceRecord = savedInvoice || {
      id: `OFF-${Date.now()}`,
      invoice_no: memoNo,
      customer_id: custId,
      gross_amount: totals.rawSubtotal,
      discount: totals.totalSavings,
      net_payable: totals.netPayable,
      paid_amount: totalPaid,
      cash_paid: cleanCash,
      upi_paid: cleanUpi,
      neft_paid: cleanNeft,
      created_at: nowIso,
      customers: { shop_name: cust.shop_name, phone: cust.phone },
      invoice_items: totals.lines.map((l) => ({
        product_id: l.product_id,
        product_name: l.name,
        qty: l.qty,
        unit_price: l.unit_price,
        unit_disc: l.unit_disc,
        subtotal: l.netLine
      })),
      _offlineQueued: queuedOffline
    };
    mirrorLocalInvoice(finalInvoiceRecord, LOCAL_SALES_KEY);

    // Zero-leak Counter Memo print snapshot (NO tax tags, NO GSTIN, NO old Khata balance)
    const memoSnapshot = {
      memoNo: finalInvoiceRecord.invoice_no,
      dateStr: nowIso.slice(0, 16).replace('T', ' '),
      customerName: cust.shop_name,
      customerPhone: cust.phone,
      lines: totals.lines.map((l) => ({
        name: l.name,
        qty: l.qty,
        unit_price: l.unit_price,
        unit_disc: l.unit_disc,
        netLine: l.netLine
      })),
      rawSubtotal: totals.rawSubtotal,
      totalSavings: totals.totalSavings,
      netPayable: totals.netPayable,
      cashPaid: cleanCash,
      upiPaid: cleanUpi,
      neftPaid: cleanNeft,
      paidAmount: totalPaid
    };

    const updatedBalance = round2(Number(cust.current_balance || 0));
    const waUrl = buildBalanceWhatsAppUrl({
      phone: cust.phone,
      shopName: appSettings?.shop_name || 'VTEL',
      customerName: cust.shop_name,
      balance: updatedBalance,
      memoNo: finalInvoiceRecord.invoice_no
    });

    this.clear();

    return {
      memoSnapshot,
      savedInvoice: finalInvoiceRecord,
      gstInvoiceSaved,
      queuedOffline,
      waUrl,
      upiSummary
    };
  }
}