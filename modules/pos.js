import { supabase, isConfigured } from '../config/supabase.js';

// --- 1. TIER PRICE & CART ENGINE (6 Tiers incl. DEFAULT + Row Stock Tracking) ---
export function getTierPrice(product, customerType = 'DEFAULT') {
  const defaultRate = Number(product.price_default ?? product.price_trade_b ?? 0);
  const map = {
    DEFAULT: defaultRate,
    TRADE_A: Number(product.price_trade_a || defaultRate),
    TRADE_B: Number(product.price_trade_b || defaultRate),
    TRADE_C: Number(product.price_trade_c || defaultRate),
    TRADE_D: Number(product.price_trade_d || defaultRate),
    RETAIL: Number(product.price_retail || defaultRate)
  };
  const key = String(customerType || 'DEFAULT').toUpperCase();
  return map[key] ?? defaultRate;
}

export class PosCartEngine {
  constructor() {
    this.items = [];
    this.invoiceDiscount = 0;
    this.invoiceDiscountType = 'FLAT'; // 'FLAT' | 'PERCENT'
    this.pointsRedeemed = 0;
    this.selectedIndex = -1;
  }

  addItem(product, customerType = 'DEFAULT', qty = 1, overrideUnitPrice = null) {
    const unitPrice = overrideUnitPrice !== null ? Number(overrideUnitPrice) : getTierPrice(product, customerType);
    const availableStock = Number(product.stock_qty ?? product.actual_stock_qty ?? 0);
    const existingIdx = this.items.findIndex(
      (i) => i.product_id === product.id && i.qty > 0 && qty > 0
    );
    if (existingIdx >= 0) {
      this.items[existingIdx].qty += qty;
      this.selectedIndex = existingIdx;
    } else {
      this.items.push({
        product_id: product.id,
        sku_barcode: product.sku_barcode || '',
        name: product.model_name,
        category: product.category || 'COMBO',
        qty,
        stock_qty: availableStock,
        is_market_sourced: availableStock <= 0,
        actual_price: unitPrice,
        default_price: Number(product.price_default ?? unitPrice),
        line_discount: 0,
        line_discount_type: 'FLAT'
      });
      this.selectedIndex = this.items.length - 1;
    }
    return this.getSummary();
  }

  updateQty(index, newQty) {
    if (!this.items[index]) return this.getSummary();
    const q = Number(newQty);
    if (q === 0) {
      this.items.splice(index, 1);
      this.selectedIndex = Math.min(this.selectedIndex, this.items.length - 1);
    } else {
      this.items[index].qty = q;
      if (q > this.items[index].stock_qty) {
        this.items[index].is_market_sourced = true;
      }
    }
    return this.getSummary();
  }

  updatePrice(index, newPrice) {
    if (!this.items[index]) return this.getSummary();
    this.items[index].actual_price = Math.max(0, Number(newPrice || 0));
    return this.getSummary();
  }

  updateLineDiscount(index, val, type = 'FLAT') {
    if (!this.items[index]) return this.getSummary();
    this.items[index].line_discount = Math.max(0, Number(val || 0));
    this.items[index].line_discount_type = type;
    return this.getSummary();
  }

  toggleMarketSourced(index) {
    if (!this.items[index]) return this.getSummary();
    this.items[index].is_market_sourced = !this.items[index].is_market_sourced;
    return this.getSummary();
  }

  toggleReturn(index) {
    if (!this.items[index]) return this.getSummary();
    this.items[index].qty = -this.items[index].qty;
    return this.getSummary();
  }

  removeItem(index) {
    if (!this.items[index]) return this.getSummary();
    this.items.splice(index, 1);
    this.selectedIndex = Math.min(this.selectedIndex, this.items.length - 1);
    return this.getSummary();
  }

  setInvoiceDiscount(val, type = 'FLAT') {
    this.invoiceDiscount = Math.max(0, Number(val || 0));
    this.invoiceDiscountType = type;
    return this.getSummary();
  }

