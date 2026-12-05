import { supabase, isConfigured } from '../config/supabase.js';

// --- 1. DUAL-MODE CUSTOMER RECEIPT (OPTIONAL UTR) ---
export async function submitCustomerReceipt({
  customerId,
  amountReceived,
  discountAllowed = 0,
  paymentMode = 'CASH',
  utrRef = null,
  allocationMode = 'ON_ACCOUNT', // 'ON_ACCOUNT' | 'INVOICE_WISE'
  invoiceId = null,
  notes = ''
}) {
  if (!customerId || (Number(amountReceived || 0) <= 0 && Number(discountAllowed || 0) <= 0)) {
    throw new Error('Customer and a positive receipt or discount amount are required.');
  }
  const cleanUtr = String(utrRef || '').trim() || null;

  if (!supabase || !isConfigured()) {
    return {
      success: true,
      offlineMock: true,
      receipt_no: `RCPT-OFFLINE-${Date.now().toString().slice(-4)}`,
      utr_ref: cleanUtr
    };
  }

  const { data, error } = await supabase.rpc('process_customer_receipt', {
    p_customer_id: Number(customerId),
    p_amount_received: Number(amountReceived || 0),
    p_discount_allowed: Number(discountAllowed || 0),
    p_payment_mode: paymentMode,
    p_utr_ref: cleanUtr,
    p_allocation_mode: allocationMode,
    p_invoice_id: invoiceId ? Number(invoiceId) : null,
    p_notes: notes || ''
  });
  if (error) throw error;
  return data;
}

// --- 2. UNALLOCATED BANK SUSPENSE (OPTIONAL UTR) ---
export async function logBankSuspense({ amount, utrRef = null, senderHint = '', txnDate = new Date().toISOString().slice(0, 10) }) {
  if (Number(amount || 0) <= 0) throw new Error('Suspense amount must be greater than zero.');
  const payload = {
    amount: Number(amount),
    utr_ref: String(utrRef || '').trim() || null,
    sender_hint: String(senderHint || '').trim(),
    txn_date: txnDate,
    status: 'UNALLOCATED'
  };

  if (!supabase || !isConfigured()) return { success: true, offlineMock: true, data: payload };
  const { data, error } = await supabase.from('bank_suspense').insert(payload).select().single();
  if (error) throw error;
  return { success: true, data };
}

// --- 3. 1-CLICK WHATSAPP COLLECTION REMINDER (24-HOUR COOLDOWN GUARD) ---
export function buildWhatsAppReminderLink({ phone, shopName, balance, myShopName = 'VTEL Spares', lastRemindedAt = null }) {
  if (lastRemindedAt) {
    const elapsedHours = (Date.now() - new Date(lastRemindedAt).getTime()) / (1000 * 60 * 60);
    if (elapsedHours < 24) {
      return { allowed: false, cooldownHoursLeft: Math.ceil(24 - elapsedHours), url: null };
    }
  }
  const digits = String(phone || '').replace(/\D/g, '');
  const fullPhone = digits.length === 10 ? `91${digits}` : digits;
  const msg = `Hello ${shopName || 'Customer'}, gentle reminder from ${myShopName}: your current Khata balance is Rs. ${Number(balance || 0).toFixed(2)}. Please settle at your convenience. Thank you!`;
  return {
    allowed: true,
    cooldownHoursLeft: 0,
    url: `https://wa.me/${fullPhone}?text=${encodeURIComponent(msg)}`
  };
}

// --- 4. WEEKLY / ON-ACCOUNT VENDOR PAYMENT ---
export async function submitVendorPayment({
  supplierId,
  amountPaid,
  discountReceived = 0,
  paymentMode = 'UPI',
  isStatutory = false,
  notes = ''
}) {
  if (!supplierId || (Number(amountPaid || 0) <= 0 && Number(discountReceived || 0) <= 0)) {
    throw new Error('Supplier and a positive payment or discount amount are required.');
  }
  if (!supabase || !isConfigured()) return { success: true, offlineMock: true };

  const { data, error } = await supabase.rpc('process_vendor_payment', {
    p_supplier_id: Number(supplierId),
    p_amount_paid: Number(amountPaid || 0),
    p_discount_received: Number(discountReceived || 0),
    p_payment_mode: paymentMode,
    p_is_statutory: Boolean(isStatutory),
    p_notes: notes || ''
  });
  if (error) throw error;
  return data;
}

// --- 5. DOUBLE-ENTRY JOURNAL VOUCHER (STRICT DR == CR) ---
export function validateJournalLines(lines = []) {
  if (!Array.isArray(lines) || lines.length < 2) {
    throw new Error('Journal Voucher requires at least 2 lines.');
  }
  let sumDr = 0;
  let sumCr = 0;
  for (const l of lines) {
    if (!String(l.account || '').trim()) throw new Error('Every journal line must have an Account Head.');
    sumDr += Number(l.dr || 0);
    sumCr += Number(l.cr || 0);
  }
  sumDr = Number(sumDr.toFixed(2));
  sumCr = Number(sumCr.toFixed(2));
  if (sumDr <= 0 || sumDr !== sumCr) {
    throw new Error(`Unbalanced Journal Voucher: Total Dr (${sumDr}) != Total Cr (${sumCr}).`);
  }
  return { valid: true, sumDr, sumCr };
}

