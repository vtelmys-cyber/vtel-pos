import { supabase, isConfigured } from '../config/supabase.js';

// Fetch all items currently in negative shelf stock (actual_stock_qty < 0)
export async function getNegativeStockItems() {
  if (!supabase || !isConfigured()) return [];
  const { data, error } = await supabase
    .from('products')
    .select('id, sku_barcode, company, model_name, variant_grade, tax_category, cost_price, last_3_costs, actual_stock_qty, statutory_stock_qty')
    .lt('actual_stock_qty', 0)
    .order('model_name');
  if (error) throw error;
  return (data || []).map((item) => ({
    ...item,
    deficitQty: Math.abs(Number(item.actual_stock_qty || 0))
  }));
}

// Pure helper: Groups checked reconciliation rows by supplier_id into multi-supplier batch payloads
export function buildMultiSupplierReconcileBatches(selectedRows) {
  const bySupplier = new Map();

  for (const row of selectedRows) {
    if (!row.supplier_id || Number(row.qty) <= 0) continue;
    const key = `${row.supplier_id}::${Boolean(row.is_official_gst)}::${String(row.supplier_bill_no || '').trim()}`;

    if (!bySupplier.has(key)) {
      bySupplier.set(key, {
        supplier_id: Number(row.supplier_id),
        supplier_bill_no: String(row.supplier_bill_no || '').trim() || null,
        is_official_gst: Boolean(row.is_official_gst),
        items: []
      });
    }

    bySupplier.get(key).items.push({
      product_id: Number(row.product_id),
      qty: Number(row.qty),
      purchase_rate: Number(row.purchase_rate || 0)
    });
  }

  return Array.from(bySupplier.values());
}

// Execute batch purchase creation for multiple suppliers atomically
export async function submitReconcilePurchases(selectedRows) {
  const batches = buildMultiSupplierReconcileBatches(selectedRows);
  if (!batches.length) throw new Error('Select at least one valid item with a supplier and positive quantity.');

  if (!supabase || !isConfigured()) {
    return { success: true, offlineMock: true, batches };
  }

  const { data, error } = await supabase.rpc('process_reconcile_purchases', {
    p_entries: batches
  });
  if (error) throw error;
  return data;
}

// Standalone Defective RTV Return to Supplier
export async function submitPurchaseReturnRtv({ supplierId, productId, qty, creditRate, notes = '' }) {
  if (!supplierId || !productId || Number(qty) <= 0) {
    throw new Error('Supplier, product, and positive return quantity are required.');
  }
  const { data, error } = await supabase.rpc('process_purchase_return', {
    p_supplier_id: Number(supplierId),
    p_product_id: Number(productId),
    p_qty: Number(qty),
    p_credit_rate: Number(creditRate || 0),
    p_notes: notes || 'Defective RTV Return'
  });
  if (error) throw error;
  return data;
}