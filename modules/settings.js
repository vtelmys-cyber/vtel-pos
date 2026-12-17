import { supabase, isConfigured } from '../config/supabase.js';
import {
  DEFAULT_SETTINGS,
  DEFAULT_MARKUP_RULES,
  BOOK_SCOPE_MODES,
  FEATURE_ACCESS_CATALOG,
  TALLY_DEFAULT_GROUPS,
  getCurrentFinancialYear
} from '../config/defaults.js';

export {
  BOOK_SCOPE_MODES,
  FEATURE_ACCESS_CATALOG,
  TALLY_DEFAULT_GROUPS,
  getCurrentFinancialYear
};

const LOCAL_EXT_KEY = 'vtel_ext_settings_v3';
const LOCAL_CUSTOM_ACCOUNTS_KEY = 'vtel_custom_accounts_v1';
const EXT_BUCKET_KEY = '_vtel_ext_v3';

const EXTENDED_KEYS = [
  'gst_print_profile',
  'print_header_tagline',
  'print_footer_note',
  'active_fy',
  'book_scope_mode',
  'tier_markup_rules',
  'tax_categories',
  'role_feature_permissions',
  'custom_account_groups',
  'custom_accounts',
  'fy_opening_overrides',
  'fy_closed_years'
];

export const TIER_KEYS = ['DEFAULT', 'TRADE_A', 'TRADE_B', 'TRADE_C', 'TRADE_D', 'RETAIL'];

export const GROUP_NATURE_TO_TALLY = {
  ASSET: 'Current Assets',
  LIABILITY: 'Current Liabilities',
  INCOME: 'Indirect Incomes',
  EXPENSE: 'Indirect Expenses',
  EQUITY: 'Capital Account'
};

export const DEFAULT_LEDGER_ACCOUNTS = [
  { name: 'Cash Drawer', group: 'ASSET', tallyGroup: 'Cash-in-Hand', statutory: true, system: true },
  { name: 'Bank / UPI QR Account', group: 'ASSET', tallyGroup: 'Bank Accounts', statutory: true, system: true },
  { name: 'Stock-in-Hand', group: 'ASSET', tallyGroup: 'Stock-in-Hand', statutory: true, system: true },
  { name: 'Output CGST', group: 'LIABILITY', tallyGroup: 'Duties & Taxes', statutory: true, system: true },
  { name: 'Output SGST', group: 'LIABILITY', tallyGroup: 'Duties & Taxes', statutory: true, system: true },
  { name: 'Output IGST', group: 'LIABILITY', tallyGroup: 'Duties & Taxes', statutory: true, system: true },
  { name: 'Input CGST (ITC)', group: 'LIABILITY', tallyGroup: 'Duties & Taxes', statutory: true, system: true },
  { name: 'Input SGST (ITC)', group: 'LIABILITY', tallyGroup: 'Duties & Taxes', statutory: true, system: true },
  { name: 'Input IGST (ITC)', group: 'LIABILITY', tallyGroup: 'Duties & Taxes', statutory: true, system: true },
  { name: 'Sales Account (GST)', group: 'INCOME', tallyGroup: 'Sales Accounts', statutory: true, system: true },
  { name: 'Sales Account (Non-GST)', group: 'INCOME', tallyGroup: 'Sales Accounts', statutory: false, system: true },
  { name: 'Purchase Account (GST)', group: 'EXPENSE', tallyGroup: 'Purchase Accounts', statutory: true, system: true },
  { name: 'Purchase Account (Non-GST)', group: 'EXPENSE', tallyGroup: 'Purchase Accounts', statutory: false, system: true },
  { name: 'Bank / Payment Gateway Charges', group: 'EXPENSE', tallyGroup: 'Indirect Expenses', statutory: true, system: true },
  { name: 'Freight / Packing / Hamali Expenses', group: 'EXPENSE', tallyGroup: 'Direct Expenses', statutory: true, system: true },
  { name: 'Shop Rent Expense', group: 'EXPENSE', tallyGroup: 'Indirect Expenses', statutory: true, system: true },
  { name: 'Stock Shortage Loss', group: 'EXPENSE', tallyGroup: 'Indirect Expenses', statutory: false, system: true },
  { name: 'Stock Surplus Gain', group: 'INCOME', tallyGroup: 'Indirect Incomes', statutory: false, system: true },
  { name: 'Opening Balance Suspense', group: 'EQUITY', tallyGroup: 'Suspense A/c', statutory: true, system: true },
  { name: 'Owner Capital', group: 'EQUITY', tallyGroup: 'Capital Account', statutory: true, system: true }
];

