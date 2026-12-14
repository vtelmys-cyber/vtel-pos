import { supabase, isConfigured } from '../config/supabase.js';
import { computeFinancialStatements, generateGstr1Csv } from './gst-accounts.js';

const round2 = (n) => Math.round(Number(n || 0) * 100) / 100;

// --- 1. CORPORATE REPORT SUITE A: PROFITABILITY & MARGIN ---
export function computeProfitabilityAndMarginReport({
  invoices = [],
  invoiceItems = [],
  products = [],
  purchases = [],
  journalLines = []
}) {
  const productById = new Map((products || []).map((p) => [Number(p.id), p]));

  let grossSales = 0;
  let totalDiscount = 0;
  let netSales = 0;
  let cashBankSales = 0;
  let creditSales = 0;

  for (const inv of invoices) {
    if (inv.status === 'VOID') continue;
    const net = Number(inv.net_payable ?? inv.net_amount ?? 0);
    const paid = Number(inv.paid_amount ?? 0);
    const disc = Number(inv.discount ?? 0);
    const gross = Number(inv.total_amount ?? net + disc);

    grossSales += gross;
    totalDiscount += disc;
    netSales += net;
    cashBankSales += Math.min(net, Math.max(0, paid));
    creditSales += Math.max(0, net - paid);
  }

  let estimatedCogs = 0;
  const categoryMap = new Map();

  for (const line of invoiceItems) {
    const qty = Number(line.qty || 0);
    const rev = Number(line.subtotal ?? qty * Number(line.unit_price || 0));
    const prod = productById.get(Number(line.product_id));
    const unitCost = Number(line.cost_price ?? prod?.cost_price ?? 0);
    const cogs = qty * unitCost;
    estimatedCogs += cogs;

    const cat = String(prod?.category || 'UNCLASSIFIED').toUpperCase();
    if (!categoryMap.has(cat)) {
      categoryMap.set(cat, { category: cat, units_sold: 0, revenue: 0, cogs: 0, gross_profit: 0, margin_pct: 0 });
    }
    const row = categoryMap.get(cat);
    row.units_sold += qty;
    row.revenue = round2(row.revenue + rev);
    row.cogs = round2(row.cogs + cogs);
    row.gross_profit = round2(row.revenue - row.cogs);
    row.margin_pct = row.revenue > 0 ? round2((row.gross_profit / row.revenue) * 100) : 0;
  }

  let indirectExpenses = 0;
  let otherIncome = 0;
  for (const jl of journalLines) {
    const head = String(jl.account_head || '');
    const grp = String(jl.account_group || '').toUpperCase();
    if (grp === 'EXPENSE' && !head.includes('Purchases')) {
      indirectExpenses += Number(jl.debit_amount || 0) - Number(jl.credit_amount || 0);
    } else if (grp === 'INCOME' && !head.includes('Sales')) {
      otherIncome += Number(jl.credit_amount || 0) - Number(jl.debit_amount || 0);
    }
  }

  const grossProfit = round2(netSales - estimatedCogs);
  const grossMarginPct = netSales > 0 ? round2((grossProfit / netSales) * 100) : 0;
  const netProfit = round2(grossProfit + otherIncome - indirectExpenses);
  const netMarginPct = netSales > 0 ? round2((netProfit / netSales) * 100) : 0;
  const totalPurchases = round2(
    (purchases || []).reduce((s, p) => s + Number(p.net_payable ?? p.total_amount ?? 0), 0)
  );

  const byCategory = Array.from(categoryMap.values()).sort((a, b) => b.gross_profit - a.gross_profit);

  return {
    grossSales: round2(grossSales),
    totalDiscount: round2(totalDiscount),
    netSales: round2(netSales),
    cashBankSales: round2(cashBankSales),
    creditSales: round2(creditSales),
    estimatedCogs: round2(estimatedCogs),
    grossProfit,
    grossMarginPct,
    indirectExpenses: round2(indirectExpenses),
    otherIncome: round2(otherIncome),
    netProfit,
    netMarginPct,
    totalPurchases,
    byCategory
  };
}

