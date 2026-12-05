import { supabase, isConfigured } from '../config/supabase.js';

// --- 1. PURE DAY BOOK AGGREGATOR (CUMULATIVE VS CREDIT SALES + ALL VOUCHERS) ---
export function computeDayBookSummary({
  invoices = [],
  purchases = [],
  receipts = [],
  vendorPayments = [],
  journals = []
} = {}) {
  let cumulativeSales = 0;
  let cashBankSales = 0;
  let creditSales = 0;
  let totalPurchases = 0;
  let totalReceipts = 0;
  let totalVendorPayments = 0;

  const entries = [];

  for (const inv of invoices) {
    if (inv.status === 'VOID') continue;
    const net = Number(inv.net_payable ?? inv.gst_grand_total ?? 0);
    const paid = Number(inv.paid_amount ?? net);
    const creditPart = Math.max(0, Number((net - paid).toFixed(2)));
    const paidPart = Number((net - creditPart).toFixed(2));

    cumulativeSales += net;
    cashBankSales += paidPart;
    creditSales += creditPart;

    entries.push({
      timestamp: inv.created_at || '',
      voucher_type: creditPart > 0 ? 'SALE (CREDIT/PART)' : 'SALE (PAID)',
      ref_no: inv.invoice_no || inv.gst_invoice_no || '',
      party: inv.customer_name || inv.customers?.shop_name || 'Walk-in',
      inflow: paidPart,
      outflow: 0,
      voucher_amount: net,
      credit_amount: creditPart,
      notes: inv.revision_no > 0 ? `Rev ${inv.revision_no}` : ''
    });
  }

  for (const pur of purchases) {
    const net = Number(pur.net_amount || 0);
    totalPurchases += net;
    entries.push({
      timestamp: pur.created_at || '',
      voucher_type: pur.is_official_gst ? 'PURCHASE (GST)' : 'PURCHASE',
      ref_no: pur.purchase_no || '',
      party: pur.suppliers?.name || pur.supplier_name || 'Supplier',
      inflow: 0,
      outflow: 0,
      voucher_amount: net,
      credit_amount: 0,
      notes: pur.supplier_bill_no ? `Bill: ${pur.supplier_bill_no}` : ''
    });
  }

  for (const r of receipts) {
    const amt = Number(r.credit_amount || r.amount || 0);
    totalReceipts += amt;
    entries.push({
      timestamp: r.created_at || '',
      voucher_type: 'RECEIPT',
      ref_no: r.reference_no || '',
      party: r.customers?.shop_name || r.party || 'Customer',
      inflow: amt,
      outflow: 0,
      voucher_amount: amt,
      credit_amount: 0,
      notes: r.notes || ''
    });
  }

  for (const vp of vendorPayments) {
    const amt = Number(vp.debit_amount || vp.amount || 0);
    totalVendorPayments += amt;
    entries.push({
      timestamp: vp.created_at || '',
      voucher_type: 'VENDOR PAYOUT',
      ref_no: vp.reference_no || '',
      party: vp.suppliers?.name || vp.party || 'Supplier',
      inflow: 0,
      outflow: amt,
      voucher_amount: amt,
      credit_amount: 0,
      notes: vp.notes || ''
    });
  }

  for (const jv of journals) {
    const amt = Number(jv.total_amount || 0);
    const isContra = String(jv.narration || '').startsWith('CONTRA:');
    entries.push({
      timestamp: jv.created_at || jv.voucher_date || '',
      voucher_type: isContra ? 'CONTRA' : 'JOURNAL',
      ref_no: jv.voucher_no || '',
      party: isContra ? 'Inter-Account Transfer' : 'General Ledger',
      inflow: 0,
      outflow: 0,
      voucher_amount: amt,
      credit_amount: 0,
      notes: jv.narration || ''
    });
  }

  entries.sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));

  return {
    entries,
    totals: {
      cumulativeSales: Number(cumulativeSales.toFixed(2)),
      cashBankSales: Number(cashBankSales.toFixed(2)),
      creditSales: Number(creditSales.toFixed(2)),
      totalPurchases: Number(totalPurchases.toFixed(2)),
      totalReceipts: Number(totalReceipts.toFixed(2)),
      totalVendorPayments: Number(totalVendorPayments.toFixed(2)),
      netCashFlow: Number((cashBankSales + totalReceipts - totalVendorPayments).toFixed(2))
    }
  };
}