// 1-to-1 with top-level workspace tabs (backward compatible with core/auth.js)
export const DELEGATE_PERMISSION_CATALOG = [
  { key: 'pos', label: 'Counter POS & Consolidated Memos' },
  { key: 'stock', label: 'Items, Prices & P&L Stock Audit' },
  { key: 'godowns', label: 'Godowns & Auto-Reorder' },
  { key: 'purchase', label: 'Purchases & Controlled Bill Edits' },
  { key: 'accounts', label: 'Day Book, Accounts Master, Ledgers & Excel' },
  { key: 'gst-register', label: 'GST & Statutory Accounts Hub' },
  { key: 'reports', label: 'Business Health Reports & FY Rollover' }
];

function sanitizeBrand(val, fallback = 'VTEL') {
  const s = String(val ?? '').trim();
  if (!s) return fallback;
  return s.replace(/mobix/gi, 'VTEL');
}

function readLocalExt() {
  let ext = {};
  try {
    const raw = localStorage.getItem(LOCAL_EXT_KEY);
    if (raw) ext = JSON.parse(raw) || {};
  } catch {}

  // Legacy migration: carry over custom_accounts from v1 key if not yet in v3
  if (!Array.isArray(ext.custom_accounts)) {
    try {
      const legacyRaw = localStorage.getItem(LOCAL_CUSTOM_ACCOUNTS_KEY);
      if (legacyRaw) ext.custom_accounts = JSON.parse(legacyRaw) || [];
    } catch {}
  }
  return ext;
}

function writeLocalExt(extObj) {
  try {
    localStorage.setItem(LOCAL_EXT_KEY, JSON.stringify(extObj));
    if (Array.isArray(extObj.custom_accounts)) {
      localStorage.setItem(LOCAL_CUSTOM_ACCOUNTS_KEY, JSON.stringify(extObj.custom_accounts));
    }
  } catch {}
}

