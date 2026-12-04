import { supabase, isConfigured } from '../config/supabase.js';

export async function loadSavedGstInvoices(search = '') {
  if (!supabase || !isConfigured()) return [];
  let query = supabase
    .from('gst_invoices')
    .select('*, gst_invoice_items(*)')
    .order('created_at', { ascending: false })
    .limit(100);

  if (search && search.trim()) {
    const q = search.trim();
    query = query.or(`gst_invoice_no.ilike.%${q}%,customer_name.ilike.%${q}%,customer_gstin.ilike.%${q}%`);
  }

  const { data, error } = await query;
  if (error) throw error;
  return data || [];
}

// Pure helper: Generate GSTR-1 B2B & B2C CSV text for offline utility / CA filing
export function generateGstr1Csv(gstInvoices) {
  const active = (gstInvoices || []).filter((inv) => inv.status === 'ACTIVE');
  const headers = [
    'Section',
    'GSTIN/UIN of Recipient',
    'Receiver Name',
    'Invoice Number',
    'Invoice Date',
    'Invoice Value',
    'Place Of Supply',
    'Taxable Value',
    'CGST Amount',
    'SGST Amount',
    'IGST Amount'
  ];

  const rows = active.map((inv) => [
    inv.invoice_type || (inv.customer_gstin ? 'B2B' : 'B2C'),
    inv.customer_gstin || '',
    `"${String(inv.customer_name || '').replace(/"/g, '""')}"`,
    inv.gst_invoice_no,
    new Date(inv.created_at || Date.now()).toLocaleDateString('en-IN'),
    Number(inv.gst_grand_total || 0).toFixed(2),
    inv.place_of_supply || '29',
    Number(inv.taxable_total || 0).toFixed(2),
    Number(inv.cgst_total || 0).toFixed(2),
    Number(inv.sgst_total || 0).toFixed(2),
    Number(inv.igst_total || 0).toFixed(2)
  ]);

  return [headers.join(','), ...rows.map((r) => r.join(','))].join('\n');
}

// Pure helper: Compute Balanced Trial Balance & P&L from Journal Lines + Sales + Purchases + Stock
export function computeFinancialStatements({
  journalLines = [],
  totalSales = 0,
  totalPurchases = 0,
  closingStockValue = 0,
  receivablesTotal = 0,
  payablesTotal = 0
}) {
  const headMap = new Map();

  const addLedger = (head, group, dr, cr) => {
    if (!headMap.has(head)) {
      headMap.set(head, { account_head: head, account_group: group, debit: 0, credit: 0 });
    }
    const entry = headMap.get(head);
    entry.debit = Math.round((entry.debit + Number(dr || 0)) * 100) / 100;
    entry.credit = Math.round((entry.credit + Number(cr || 0)) * 100) / 100;
  };

  for (const jl of journalLines) {
    addLedger(jl.account_head, jl.account_group || 'EXPENSE', jl.debit_amount, jl.credit_amount);
  }

  if (totalSales > 0) addLedger('Sales Revenue', 'INCOME', 0, totalSales);
  if (totalPurchases > 0) addLedger('Purchases (COGS)', 'EXPENSE', totalPurchases, 0);
  if (receivablesTotal > 0) addLedger('Accounts Receivable (Debtors)', 'ASSET', receivablesTotal, 0);
  if (payablesTotal > 0) addLedger('Accounts Payable (Creditors)', 'LIABILITY', 0, payablesTotal);

  const trialRows = Array.from(headMap.values());
  const sumDr = Math.round(trialRows.reduce((s, r) => s + r.debit, 0) * 100) / 100;
  const sumCr = Math.round(trialRows.reduce((s, r) => s + r.credit, 0) * 100) / 100;

  let totalIncome = Number(closingStockValue || 0);
  let totalExpense = 0;

  for (const r of trialRows) {
    if (r.account_group === 'INCOME') totalIncome += r.credit - r.debit;
    if (r.account_group === 'EXPENSE') totalExpense += r.debit - r.credit;
  }

  const netProfit = Math.round((totalIncome - totalExpense) * 100) / 100;

  return {
    trialRows,
    sumDr,
    sumCr,
    closingStockValue: Math.round(Number(closingStockValue || 0) * 100) / 100,
    totalIncome: Math.round(totalIncome * 100) / 100,
    totalExpense: Math.round(totalExpense * 100) / 100,
    netProfit
  };
}