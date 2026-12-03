import { supabase, isConfigured } from '../config/supabase.js';
import { queueOfflineSale } from '../core/outbox.js';
import { selectWaterfallSku } from './stock.js';

const HELD_BILLS_KEY = 'vtel_held_invoices';

export function getTierPrice(item, customerType = 'TRADE_B') {
  const map = {
    TRADE_A: item.price_trade_a,
    TRADE_B: item.price_trade_b,
    TRADE_C: item.price_trade_c,
    RETAIL: item.price_retail
  };
  return Number(map[customerType] ?? item.price_trade_b ?? item.price_retail ?? 0);
}

export class PosCartEngine {
  constructor() {
    this.customer = { id: 1, shop_name: 'Walk-in Customer', phone: '0000000000', customer_type: 'RETAIL', gstin: null };
    this.items = []; // { product_id, sku_barcode, name, qty, unit_price, disc_type: 'AMT'|'PCT', disc_val: 0, available_stock }
    this.selectedIndex = -1;
    this.invoiceDiscType = 'AMT'; // 'AMT' or 'PCT'
    this.invoiceDiscVal = 0;
    this.preferGst = false;
  }

  setCustomer(cust) {
    this.customer = cust;
    this.preferGst = Boolean(cust?.gstin && String(cust.gstin).trim().length === 15);
    // Re-price existing cart rows to new customer tier
    this.items.forEach((row) => {
      if (row._rawProduct) {
        row.unit_price = getTierPrice(row._rawProduct, cust.customer_type);
      }
    });
  }

  // Add from exact barcode scan (exact SKU)
  addExactSku(product, qty = 1) {
    const existingIdx = this.items.findIndex((x) => x.product_id === product.id);
    const rate = getTierPrice(product, this.customer.customer_type);
    const cleanName = String(product.model_name || '').replace(/\([^)]*\)/g, '').trim();

