// ============================================================================
// VTEL POS — CENTRAL DEFAULTS, TALLY GROUPS, MARKUP RULES & ACCESS CATALOG
// ============================================================================

export function getCurrentFinancialYear(dateObj = new Date()) {
  const y = dateObj.getFullYear();
  const m = dateObj.getMonth(); // 0 = Jan, 3 = Apr
  const startYear = m >= 3 ? y : y - 1;
  const endShort = String((startYear + 1) % 100).padStart(2, '0');
  return `${startYear}-${endShort}`;
}

export const BOOK_SCOPE_MODES = [
  {
    key: 'GST_STATUTORY',
    label: 'GST Statutory Accounts (All)',
    shortLabel: 'GST Statutory',
    description: 'Pure GST & ITR books: GST_FULL sales, declared GST_PARTIAL values, GST purchases (ITC), statutory stock, official bank/tax ledgers.'
  },
  {
    key: 'NON_GST',
    label: 'Non-GST Accounts (Full)',
    shortLabel: 'Non-GST Full',
    description: 'Internal layer only: NON_GST counter memos, GST_PARTIAL split differences, non-GST local purchases & internal stock/cash entries.'
  },
  {
    key: 'COMBINED',
    label: 'Combined Accounts (Full)',
    shortLabel: 'Combined Full',
    description: 'Consolidated business reality combining GST Statutory + Non-GST seamlessly (total sales, physical stock, true Khata & profit).'
  }
];

export const DEFAULT_PRICE_LIST_NAMES = {
  DEFAULT: 'Default Price',
  TRADE_A: 'Super Distributors',
  TRADE_B: 'Micro Distributors',
  TRADE_C: 'Gold Customers',
  TRADE_D: 'Silver Customers',
  RETAIL: 'Retail Customers'
};

// Leave any tier value as null or '' in Admin Settings to force manual price entry on Purchase Entry
export const DEFAULT_MARKUP_RULES = {
  mode: 'MARKUP_ON_COST', // 'MARKUP_ON_COST' | 'MARGIN_ON_SALE'
  round_off: 'SMART_50',  // 'NONE' | 'NEAREST_1' | 'NEAREST_5' | 'SMART_50' (<50 to ₹1, >=50 to ₹5)
  default_pct: {
    DEFAULT: 25,
    TRADE_A: 8,
    TRADE_B: 12,
    TRADE_C: 15,
    TRADE_D: 20,
    RETAIL: 45
  },
  // Example: { COMBO: { DEFAULT: 22, TRADE_A: 8, TRADE_B: 12, TRADE_C: 15, TRADE_D: 18, RETAIL: 40 }, BATTERY: { DEFAULT: null, ... } }
  category_overrides: {}
};

export const DEFAULT_TAX_CATEGORIES = [
  { id: 'GST_18', name: 'GST 18% (Default)', rate: 18, is_default: true, active: true },
  { id: 'GST_5', name: 'GST 5%', rate: 5, is_default: false, active: true },
  { id: 'GST_12', name: 'GST 12%', rate: 12, is_default: false, active: true },
  { id: 'GST_28', name: 'GST 28%', rate: 28, is_default: false, active: true },
  { id: 'EXEMPT', name: 'Exempt / 0%', rate: 0, is_default: false, active: true }
];