// --- 2. CORPORATE REPORT SUITE B: WORKING CAPITAL, AGING & CASH FLOW ---
export function computeWorkingCapitalAndAgingReport({
  customers = [],
  suppliers = [],
  invoices = [],
  customerLedger = [],
  vendorLedger = [],
  periodDays = 30,
  asOfDate = new Date()
}) {
  const nowMs = new Date(asOfDate).getTime();
  const buckets = { '0-15d': 0, '16-30d': 0, '31-60d': 0, '60+d': 0 };
  const debtorRows = [];

  // Map latest debit date per customer for aging estimation
  const lastDebitByCust = new Map();
  for (const txn of customerLedger) {
    if (Number(txn.debit_amount || 0) > 0) {
      const cid = Number(txn.customer_id);
      const tMs = new Date(txn.created_at || asOfDate).getTime();
      if (!lastDebitByCust.has(cid) || tMs > lastDebitByCust.get(cid)) {
        lastDebitByCust.set(cid, tMs);
      }
    }
  }

  let totalReceivables = 0;
  for (const c of customers) {
    const bal = round2(c.current_balance || 0);
    if (bal <= 0) continue;
    totalReceivables += bal;

    const refMs = lastDebitByCust.get(Number(c.id)) ?? new Date(c.updated_at || c.created_at || asOfDate).getTime();
    const ageDays = Math.max(0, Math.floor((nowMs - refMs) / (1000 * 60 * 60 * 24)));
    const bucket = ageDays <= 15 ? '0-15d' : ageDays <= 30 ? '16-30d' : ageDays <= 60 ? '31-60d' : '60+d';
    buckets[bucket] = round2(buckets[bucket] + bal);

    debtorRows.push({
      customer_id: c.id,
      shop_name: c.shop_name,
      phone: c.phone || '',
      balance: bal,
      age_days: ageDays,
      aging_bucket: bucket
    });
  }

  debtorRows.sort((a, b) => b.balance - a.balance);

  let totalPayables = 0;
  const creditorRows = [];
  for (const s of suppliers) {
    const due = round2(s.current_payable || 0);
    if (due <= 0) continue;
    totalPayables += due;
    creditorRows.push({ supplier_id: s.id, name: s.name, payable: due });
  }
  creditorRows.sort((a, b) => b.payable - a.payable);

  const periodNetSales = (invoices || [])
    .filter((i) => i.status !== 'VOID')
    .reduce((s, i) => s + Number(i.net_payable ?? i.net_amount ?? 0), 0);

  const dsoDays = periodNetSales > 0 ? round2((totalReceivables / periodNetSales) * Number(periodDays || 30)) : 0;

  const cashInFromSales = (invoices || [])
    .filter((i) => i.status !== 'VOID')
    .reduce((s, i) => s + Number(i.paid_amount || 0), 0);
  const cashInFromReceipts = (customerLedger || [])
    .filter((l) => l.txn_type === 'RECEIPT')
    .reduce((s, l) => s + Number(l.credit_amount || 0), 0);
  const cashOutToVendors = (vendorLedger || [])
    .filter((l) => l.txn_type === 'PAYMENT')
    .reduce((s, l) => s + Number(l.debit_amount || 0), 0);

  const totalCashIn = round2(cashInFromSales + cashInFromReceipts);
  const totalCashOut = round2(cashOutToVendors);

  return {
    totalReceivables: round2(totalReceivables),
    totalPayables: round2(totalPayables),
    netWorkingCapitalGap: round2(totalReceivables - totalPayables),
    agingBuckets: buckets,
    dsoDays,
    topDebtors: debtorRows,
    topCreditors: creditorRows,
    totalCashIn,
    totalCashOut,
    netOperatingCashFlow: round2(totalCashIn - totalCashOut)
  };
}