    if (existingIdx >= 0) {
      this.items[existingIdx].qty += qty;
      this.selectedIndex = existingIdx;
    } else {
      this.items.push({
        product_id: product.id,
        sku_barcode: product.sku_barcode,
        name: cleanName,
        qty,
        unit_price: rate,
        disc_type: 'AMT',
        disc_val: 0,
        available_stock: Number(product.stock_qty ?? product.actual_stock_qty ?? 0),
        _rawProduct: product
      });
      this.selectedIndex = this.items.length - 1;
    }
  }

  // Add from unified alias group using NON_GST-first waterfall
  addFromUnifiedGroup(group, qty = 1) {
    const chosenSku = selectWaterfallSku(group.skus, { preferGst: this.preferGst });
    if (!chosenSku) return null;
    this.addExactSku(chosenSku, qty);
    return chosenSku;
  }

  updateLineQty(index, newQty) {
    const q = parseInt(newQty, 10);
    if (!this.items[index] || Number.isNaN(q) || q === 0) return;
    this.items[index].qty = q; // Allows negative qty (-1) for default-to-sellable returns
  }

  updateLinePrice(index, newPrice) {
    const p = parseFloat(newPrice);
    if (!this.items[index] || Number.isNaN(p) || p < 0) return;
    this.items[index].unit_price = Math.round(p * 100) / 100;
  }

  updateLineDiscount(index, type, val) {
    if (!this.items[index]) return;
    this.items[index].disc_type = type === 'PCT' ? 'PCT' : 'AMT';
    this.items[index].disc_val = Math.max(0, parseFloat(val) || 0);
  }

  removeLine(index = this.selectedIndex) {
    if (index < 0 || index >= this.items.length) return;
    this.items.splice(index, 1);
    this.selectedIndex = this.items.length - 1;
  }

  computeTotals() {
    let rawSubtotal = 0;
    let totalLineDiscounts = 0;

    const computedLines = this.items.map((item) => {
      const base = Math.round(item.qty * item.unit_price * 100) / 100;
      const lineDisc = item.disc_type === 'PCT'
        ? Math.round(Math.abs(base) * (item.disc_val / 100) * 100) / 100
        : Math.min(Math.abs(base), Number(item.disc_val || 0));
      const signedDisc = item.qty < 0 ? -lineDisc : lineDisc;
      const netLine = Math.round((base - signedDisc) * 100) / 100;

      rawSubtotal += base;
      totalLineDiscounts += signedDisc;

      return { ...item, base, line_discount: signedDisc, netLine };
    });

    const grossAfterLineDisc = Math.round((rawSubtotal - totalLineDiscounts) * 100) / 100;
    const invDisc = this.invoiceDiscType === 'PCT'
      ? Math.round(Math.max(0, grossAfterLineDisc) * (this.invoiceDiscVal / 100) * 100) / 100
      : Math.min(Math.max(0, grossAfterLineDisc), Number(this.invoiceDiscVal || 0));

    const netPayable = Math.round((grossAfterLineDisc - invDisc) * 100) / 100;
    const totalSavings = Math.round((totalLineDiscounts + invDisc) * 100) / 100;

    return {
      lines: computedLines,
      rawSubtotal: Math.round(rawSubtotal * 100) / 100,
      totalLineDiscounts: Math.round(totalLineDiscounts * 100) / 100,
      invoiceDiscount: invDisc,
      netPayable,
      totalSavings
    };
  }

  // F6: Hold current bill
  holdCurrentBill() {
    if (!this.items.length) return null;
    const held = JSON.parse(localStorage.getItem(HELD_BILLS_KEY) || '[]');
    const ticket = {
      holdId: 'HLD-' + Date.now(),
      heldAt: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      customer: this.customer,
      items: this.items,
      invoiceDiscType: this.invoiceDiscType,
      invoiceDiscVal: this.invoiceDiscVal
    };
    held.unshift(ticket);
    localStorage.setItem(HELD_BILLS_KEY, JSON.stringify(held));
    this.clear();
    return ticket;
  }

  // F7: List & restore held bill
  getHeldBills() {
    return JSON.parse(localStorage.getItem(HELD_BILLS_KEY) || '[]');
  }

  restoreHeldBill(holdId) {
    const held = this.getHeldBills();
    const idx = held.findIndex((h) => h.holdId === holdId);
    if (idx < 0) return false;
    const [ticket] = held.splice(idx, 1);
    localStorage.setItem(HELD_BILLS_KEY, JSON.stringify(held));
    this.customer = ticket.customer;
    this.items = ticket.items;
    this.invoiceDiscType = ticket.invoiceDiscType;
    this.invoiceDiscVal = ticket.invoiceDiscVal;
    this.selectedIndex = this.items.length - 1;
    return true;
  }

  clear() {
    this.items = [];
    this.selectedIndex = -1;
    this.invoiceDiscType = 'AMT';
    this.invoiceDiscVal = 0;
  }

  // F5: Save & Checkout (Online RPC with Offline Outbox Fallback)
  async checkout({ cashPaid = 0, upiPaid = 0, neftPaid = 0, neftUtr = null, pointsRedeemed = 0, billType = 'SALE' } = {}) {
    const totals = this.computeTotals();
    if (!totals.lines.length) throw new Error('Cart is empty.');

    const rpcItems = totals.lines.map((l) => ({
      product_id: l.product_id,
      name: l.name,
      qty: l.qty,
      actual_price: l.unit_price,
      line_discount: l.line_discount
    }));

    const txnUuid = crypto.randomUUID();
    const payload = {
      p_customer_id: this.customer.id,
      p_cash_paid: Number(cashPaid || 0),
      p_upi_paid: Number(upiPaid || 0),
      p_neft_paid: Number(neftPaid || 0),
      p_neft_utr: neftUtr || null,
      p_points_redeemed: Number(pointsRedeemed || 0),
      p_invoice_discount: totals.invoiceDiscount,
      p_bill_type: billType,
      p_items: rpcItems,
      p_client_txn_uuid: txnUuid
    };

    let result;
    if (supabase && isConfigured() && navigator.onLine) {
      const { data, error } = await supabase.rpc('process_dual_track_sale', payload);
      if (error) throw error;
      result = data;
    } else {
      await queueOfflineSale({ ...payload, client_txn_uuid: txnUuid });
      result = {
        success: true,
        offline: true,
        memo_no: 'OFFLINE-' + new Date().toISOString().slice(11, 19).replace(/:/g, '')
      };
    }

    const memoSnapshot = {
      memoNo: result.memo_no,
      dateStr: new Date().toLocaleString('en-IN'),
      customerName: this.customer.shop_name,
      customerPhone: this.customer.phone,
      lines: totals.lines,
      rawSubtotal: totals.rawSubtotal,
      totalSavings: totals.totalSavings,
      netPayable: totals.netPayable,
      paidAmount: Number(cashPaid || 0) + Number(upiPaid || 0) + Number(neftPaid || 0),
      offline: Boolean(result.offline)
    };

    this.clear();
    return { result, memoSnapshot };
  }
}