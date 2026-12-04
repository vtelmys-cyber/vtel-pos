import { supabase, isConfigured } from '../config/supabase.js';

// --- REPAIR JOB CARDS ---
export async function createServiceJob({ customerId, deviceModel, imeiSerial, lockCode, issueReported, estimatedAmount = 0, advancePaid = 0 }) {
  const jobNo = 'JOB-' + new Date().toISOString().slice(2, 10).replace(/-/g, '') + '-' + Math.floor(100 + Math.random() * 900);
  const record = {
    job_no: jobNo,
    customer_id: Number(customerId),
    device_model: String(deviceModel).trim(),
    imei_serial: String(imeiSerial || '').trim(),
    lock_code: String(lockCode || '').trim(),
    issue_reported: String(issueReported).trim(),
    estimated_amount: Number(estimatedAmount || 0),
    advance_paid: Number(advancePaid || 0),
    job_status: 'RECEIVED'
  };

  if (!supabase || !isConfigured()) return record;
  const { data, error } = await supabase.from('service_jobs').insert(record).select().single();
  if (error) throw error;
  return data;
}

export async function updateServiceJobStatus(jobId, newStatus) {
  const { data, error } = await supabase
    .from('service_jobs')
    .update({ job_status: newStatus })
    .eq('id', jobId)
    .select()
    .single();
  if (error) throw error;
  return data;
}

// --- ISOLATED NON-GST PAWN BROKING ---
// Pure helper: Calculate accrued pawn interest based on elapsed days/months
export function calculatePawnRedemption({ principalAmount, monthlyInterestRate, pledgeDate, asOfDate = new Date() }) {
  const principal = Number(principalAmount || 0);
  const ratePct = Number(monthlyInterestRate || 0);
  const start = new Date(pledgeDate);
  const end = new Date(asOfDate);

  const diffDays = Math.max(1, Math.ceil((end - start) / (1000 * 60 * 60 * 24)));
  const billableMonths = Math.max(1, Math.ceil(diffDays / 30));
  const monthlyInterest = Math.round(principal * (ratePct / 100) * 100) / 100;
  const totalInterest = Math.round(monthlyInterest * billableMonths * 100) / 100;
  const totalPayable = Math.round((principal + totalInterest) * 100) / 100;

  return {
    diffDays,
    billableMonths,
    monthlyInterest,
    totalInterest,
    totalPayable
  };
}

export async function createPawnTicket({
  pledgerName,
  pledgerPhone,
  pledgerIdProof = '',
  itemDescription,
  grossWeightGrams = 0,
  principalAmount,
  monthlyInterestRate = 2.0,
  pledgeDate = new Date().toISOString().slice(0, 10)
}) {
  if (!pledgerName || !pledgerPhone || !itemDescription || Number(principalAmount) <= 0) {
    throw new Error('Pledger name, phone, article description, and positive principal amount are required.');
  }

  const ticketNo = 'PWN-' + new Date().getFullYear() + '-' + String(Math.floor(1000 + Math.random() * 9000));
  const payload = {
    ticket_no: ticketNo,
    pledger_name: String(pledgerName).trim(),
    pledger_phone: String(pledgerPhone).trim(),
    pledger_id_proof: String(pledgerIdProof || '').trim(),
    item_description: String(itemDescription).trim(),
    gross_weight_grams: Number(grossWeightGrams || 0),
    principal_amount: Number(principalAmount),
    monthly_interest_rate: Number(monthlyInterestRate || 2.0),
    pledge_date: pledgeDate,
    status: 'ACTIVE'
  };

  if (!supabase || !isConfigured()) return payload;
  const { data, error } = await supabase.from('pawn_tickets').insert(payload).select().single();
  if (error) throw error;
  return data;
}

export async function redeemPawnTicket({ ticketId, interestCollected }) {
  const { data, error } = await supabase
    .from('pawn_tickets')
    .update({
      status: 'REDEEMED',
      redeemed_date: new Date().toISOString().slice(0, 10),
      interest_collected: Number(interestCollected || 0)
    })
    .eq('id', ticketId)
    .select()
    .single();
  if (error) throw error;
  return data;
}