// --- 3. CORPORATE REPORT SUITE C: INVENTORY EFFICIENCY (ABC, GMROI, DEAD STOCK & RTV) ---
export function computeInventoryEfficiencyReport({
  products = [],
  invoiceItems = [],
  periodDays = 30,
  asOfDate = new Date()
}) {
  const nowMs = new Date(asOfDate).getTime();
  const revByProduct = new Map();
  const cogsByProduct = new Map();
  const lastSoldMsByProduct = new Map();

  for (const line of invoiceItems) {
    const pid = Number(line.product_id);
    const qty = Number(line.qty || 0);
    if (qty <= 0) continue;
    const rev = Number(line.subtotal ?? qty * Number(line.unit_price || 0));
    revByProduct.set(pid, (revByProduct.get(pid) || 0) + rev);
    cogsByProduct.set(pid, (cogsByProduct.get(pid) || 0) + qty);

    const tMs = new Date(line.created_at || asOfDate).getTime();
    if (!lastSoldMsByProduct.has(pid) || tMs > lastSoldMsByProduct.get(pid)) {
      lastSoldMsByProduct.set(pid, tMs);
    }
  }

  let totalActualStockValue = 0;
  let totalStatutoryStockValue = 0;
  let totalDefectiveUnits = 0;
  let totalDefectiveValue = 0;
  let totalPeriodGrossMargin = 0;

  const ranked = products.map((p) => {
    const pid = Number(p.id);
    const actualQty = Number(p.actual_stock_qty ?? p.stock_qty ?? 0);
    const statQty = Number(p.statutory_stock_qty ?? 0);
    const defQty = Number(p.defective_stock_qty ?? 0);
    const cost = Number(p.cost_price || 0);
    const rev = round2(revByProduct.get(pid) || 0);
    const soldQty = cogsByProduct.get(pid) || 0;
    const gm = round2(rev - soldQty * cost);

    if (actualQty > 0) totalActualStockValue += actualQty * cost;
    if (statQty > 0) totalStatutoryStockValue += statQty * cost;
    if (defQty > 0) {
      totalDefectiveUnits += defQty;
      totalDefectiveValue += defQty * cost;
    }
    totalPeriodGrossMargin += gm;

    const lastSold = lastSoldMsByProduct.get(pid);
    const idleDays = lastSold
      ? Math.floor((nowMs - lastSold) / (1000 * 60 * 60 * 24))
      : Math.floor((nowMs - new Date(p.created_at || asOfDate).getTime()) / (1000 * 60 * 60 * 24));

    return {
      product_id: pid,
      sku_barcode: p.sku_barcode || '',
      model_name: p.model_name || '',
      category: p.category || 'COMBO',
      actual_stock_qty: actualQty,
      statutory_stock_qty: statQty,
      defective_stock_qty: defQty,
      cost_price: cost,
      stock_value: round2(Math.max(0, actualQty) * cost),
      period_revenue: rev,
      period_gross_margin: gm,
      idle_days: Math.max(0, idleDays),
      abc_class: 'C'
    };
  });

  ranked.sort((a, b) => b.period_revenue - a.period_revenue);
  const totalRev = ranked.reduce((s, r) => s + r.period_revenue, 0);
  let cumRev = 0;
  const abcSummary = { A: 0, B: 0, C: 0 };

  for (const r of ranked) {
    if (totalRev <= 0 || r.period_revenue <= 0) {
      r.abc_class = 'C';
    } else {
      const shareBefore = cumRev / totalRev;
      r.abc_class = shareBefore < 0.7 ? 'A' : shareBefore < 0.9 ? 'B' : 'C';
      cumRev += r.period_revenue;
    }
    abcSummary[r.abc_class] += 1;
  }

  const deadStock60 = ranked.filter((r) => r.actual_stock_qty > 0 && r.idle_days >= 60);
  const deadStock90 = ranked.filter((r) => r.actual_stock_qty > 0 && r.idle_days >= 90);
  const deadStockCapital = round2(deadStock60.reduce((s, r) => s + r.stock_value, 0));

  const annualizedGm = totalPeriodGrossMargin * (365 / Math.max(1, Number(periodDays || 30)));
  const gmroi = totalActualStockValue > 0 ? round2(annualizedGm / totalActualStockValue) : 0;

  return {
    totalActualStockValue: round2(totalActualStockValue),
    totalStatutoryStockValue: round2(totalStatutoryStockValue),
    totalDefectiveUnits,
    totalDefectiveValue: round2(totalDefectiveValue),
    gmroi,
    abcSummary,
    deadStock60Count: deadStock60.length,
    deadStock90Count: deadStock90.length,
    deadStockCapital,
    deadStockItems: deadStock60,
    items: ranked
  };
}