function mergeSettingsPayload(dbRow = {}, localExt = {}) {
  const rawPrintFormats = dbRow?.print_formats && typeof dbRow.print_formats === 'object'
    ? dbRow.print_formats
    : {};
  const dbExt = rawPrintFormats[EXT_BUCKET_KEY] && typeof rawPrintFormats[EXT_BUCKET_KEY] === 'object'
    ? rawPrintFormats[EXT_BUCKET_KEY]
    : {};

  // Priority: explicit DB column -> DB print_formats._vtel_ext_v3 -> localStorage -> DEFAULT_SETTINGS
  const pickExt = (key) => {
    if (dbRow[key] !== undefined && dbRow[key] !== null) return dbRow[key];
    if (dbExt[key] !== undefined && dbExt[key] !== null) return dbExt[key];
    if (localExt[key] !== undefined && localExt[key] !== null) return localExt[key];
    return DEFAULT_SETTINGS[key];
  };

  const mergedGstProfile = {
    ...DEFAULT_SETTINGS.gst_print_profile,
    ...(localExt.gst_print_profile || {}),
    ...(dbExt.gst_print_profile || {}),
    ...(dbRow.gst_print_profile || {})
  };
  if (!mergedGstProfile.gstin && dbRow.shop_gstin) mergedGstProfile.gstin = dbRow.shop_gstin;
  if (!mergedGstProfile.state_code && dbRow.shop_state_code) mergedGstProfile.state_code = dbRow.shop_state_code;

  const mergedMarkupSource = dbRow.tier_markup_rules || dbExt.tier_markup_rules || localExt.tier_markup_rules || {};
  const mergedMarkup = {
    mode: mergedMarkupSource.mode || DEFAULT_MARKUP_RULES.mode,
    round_off: mergedMarkupSource.round_off || DEFAULT_MARKUP_RULES.round_off,
    default_pct: {
      ...DEFAULT_MARKUP_RULES.default_pct,
      ...(mergedMarkupSource.default_pct || {})
    },
    category_overrides: {
      ...(mergedMarkupSource.category_overrides || {})
    }
  };

  const rawRolePerms = dbRow.role_feature_permissions || dbExt.role_feature_permissions || localExt.role_feature_permissions || {};
  const mergedRolePerms = {
    COUNTER: Array.isArray(rawRolePerms.COUNTER)
      ? rawRolePerms.COUNTER
      : [...DEFAULT_SETTINGS.role_feature_permissions.COUNTER],
    ACCOUNTANT: Array.isArray(rawRolePerms.ACCOUNTANT)
      ? rawRolePerms.ACCOUNTANT
      : [...DEFAULT_SETTINGS.role_feature_permissions.ACCOUNTANT],
    DELEGATE_ACCOUNTANT: Array.isArray(rawRolePerms.DELEGATE_ACCOUNTANT)
      ? rawRolePerms.DELEGATE_ACCOUNTANT
      : [...DEFAULT_SETTINGS.role_feature_permissions.DELEGATE_ACCOUNTANT]
  };

  const rawCustomAccounts = pickExt('custom_accounts');
  const rawCustomGroups = pickExt('custom_account_groups');
  const rawFyOverrides = pickExt('fy_opening_overrides');
  const rawClosedYears = pickExt('fy_closed_years');
  const rawTaxCats = pickExt('tax_categories');

  return {
    ...DEFAULT_SETTINGS,
    ...dbRow,
    shop_name: sanitizeBrand(dbRow.shop_name ?? DEFAULT_SETTINGS.shop_name, 'VTEL'),
    shop_tagline: sanitizeBrand(dbRow.shop_tagline ?? DEFAULT_SETTINGS.shop_tagline, 'Wholesale & Retail Mobile Spares'),
    print_header_tagline: sanitizeBrand(
      pickExt('print_header_tagline') ?? dbRow.shop_tagline,
      'Wholesale & Retail Mobile Spares'
    ),
    print_footer_note: sanitizeBrand(
      pickExt('print_footer_note') ?? dbRow.memo_footer_text,
      DEFAULT_SETTINGS.print_footer_note
    ),
    column_labels: { ...DEFAULT_SETTINGS.column_labels, ...(dbRow.column_labels || {}) },
    price_list_names: { ...DEFAULT_SETTINGS.price_list_names, ...(dbRow.price_list_names || {}) },
    gst_print_profile: mergedGstProfile,
    active_fy: pickExt('active_fy') || getCurrentFinancialYear(),
    book_scope_mode: ['GST_STATUTORY', 'NON_GST', 'COMBINED'].includes(pickExt('book_scope_mode'))
      ? pickExt('book_scope_mode')
      : 'COMBINED',
    tier_markup_rules: mergedMarkup,
    tax_categories: Array.isArray(rawTaxCats) && rawTaxCats.length ? rawTaxCats : DEFAULT_SETTINGS.tax_categories,
    role_feature_permissions: mergedRolePerms,
    custom_account_groups: Array.isArray(rawCustomGroups) ? rawCustomGroups : [],
    custom_accounts: Array.isArray(rawCustomAccounts) ? rawCustomAccounts : [],
    fy_opening_overrides: rawFyOverrides && typeof rawFyOverrides === 'object' ? rawFyOverrides : {},
    fy_closed_years: Array.isArray(rawClosedYears) ? rawClosedYears : []
  };
}

function extractMissingColumnName(errMessage = '') {
  const msg = String(errMessage || '');
  // PostgREST schema cache error
  let m = msg.match(/Could not find the '([^']+)' column/i);
  if (m) return m[1];
  // Postgres undefined_column error
  m = msg.match(/column\s+(?:"?\w+"?\.)?"?([a-zA-Z0-9_]+)"?\s+does not exist/i);
  if (m) return m[1];
  return null;
}

export async function loadAppSettings() {
  const localExt = readLocalExt();
  if (!supabase || !isConfigured()) {
    return mergeSettingsPayload({}, localExt);
  }
  const { data, error } = await supabase.from('app_settings').select('*').eq('id', 1).single();
  if (error || !data) {
    return mergeSettingsPayload({}, localExt);
  }
  const merged = mergeSettingsPayload(data, localExt);

  // Keep local cache warm with latest DB values
  const cacheSnapshot = {};
  for (const k of EXTENDED_KEYS) cacheSnapshot[k] = merged[k];
  writeLocalExt(cacheSnapshot);

  return merged;
}

