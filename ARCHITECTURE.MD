# ARCHITECTURE.MD — VTEL POS & Accounting PWA

**Current Release:** `v1.6.0-feedback3-4` (`8be6bbf`)

## 1. Stack & Core Architecture
- **Frontend:** Zero-build ES Module PWA (`index.html` + `config/`, `core/`, `modules/`, `ui/`, `prints/`), Tailwind CSS (CDN), SheetJS (`xlsx` 0.18.5), and QRCode.js.
- **PWA Manifest (`manifest.json`):** `VTEL POS & Accounting`, theme color `#4f46e5`, inline `512x512` `VTEL POS v2.0` SVG icon.
- **Theme System:** Unified **Daylight / Midnight** toggle persisted in `localStorage` (`vtel_ui_theme`), using shared CSS tokens and boxed containers (`.surface-card`, `.surface-muted`, `.kpi-box`, `.section-box`, `.table-shell`).
- **Backend:** Supabase PostgreSQL + REST API + atomic RPCs (`ap-south-1`).
- **Multi-Device Sync & Resilience:**
  - Server-authoritative PostgreSQL sequences (`seq_memo_invoice_no`, `seq_gst_invoice_no`, `seq_purchase_no`, `seq_jv_no`) and `FOR UPDATE` row locks where RPCs run.
  - Offline billing queues in IndexedDB (`core/outbox.js`) with a `client_txn_uuid` idempotency key and mirrors recent Sales/GST bills in `localStorage` (`vtel_local_sales_invoices_v1`, `vtel_local_gst_invoices_v1`).
- **Extended Settings Persistence (Migration-Safe):**
  - `modules/settings.js` mirrors extended settings (`gst_print_profile`, `print_header_tagline`, `print_footer_note`, `active_fy`, `book_scope_mode`, `tier_markup_rules`, `tax_categories`, `role_feature_permissions`, `custom_account_groups`, `custom_accounts`, `fy_opening_overrides`, `fy_closed_years`) in `localStorage` (`vtel_ext_settings_v3`) and inside Supabase's `app_settings.print_formats._vtel_ext_v3` JSONB bucket.
  - `saveAppSettings()` keeps `shop_gstin` and `shop_state_code` synced with `gst_print_profile` and retries cleanly if an optional database column is absent.

## 2. Role Isolation, Security & 3-Way Book Scope
- **Authentication:** Direct Supabase REST PIN check (`rpc/verify_role_pin` with offline fallback), native Web Crypto RFC-6238 6-digit TOTP 2FA verification (no external TOTP CDN), idle auto-lock (`Ctrl + L`) via `core/auth.js`, and global logout kill switch (`forceLogoutAllDevices`).
- **Feature-Level Access Control:** `FEATURE_ACCESS_CATALOG` (`config/defaults.js`) and `role_feature_permissions` power granular per-role checkboxes in **Admin Settings → Tab 3** (`hasFeatureAccess()`). `ROLE_PERMISSIONS` remains for backward compatibility with `core/auth.js`.
- **Roles (Default Dev/Setup PINs — Change Before Live Use):**
  - **Counter Staff (`1111`):** Counter POS, Item Master (via zero-leak `view_pos_catalog` hiding cost & tax classification), Godowns & Transfers, and GST Invoices (View & Print only when permitted).
  - **Accountant (`2222`):** Locked to **`GST_STATUTORY`** books — GST & Statutory Hub, Day Book, Accounts Master, Ledgers, Trial Balance, Statutory P&L & Balance Sheet.
  - **Delegate Accountant (`3333`):** Configurable feature-level rights across operational modules.
  - **Super Admin (`1234`):** Unrestricted access, top-bar **3-Way Book Scope Toggle** (`GST_STATUTORY`, `NON_GST`, `COMBINED`), Active Financial Year (`FY`) selector, print profiles, category margins, access rights, 2FA setup, and sandbox reset.

## 3. Separate Print Profiles & 80mm Thermal Engine (`prints/thermal-80mm.js`)
- Printable area: `72mm` centered on `80mm` thermal paper; popup-safe hidden iframe printing with `window.open` fallback.
- **Counter Memo & Estimate Profile:** Uses `settings.shop_name` (`VTEL`), tagline, optional address/phone, and footer — ignores `gst_print_profile` and `shop_gstin` so tax identity and Khata balances do not appear on counter slips.
  - **Discount Display Rule:** Per-piece discounts (`unit_disc`) stay internal to billing calculations. Item rows print gross `Qty × Rate` to reconcile cleanly to `Sub`, and total customer savings appear in a bold black-bordered **`TOTAL DISCOUNT` / `★ YOU SAVED ₹X.XX ON THIS BILL! ★`** highlight box above `NET PAYABLE`.
- **Official GST Tax Invoice Profile (`settings.gst_print_profile`):** Independent legal firm name, optional trade name, tagline, GSTIN, multi-line registered address, phone, email, state name/code, optional bank details box, terms, and signatory label, plus HSN tax summary. Blank or placeholder GSTIN strings (`B2C`, `Unregistered`, `NAN`, `NULL`) normalize to unregistered `B2C`.

