import { supabase, isConfigured } from '../config/supabase.js';
import { DEFAULT_SETTINGS } from '../config/defaults.js';

export const DELEGATE_PERMISSION_CATALOG = [
  { key: 'pos', label: 'Counter POS & Consolidated Memos' },
  { key: 'stock', label: 'Actual Physical Shelf Stock & Transfers' },
  { key: 'godowns', label: 'Inter-Godown Stock Transfers' },
  { key: 'purchase', label: 'Purchases & Negative-Stock Reconciliation' },
  { key: 'ledger', label: 'True Customer Khata, Receipts & Vendor Payouts' },
  { key: 'gst-register', label: 'Saved GST Register & Tax Prints' },
  { key: 'gst-accounts', label: 'Consolidated & Statutory Final Accounts' },
  { key: 'reports', label: 'Corporate Business Health Reports & Executive Pack' },
  { key: 'service', label: 'Repair Job Cards' },
  { key: 'pawn', label: 'Non-GST Pawn Broking Module' }
];

export async function loadAppSettings() {
  if (!supabase || !isConfigured()) return { ...DEFAULT_SETTINGS };
  const { data, error } = await supabase.from('app_settings').select('*').eq('id', 1).single();
  if (error || !data) return { ...DEFAULT_SETTINGS };
  return {
    ...DEFAULT_SETTINGS,
    ...data,
    column_labels: { ...DEFAULT_SETTINGS.column_labels, ...(data.column_labels || {}) }
  };
}

export async function saveAppSettings(updates) {
  if (!supabase || !isConfigured()) return { ...DEFAULT_SETTINGS, ...updates };
  const { data, error } = await supabase
    .from('app_settings')
    .update({ ...updates, updated_at: new Date().toISOString() })
    .eq('id', 1)
    .select()
    .single();
  if (error) throw error;
  return data;
}

export async function executeTrialSandboxReset() {
  if (!supabase || !isConfigured()) return { success: true, offlineMock: true };
  const { data, error } = await supabase.rpc('reset_trial_sandbox');
  if (error) throw error;
  return data;
}