// 28 Standard Indian / Tally Accounting Groups (15 Primary + 13 Sub-Groups)
export const TALLY_DEFAULT_GROUPS = [
  // --- CAPITAL & LIABILITIES ---
  { name: 'Capital Account', parent: null, nature: 'EQUITY', isPrimary: true, affectsGrossProfit: false, system: true },
  { name: 'Reserves & Surplus', parent: 'Capital Account', nature: 'EQUITY', isPrimary: false, affectsGrossProfit: false, system: true },

  { name: 'Loans (Liability)', parent: null, nature: 'LIABILITY', isPrimary: true, affectsGrossProfit: false, system: true },
  { name: 'Bank OD A/c', parent: 'Loans (Liability)', nature: 'LIABILITY', isPrimary: false, affectsGrossProfit: false, system: true },
  { name: 'Secured Loans', parent: 'Loans (Liability)', nature: 'LIABILITY', isPrimary: false, affectsGrossProfit: false, system: true },
  { name: 'Unsecured Loans', parent: 'Loans (Liability)', nature: 'LIABILITY', isPrimary: false, affectsGrossProfit: false, system: true },

  { name: 'Current Liabilities', parent: null, nature: 'LIABILITY', isPrimary: true, affectsGrossProfit: false, system: true },
  { name: 'Duties & Taxes', parent: 'Current Liabilities', nature: 'LIABILITY', isPrimary: false, affectsGrossProfit: false, system: true },
  { name: 'Provisions', parent: 'Current Liabilities', nature: 'LIABILITY', isPrimary: false, affectsGrossProfit: false, system: true },
  { name: 'Sundry Creditors', parent: 'Current Liabilities', nature: 'LIABILITY', isPrimary: false, affectsGrossProfit: false, system: true },

  { name: 'Branch / Divisions', parent: null, nature: 'LIABILITY', isPrimary: true, affectsGrossProfit: false, system: true },
  { name: 'Suspense A/c', parent: null, nature: 'LIABILITY', isPrimary: true, affectsGrossProfit: false, system: true },

  // --- ASSETS ---
  { name: 'Fixed Assets', parent: null, nature: 'ASSET', isPrimary: true, affectsGrossProfit: false, system: true },
  { name: 'Investments', parent: null, nature: 'ASSET', isPrimary: true, affectsGrossProfit: false, system: true },

  { name: 'Current Assets', parent: null, nature: 'ASSET', isPrimary: true, affectsGrossProfit: false, system: true },
  { name: 'Stock-in-Hand', parent: 'Current Assets', nature: 'ASSET', isPrimary: false, affectsGrossProfit: true, system: true },
  { name: 'Deposits (Asset)', parent: 'Current Assets', nature: 'ASSET', isPrimary: false, affectsGrossProfit: false, system: true },
  { name: 'Loans & Advances (Asset)', parent: 'Current Assets', nature: 'ASSET', isPrimary: false, affectsGrossProfit: false, system: true },
  { name: 'Sundry Debtors', parent: 'Current Assets', nature: 'ASSET', isPrimary: false, affectsGrossProfit: false, system: true },
  { name: 'Cash-in-Hand', parent: 'Current Assets', nature: 'ASSET', isPrimary: false, affectsGrossProfit: false, system: true },
  { name: 'Bank Accounts', parent: 'Current Assets', nature: 'ASSET', isPrimary: false, affectsGrossProfit: false, system: true },

  { name: 'Misc. Expenses (ASSET)', parent: null, nature: 'ASSET', isPrimary: true, affectsGrossProfit: false, system: true },

  // --- INCOME ---
  { name: 'Sales Accounts', parent: null, nature: 'INCOME', isPrimary: true, affectsGrossProfit: true, system: true },
  { name: 'Direct Incomes', parent: null, nature: 'INCOME', isPrimary: true, affectsGrossProfit: true, system: true },
  { name: 'Indirect Incomes', parent: null, nature: 'INCOME', isPrimary: true, affectsGrossProfit: false, system: true },

  // --- EXPENSE ---
  { name: 'Purchase Accounts', parent: null, nature: 'EXPENSE', isPrimary: true, affectsGrossProfit: true, system: true },
  { name: 'Direct Expenses', parent: null, nature: 'EXPENSE', isPrimary: true, affectsGrossProfit: true, system: true },
  { name: 'Indirect Expenses', parent: null, nature: 'EXPENSE', isPrimary: true, affectsGrossProfit: false, system: true }
];

