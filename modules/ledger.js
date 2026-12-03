import { supabase, isConfigured } from '../config/supabase.js';

// Pure helper: Validate & structure Dual-Mode Customer Receipt payload
export function buildCustomerReceiptPayload({
  customerId,
  mode = 'ON_ACCOUNT',
  cashAmount = 0,
  upiAmount = 0,
  neftAmount = 0,
  neftUtr = '',
  waiverAmount = 0,
  allocations = []
}) {
  const totalCredit =
    Number(cashAmount || 0) +
    Number(upiAmount || 0) +
    Number(neftAmount || 0) +
    Number(waiverAmount || 0);

  if (!customerId) throw new Error('Customer is required.');
  if (totalCredit <= 0) throw new Error('Total receipt/waiver amount must be greater than zero.');

  const cleanAllocs = (allocations || [])
    .filter((a) => Number(a.amount) > 0)
    .map((a) => ({ invoice_id: Number(a.invoice_id), amount: Number(a.amount) }));

  if (mode === 'INVOICE_WISE') {
    const allocatedSum = cleanAllocs.reduce((acc, x) => acc + x.amount, 0);
    if (cleanAllocs.length === 0) {
      throw new Error('Select at least one open invoice for Invoice-Wise settlement.');
    }
    if (Math.round(allocatedSum * 100) > Math.round(totalCredit * 100)) {
      throw new Error('Allocated invoice total cannot exceed total payment + waiver received.');
    }
  }

  return {
    p_customer_id: Number(customerId),
    p_mode: mode === 'INVOICE_WISE' ? 'INVOICE_WISE' : 'ON_ACCOUNT',
    p_cash_amount: Number(cashAmount || 0),
    p_upi_amount: Number(upiAmount || 0),
    p_neft_amount: Number(neftAmount || 0),
    p_neft_utr: String(neftUtr || '').trim() || null,
    p_waiver_amount: Number(waiverAmount || 0),
    p_allocations: cleanAllocs
  };
}

export async function submitCustomerReceipt(params) {
  const payload = buildCustomerReceiptPayload(params);
  if (!supabase || !isConfigured()) return { success: true, offlineMock: true, payload };

  const { data, error } = await supabase.rpc('process_customer_receipt', payload);
  if (error) throw error;
  return data;
}

// Fetch open/partially paid invoices for Invoice-Wise settlement mode
export async function getOpenInvoicesForCustomer(customerId) {
  if (!supabase || !isConfigured()) return [];
  const { data, error } = await supabase
    .from('invoices')
    .select('id, invoice_no, net_payable, paid_amount, payment_status, created_at')
    .eq('customer_id', customerId)
    .eq('status', 'ACTIVE')
    .in('payment_status', ['UNPAID', 'PARTIAL'])
    .order('created_at', { ascending: true });
  if (error) throw error;
  return (data || []).map((inv) => ({
    ...inv,
    balanceDue: Math.round((Number(inv.net_payable) - Number(inv.paid_amount)) * 100) / 100
  }));
}

// Unallocated Bank Suspense (NEFT received without knowing customer/invoice yet)
export async function logUnallocatedNeft({ txnDate, utrRef, senderNote, amount }) {
  const { data, error } = await supabase
    .from('bank_suspense')
    .insert({
      txn_date: txnDate || new Date().toISOString().slice(0, 10),
      utr_ref: String(utrRef).trim(),
      sender_note: senderNote || '',
      amount: Number(amount),
      status: 'UNALLOCATED'
    })
    .select()
    .single();
  if (error) throw error;
  return data;
}