  clear() {
    this.items = [];
    this.invoiceDiscount = 0;
    this.pointsRedeemed = 0;
    this.selectedIndex = -1;
  }

  getSummary() {
    let gross = 0;
    let totalLineDiscount = 0;

    const lines = this.items.map((item) => {
      const rawSub = item.qty * item.actual_price;
      const lineDiscAmt =
        item.line_discount_type === 'PERCENT'
          ? Math.abs(rawSub) * (item.line_discount / 100)
          : item.line_discount;
      const signedDisc = item.qty >= 0 ? lineDiscAmt : -lineDiscAmt;
      const subtotal = Number((rawSub - signedDisc).toFixed(2));
      gross += rawSub;
      totalLineDiscount += signedDisc;
      return { ...item, computed_line_discount: Number(signedDisc.toFixed(2)), subtotal };
    });

    const afterLineDisc = gross - totalLineDiscount;
    const invDiscAmt =
      this.invoiceDiscountType === 'PERCENT'
        ? Math.abs(afterLineDisc) * (this.invoiceDiscount / 100)
        : this.invoiceDiscount;

    const netPayable = Number((afterLineDisc - invDiscAmt - this.pointsRedeemed).toFixed(2));

    return {
      lines,
      gross: Number(gross.toFixed(2)),
      totalLineDiscount: Number(totalLineDiscount.toFixed(2)),
      invoiceDiscountAmount: Number(invDiscAmt.toFixed(2)),
      pointsRedeemed: Number(this.pointsRedeemed || 0),
      netPayable
    };
  }
}

// --- 2. UNIFIED POS OMNIBOX (USB BARCODE BURST <45ms VS MANUAL SEARCH) ---
export function classifyOmniboxInput(keystrokeTimestamps, text) {
  const clean = String(text || '').trim();
  if (!clean) return { mode: 'EMPTY', query: '' };
  if (Array.isArray(keystrokeTimestamps) && keystrokeTimestamps.length >= 4) {
    let totalDelta = 0;
    for (let i = 1; i < keystrokeTimestamps.length; i++) {
      totalDelta += keystrokeTimestamps[i] - keystrokeTimestamps[i - 1];
    }
    const avgMs = totalDelta / (keystrokeTimestamps.length - 1);
    if (avgMs < 45) return { mode: 'BARCODE_BURST', query: clean, avgMs };
  }
  return { mode: 'TEXT_SEARCH', query: clean };
}

// --- 3. INLINE CUSTOMER SEARCH, QUICK-ADD (9+ DIGITS) & PREV BAL BADGE ---
export function canViewPrevBalance(role, settings = {}) {
  if (role === 'ADMIN' || role === 'DELEGATE_ACCOUNTANT') return true;
  if (role === 'COUNTER') return Boolean(settings.show_prev_bal_counter);
  return false;
}

export function searchCustomers(customersList, query, limit = 15) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return (customersList || []).slice(0, limit);
  return (customersList || [])
    .filter(
      (c) =>
        String(c.shop_name || '').toLowerCase().includes(q) ||
        String(c.phone || '').toLowerCase().includes(q)
    )
    .slice(0, limit);
}

export async function quickAddCustomer({ shopName, phone, customerType = 'DEFAULT', gstin = '' }) {
  const cleanName = String(shopName || '').trim();
  const cleanPhone = String(phone || '').replace(/\D/g, '');
  if (!cleanName || cleanPhone.length < 9) {
    throw new Error('Customer Shop Name and valid 9-to-10 digit Phone are required.');
  }
  const payload = {
    shop_name: cleanName,
    phone: cleanPhone,
    customer_type: customerType,
    gstin: String(gstin || '').trim().toUpperCase() || null
  };
  if (!supabase || !isConfigured()) {
    return { success: true, offlineMock: true, data: { id: Date.now(), ...payload, current_balance: 0 } };
  }

  const { data, error } = await supabase.from('customers').insert(payload).select().single();
  if (error) throw error;
  return { success: true, data };
}

