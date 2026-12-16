import { supabase, isConfigured } from '../config/supabase.js';
import { DEFAULT_SETTINGS } from '../config/defaults.js';

const LOCAL_CUSTOM_ACCOUNTS_KEY = 'vtel_custom_accounts_v1';

export const DEFAULT_LEDGER_ACCOUNTS = [
  { name: 'Cash Drawer', group: 'ASSET', system: true },
  { name: 'Bank / UPI QR Account', group: 'ASSET', system: true },
  { name: 'Bank / Payment Gateway Charges', group: 'EXPENSE', system: true },
  { name: 'Stock Shortage Loss', group: 'EXPENSE', system: true },
  { name: 'Stock Surplus Gain', group: 'INCOME', system: true },
  { name: 'Opening Balance Suspense', group: 'EQUITY', system: true },
  { name: 'Freight / Packing / Hamali Expenses', group: 'EXPENSE', system: true },
  { name: 'Shop Rent Expense', group: 'EXPENSE', system: true },
  { name: 'Owner Capital', group: 'EQUITY', system: true }
];

export const DELEGATE_PERMISSION_CATALOG = [
  { key: 'pos', label: 'Counter POS & Consolidated Memos' },
  { key: 'stock', label: 'Items, Prices & P&L Stock Audit' },
  { key: 'godowns', label: 'Godowns & Auto-Reorder' },
  { key: 'purchase', label: 'Purchases & Controlled Bill Edits' },
  { key: 'accounts', label: 'Day Book, Accounts Master, Ledgers & Excel' },
  { key: 'gst-register', label: 'Saved GST Invoices & Tax Prints' },
  { key: 'reports', label: 'Business Health Reports & Rollover' }
];

function getLocalCustomAccounts() {
  try {
    const raw = localStorage.getItem(LOCAL_CUSTOM_ACCOUNTS_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

export async function loadAppSettings() {
  const localCustom = getLocalCustomAccounts();
  if (!supabase || !isConfigured()) {
    return { ...DEFAULT_SETTINGS, custom_accounts: localCustom };
  }
  const { data, error } = await supabase.from('app_settings').select('*').eq('id', 1).single();
  if (error || !data) {
    return { ...DEFAULT_SETTINGS, custom_accounts: localCustom };
  }
  return {
    ...DEFAULT_SETTINGS,
    ...data,
    column_labels: { ...DEFAULT_SETTINGS.column_labels, ...(data.column_labels || {}) },
    custom_accounts: Array.isArray(data.custom_accounts) ? data.custom_accounts : localCustom
  };
}

export async function saveAppSettings(updates) {
  if (Array.isArray(updates?.custom_accounts)) {
    try {
      localStorage.setItem(LOCAL_CUSTOM_ACCOUNTS_KEY, JSON.stringify(updates.custom_accounts));
    } catch {}
  }

  if (!supabase || !isConfigured()) {
    return { ...DEFAULT_SETTINGS, ...updates };
  }

  const { data, error } = await supabase
    .from('app_settings')
    .update({ ...updates, updated_at: new Date().toISOString() })
    .eq('id', 1)
    .select()
    .single();

  // If custom_accounts column is not in DB yet, retry without it while keeping localStorage copy
  if (error && String(error.message || '').includes('custom_accounts')) {
    const { custom_accounts, ...rest } = updates;
    if (Object.keys(rest).length === 0) {
      return { ...(await loadAppSettings()), custom_accounts };
    }
    const retry = await supabase
      .from('app_settings')
      .update({ ...rest, updated_at: new Date().toISOString() })
      .eq('id', 1)
      .select()
      .single();
    if (retry.error) throw retry.error;
    return { ...retry.data, custom_accounts };
  }

  if (error) throw error;
  return {
    ...data,
    custom_accounts: Array.isArray(data.custom_accounts) ? data.custom_accounts : getLocalCustomAccounts()
  };
}

export async function executeTrialSandboxReset() {
  if (!supabase || !isConfigured()) return { success: true, offlineMock: true };
  const { data, error } = await supabase.rpc('reset_trial_sandbox');
  if (error) throw error;
  return data;
}