export async function submitJournalVoucher({
  voucherDate = new Date().toISOString().slice(0, 10),
  narration = '',
  isStatutory = true,
  lines = []
}) {
  const check = validateJournalLines(lines);
  if (!supabase || !isConfigured()) return { success: true, offlineMock: true, ...check };

  const { data, error } = await supabase.rpc('process_journal_voucher', {
    p_voucher_date: voucherDate,
    p_narration: narration || 'Manual Journal Entry',
    p_is_statutory: Boolean(isStatutory),
    p_lines: lines
  });
  if (error) throw error;
  return data;
}

// --- 6. INTER-ACCOUNT TRANSFERS (CONTRA VOUCHERS) ---
export async function submitContraTransfer({
  fromAccount,
  toAccount,
  amount,
  voucherDate = new Date().toISOString().slice(0, 10),
  narration = 'Inter-account transfer',
  isStatutory = true
}) {
  const amt = Number(amount || 0);
  if (amt <= 0) throw new Error('Transfer amount must be greater than zero.');
  if (!String(fromAccount || '').trim() || !String(toAccount || '').trim()) {
    throw new Error('Both source and destination accounts are required.');
  }
  if (String(fromAccount).trim().toLowerCase() === String(toAccount).trim().toLowerCase()) {
    throw new Error('Source and destination accounts must be different.');
  }

  if (!supabase || !isConfigured()) {
    return { success: true, offlineMock: true, fromAccount, toAccount, amount: amt };
  }

  const { data, error } = await supabase.rpc('process_contra_transfer', {
    p_from_account: String(fromAccount).trim(),
    p_to_account: String(toAccount).trim(),
    p_amount: amt,
    p_voucher_date: voucherDate,
    p_narration: narration,
    p_is_statutory: Boolean(isStatutory)
  });
  if (error) throw error;
  return data;
}

// --- 7. COMPLETE LEDGER EXPLORER (CUSTOMER, SUPPLIER, OR ANY ACCOUNT HEAD) ---
export function computeRunningStatement(rawEntries = [], fromDate = null, toDate = null) {
  let openingBalance = 0;
  const rows = [];
  let running = 0;

  const sorted = [...rawEntries].sort((a, b) => new Date(a.date) - new Date(b.date));

  for (const e of sorted) {
    const dt = String(e.date || '').slice(0, 10);
    const dr = Number(e.dr || 0);
    const cr = Number(e.cr || 0);

    if (fromDate && dt < fromDate) {
      openingBalance = Number((openingBalance + dr - cr).toFixed(2));
      running = openingBalance;
      continue;
    }
    if (toDate && dt > toDate) continue;

    running = Number((running + dr - cr).toFixed(2));
    rows.push({
      date: dt,
      ref_no: e.ref_no || '',
      txn_type: e.txn_type || '',
      notes: e.notes || '',
      dr,
      cr,
      running_balance: running
    });
  }

  const totalDr = Number(rows.reduce((s, r) => s + r.dr, 0).toFixed(2));
  const totalCr = Number(rows.reduce((s, r) => s + r.cr, 0).toFixed(2));

  return {
    openingBalance,
    rows,
    totalDr,
    totalCr,
    closingBalance: running
  };
}

export async function loadLedgerStatement({ accountType = 'CUSTOMER', entityId = null, accountHead = '', fromDate = null, toDate = null }) {
  if (!supabase || !isConfigured()) {
    return { accountTitle: accountHead || 'Offline Account', ...computeRunningStatement([], fromDate, toDate) };
  }

  let rawEntries = [];
  let accountTitle = accountHead;

  if (accountType === 'CUSTOMER') {
    const { data: cust } = await supabase.from('customers').select('shop_name, phone').eq('id', Number(entityId)).single();
    accountTitle = cust ? `${cust.shop_name} (${cust.phone})` : `Customer #${entityId}`;
    const { data, error } = await supabase
      .from('customer_ledger')
      .select('*')
      .eq('customer_id', Number(entityId))
      .order('created_at', { ascending: true });
    if (error) throw error;
    rawEntries = (data || []).map((r) => ({
      date: r.created_at,
      ref_no: r.reference_no,
      txn_type: r.txn_type,
      notes: r.notes,
      dr: r.debit_amount,
      cr: r.credit_amount
    }));
  } else if (accountType === 'SUPPLIER') {
    const { data: sup } = await supabase.from('suppliers').select('name').eq('id', Number(entityId)).single();
    accountTitle = sup ? sup.name : `Supplier #${entityId}`;
    const { data, error } = await supabase
      .from('vendor_ledger')
      .select('*')
      .eq('supplier_id', Number(entityId))
      .order('created_at', { ascending: true });
    if (error) throw error;
    rawEntries = (data || []).map((r) => ({
      date: r.created_at,
      ref_no: r.reference_no,
      txn_type: r.txn_type,
      notes: r.notes,
      dr: r.debit_amount,
      cr: r.credit_amount
    }));
  } else {
    const { data, error } = await supabase
      .from('journal_lines')
      .select('debit_amount, credit_amount, journal_vouchers(voucher_no, voucher_date, narration)')
      .eq('account_head', accountHead);
    if (error) throw error;
    rawEntries = (data || []).map((r) => ({
      date: r.journal_vouchers?.voucher_date || '',
      ref_no: r.journal_vouchers?.voucher_no || '',
      txn_type: 'JOURNAL',
      notes: r.journal_vouchers?.narration || '',
      dr: r.debit_amount,
      cr: r.credit_amount
    }));
  }

  return {
    accountTitle,
    fromDate,
    toDate,
    ...computeRunningStatement(rawEntries, fromDate, toDate)
  };
}