// --- 4. MULTIPLE UPI PAYMENTS & COMMISSION RULES ---
export function calculateUpiCommissions(upiSplits = [], commissionRules = []) {
  let totalUpi = 0;
  let totalCommission = 0;

  const rows = (upiSplits || [])
    .filter((u) => Number(u.amount || 0) > 0)
    .map((u) => {
      const amt = Number(u.amount || 0);
      const label = String(u.account_label || 'Default UPI').trim();
      const rule = (commissionRules || []).find((r) => r.account_label === label);
      let comm = Number(u.commission_amount ?? 0);
      if (!u.commission_amount && rule) {
        comm = rule.type === 'PERCENT' ? (amt * Number(rule.value || 0)) / 100 : Number(rule.value || 0);
      }
      comm = Number(comm.toFixed(2));
      totalUpi += amt;
      totalCommission += comm;
      return {
        payment_mode: 'UPI',
        account_label: label,
        amount: amt,
        commission_amount: comm,
        utr_ref: String(u.utr_ref || '').trim() || null
      };
    });

  return {
    rows,
    totalUpi: Number(totalUpi.toFixed(2)),
    totalCommission: Number(totalCommission.toFixed(2))
  };
}

// --- 5. CHECKOUT SUBMISSION (OPTIONAL UTR + SPLIT UPI + UPDATED BALANCE) ---
export async function submitPosCheckout({
  customerId,
  cartSummary,
  cashPaid = 0,
  upiSplits = [],
  neftPaid = 0,
  neftUtr = null,
  commissionRules = [],
  billType = 'SALE',
  clientTxnUuid = null
}) {
  if (!customerId) throw new Error('Select a customer before saving the bill.');
  if (!cartSummary?.lines?.length) throw new Error('Cart is empty.');

  const upiCalc = calculateUpiCommissions(upiSplits, commissionRules);
  const rpcItems = cartSummary.lines.map((l) => ({
    product_id: l.product_id,
    name: l.name,
    qty: l.qty,
    actual_price: l.actual_price,
    line_discount: l.computed_line_discount || 0
  }));

  if (!supabase || !isConfigured()) {
    return {
      success: true,
      offlineMock: true,
      memo_no: `MEMO-OFFLINE-${Date.now().toString().slice(-4)}`,
      upiCalc
    };
  }

  const { data, error } = await supabase.rpc('process_dual_track_sale', {
    p_customer_id: Number(customerId),
    p_cash_paid: Number(cashPaid || 0),
    p_upi_paid: upiCalc.totalUpi,
    p_neft_paid: Number(neftPaid || 0),
    p_neft_utr: String(neftUtr || '').trim() || null,
    p_points_redeemed: Number(cartSummary.pointsRedeemed || 0),
    p_invoice_discount: Number(cartSummary.invoiceDiscountAmount || 0),
    p_bill_type: billType,
    p_items: rpcItems,
    p_client_txn_uuid: clientTxnUuid || (crypto.randomUUID ? crypto.randomUUID() : null)
  });
  if (error) throw error;

  if (upiCalc.rows.length > 0 && data?.memo_no) {
    const { data: invRow } = await supabase.from('invoices').select('id').eq('invoice_no', data.memo_no).single();
    if (invRow?.id) {
      await supabase.from('invoice_payments').insert(
        upiCalc.rows.map((r) => ({ ...r, invoice_id: invRow.id }))
      );
    }
    if (upiCalc.totalCommission > 0) {
      await supabase.rpc('process_journal_voucher', {
        p_voucher_date: new Date().toISOString().slice(0, 10),
        p_narration: `UPI Commission on ${data.memo_no}`,
        p_is_statutory: true,
        p_lines: [
          { account: 'Bank / Payment Gateway Charges', group_name: 'EXPENSE', dr: upiCalc.totalCommission, cr: 0 },
          { account: 'Bank / UPI QR Account', group_name: 'ASSET', dr: 0, cr: upiCalc.totalCommission }
        ]
      });
    }
  }

  return { ...data, upiCalc };
}