// Exhaustive Feature-by-Feature Access Rights Catalog (Used in Admin Settings)
export const FEATURE_ACCESS_CATALOG = [
  // Counter POS
  { module: 'pos', moduleLabel: 'Counter POS', key: 'pos.view', label: 'Open Counter POS Screen', defaultRoles: ['COUNTER', 'DELEGATE_ACCOUNTANT'] },
  { module: 'pos', moduleLabel: 'Counter POS', key: 'pos.billing', label: 'Create & Print 80mm Counter Memos (with Auto GST Split)', defaultRoles: ['COUNTER', 'DELEGATE_ACCOUNTANT'] },
  { module: 'pos', moduleLabel: 'Counter POS', key: 'pos.discount_f8', label: 'Apply Per-Piece / Bill Discount (F8)', defaultRoles: ['COUNTER', 'DELEGATE_ACCOUNTANT'] },
  { module: 'pos', moduleLabel: 'Counter POS', key: 'pos.rate_override', label: 'Override Item Selling Rate in Cart', defaultRoles: ['DELEGATE_ACCOUNTANT'] },
  { module: 'pos', moduleLabel: 'Counter POS', key: 'pos.negative_stock', label: 'Bill Items with Zero / Negative Stock', defaultRoles: ['COUNTER', 'DELEGATE_ACCOUNTANT'] },
  { module: 'pos', moduleLabel: 'Counter POS', key: 'pos.estimates_f4', label: 'Create & Convert Estimates / Quotations (F4)', defaultRoles: ['COUNTER', 'DELEGATE_ACCOUNTANT'] },
  { module: 'pos', moduleLabel: 'Counter POS', key: 'pos.hold_f6_f7', label: 'Hold & Resume Parked Bills (F6 / F7)', defaultRoles: ['COUNTER', 'DELEGATE_ACCOUNTANT'] },
  { module: 'pos', moduleLabel: 'Counter POS', key: 'pos.quick_lookup_f9', label: 'Quick Price & Stock Lookup (F9)', defaultRoles: ['COUNTER', 'DELEGATE_ACCOUNTANT'] },
  { module: 'pos', moduleLabel: 'Counter POS', key: 'pos.recent_bills', label: 'View Recent Sales Invoices List', defaultRoles: ['COUNTER', 'DELEGATE_ACCOUNTANT'] },
  { module: 'pos', moduleLabel: 'Counter POS', key: 'pos.quick_local_item', label: 'Quick-Add Local Sourced Item from POS', defaultRoles: ['COUNTER', 'DELEGATE_ACCOUNTANT'] },
  { module: 'pos', moduleLabel: 'Counter POS', key: 'pos.customer_create_edit', label: 'Create & Edit Customers Inline in POS', defaultRoles: ['COUNTER', 'DELEGATE_ACCOUNTANT'] },
  { module: 'pos', moduleLabel: 'Counter POS', key: 'pos.customer_delete', label: 'Delete Customer Accounts from POS Directory', defaultRoles: ['DELEGATE_ACCOUNTANT'] },
  { module: 'pos', moduleLabel: 'Counter POS', key: 'pos.view_prev_balance', label: 'View Customer Prev Bal (Khata) Badge', defaultRoles: ['DELEGATE_ACCOUNTANT'] },

  // Items & Stock Audit
  { module: 'stock', moduleLabel: 'Items & Stock Audit', key: 'stock.view', label: 'View Item & Price Master (Category Grouped)', defaultRoles: ['COUNTER', 'DELEGATE_ACCOUNTANT'] },
  { module: 'stock', moduleLabel: 'Items & Stock Audit', key: 'stock.create_item', label: 'Add New Catalog Items (+ Add)', defaultRoles: ['DELEGATE_ACCOUNTANT'] },
  { module: 'stock', moduleLabel: 'Items & Stock Audit', key: 'stock.edit_item', label: 'Edit Item Details & Tier Prices', defaultRoles: ['DELEGATE_ACCOUNTANT'] },
  { module: 'stock', moduleLabel: 'Items & Stock Audit', key: 'stock.delete_item', label: 'Delete / Archive Catalog Items', defaultRoles: ['DELEGATE_ACCOUNTANT'] },
  { module: 'stock', moduleLabel: 'Items & Stock Audit', key: 'stock.view_cost_tax', label: 'View Purchase Cost & Tax Classification', defaultRoles: ['DELEGATE_ACCOUNTANT'] },
  { module: 'stock', moduleLabel: 'Items & Stock Audit', key: 'stock.audit_entry', label: 'Enter Physical Shelf Counts in Stock Audit', defaultRoles: ['COUNTER', 'DELEGATE_ACCOUNTANT'] },
  { module: 'stock', moduleLabel: 'Items & Stock Audit', key: 'stock.audit_post_pnl', label: 'Post Stock Audit Adjustments to P&L', defaultRoles: ['DELEGATE_ACCOUNTANT'] },

  // Godowns & Reorder
  { module: 'godowns', moduleLabel: 'Godowns & Reorder', key: 'godowns.view', label: 'View Godown Locations & Stock', defaultRoles: ['COUNTER', 'DELEGATE_ACCOUNTANT'] },
  { module: 'godowns', moduleLabel: 'Godowns & Reorder', key: 'godowns.create_edit', label: 'Create & Edit Godown Locations', defaultRoles: ['DELEGATE_ACCOUNTANT'] },
  { module: 'godowns', moduleLabel: 'Godowns & Reorder', key: 'godowns.delete', label: 'Delete Empty Godown Locations', defaultRoles: ['DELEGATE_ACCOUNTANT'] },
  { module: 'godowns', moduleLabel: 'Godowns & Reorder', key: 'godowns.transfer_create', label: 'Create Inter-Godown Stock Transfers', defaultRoles: ['COUNTER', 'DELEGATE_ACCOUNTANT'] },
  { module: 'godowns', moduleLabel: 'Godowns & Reorder', key: 'godowns.transfer_reverse', label: 'Edit / Reverse Godown Transfers', defaultRoles: ['DELEGATE_ACCOUNTANT'] },
  { module: 'godowns', moduleLabel: 'Godowns & Reorder', key: 'godowns.reorder_view', label: 'View Smart Auto-Reorder Engine', defaultRoles: ['DELEGATE_ACCOUNTANT'] },
  { module: 'godowns', moduleLabel: 'Godowns & Reorder', key: 'godowns.reorder_edit_export', label: 'Edit Reorder Qty & Export Purchase Order (.xlsx)', defaultRoles: ['DELEGATE_ACCOUNTANT'] },

  // Purchases & Bill Edits
  { module: 'purchase', moduleLabel: 'Purchases & Bill Edits', key: 'purchase.view', label: 'View Saved Purchase Bills Register', defaultRoles: ['DELEGATE_ACCOUNTANT'] },
  { module: 'purchase', moduleLabel: 'Purchases & Bill Edits', key: 'purchase.create', label: 'Enter New Supplier Purchase Bills', defaultRoles: ['DELEGATE_ACCOUNTANT'] },
  { module: 'purchase', moduleLabel: 'Purchases & Bill Edits', key: 'purchase.edit', label: 'Edit Saved Purchase Bills (Audit Logged)', defaultRoles: ['DELEGATE_ACCOUNTANT'] },
  { module: 'purchase', moduleLabel: 'Purchases & Bill Edits', key: 'purchase.void', label: 'Void / Reverse Purchase Bills', defaultRoles: ['DELEGATE_ACCOUNTANT'] },
  { module: 'purchase', moduleLabel: 'Purchases & Bill Edits', key: 'purchase.clone_variant', label: 'Clone Local Brand / Grade SKU Variant on Purchase', defaultRoles: ['DELEGATE_ACCOUNTANT'] },
  { module: 'purchase', moduleLabel: 'Purchases & Bill Edits', key: 'purchase.sales_inv_edit', label: 'Controlled Edit of Saved Sales Invoices', defaultRoles: ['DELEGATE_ACCOUNTANT'] },
  { module: 'purchase', moduleLabel: 'Purchases & Bill Edits', key: 'purchase.sales_inv_void', label: 'Void / Reverse Saved Sales Invoices', defaultRoles: ['DELEGATE_ACCOUNTANT'] },

  // Day Book, Accounts Master, Ledgers & Excel
  { module: 'accounts', moduleLabel: 'Day Book, Accounts & Excel', key: 'accounts.daybook_view', label: 'View Daily Day Book', defaultRoles: ['ACCOUNTANT', 'DELEGATE_ACCOUNTANT'] },
  { module: 'accounts', moduleLabel: 'Day Book, Accounts & Excel', key: 'accounts.daybook_edit_void', label: 'Edit Narration / Void Day Book Vouchers', defaultRoles: ['DELEGATE_ACCOUNTANT'] },
  { module: 'accounts', moduleLabel: 'Day Book, Accounts & Excel', key: 'accounts.master_groups_crud', label: 'Create / Edit / Delete Groups & Sub-Groups (Tally Tree)', defaultRoles: ['ACCOUNTANT', 'DELEGATE_ACCOUNTANT'] },
  { module: 'accounts', moduleLabel: 'Day Book, Accounts & Excel', key: 'accounts.master_gl_crud', label: 'Create / Edit / Delete GL Accounts & Sub-Ledgers', defaultRoles: ['ACCOUNTANT', 'DELEGATE_ACCOUNTANT'] },
  { module: 'accounts', moduleLabel: 'Day Book, Accounts & Excel', key: 'accounts.master_customer_crud', label: 'Create / Edit / Delete Customer Accounts', defaultRoles: ['DELEGATE_ACCOUNTANT'] },
  { module: 'accounts', moduleLabel: 'Day Book, Accounts & Excel', key: 'accounts.master_supplier_crud', label: 'Create / Edit / Delete Supplier Accounts', defaultRoles: ['DELEGATE_ACCOUNTANT'] },
  { module: 'accounts', moduleLabel: 'Day Book, Accounts & Excel', key: 'accounts.receipts_payouts', label: 'Post Customer Receipts & Vendor Payouts', defaultRoles: ['DELEGATE_ACCOUNTANT'] },
  { module: 'accounts', moduleLabel: 'Day Book, Accounts & Excel', key: 'accounts.bank_suspense', label: 'Manage & Claim Bank Suspense Entries', defaultRoles: ['DELEGATE_ACCOUNTANT'] },
  { module: 'accounts', moduleLabel: 'Day Book, Accounts & Excel', key: 'accounts.contra_journal', label: 'Post Contra Transfers & Journal Vouchers', defaultRoles: ['ACCOUNTANT', 'DELEGATE_ACCOUNTANT'] },
  { module: 'accounts', moduleLabel: 'Day Book, Accounts & Excel', key: 'accounts.ledgers_statements', label: 'View Ledgers, Trial Balance & P&L', defaultRoles: ['ACCOUNTANT', 'DELEGATE_ACCOUNTANT'] },
  { module: 'accounts', moduleLabel: 'Day Book, Accounts & Excel', key: 'accounts.opening_balance_edit', label: 'Edit FY Opening / Pre-Rollover Statutory Balances', defaultRoles: ['ACCOUNTANT'] },
  { module: 'accounts', moduleLabel: 'Day Book, Accounts & Excel', key: 'accounts.excel_import_export', label: 'Excel Templates, Import & Reorder Export', defaultRoles: ['DELEGATE_ACCOUNTANT'] },

  // GST & Statutory Accounts Hub
  { module: 'gst-register', moduleLabel: 'GST & Statutory Hub', key: 'gst.invoices_view', label: 'View Saved GST Tax Invoices', defaultRoles: ['COUNTER', 'ACCOUNTANT', 'DELEGATE_ACCOUNTANT'] },
  { module: 'gst-register', moduleLabel: 'GST & Statutory Hub', key: 'gst.invoices_print', label: 'Print 80mm Official GST Tax Invoices', defaultRoles: ['COUNTER', 'ACCOUNTANT', 'DELEGATE_ACCOUNTANT'] },
  { module: 'gst-register', moduleLabel: 'GST & Statutory Hub', key: 'gst.invoices_edit_void', label: 'Edit / Void Saved GST Tax Invoices', defaultRoles: ['ACCOUNTANT', 'DELEGATE_ACCOUNTANT'] },
  { module: 'gst-register', moduleLabel: 'GST & Statutory Hub', key: 'gst.purchases_itc', label: 'View / Manage GST Purchases (ITC)', defaultRoles: ['ACCOUNTANT', 'DELEGATE_ACCOUNTANT'] },
  { module: 'gst-register', moduleLabel: 'GST & Statutory Hub', key: 'gst.suppliers_view', label: 'View / Manage GST Suppliers (Creditors)', defaultRoles: ['ACCOUNTANT', 'DELEGATE_ACCOUNTANT'] },
  { module: 'gst-register', moduleLabel: 'GST & Statutory Hub', key: 'gst.debtors_view', label: 'View / Manage GST Debtors (B2B / B2C)', defaultRoles: ['ACCOUNTANT', 'DELEGATE_ACCOUNTANT'] },
  { module: 'gst-register', moduleLabel: 'GST & Statutory Hub', key: 'gst.bank_duties_view', label: 'View Bank, Cash & Duties/Taxes (CGST/SGST/IGST)', defaultRoles: ['ACCOUNTANT', 'DELEGATE_ACCOUNTANT'] },
  { module: 'gst-register', moduleLabel: 'GST & Statutory Hub', key: 'gst.statutory_pnl_bs', label: 'View Statutory ITR P&L, Capital & Balance Sheet', defaultRoles: ['ACCOUNTANT', 'DELEGATE_ACCOUNTANT'] },
  { module: 'gst-register', moduleLabel: 'GST & Statutory Hub', key: 'gst.gstr1_export', label: 'Export GSTR-1 CSV / Statutory Reports', defaultRoles: ['ACCOUNTANT', 'DELEGATE_ACCOUNTANT'] },

  // Business Health Reports
  { module: 'reports', moduleLabel: 'Business Health Reports', key: 'reports.health_kpi', label: 'View Business Health KPI Dashboard', defaultRoles: ['DELEGATE_ACCOUNTANT'] },
  { module: 'reports', moduleLabel: 'Business Health Reports', key: 'reports.category_valuation', label: 'View Category Stock Valuation Drill-Down', defaultRoles: ['DELEGATE_ACCOUNTANT'] },
  { module: 'reports', moduleLabel: 'Business Health Reports', key: 'reports.executive_xlsx', label: 'Export Executive Pack (.xlsx)', defaultRoles: ['DELEGATE_ACCOUNTANT'] },
  { module: 'reports', moduleLabel: 'Business Health Reports', key: 'reports.fy_rollover_edit', label: 'Review & Edit Pre-Rollover Statutory Balances', defaultRoles: ['ACCOUNTANT'] },
  { module: 'reports', moduleLabel: 'Business Health Reports', key: 'reports.fy_rollover_execute', label: 'Execute Annual Financial Year Carry-Forward', defaultRoles: [] }
];