export async function saveAppSettings(updates = {}) {
  const localExt = readLocalExt();
  const nextExt = { ...localExt };
  let hasExtUpdate = false;

  for (const k of EXTENDED_KEYS) {
    if (updates[k] !== undefined) {
      nextExt[k] = updates[k];
      hasExtUpdate = true;
    }
  }

  if (hasExtUpdate) {
    writeLocalExt(nextExt);
  }

  if (!supabase || !isConfigured()) {
    return mergeSettingsPayload(updates, nextExt);
  }

  const dbPayload = { ...updates, updated_at: new Date().toISOString() };

  // Keep top-level shop_gstin / shop_state_code synced when editing gst_print_profile
  if (updates.gst_print_profile && typeof updates.gst_print_profile === 'object') {
    if (updates.shop_gstin === undefined && updates.gst_print_profile.gstin !== undefined) {
      dbPayload.shop_gstin = String(updates.gst_print_profile.gstin || '').trim().toUpperCase();
    }
    if (updates.shop_state_code === undefined && updates.gst_print_profile.state_code !== undefined) {
      dbPayload.shop_state_code = String(updates.gst_print_profile.state_code || '29').trim();
    }
  }

  // Mirror extended settings inside print_formats._vtel_ext_v3 for cross-device sync without migration
  if (hasExtUpdate) {
    let baseFormats = {};
    if (updates.print_formats && typeof updates.print_formats === 'object') {
      baseFormats = { ...updates.print_formats };
    } else {
      try {
        const { data: cur } = await supabase
          .from('app_settings')
          .select('print_formats')
          .eq('id', 1)
          .single();
        if (cur?.print_formats && typeof cur.print_formats === 'object') {
          baseFormats = { ...cur.print_formats };
        }
      } catch {}
    }
    baseFormats[EXT_BUCKET_KEY] = {
      ...(baseFormats[EXT_BUCKET_KEY] || {}),
      ...nextExt
    };
    dbPayload.print_formats = baseFormats;
  }

  // Safe retry loop: strip any unmigrated column name reported by Supabase/PostgREST
  let attempts = 0;
  while (attempts < 15) {
    attempts += 1;
    const keysLeft = Object.keys(dbPayload).filter((k) => k !== 'updated_at');
    if (keysLeft.length === 0) {
      return await loadAppSettings();
    }

    const { data, error } = await supabase
      .from('app_settings')
      .update(dbPayload)
      .eq('id', 1)
      .select()
      .single();

    if (!error) {
      return mergeSettingsPayload(data || updates, nextExt);
    }

    const missingCol = extractMissingColumnName(error.message);
    if (missingCol && Object.prototype.hasOwnProperty.call(dbPayload, missingCol)) {
      delete dbPayload[missingCol];
      continue;
    }

    throw error;
  }

  return mergeSettingsPayload(updates, nextExt);
}

export async function executeTrialSandboxReset() {
  if (!supabase || !isConfigured()) return { success: true, offlineMock: true };
  const { data, error } = await supabase.rpc('reset_trial_sandbox');
  if (error) throw error;
  return data;
}

// ============================================================================
// UNIVERSAL CATEGORY MARGIN / MARKUP ENGINE (Supports Blank % for Manual Entry)
// ============================================================================
export function smartRoundPrice(val, mode = 'SMART_50') {
  const v = Number(val);
  if (!Number.isFinite(v) || v <= 0) return 0;
  if (mode === 'NONE') return Number(v.toFixed(2));
  if (mode === 'NEAREST_1') return Math.round(v);
  if (mode === 'NEAREST_5') return Math.round(v / 5) * 5;
  // SMART_50: Nearest ₹1 under ₹50; nearest ₹5 at ₹50 and above
  return v < 50 ? Math.round(v) : Math.round(v / 5) * 5;
}