// --- 8. LEDGER CSV EXPORT, PRINT & 1-CLICK WHATSAPP SHARE ---
export function exportLedgerCsv(statement) {
  const header = ['Date', 'Reference', 'Type', 'Notes', 'Debit', 'Credit', 'Running Balance'];
  const lines = [
    header.join(','),
    `Opening Balance,,,,,,${Number(statement.openingBalance || 0).toFixed(2)}`
  ];
  for (const r of statement.rows || []) {
    const safeNotes = `"${String(r.notes || '').replace(/"/g, '""')}"`;
    lines.push([r.date, r.ref_no, r.txn_type, safeNotes, r.dr.toFixed(2), r.cr.toFixed(2), r.running_balance.toFixed(2)].join(','));
  }
  lines.push(`Closing Balance,,,,${Number(statement.totalDr || 0).toFixed(2)},${Number(statement.totalCr || 0).toFixed(2)},${Number(statement.closingBalance || 0).toFixed(2)}`);
  return lines.join('\n');
}

export function buildLedgerPrintHtml(statement, shop = {}) {
  return `
  <div style="font-family:Arial,sans-serif;font-size:12px;color:#000;padding:16px;">
    <h2 style="margin:0;">${shop.shop_name || 'VTEL Spares & Service'}</h2>
    <div style="margin-bottom:10px;">Ledger Statement: <strong>${statement.accountTitle || ''}</strong> (${statement.fromDate || 'Start'} to ${statement.toDate || 'Today'})</div>
    <table style="width:100%;border-collapse:collapse;" border="1" cellpadding="5">
      <thead><tr style="background:#eee;"><th>Date</th><th>Ref</th><th>Type</th><th>Notes</th><th>Debit</th><th>Credit</th><th>Balance</th></tr></thead>
      <tbody>
        <tr><td colspan="6"><strong>Opening Balance</strong></td><td style="text-align:right;"><strong>${Number(statement.openingBalance || 0).toFixed(2)}</strong></td></tr>
        ${(statement.rows || []).map((r) => `
          <tr>
            <td>${r.date}</td><td>${r.ref_no}</td><td>${r.txn_type}</td><td>${r.notes}</td>
            <td style="text-align:right;">${r.dr ? r.dr.toFixed(2) : ''}</td>
            <td style="text-align:right;">${r.cr ? r.cr.toFixed(2) : ''}</td>
            <td style="text-align:right;">${r.running_balance.toFixed(2)}</td>
          </tr>`).join('')}
        <tr style="background:#f5f5f5;"><td colspan="4"><strong>Totals / Closing Balance</strong></td>
          <td style="text-align:right;"><strong>${Number(statement.totalDr || 0).toFixed(2)}</strong></td>
          <td style="text-align:right;"><strong>${Number(statement.totalCr || 0).toFixed(2)}</strong></td>
          <td style="text-align:right;"><strong>${Number(statement.closingBalance || 0).toFixed(2)}</strong></td>
        </tr>
      </tbody>
    </table>
  </div>`;
}

export function buildCustomerLedgerWhatsAppUrl(customer, statement, shop = {}) {
  const digits = String(customer?.phone || '').replace(/\D/g, '');
  const fullPhone = digits.length === 10 ? `91${digits}` : digits;
  const recent = (statement.rows || []).slice(-5)
    .map((r) => `${r.date} ${r.ref_no}: ${r.dr > 0 ? 'Dr ' + r.dr.toFixed(0) : 'Cr ' + r.cr.toFixed(0)}`)
    .join('\n');
  const msg = `Ledger Summary - ${shop.shop_name || 'VTEL Spares'}\nAccount: ${customer?.shop_name || statement.accountTitle}\nOpening: Rs. ${Number(statement.openingBalance || 0).toFixed(2)}\nTotal Dr: Rs. ${Number(statement.totalDr || 0).toFixed(2)} | Total Cr: Rs. ${Number(statement.totalCr || 0).toFixed(2)}\nClosing Balance: Rs. ${Number(statement.closingBalance || 0).toFixed(2)}\n${recent ? '\nRecent:\n' + recent : ''}`;
  return `https://wa.me/${fullPhone}?text=${encodeURIComponent(msg)}`;
}