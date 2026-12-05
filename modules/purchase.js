import { supabase, isConfigured } from '../config/supabase.js';

// --- 1. EXISTING MILESTONE 4: NEGATIVE STOCK & MULTI-SUPPLIER RECONCILIATION ---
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

export async function submitPurchaseReturnRtv({ supplierId, productId, qty, creditRate, notes = '' }) {
  if (!supplierId || !productId || Number(qty) <= 0) {
    throw new Error('Supplier, product, and positive return quantity are required.');
  }
  if (!supabase || !isConfigured()) {
    return { success: true, offlineMock: true };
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

// --- 2. PURCHASE ADDITIONAL CHARGES (FREIGHT, PACKING, HAMALI, ROUND-OFF) ---
export function calculatePurchaseLandedSummary(items = [], charges = {}, routingMode = 'APPORTION_TO_COST') {
  const freight = Number(charges.freight || 0);
  const packing = Number(charges.packing || 0);
  const hamali = Number(charges.hamali || 0);
  const roundOff = Number(charges.round_off || 0);
  const apportionableCharges = Number((freight + packing + hamali).toFixed(2));
  const totalAdditionalCharges = Number((apportionableCharges + roundOff).toFixed(2));

  let goodsSubtotal = 0;
  for (const it of items) {
    goodsSubtotal += Number(it.qty || 0) * Number(it.purchase_rate || 0);
  }
  goodsSubtotal = Number(goodsSubtotal.toFixed(2));

  const computedItems = items.map((it) => {
    const qty = Number(it.qty || 0);
    const baseRate = Number(it.purchase_rate || 0);
    const lineSub = Number((qty * baseRate).toFixed(2));
    let landedUnitCost = baseRate;

    if (routingMode === 'APPORTION_TO_COST' && goodsSubtotal > 0 && qty > 0 && apportionableCharges > 0) {
      const share = (lineSub / goodsSubtotal) * apportionableCharges;
      landedUnitCost = Number((baseRate + share / qty).toFixed(2));
    }

    return {
      product_id: Number(it.product_id),
      qty,
      purchase_rate: baseRate,
      landed_unit_cost: landedUnitCost,
      subtotal: lineSub
    };
  });

  const netPayable = Number((goodsSubtotal + totalAdditionalCharges).toFixed(2));

  return {
    items: computedItems,
    goodsSubtotal,
    charges: { freight, packing, hamali, round_off: roundOff, routing_mode: routingMode },
    apportionableCharges,
    totalAdditionalCharges,
    netPayable
  };
}

export async function submitDirectPurchaseWithCharges({
  supplierId,
  supplierBillNo = '',
  isOfficialGst = false,
  items = [],
  charges = {},
  routingMode = 'APPORTION_TO_COST'
}) {
  if (!supplierId || !items.length) {
    throw new Error('Supplier and at least one purchase item are required.');
  }

  const summary = calculatePurchaseLandedSummary(items, charges, routingMode);
  if (!supabase || !isConfigured()) {
    return { success: true, offlineMock: true, summary };
  }

  // Use landed_unit_cost when apportioning, or raw purchase_rate when routing to indirect expense
  const batchItems = summary.items.map((it) => ({
    product_id: it.product_id,
    qty: it.qty,
    purchase_rate: routingMode === 'APPORTION_TO_COST' ? it.landed_unit_cost : it.purchase_rate
  }));

  const { data, error } = await supabase.rpc('process_reconcile_purchases', {
    p_entries: [
      {
        supplier_id: Number(supplierId),
        supplier_bill_no: String(supplierBillNo || '').trim() || null,
        is_official_gst: Boolean(isOfficialGst),
        items: batchItems
      }
    ]
  });
  if (error) throw error;

  // Record additional_charges metadata on latest purchase invoice for this supplier
  const { data: latestPur } = await supabase
    .from('purchase_invoices')
    .select('id, purchase_no')
    .eq('supplier_id', Number(supplierId))
    .order('id', { ascending: false })
    .limit(1)
    .single();

  if (latestPur?.id) {
    await supabase
      .from('purchase_invoices')
      .update({
        additional_charges: summary.charges,
        net_amount: summary.netPayable
      })
      .eq('id', latestPur.id);
  }

  // If routed to Indirect Expense, post balanced P&L Journal Voucher
  if (routingMode === 'INDIRECT_EXPENSE' && summary.apportionableCharges > 0) {
    await supabase.rpc('process_journal_voucher', {
      p_voucher_date: new Date().toISOString().slice(0, 10),
      p_narration: `Purchase Additional Charges (${latestPur?.purchase_no || supplierBillNo || 'Direct'})`,
      p_is_statutory: Boolean(isOfficialGst),
      p_lines: [
        { account: 'Freight / Packing / Hamali Expenses', group_name: 'EXPENSE', dr: summary.apportionableCharges, cr: 0 },
        { account: 'Accounts Payable / Cash', group_name: 'LIABILITY', dr: 0, cr: summary.apportionableCharges }
      ]
    });
  }

  return { success: true, purchase_no: latestPur?.purchase_no || null, summary, rpcResult: data };
}

// --- 3. CONTROLLED EDIT OF SAVED PURCHASE INVOICE ---
export async function editSavedPurchase({
  purchaseId,
  newItems = [],
  charges = {},
  routingMode = 'APPORTION_TO_COST',
  editReason = '',
  editedByRole = 'ADMIN'
}) {
  if (!String(editReason || '').trim()) {
    throw new Error('Mandatory Edit Reason is required to modify a saved purchase invoice.');
  }
  if (!newItems.length) {
    throw new Error('Revised purchase must contain at least one item.');
  }

  const summary = calculatePurchaseLandedSummary(newItems, charges, routingMode);
  if (!supabase || !isConfigured()) {
    return { success: true, offlineMock: true, purchaseId, summary, editReason };
  }

  // 1. Fetch existing purchase & check GST Filing Lock Date
  const { data: oldPur, error: fetchErr } = await supabase
    .from('purchase_invoices')
    .select('*, purchase_items(*)')
    .eq('id', Number(purchaseId))
    .single();
  if (fetchErr || !oldPur) throw new Error('Saved purchase invoice not found.');

  const { data: cfg } = await supabase.from('app_settings').select('gst_filing_lock_date').eq('id', 1).single();
  if (cfg?.gst_filing_lock_date && oldPur.created_at.slice(0, 10) <= cfg.gst_filing_lock_date) {
    throw new Error(`Purchase ${oldPur.purchase_no} is locked on or before GST Filing Lock Date (${cfg.gst_filing_lock_date}).`);
  }

  // 2. Rollback old stock quantities
  for (const oldItem of oldPur.purchase_items || []) {
    const { data: prod } = await supabase.from('products').select('actual_stock_qty').eq('id', oldItem.product_id).single();
    if (prod) {
      await supabase
        .from('products')
        .update({ actual_stock_qty: Number(prod.actual_stock_qty || 0) - Number(oldItem.qty || 0) })
        .eq('id', oldItem.product_id);
    }
  }

  // 3. Replace purchase_items & apply revised stock quantities
  await supabase.from('purchase_items').delete().eq('purchase_id', oldPur.id);
  for (const it of summary.items) {
    await supabase.from('purchase_items').insert({
      purchase_id: oldPur.id,
      product_id: it.product_id,
      qty: it.qty,
      purchase_rate: it.purchase_rate,
      subtotal: it.subtotal
    });

    const { data: prod } = await supabase.from('products').select('actual_stock_qty').eq('id', it.product_id).single();
    if (prod) {
      await supabase
        .from('products')
        .update({
          actual_stock_qty: Number(prod.actual_stock_qty || 0) + it.qty,
          cost_price: routingMode === 'APPORTION_TO_COST' ? it.landed_unit_cost : it.purchase_rate
        })
        .eq('id', it.product_id);
    }
  }

  // 4. Update Purchase Header & Supplier Payable Delta
  const newRev = Number(oldPur.revision_no || 0) + 1;
  const payableDiff = Number((summary.netPayable - Number(oldPur.net_amount || 0)).toFixed(2));

  await supabase
    .from('purchase_invoices')
    .update({
      gross_amount: summary.goodsSubtotal,
      net_amount: summary.netPayable,
      additional_charges: summary.charges,
      revision_no: newRev,
      last_edited_at: new Date().toISOString(),
      last_edit_reason: String(editReason).trim()
    })
    .eq('id', oldPur.id);

  if (payableDiff !== 0) {
    const { data: sup } = await supabase.from('suppliers').select('current_payable').eq('id', oldPur.supplier_id).single();
    if (sup) {
      const newPayable = Number((Number(sup.current_payable || 0) + payableDiff).toFixed(2));
      await supabase.from('suppliers').update({ current_payable: newPayable }).eq('id', oldPur.supplier_id);
      await supabase.from('vendor_ledger').insert({
        supplier_id: oldPur.supplier_id,
        is_statutory: Boolean(oldPur.is_official_gst),
        txn_type: 'PURCHASE_EDIT',
        reference_no: oldPur.purchase_no,
        debit_amount: Math.max(0, -payableDiff),
        credit_amount: Math.max(0, payableDiff),
        running_payable: newPayable,
        notes: `Rev ${newRev}: ${String(editReason).trim()}`
      });
    }
  }

  // 5. Immutable Before/After Audit Snapshot
  await supabase.from('invoice_audit_log').insert({
    entity_type: 'PURCHASE',
    entity_id: oldPur.id,
    reference_no: oldPur.purchase_no,
    revision_no: newRev,
    edit_reason: String(editReason).trim(),
    before_snapshot: oldPur,
    after_snapshot: summary,
    edited_by_role: editedByRole
  });

  return { success: true, purchase_no: oldPur.purchase_no, revision_no: newRev, netPayable: summary.netPayable };
}