export function computeTierPricesFromCost(costPrice, category = '', settings = {}) {
  const cost = Number(costPrice);
  const rules = settings?.tier_markup_rules || DEFAULT_MARKUP_RULES;
  const mode = rules.mode || 'MARKUP_ON_COST';
  const roundOff = rules.round_off || 'SMART_50';
  const catKey = String(category || '').trim().toUpperCase();
  const catOverride = catKey && rules.category_overrides ? rules.category_overrides[catKey] : null;
  const defaults = rules.default_pct || DEFAULT_MARKUP_RULES.default_pct;

  const result = {};
  for (const tier of TIER_KEYS) {
    // Explicit blank / null on category override keeps manual entry (returns null)
    const rawPct =
      catOverride && Object.prototype.hasOwnProperty.call(catOverride, tier)
        ? catOverride[tier]
        : defaults[tier];

    if (rawPct === '' || rawPct === null || rawPct === undefined || !Number.isFinite(cost) || cost <= 0) {
      result[tier] = null;
      continue;
    }

    const pct = Number(rawPct);
    if (!Number.isFinite(pct) || pct < 0) {
      result[tier] = null;
      continue;
    }

    let computed = 0;
    if (mode === 'MARGIN_ON_SALE') {
      if (pct >= 100) {
        result[tier] = null;
        continue;
      }
      computed = cost / (1 - pct / 100);
    } else {
      computed = cost * (1 + pct / 100);
    }

    result[tier] = smartRoundPrice(computed, roundOff);
  }
  return result;
}

// ============================================================================
// TALLY-STYLE ACCOUNT GROUPS & SUB-LEDGER MERGERS
// ============================================================================
export function getMergedAccountGroups(settings = {}) {
  const custom = Array.isArray(settings?.custom_account_groups) ? settings.custom_account_groups : [];
  const merged = [...TALLY_DEFAULT_GROUPS];
  for (const g of custom) {
    const name = String(g?.name || '').trim();
    if (!name) continue;
    if (!merged.some((m) => m.name.toLowerCase() === name.toLowerCase())) {
      merged.push({
        name,
        parent: g.parent || null,
        nature: g.nature || 'ASSET',
        isPrimary: !g.parent,
        affectsGrossProfit: Boolean(g.affectsGrossProfit),
        system: false
      });
    }
  }
  return merged;
}

export function getMergedLedgerAccounts(settings = {}) {
  const custom = Array.isArray(settings?.custom_accounts) ? settings.custom_accounts : [];
  const merged = [...DEFAULT_LEDGER_ACCOUNTS];
  for (const c of custom) {
    const name = String(c?.name || '').trim();
    if (!name) continue;
    if (!merged.some((m) => m.name.toLowerCase() === name.toLowerCase())) {
      const grp = String(c.group || 'ASSET').toUpperCase();
      merged.push({
        ...c,
        name,
        group: grp,
        tallyGroup: c.tallyGroup || GROUP_NATURE_TO_TALLY[grp] || 'Current Assets',
        statutory: c.isStatutory !== undefined ? Boolean(c.isStatutory) : true,
        openingBalance: Number(c.openingBalance || 0),
        openingType: c.openingType === 'CR' ? 'CR' : 'DR',
        system: false
      });
    }
  }
  return merged;
}

// ============================================================================
// FEATURE-LEVEL ACCESS RIGHTS & 3-WAY BOOK SCOPE HELPERS
// ============================================================================
export function hasFeatureAccess(session, featureKey, settings = {}) {
  const role = session?.role;
  if (!role) return false;
  if (role === 'ADMIN') return true;
  if (!featureKey) return false;

  const map = settings?.role_feature_permissions;
  if (map && Array.isArray(map[role])) {
    return map[role].includes(featureKey);
  }

  const def = FEATURE_ACCESS_CATALOG.find((f) => f.key === featureKey);
  return def ? def.defaultRoles.includes(role) : false;
}

export function getEffectiveBookScope(session, settings = {}) {
  const role = session?.role;
  if (role === 'ACCOUNTANT') return 'GST_STATUTORY';
  if (role === 'ADMIN') {
    const mode = settings?.book_scope_mode;
    return ['GST_STATUTORY', 'NON_GST', 'COMBINED'].includes(mode) ? mode : 'COMBINED';
  }
  return 'COMBINED';
}

export function matchesBookScope(isStatutoryFlag, scope = 'COMBINED') {
  if (scope === 'COMBINED') return true;
  if (scope === 'GST_STATUTORY') return Boolean(isStatutoryFlag);
  if (scope === 'NON_GST') return !isStatutoryFlag;
  return true;
}