// Backward-compatible module-level map consumed by core/auth.js
export const ROLE_PERMISSIONS = {
  COUNTER: ['pos', 'stock', 'godowns', 'gst-register'],
  ACCOUNTANT: ['gst-register', 'accounts'],
  DELEGATE_ACCOUNTANT: ['pos', 'stock', 'godowns', 'purchase', 'accounts', 'gst-register', 'reports'],
  ADMIN: ['*', 'pos', 'stock', 'godowns', 'purchase', 'accounts', 'reports', 'gst-register', 'settings']
};

export const DEFAULT_SETTINGS = {
  // Primary Counter Memo / Estimate identity (NO GSTIN printed on Counter Memos)
  shop_name: 'VTEL',
  shop_tagline: 'Wholesale & Retail Mobile Spares',
  print_header_tagline: 'Wholesale & Retail Mobile Spares',
  shop_address: '',
  shop_phone: '',
  shop_gstin: '',
  shop_state_code: '29',
  memo_footer_text: 'Check combo/display before pasting. No warranty after pasting.',
  print_footer_note: 'Check combo/display before pasting. No warranty after pasting.',

  // Separate configurable print profile used strictly on Official GST Tax Invoices
  gst_print_profile: {
    legal_name: 'VTEL',          // Registered firm / print name on GST Tax Invoices
    trade_name: '',              // Optional Trade Name printed beneath legal name
    tagline: '',                 // Optional subtitle line on Tax Invoice
    gstin: '',                   // 15-character Supplier GSTIN
    address: '',                 // Registered GST billing address (multi-line supported)
    phone: '',                   // Phone number printed on GST Tax Invoices
    email: '',                   // Optional billing email on GST Tax Invoices
    state_name: 'Karnataka',     // State name shown in header & Place of Supply
    state_code: '29',            // 2-digit GST State Code (29 = Karnataka)
    bank_details: '',            // Optional Bank Name / A/c / IFSC for Tax Invoices
    terms_note: 'Goods once sold will not be taken back. Subject to local jurisdiction. E.&O.E.',
    signatory_label: ''          // Optional override; defaults to "For <legal_name> — Authorised Signatory"
  },

  allow_negative_stock: true,
  receipt_default_mode: 'ON_ACCOUNT',
  enable_loyalty_points: true,
  enable_whatsapp_reminders: true,
  show_prev_bal_counter: false,
  gst_filing_lock_date: null,
  active_fy: getCurrentFinancialYear(),
  book_scope_mode: 'COMBINED', // 'GST_STATUTORY' | 'NON_GST' | 'COMBINED'
  column_labels: {
    model_name: 'Model / Item',
    qty: 'Qty',
    rate: 'Rate',
    amount: 'Amount'
  },
  price_list_names: { ...DEFAULT_PRICE_LIST_NAMES },
  tier_markup_rules: JSON.parse(JSON.stringify(DEFAULT_MARKUP_RULES)),
  tax_categories: JSON.parse(JSON.stringify(DEFAULT_TAX_CATEGORIES)),
  godowns: ['MAIN_COUNTER', 'GODOWN_1', 'SERVICE_BENCH', 'DEFECTIVE_RTV'],
  category_reorder_days: {
    COMBO: 4,
    BATTERY: 12,
    CHARGING_STRIP: 15,
    DEFAULT: 7
  },
  print_formats: {},
  messaging_config: {
    wa_mode: 'FREE_WA_ME',
    sms_webhook_url: '',
    sms_api_key: '',
    auto_send_on_bill: false,
    reminder_interval_days: 7,
    wa_reminder_template: 'Hello {{shop_name}}, gentle reminder from {{my_shop}}: your pending balance is Rs. {{balance}}.'
  },
  pin_counter: '1111',
  pin_accountant: '2222',
  pin_delegate: '3333',
  pin_admin: '1234',
  delegate_permissions: ['pos', 'stock', 'godowns', 'purchase', 'accounts', 'gst-register', 'reports'],
  role_feature_permissions: {
    COUNTER: FEATURE_ACCESS_CATALOG.filter((f) => f.defaultRoles.includes('COUNTER')).map((f) => f.key),
    ACCOUNTANT: FEATURE_ACCESS_CATALOG.filter((f) => f.defaultRoles.includes('ACCOUNTANT')).map((f) => f.key),
    DELEGATE_ACCOUNTANT: FEATURE_ACCESS_CATALOG.filter((f) => f.defaultRoles.includes('DELEGATE_ACCOUNTANT')).map((f) => f.key)
  },
  custom_account_groups: [],
  custom_accounts: [],
  fy_opening_overrides: {},
  fy_closed_years: [],
  totp_secrets: {}
};