// --- 4. CORPORATE REPORT SUITE D: OPERATIONAL & RISK AUDITS ---
export function computeOperationalAndRiskAuditReport({
  products = [],
  invoices = [],
  securityEvents = [],
  pawnTickets = [],
  serviceJobs = []
}) {
  const negativeStockSkus = (products || [])
    .filter((p) => Number(p.actual_stock_qty ?? p.stock_qty ?? 0) < 0)
    .map((p) => ({
      product_id: p.id,
      sku_barcode: p.sku_barcode,
      model_name: p.model_name,
      actual_stock_qty: Number(p.actual_stock_qty ?? p.stock_qty ?? 0)
    }));

  const editedInvoices = (invoices || [])
    .filter((i) => Number(i.revision_no || 0) > 0)
    .map((i) => ({
      invoice_no: i.invoice_no,
      revision_no: i.revision_no,
      net_payable: Number(i.net_payable || 0),
      last_edit_reason: i.last_edit_reason || ''
    }));

  const unknownDeviceEvents = (securityEvents || []).filter((e) => e.is_unknown_device).length;
  const offHoursEvents = (securityEvents || []).filter((e) => e.is_off_hours).length;
  const lockoutEvents = (securityEvents || []).filter((e) => e.event_type === 'LOCKOUT').length;

  const activePawns = (pawnTickets || []).filter((t) => t.status === 'ACTIVE');
  const activePawnPrincipal = round2(activePawns.reduce((s, t) => s + Number(t.principal_amount || 0), 0));
  const openServiceJobs = (serviceJobs || []).filter((j) => (j.status || j.job_status) !== 'DELIVERED').length;

  return {
    negativeStockCount: negativeStockSkus.length,
    negativeStockSkus,
    editedInvoicesCount: editedInvoices.length,
    editedInvoices,
    securitySummary: {
      totalEvents: (securityEvents || []).length,
      unknownDeviceEvents,
      offHoursEvents,
      lockoutEvents
    },
    activePawnCount: activePawns.length,
    activePawnPrincipal,
    openServiceJobs
  };
}

