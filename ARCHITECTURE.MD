# ARCHITECTURE.md — Mobix POS, Dual-Track GST/IT, Khata & Pawn PWA

## 1. Core Architectural Decisions
- **Stack:** Zero-build ES Module PWA (`index.html` + `/config`, `/core`, `/modules`, `/prints`) + Supabase PostgreSQL (`ap-south-1`).
- **Multi-Device Concurrency:** Server-authoritative PostgreSQL sequences (`seq_memo_invoice_no`, `seq_gst_invoice_no`, `seq_purchase_no`, `seq_jv_no`, `seq_pawn_no`) and `FOR UPDATE` row locks. Offline bills queue in IndexedDB as delta events with a `client_txn_uuid` idempotency key.
- **Separate SKUs per Tax Category:** `GST_FULL`, `GST_PARTIAL`, and `NON_GST` items are stored as distinct SKUs with distinct `model_name` and `sku_barcode` values.
  - **Barcode Scan:** Matches exact `sku_barcode` silently without showing tax tags to counter staff.
  - **Text/Alias Search:** Groups SKUs sharing normalized `/` tokens (`model_aliases`) into one unified model card; clicking routes through the **`NON_GST`-First Waterfall** (`NON_GST` stock > 0 -> `GST_PARTIAL` -> `GST_FULL`, overridden to GST-first when NEFT auto-match or customer B2B GSTIN is active).
- **Dual Stock Engine:**
  - `statutory_stock_qty`: Moves ONLY on `GST_FULL` / `GST_PARTIAL` official purchases and sales (drives GST & Income Tax closing stock).
  - `actual_stock_qty`: Tracks 100% of physical shelf movements including `NON_GST` purchases, negative-stock billing (`0 -> -1`), and sales returns.
  - `defective_stock_qty`: Isolated RMA/RTV quarantine bin managed via Internal Stock Transfers.
- **Role Isolation & Security:**
  - Counter Staff (`1111`): Counter POS, Stock/Transfers, Repair Job Cards, Saved GST Register (on-demand printing). Strictly blind to tax categories, Khata balances, purchase costs, margins, and Pawn records.
  - Accountant (`2222`): Statutory GST & Income Tax Books, GSTR-1 Export, Statutory Stock, Official Ledgers, Trial Balance, Statutory P&L & Balance Sheet.
  - Super Admin (`1234`): Full Consolidated Dual-Track Vault, True Khata, Dual-Mode Receipts, Unallocated NEFT Suspense, Multi-Supplier Negative-Stock Reconciliation, Double-Entry JVs, Non-GST Pawn Broking (A5), Column Customizer, and Trial Sandbox Reset.