export async function claimBankSuspenseEntry({ suspenseId, customerId }) {
  const { data: entry, error: fetchErr } = await supabase
    .from('bank_suspense')
    .select('*')
    .eq('id', suspenseId)
    .single();
  if (fetchErr || !entry) throw fetchErr || new Error('Suspense entry not found.');
  if (entry.status === 'CLAIMED') throw new Error('This NEFT entry is already claimed.');

  const receiptRes = await submitCustomerReceipt({
    customerId,
    mode: 'ON_ACCOUNT',
    neftAmount: entry.amount,
    neftUtr: entry.utr_ref
  });

  await supabase
    .from('bank_suspense')
    .update({ status: 'CLAIMED', claimed_customer_id: customerId })
    .eq('id', suspenseId);

  return receiptRes;
}

// 1-Click WhatsApp Collection Deep-Link Builder (with 24-hour cooldown check)
export function buildWhatsAppReminderLink(customer, shopName = 'VTEL Spares & Service') {
  const phone = String(customer.phone || '').replace(/\D/g, '');
  const fullPhone = phone.length === 10 ? `91${phone}` : phone;
  const due = Number(customer.current_balance || 0);

  const lastSent = customer.last_wa_reminder_at ? new Date(customer.last_wa_reminder_at).getTime() : 0;
  const cooldownActive = Date.now() - lastSent < 24 * 60 * 60 * 1000;

  const msg = `Hello ${customer.shop_name}, friendly reminder from ${shopName}: your running Khata balance is ₹${due.toFixed(2)}. Please share payment confirmation once settled. Thank you!`;
  return {
    url: `https://wa.me/${fullPhone}?text=${encodeURIComponent(msg)}`,
    cooldownActive,
    due
  };
}

// Weekly / On-Account Supplier Payouts
export async function submitVendorPayment({ supplierId, amountPaid = 0, discountReceived = 0, paymentMode = 'UPI', isStatutory = false, notes = '' }) {
  if (!supplierId) throw new Error('Supplier is required.');
  if (Number(amountPaid) + Number(discountReceived) <= 0) {
    throw new Error('Payment or discount amount must be greater than zero.');
  }

  const { data, error } = await supabase.rpc('process_vendor_payment', {
    p_supplier_id: Number(supplierId),
    p_amount_paid: Number(amountPaid || 0),
    p_discount_received: Number(discountReceived || 0),
    p_payment_mode: paymentMode,
    p_is_statutory: Boolean(isStatutory),
    p_notes: notes
  });
  if (error) throw error;
  return data;
}

// Balanced Double-Entry Journal Voucher Builder & Validator
export function validateJournalLines(lines) {
  let sumDr = 0;
  let sumCr = 0;
  const cleanLines = (lines || [])
    .filter((l) => String(l.account || '').trim() && (Number(l.dr || 0) > 0 || Number(l.cr || 0) > 0))
    .map((l) => {
      const dr = Math.round(Number(l.dr || 0) * 100) / 100;
      const cr = Math.round(Number(l.cr || 0) * 100) / 100;
      sumDr += dr;
      sumCr += cr;
      return {
        account: String(l.account).trim(),
        group_name: l.group_name || 'EXPENSE',
        dr,
        cr
      };
    });

  if (cleanLines.length < 2) {
    throw new Error('Journal voucher requires at least 2 active lines (Debit and Credit).');
  }
  if (Math.round(sumDr * 100) !== Math.round(sumCr * 100)) {
    throw new Error(`Unbalanced Journal Entry: Debit ₹${sumDr.toFixed(2)} != Credit ₹${sumCr.toFixed(2)}`);
  }
  return { cleanLines, totalAmount: Math.round(sumDr * 100) / 100 };
}

export async function submitJournalVoucher({ voucherDate, narration, isStatutory = true, lines }) {
  const { cleanLines, totalAmount } = validateJournalLines(lines);
  if (!supabase || !isConfigured()) return { success: true, offlineMock: true, totalAmount, cleanLines };

  const { data, error } = await supabase.rpc('process_journal_voucher', {
    p_voucher_date: voucherDate || new Date().toISOString().slice(0, 10),
    p_narration: String(narration || '').trim() || 'Journal Entry',
    p_is_statutory: Boolean(isStatutory),
    p_lines: cleanLines
  });
  if (error) throw error;
  return data;
}