// --- 5. BUILD & EXPORT 1-CLICK MULTI-SHEET .XLSX EXECUTIVE BUSINESS HEALTH PACK ---
export function buildExecutiveWorkbookSheets(dataset = {}, appSettings = {}) {
  const prof = computeProfitabilityAndMarginReport(dataset);
  const wc = computeWorkingCapitalAndAgingReport(dataset);
  const inv = computeInventoryEfficiencyReport(dataset);
  const risk = computeOperationalAndRiskAuditReport(dataset);
  const fin = computeFinancialStatements({
    journalLines: dataset.journalLines || [],
    totalSales: prof.netSales,
    totalPurchases: prof.totalPurchases,
    closingStockValue: inv.totalActualStockValue,
    receivablesTotal: wc.totalReceivables,
    payablesTotal: wc.totalPayables
  });

  const shopName = appSettings.shop_name || 'VTEL Spares & Service';
  const generatedAt = new Date().toISOString();

  // Sheet 1: Executive Health Scorecard
  const sheet1Scorecard = [
    { Section: 'Metadata', Metric: 'Business Name', Value: shopName },
    { Section: 'Metadata', Metric: 'Generated At', Value: generatedAt },
    { Section: 'Profitability', Metric: 'Net Sales Revenue (₹)', Value: prof.netSales },
    { Section: 'Profitability', Metric: 'Cash / Bank / UPI Paid Sales (₹)', Value: prof.cashBankSales },
    { Section: 'Profitability', Metric: 'Credit (Khata) Sales (₹)', Value: prof.creditSales },
    { Section: 'Profitability', Metric: 'Gross Profit (₹)', Value: prof.grossProfit },
    { Section: 'Profitability', Metric: 'Gross Margin (%)', Value: prof.grossMarginPct },
    { Section: 'Profitability', Metric: 'Net Profit (₹)', Value: prof.netProfit },
    { Section: 'Working Capital', Metric: 'Total Customer Khata Receivables (₹)', Value: wc.totalReceivables },
    { Section: 'Working Capital', Metric: 'Total Supplier Payables (₹)', Value: wc.totalPayables },
    { Section: 'Working Capital', Metric: 'DSO Collection Speed (Days)', Value: wc.dsoDays },
    { Section: 'Working Capital', Metric: 'Net Operating Cash Flow (₹)', Value: wc.netOperatingCashFlow },
    { Section: 'Inventory', Metric: 'Actual Shelf Stock Value (₹)', Value: inv.totalActualStockValue },
    { Section: 'Inventory', Metric: 'Statutory GST/IT Stock Value (₹)', Value: inv.totalStatutoryStockValue },
    { Section: 'Inventory', Metric: 'Annualized GMROI (x)', Value: inv.gmroi },
    { Section: 'Inventory', Metric: 'Dead Stock 60+ Days Capital (₹)', Value: inv.deadStockCapital },
    { Section: 'Inventory', Metric: 'Defective / RTV Quarantine Value (₹)', Value: inv.totalDefectiveValue },
    { Section: 'Risk & Custody', Metric: 'Negative Stock SKUs Count', Value: risk.negativeStockCount },
    { Section: 'Risk & Custody', Metric: 'Edited Invoices Count', Value: risk.editedInvoicesCount },
    { Section: 'Risk & Custody', Metric: 'Active Pawn Principal Exposure (₹)', Value: risk.activePawnPrincipal },
    { Section: 'Risk & Custody', Metric: 'Open Repair Job Cards', Value: risk.openServiceJobs }
  ];

  // Sheet 2: Dual-Track Final Accounts (Trial Balance + P&L Summary)
  const sheet2FinalAccounts = [
    ...fin.trialRows.map((r) => ({
      Statement: 'Trial Balance',
      Account_Head: r.account_head,
      Group: r.account_group,
      Debit: r.debit,
      Credit: r.credit
    })),
    {
      Statement: 'Trial Balance Total',
      Account_Head: 'TOTAL',
      Group: '',
      Debit: fin.sumDr,
      Credit: fin.sumCr
    },
    {
      Statement: 'Profit & Loss',
      Account_Head: 'Closing Actual Stock Valuation',
      Group: 'ASSET/TRADING',
      Debit: 0,
      Credit: fin.closingStockValue
    },
    {
      Statement: 'Profit & Loss',
      Account_Head: 'Computed Net Profit / (Loss)',
      Group: 'NET_INCOME',
      Debit: fin.netProfit < 0 ? Math.abs(fin.netProfit) : 0,
      Credit: fin.netProfit >= 0 ? fin.netProfit : 0
    }
  ];

  // Sheet 3: Carry-Forward Closing Balances
  const sheet3Closing = [
    ...(dataset.customers || [])
      .filter((c) => Number(c.current_balance || 0) !== 0)
      .map((c) => ({
        Ledger_Type: 'CUSTOMER_KHATA',
        Code_Or_Phone: c.phone || '',
        Name: c.shop_name,
        Tier_Or_Grade: c.customer_type || 'TRADE_B',
        Closing_Qty: '',
        Closing_Amount: round2(c.current_balance)
      })),
    ...(dataset.suppliers || [])
      .filter((s) => Number(s.current_payable || 0) !== 0)
      .map((s) => ({
        Ledger_Type: 'SUPPLIER_PAYABLE',
        Code_Or_Phone: s.phone || '',
        Name: s.name,
        Tier_Or_Grade: s.market_location || '',
        Closing_Qty: '',
        Closing_Amount: round2(s.current_payable)
      })),
    ...(dataset.products || [])
      .filter((p) => Number(p.actual_stock_qty ?? p.stock_qty ?? 0) !== 0)
      .map((p) => ({
        Ledger_Type: 'CLOSING_STOCK',
        Code_Or_Phone: p.sku_barcode || '',
        Name: p.model_name,
        Tier_Or_Grade: p.category || 'COMBO',
        Closing_Qty: Number(p.actual_stock_qty ?? p.stock_qty ?? 0),
        Closing_Amount: round2(Number(p.actual_stock_qty ?? p.stock_qty ?? 0) * Number(p.cost_price || 0))
      }))
  ];

  // Sheet 4: Corporate BI & Audits (ABC + Category Margin + Debtors Aging)
  const sheet4BiAudits = [
    ...prof.byCategory.map((c) => ({
      Audit_Section: 'Category Margin',
      Code: c.category,
      Name: c.category,
      Metric_1: `Sold: ${c.units_sold}`,
      Metric_2: `Rev: ${c.revenue}`,
      Metric_3: `GM%: ${c.margin_pct}%`
    })),
    ...inv.items.slice(0, 100).map((it) => ({
      Audit_Section: `Inventory ABC (${it.abc_class})`,
      Code: it.sku_barcode,
      Name: it.model_name,
      Metric_1: `Stock: ${it.actual_stock_qty}`,
      Metric_2: `Rev: ${it.period_revenue}`,
      Metric_3: `Idle Days: ${it.idle_days}`
    })),
    ...wc.topDebtors.map((d) => ({
      Audit_Section: `Khata Aging (${d.aging_bucket})`,
      Code: d.phone,
      Name: d.shop_name,
      Metric_1: `Due: ${d.balance}`,
      Metric_2: `Age: ${d.age_days}d`,
      Metric_3: d.aging_bucket
    }))
  ];

  // Sheet 5: Raw Registers Archive
  const sheet5Registers = [
    ...(dataset.invoices || []).map((i) => ({
      Register: 'SALES_MEMO',
      Ref_No: i.invoice_no,
      Date: i.created_at || '',
      Party: i.customer_name || i.customer_id || '',
      Gross: Number(i.total_amount || 0),
      Net: Number(i.net_payable ?? i.net_amount ?? 0),
      Paid: Number(i.paid_amount || 0),
      Status: i.status || 'ACTIVE'
    })),
    ...(dataset.gstInvoices || []).map((g) => ({
      Register: 'GST_STATUTORY',
      Ref_No: g.gst_invoice_no,
      Date: g.created_at || '',
      Party: `${g.customer_name || ''} (${g.customer_gstin || 'B2C'})`,
      Gross: Number(g.taxable_total || 0),
      Net: Number(g.gst_grand_total || 0),
      Paid: Number(g.gst_grand_total || 0),
      Status: g.status || 'ACTIVE'
    })),
    ...(dataset.pawnTickets || []).map((t) => ({
      Register: 'PAWN_NON_GST',
      Ref_No: t.ticket_no,
      Date: t.pledge_date || '',
      Party: `${t.pledger_name} (${t.pledger_phone})`,
      Gross: Number(t.principal_amount || 0),
      Net: Number(t.principal_amount || 0),
      Paid: Number(t.interest_collected || 0),
      Status: t.status || 'ACTIVE'
    }))
  ];

  return {
    reports: { prof, wc, inv, risk, fin },
    sheets: {
      '1_Executive_Scorecard': sheet1Scorecard,
      '2_Final_Accounts': sheet2FinalAccounts,
      '3_Closing_Balances': sheet3Closing,
      '4_Corporate_BI_Audits': sheet4BiAudits,
      '5_Raw_Registers': sheet5Registers
    }
  };
}