// --- 2. LOAD DAY BOOK FROM SUPABASE (ROLE-ISOLATED) ---
export async function loadDayBook({
  fromDate = new Date().toISOString().slice(0, 10),
  toDate = new Date().toISOString().slice(0, 10),
  role = 'ADMIN'
} = {}) {
  if (!supabase || !isConfigured()) {
    return { fromDate, toDate, ...computeDayBookSummary() };
  }

  const startIso = `${fromDate}T00:00:00`;
  const endIso = `${toDate}T23:59:59`;
  const isStatutoryOnly = role === 'ACCOUNTANT';

  if (isStatutoryOnly) {
    const [{ data: gstInv }, { data: gstPur }, { data: statJv }] = await Promise.all([
      supabase.from('gst_invoices').select('*').gte('created_at', startIso).lte('created_at', endIso),
      supabase.from('purchase_invoices').select('*, suppliers(name)').eq('is_official_gst', true).gte('created_at', startIso).lte('created_at', endIso),
      supabase.from('journal_vouchers').select('*').eq('is_statutory', true).gte('voucher_date', fromDate).lte('voucher_date', toDate)
    ]);
    return {
      fromDate,
      toDate,
      statutoryOnly: true,
      ...computeDayBookSummary({ invoices: gstInv || [], purchases: gstPur || [], journals: statJv || [] })
    };
  }

  const [{ data: inv }, { data: pur }, { data: rcpt }, { data: vp }, { data: jv }] = await Promise.all([
    supabase.from('invoices').select('*, customers(shop_name)').gte('created_at', startIso).lte('created_at', endIso),
    supabase.from('purchase_invoices').select('*, suppliers(name)').gte('created_at', startIso).lte('created_at', endIso),
    supabase.from('customer_ledger').select('*, customers(shop_name)').eq('txn_type', 'RECEIPT').gte('created_at', startIso).lte('created_at', endIso),
    supabase.from('vendor_ledger').select('*, suppliers(name)').eq('txn_type', 'PAYMENT').gte('created_at', startIso).lte('created_at', endIso),
    supabase.from('journal_vouchers').select('*').gte('voucher_date', fromDate).lte('voucher_date', toDate)
  ]);

  return {
    fromDate,
    toDate,
    statutoryOnly: false,
    ...computeDayBookSummary({
      invoices: inv || [],
      purchases: pur || [],
      receipts: rcpt || [],
      vendorPayments: vp || [],
      journals: jv || []
    })
  };
}

// --- 3. ADMIN SECURITY & OFF-HOURS STRIP ---
export function summarizeSecurityAlerts(logs = []) {
  const unknownDeviceCount = logs.filter((l) => l.is_unknown_device).length;
  const offHoursCount = logs.filter((l) => l.is_off_hours).length;
  const lockoutCount = logs.filter((l) => l.event_type === 'LOCKOUT').length;
  return {
    totalEvents: logs.length,
    unknownDeviceCount,
    offHoursCount,
    lockoutCount,
    hasAlerts: unknownDeviceCount > 0 || offHoursCount > 0 || lockoutCount > 0,
    recentLogs: logs.slice(0, 15)
  };
}

export async function loadSecurityStrip(limit = 25) {
  if (!supabase || !isConfigured()) return summarizeSecurityAlerts([]);
  const { data, error } = await supabase
    .from('security_audit_log')
    .select('*')
    .order('created_at', { ascending: false })
    .limit(limit);
  if (error) throw error;
  return summarizeSecurityAlerts(data || []);
}

// --- 4. DAY BOOK CSV EXPORT ---
export function exportDayBookCsv(dayBook) {
  const header = ['Timestamp', 'Voucher Type', 'Ref No', 'Party', 'Voucher Amount', 'Paid Inflow', 'Credit Sale', 'Outflow', 'Notes'];
  const lines = [header.join(',')];
  for (const e of dayBook.entries || []) {
    const safeParty = `"${String(e.party || '').replace(/"/g, '""')}"`;
    const safeNotes = `"${String(e.notes || '').replace(/"/g, '""')}"`;
    lines.push([
      e.timestamp,
      e.voucher_type,
      e.ref_no,
      safeParty,
      Number(e.voucher_amount || 0).toFixed(2),
      Number(e.inflow || 0).toFixed(2),
      Number(e.credit_amount || 0).toFixed(2),
      Number(e.outflow || 0).toFixed(2),
      safeNotes
    ].join(','));
  }
  return lines.join('\n');
}