## 4. Module Breakdown & Key Workflows

### A. Counter POS (`modules/pos.js`, `ui/pos-view.js`)
- **Search & Selection:** Exact 1:1 barcode match takes priority; manual text/alias search renders category-grouped rows with **`ArrowUp` / `ArrowDown` + `Enter`** selection.
- **Live Keyboard Shortcuts (`F2–F9`):**
  - `F2`: Focus Omnibox (barcode / item search)
  - `F3`: Focus Customer Search
  - `F4`: Save / Print Non-Posting Estimate (`EST-YYYYMMDD-XXXX`)
  - `F5`: Express Cash Checkout (arms net payable on first press, submits on second press / `Enter`)
  - `F6`: Hold / Park Active Bill (resets active customer back to Walk-in)
  - `F7`: Open Held Bills & Estimates (overwrites `#pos-customer-search` with the restored ticket's customer)
  - `F8`: Focus Per-Piece Discount (`₹/pc` or `%/pc`) on the selected cart row (internal billing only)
  - `F9`: Quick Category-Wise Stock & Default Price Lookup (arrow-key navigable)
- **Billing & Auto GST Split:**
  - Supports negative qty (`-1`) for exchange returns, split UPI tenders with commission rules, optional `neft_utr`, and post-checkout banner for **Reprint Memo** / **Print GST Invoice**.
  - On checkout, fetches authoritative tax metadata (`tax_category`, `gst_rate`, `hsn_code`, `gst_full_price`, `gst_official_price`) from `products` (including on `COUNTER` sessions) to save one unified Counter Memo (`invoices`) and automatically split/save one statutory `gst_invoices` + `gst_invoice_items` record for carts containing `GST_FULL` or `GST_PARTIAL` items (skipping duplicates if `process_dual_track_sale` already created one).
- **Recent Sales Invoices:** Merges Supabase `invoices` with locally mirrored bills, with Search, Date Range, Payment Status (`Paid`/`Due`), and Status (`Active`/`Void`) filters (no GST-nature dropdown filter).

### B. Stock, Pricing & Purchases (`config/defaults.js`, `modules/settings.js`, `ui/stock-purchase-view.js`)
- **Isolated Tabs:** `Items & Stock Audit` (`scope: 'stock'`) and `Purchases & Bill Edits` (`scope: 'purchase'`) remain strictly separated to avoid duplicate purchase grids.
- **6 Price Tiers & Category Margin % Rules:**
  - Tiers: `DEFAULT`, `TRADE_A`, `TRADE_B`, `TRADE_C`, `TRADE_D`, `RETAIL` (display names decoupled in `price_list_names`; customer-specific overrides in `customer_category_prices`).
  - Supports `MARKUP_ON_COST` or `MARGIN_ON_SALE`, rounding modes (`SMART_50`: nearest ₹1 under ₹50 / nearest ₹5 at ₹50+, `NEAREST_1`, `NEAREST_5`, `NONE`), and category overrides where blank (`null`) percentages leave selling prices open for manual entry.
- **Purchase Entry Workflow:**
  - Single header-level **Invoice Type** (`NON_GST`, `GST_PARTIAL`, `GST_FULL`) applies to every row in the bill.
  - Floating live item search dropdown (`ArrowUp`/`ArrowDown` + `Enter`, unclipped outside table scroll containers).
  - `Enter` advances cell-by-cell and appends a new blank row after the last field.
  - Per-row `Batch / Grade` tag plus **Clone Grade Variant** to spin off a sibling SKU for varying local vendor brands.
  - Additional charges (`Freight`, `Packing`, `Hamali`, `Round-off`) apportioned to landed cost or booked as separate expense.
- **Controlled Edits & Audit:** Preserves invoice numbers (`revision_no` increments), enforces `gst_filing_lock_date`, and requires mandatory edit/void reasons.

### C. Day Book, Tally Accounts Master, Cascade Rename & FY Rollover (`ui/accounts-daybook-view.js`)
- **28 Indian / Tally Accounting Groups:** 15 primary groups + 13 sub-groups, plus custom sub-groups and sub-ledgers.
- **3-Way Scope Aware:** Day Book, Ledgers, Trial Balance, P&L, and Balance Sheet honor the active book scope (`GST_STATUTORY`, `NON_GST`, `COMBINED`) without GST-nature filter dropdowns in registers.
- **Cascade Rename Scope (Run Online):**
  - *Custom GL / Bank / UPI Heads:* Updates `custom_accounts`, `fy_opening_overrides`, and historical `journal_lines.account_head` rows sequentially in Supabase (system-default anchor accounts remain locked).
  - *Custom Tally Groups / Sub-Groups:* Cascade-updates `parent` and `tallyGroup` references on child groups and assigned ledgers.
  - *Product Categories:* Cascade-updates `products.category`, `customer_category_prices.item_category`, `tier_markup_rules.category_overrides`, and `category_reorder_days`.
  - *Master vs. Snapshot Boundaries:* Customers and Suppliers join dynamically via numeric IDs on live registers; `products.model_name` updates trigger `model_aliases` rebuilds; historical invoice text snapshots (`gst_invoices.customer_name`, `invoice_items.product_name`, `gst_invoice_items.item_description`) remain frozen for tax/audit integrity.
- **Receipts, Bank Suspense, Contra/JV, Ledgers & Excel I/O:** Includes editable April 1 FY Opening Balances (auto-balancing variance to `Opening Balance Suspense` or `Owner Capital`) and March 31 → April 1 Pre-Rollover Statutory Closing Review + Carry-Forward into the next FY (locking the closed year).

### D. GST & Statutory Accounts Hub (`ui/gst-workspace.js`)
- **7 Sub-Tabs (Role-Gated):**
  1. `GST Invoices (Sales)` — Supabase + local merge, manual Tax Invoice creation, View/Edit/Void (lock-date guarded), 80mm Print via `gst_print_profile`, GSTR-1 CSV export.
  2. `GST Purchases (ITC)` — Statutory purchase bills (`GST_FULL` / `GST_PARTIAL`); shows 18%-inclusive ITC estimates (marked) when explicit tax columns are not saved.
  3. `GST Suppliers (Creditors)` — Statutory vendor directory & linked bills.
  4. `GST Debtors (B2B / B2C)` — GSTIN & GST-billed customer directory.
  5. `Bank, Cash & Duties` — Output GST vs. Input ITC net payable/credit summary + Bank/Cash/OD ledgers.
  6. `Other Statutory Accounts` — Capital, Fixed Assets, Loans, Expenses, and Incomes with cascade rename.
  7. `ITR P&L & Balance Sheet` — FY-scoped draft statements (folding Net P&L into Capital) + `.xlsx` Statutory ITR Pack export.

### E. Godowns, Auto-Reorder, Business Health Reports & Matrix (`ui/batch-b-workspace.js`)
- **Godowns & Bulk Stock:** Location CRUD (deletion blocked while holding stock) with searchable per-godown inspection.
- **Inter-Godown Transfers:** Live floating item search (`ArrowUp`/`ArrowDown` + `Enter`), direction/godown/date filters, edit notes, and delete/reverse RPC.
- **Smart Auto-Reorder Engine:** Category-grouped low/out-of-stock SKUs, manual add/edit/exclude, and `.xlsx` Purchase Order export.
- **Business Health Reports:** Scope & FY aware KPI cards, category stock valuation drill-down, **5-sheet Executive Pack (`.xlsx`)**, and direct links to FY Rollover & Period Lock.
- **Admin Price Matrix & Counter Print Customizer:** Full CRUD + filters for `customer_category_prices` overrides and counter memo tagline/footer text.

## 5. Folder & Key File Map
```text
VTEL-POS/
├── index.html                               # App shell, theme tokens, login/2FA, scope toggle & 4-tab Admin Settings
├── manifest.json                            # PWA metadata & inline VTEL POS v2.0 SVG icon
├── ARCHITECTURE.MD                          # System blueprint (this file)
├── config/
│   ├── supabase.js                          # Supabase client init
│   └── defaults.js                          # Defaults, gst_print_profile, 28 Tally groups & FEATURE_ACCESS_CATALOG
├── core/
│   ├── auth.js                              # PIN/2FA session helpers, auto-lock & kill switch
│   └── outbox.js                            # IndexedDB offline queue & sync helpers
├── modules/
│   ├── settings.js                          # Migration-safe settings sync, margin % engine & scope/access helpers
│   ├── pos.js                               # Cart engine, per-piece F8 disc, hold/recall & auto GST split checkout
│   ├── stock.js                             # Catalog loader, barcode lookup & stock audit helpers
│   ├── purchase.js                          # Purchase landed-cost helpers
│   ├── gst-accounts.js                      # GST invoice loading, GSTR-1 CSV & financial statement helpers
│   └── import-export.js                     # SheetJS .xlsx templates, dry-run validation & reorder exports
├── ui/
│   ├── pos-view.js                          # Counter POS UI (Arrow/Enter search, F2–F9, merged recent bills)
│   ├── stock-purchase-view.js               # Isolated Stock vs. Purchase UI, live search, header tax & Clone Variant
│   ├── accounts-daybook-view.js             # Day Book, Tally Accounts Master (cascade rename), FY Opening & Rollover
│   ├── gst-workspace.js                     # 7-tab GST & Statutory Accounts Hub
│   ├── batch-b-workspace.js                 # Godowns, Transfers, Auto-Reorder, Health Reports & Price Matrix
│   └── twofa-setup.js                       # TOTP 2FA QR setup panel
├── prints/
│   └── thermal-80mm.js                      # 80mm Counter Memo (Total Discount box), GST Tax Invoice & Estimate
└── sql/
    ├── 01_schema_and_rpcs.sql               # Base tables, sequences, RLS & atomic RPCs
    ├── 04_batch_a_extensions.sql            # Audits, estimates, split UPI, edits & security logs
    ├── 05_batch_b_extensions.sql            # Category price matrix, godowns, transfers & rollover
    └── 06_pricing_tax_slabs_and_tab_grid.sql # 6 price tiers, markup/tax JSONB cols, editable suppliers & view_pos_catalog