export async function fetchLiveCorporateDataset({ fromDate, toDate } = {}) {
  if (!supabase || !isConfigured()) {
    return {
      products: [],
      customers: [],
      suppliers: [],
      invoices: [],
      invoiceItems: [],
      gstInvoices: [],
      purchases: [],
      customerLedger: [],
      vendorLedger: [],
      journalLines: [],
      securityEvents: [],
      pawnTickets: [],
      serviceJobs: []
    };
  }

  let invQ = supabase.from('invoices').select('*').order('id', { ascending: false });
  let itemQ = supabase.from('invoice_items').select('*');
  if (fromDate) {
    invQ = invQ.gte('created_at', `${fromDate}T00:00:00`);
    itemQ = itemQ.gte('created_at', `${fromDate}T00:00:00`);
  }
  if (toDate) {
    invQ = invQ.lte('created_at', `${toDate}T23:59:59`);
    itemQ = itemQ.lte('created_at', `${toDate}T23:59:59`);
  }

  const [
    { data: products },
    { data: customers },
    { data: suppliers },
    { data: invoices },
    { data: invoiceItems },
    { data: gstInvoices },
    { data: purchases },
    { data: customerLedger },
    { data: vendorLedger },
    { data: journalLines },
    { data: securityEvents },
    { data: pawnTickets },
    { data: serviceJobs }
  ] = await Promise.all([
    supabase.from('products').select('*'),
    supabase.from('customers').select('*'),
    supabase.from('suppliers').select('*'),
    invQ,
    itemQ,
    supabase.from('gst_invoices').select('*'),
    supabase.from('purchases').select('*'),
    supabase.from('customer_ledger').select('*').limit(1000),
    supabase.from('vendor_ledger').select('*').limit(1000),
    supabase.from('journal_entries').select('*').limit(1000),
    supabase.from('security_audit_log').select('*').order('id', { ascending: false }).limit(200),
    supabase.from('pawn_tickets').select('*'),
    supabase.from('service_jobs').select('*')
  ]);

  return {
    products: products || [],
    customers: customers || [],
    suppliers: suppliers || [],
    invoices: invoices || [],
    invoiceItems: invoiceItems || [],
    gstInvoices: gstInvoices || [],
    purchases: purchases || [],
    customerLedger: customerLedger || [],
    vendorLedger: vendorLedger || [],
    journalLines: journalLines || [],
    securityEvents: securityEvents || [],
    pawnTickets: pawnTickets || [],
    serviceJobs: serviceJobs || []
  };
}