// --- 6. NON-POSTING ESTIMATES / QUOTATIONS ---
export async function createEstimate({ customer, cartSummary, notes = '' }) {
  if (!cartSummary?.lines?.length) throw new Error('Add at least one item to save an Estimate.');
  const estNo = `EST-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${Math.floor(1000 + Math.random() * 9000)}`;

  if (!supabase || !isConfigured()) {
    return { success: true, offlineMock: true, estimate_no: estNo, net_amount: cartSummary.netPayable };
  }

  const { data: est, error } = await supabase
    .from('estimates')
    .insert({
      estimate_no: estNo,
      customer_id: customer?.id || null,
      customer_name: customer?.shop_name || 'Walk-in',
      customer_phone: customer?.phone || '',
      gross_amount: cartSummary.gross,
      discount: cartSummary.invoiceDiscountAmount + cartSummary.totalLineDiscount,
      net_amount: cartSummary.netPayable,
      notes
    })
    .select()
    .single();
  if (error) throw error;

  const itemRows = cartSummary.lines.map((l) => ({
    estimate_id: est.id,
    product_id: l.product_id,
    product_name: l.name,
    qty: l.qty,
    unit_price: l.actual_price,
    line_discount: l.computed_line_discount || 0,
    subtotal: l.subtotal
  }));
  const { error: itemErr } = await supabase.from('estimate_items').insert(itemRows);
  if (itemErr) throw itemErr;

  return { success: true, estimate: est };
}

export async function listOpenEstimates() {
  if (!supabase || !isConfigured()) return [];
  const { data, error } = await supabase
    .from('estimates')
    .select('*, estimate_items(*)')
    .eq('status', 'OPEN')
    .order('created_at', { ascending: false });
  if (error) throw error;
  return data || [];
}

// --- 7. CONTROLLED EDIT OF SAVED SALES INVOICES ---
export async function editSavedInvoice({
  invoiceId,
  newItems,
  newDiscount = 0,
  newPaidAmount = 0,
  editReason,
  editedByRole = 'ADMIN'
}) {
  if (!String(editReason || '').trim()) {
    throw new Error('Mandatory Edit Reason is required to edit a saved invoice.');
  }
  if (!supabase || !isConfigured()) {
    return { success: true, offlineMock: true, invoiceId, editReason };
  }
  const { data, error } = await supabase.rpc('edit_saved_invoice', {
    p_invoice_id: Number(invoiceId),
    p_new_items: newItems,
    p_new_discount: Number(newDiscount || 0),
    p_new_paid_amount: Number(newPaidAmount || 0),
    p_edit_reason: String(editReason).trim(),
    p_edited_by_role: editedByRole
  });
  if (error) throw error;
  return data;
}

// --- 8. "SEND MESSAGE" UPDATED RUNNING BALANCE ALERT (WHATSAPP / SMS) ---
export function buildBalanceAlertMessage({ shopName = 'VTEL Spares', customerName, refNo, txnLabel = 'Bill', amount, updatedBalance }) {
  const bal = Number(updatedBalance || 0);
  const balText = bal > 0 ? `Rs. ${bal.toFixed(2)} Due` : bal < 0 ? `Rs. ${Math.abs(bal).toFixed(2)} Advance` : 'Rs. 0.00 (Settled)';
  return `Hello ${customerName || 'Customer'}, ${txnLabel} ${refNo} for Rs. ${Number(amount || 0).toFixed(2)} has been recorded at ${shopName}. Updated Khata Balance: ${balText}. Thank you!`;
}

export function buildWhatsAppDispatchUrl(phone, message) {
  const digits = String(phone || '').replace(/\D/g, '');
  const fullPhone = digits.length === 10 ? `91${digits}` : digits;
  return `https://wa.me/${fullPhone}?text=${encodeURIComponent(message)}`;
}