export async function exportExecutiveBusinessHealthPack({ fromDate, toDate, appSettings = {} } = {}) {
  if (!window.XLSX) {
    throw new Error('SheetJS (XLSX) library not loaded in browser.');
  }
  const dataset = await fetchLiveCorporateDataset({ fromDate, toDate });
  const built = buildExecutiveWorkbookSheets(dataset, appSettings);

  const wb = window.XLSX.utils.book_new();
  for (const [sheetName, rows] of Object.entries(built.sheets)) {
    const safeRows = rows.length > 0 ? rows : [{ Info: 'No records in selected period' }];
    const ws = window.XLSX.utils.json_to_sheet(safeRows);
    window.XLSX.utils.book_append_sheet(wb, ws, sheetName.slice(0, 31));
  }

  const stamp = new Date().toISOString().slice(0, 10);
  const filename = `VTEL_EXECUTIVE_HEALTH_PACK_${stamp}.xlsx`;
  window.XLSX.writeFile(wb, filename);

  return {
    success: true,
    filename,
    gstr1CsvPreview: generateGstr1Csv(dataset.gstInvoices || []),
    reports: built.reports
  };
}

// --- 6. PERIOD-END CARRY-FORWARD ROLLOVER CONTROLLER ---
export async function runPeriodCarryForwardRollover({
  mode = 'EXPORT_SEED_ONLY',
  periodLabel = 'FY-2026-27',
  confirmPhrase = ''
}) {
  const cleanMode = String(mode || '').trim().toUpperCase();
  if (!['EXPORT_SEED_ONLY', 'IN_PLACE_PURGE'].includes(cleanMode)) {
    throw new Error('Mode must be EXPORT_SEED_ONLY or IN_PLACE_PURGE.');
  }
  if (cleanMode === 'IN_PLACE_PURGE' && String(confirmPhrase || '').trim() !== 'CONFIRM ROLLOVER') {
    throw new Error('Type exact phrase "CONFIRM ROLLOVER" before purging closed period records.');
  }

  if (!supabase || !isConfigured()) {
    return {
      success: true,
      offlineMock: true,
      mode: cleanMode,
      period_label: periodLabel,
      preserved_active_pawns: 0,
      preserved_open_service_jobs: 0,
      seed_bundle: { customers: [], suppliers: [], stock: [] }
    };
  }

  const { data, error } = await supabase.rpc('execute_period_rollover', {
    p_mode: cleanMode,
    p_period_label: String(periodLabel || 'FY-ROLLOVER').trim()
  });
  if (error) throw error;
  return data;
}