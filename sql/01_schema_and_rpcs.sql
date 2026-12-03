-- ============================================================================
-- VTEL-POS & DUAL-TRACK ACCOUNTING: 01_SCHEMA_AND_RPCS.SQL (MILESTONE 1)
-- ============================================================================

-- 1. SEQUENCES (Gap-free server-authoritative numbering)
CREATE SEQUENCE IF NOT EXISTS seq_memo_invoice_no START 1;
CREATE SEQUENCE IF NOT EXISTS seq_gst_invoice_no START 1;
CREATE SEQUENCE IF NOT EXISTS seq_purchase_no START 1;
CREATE SEQUENCE IF NOT EXISTS seq_jv_no START 1;
CREATE SEQUENCE IF NOT EXISTS seq_job_no START 1;
CREATE SEQUENCE IF NOT EXISTS seq_pawn_no START 1;

-- 2. APP SETTINGS & FEATURE FLAGS
CREATE TABLE IF NOT EXISTS app_settings (
    id INT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    shop_name VARCHAR(120) DEFAULT 'Mobix Spares & Service',
    shop_address TEXT DEFAULT '',
    shop_phone VARCHAR(30) DEFAULT '',
    shop_gstin VARCHAR(15) DEFAULT '',
    shop_state_code VARCHAR(5) DEFAULT '29',
    pawn_license_no VARCHAR(50) DEFAULT '',
    memo_footer_text TEXT DEFAULT 'Goods once sold will be exchanged within 7 days only if seal & flex are intact.',
    allow_negative_stock BOOLEAN DEFAULT TRUE,
    receipt_default_mode VARCHAR(20) DEFAULT 'ON_ACCOUNT' CHECK (receipt_default_mode IN ('ON_ACCOUNT', 'INVOICE_WISE')),
    enable_loyalty_points BOOLEAN DEFAULT TRUE,
    enable_whatsapp_reminders BOOLEAN DEFAULT TRUE,
    column_labels JSONB DEFAULT '{"model_name":"Model / Item","qty":"Qty","rate":"Rate","amount":"Amount"}'::JSONB,
    pin_counter VARCHAR(10) DEFAULT '1111',
    pin_accountant VARCHAR(10) DEFAULT '2222',
    pin_admin VARCHAR(10) DEFAULT '1234',
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

INSERT INTO app_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

-- 3. CUSTOMERS (Tiered Pricing, Khata, GSTIN, Loyalty)
CREATE TABLE IF NOT EXISTS customers (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    phone VARCHAR(15) UNIQUE NOT NULL,
    shop_name VARCHAR(120) NOT NULL,
    customer_type VARCHAR(20) DEFAULT 'TRADE_B' CHECK (customer_type IN ('TRADE_A', 'TRADE_B', 'TRADE_C', 'RETAIL')),
    gstin VARCHAR(15),
    state_code VARCHAR(5) DEFAULT '29',
    credit_limit NUMERIC(12, 2) DEFAULT 15000.00,
    current_balance NUMERIC(12, 2) DEFAULT 0.00, -- True Khata (+ = Receivable, - = Advance)
    statutory_balance NUMERIC(12, 2) DEFAULT 0.00, -- Official GST/IT Ledger Balance
    loyalty_points INT DEFAULT 0,
    last_wa_reminder_at TIMESTAMPTZ,
    status VARCHAR(20) DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'BLOCKED')),
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- 4. SUPPLIERS (Distributors & Local Market Vendors)
CREATE TABLE IF NOT EXISTS suppliers (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    name VARCHAR(120) NOT NULL,
    market_location VARCHAR(120),
    phone VARCHAR(15),
    gstin VARCHAR(15),
    state_code VARCHAR(5) DEFAULT '29',
    current_payable NUMERIC(12, 2) DEFAULT 0.00,
    statutory_payable NUMERIC(12, 2) DEFAULT 0.00,
    settlement_cycle VARCHAR(20) DEFAULT 'WEEKLY' CHECK (settlement_cycle IN ('DAILY', 'WEEKLY', 'MONTHLY')),
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- 5. PRODUCTS (Distinct Name & Barcode per Tax SKU + Dual Stock + Alias Array)
CREATE TABLE IF NOT EXISTS products (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    item_type VARCHAR(20) DEFAULT 'PART' CHECK (item_type IN ('PART', 'SERVICE')),
    sku_barcode VARCHAR(60) UNIQUE NOT NULL,
    company VARCHAR(60),
    model_name VARCHAR(180) UNIQUE NOT NULL,
    model_aliases TEXT[] DEFAULT '{}',
    variant_grade VARCHAR(80) DEFAULT 'STANDARD',
    tax_category VARCHAR(20) NOT NULL DEFAULT 'NON_GST' CHECK (tax_category IN ('GST_FULL', 'GST_PARTIAL', 'NON_GST')),
    hsn_code VARCHAR(15) DEFAULT '851779',
    gst_rate NUMERIC(5, 2) DEFAULT 18.00,
    gst_official_price NUMERIC(12, 2) DEFAULT 0.00, -- Inclusive statutory cap for GST_PARTIAL
    cost_price NUMERIC(12, 2) DEFAULT 0.00,
    last_3_costs NUMERIC[] DEFAULT '{}',
    price_trade_a NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
    price_trade_b NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
    price_trade_c NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
    price_retail  NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
    actual_stock_qty INT NOT NULL DEFAULT 0,    -- True physical shelf stock
    statutory_stock_qty INT NOT NULL DEFAULT 0, -- GST / Income Tax books stock
    defective_stock_qty INT NOT NULL DEFAULT 0, -- Isolated RMA/RTV bin
    created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_products_aliases ON products USING GIN (model_aliases);
CREATE INDEX IF NOT EXISTS idx_products_barcode ON products (sku_barcode);

-- Auto-normalize '/' compatible model aliases on insert/update
CREATE OR REPLACE FUNCTION sync_product_aliases()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
    v_cleaned TEXT;
    v_parts TEXT[];
    v_part TEXT;
    v_norm TEXT;
    v_result TEXT[] := '{}';
BEGIN
    -- Remove parenthetical tags like (MEMO), (GST-P), (W/F), and standalone W/F or W-F
    v_cleaned := REGEXP_REPLACE(NEW.model_name, '\([^)]*\)', '', 'g');
    v_cleaned := REGEXP_REPLACE(v_cleaned, '\mW[-/]F\M', '', 'gi');
    v_parts := STRING_TO_ARRAY(v_cleaned, '/');
    FOREACH v_part IN ARRAY v_parts LOOP
        v_norm := LOWER(REGEXP_REPLACE(v_part, '[^a-zA-Z0-9]', '', 'g'));
        IF LENGTH(v_norm) > 0 AND NOT (v_norm = ANY(v_result)) THEN
            v_result := ARRAY_APPEND(v_result, v_norm);
        END IF;
    END LOOP;
    NEW.model_aliases := v_result;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_sync_product_aliases ON products;
CREATE TRIGGER trg_sync_product_aliases
BEFORE INSERT OR UPDATE OF model_name ON products
FOR EACH ROW EXECUTE FUNCTION sync_product_aliases();

-- 6. MASTER INVOICES (Counter Memos & Actual Commercial Bills)
CREATE TABLE IF NOT EXISTS invoices (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    client_txn_uuid UUID UNIQUE, -- Idempotency key for offline sync retries
    invoice_no VARCHAR(35) UNIQUE NOT NULL,
    customer_id BIGINT REFERENCES customers(id) NOT NULL,
    bill_type VARCHAR(20) DEFAULT 'SALE' CHECK (bill_type IN ('SALE', 'REPAIR', 'MEMO')),
    gross_amount NUMERIC(12, 2) NOT NULL,
    discount NUMERIC(12, 2) DEFAULT 0.00,
    loyalty_redeemed_amount NUMERIC(12, 2) DEFAULT 0.00,
    net_payable NUMERIC(12, 2) NOT NULL,
    paid_amount NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
    payment_status VARCHAR(20) DEFAULT 'UNPAID' CHECK (payment_status IN ('PAID', 'PARTIAL', 'UNPAID')),
    is_gst_billed BOOLEAN DEFAULT FALSE,
    status VARCHAR(20) DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'VOID')),
    void_reason TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS invoice_items (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    invoice_id BIGINT REFERENCES invoices(id) ON DELETE CASCADE,
    product_id BIGINT REFERENCES products(id) NOT NULL,
    product_name TEXT NOT NULL,
    unit_price NUMERIC(12, 2) NOT NULL,
    line_discount NUMERIC(12, 2) DEFAULT 0.00,
    qty INT NOT NULL CHECK (qty <> 0),
    subtotal NUMERIC(12, 2) NOT NULL,
    stock_destination VARCHAR(20) DEFAULT 'SELLABLE'
);

CREATE TABLE IF NOT EXISTS invoice_payments (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    invoice_id BIGINT REFERENCES invoices(id) ON DELETE CASCADE,
    payment_mode VARCHAR(20) NOT NULL CHECK (payment_mode IN ('CASH', 'UPI', 'NEFT', 'POINTS', 'WAIVER')),
    amount NUMERIC(12, 2) NOT NULL,
    utr_ref VARCHAR(80),
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- 7. STATUTORY GST INVOICES REGISTER (Isolated Official Books)
CREATE TABLE IF NOT EXISTS gst_invoices (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    gst_invoice_no VARCHAR(35) UNIQUE NOT NULL,
    master_invoice_id BIGINT REFERENCES invoices(id) ON DELETE CASCADE,
    customer_id BIGINT REFERENCES customers(id) NOT NULL,
    customer_name VARCHAR(120) NOT NULL,
    customer_gstin VARCHAR(15),
    place_of_supply VARCHAR(5) DEFAULT '29',
    invoice_type VARCHAR(10) GENERATED ALWAYS AS (
        CASE WHEN customer_gstin IS NOT NULL AND LENGTH(TRIM(customer_gstin)) = 15 THEN 'B2B' ELSE 'B2C' END
    ) STORED,
    taxable_total NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
    cgst_total NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
    sgst_total NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
    igst_total NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
    gst_grand_total NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
    neft_utr_ref VARCHAR(80),
    status VARCHAR(20) DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'VOID')),
    created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS gst_invoice_items (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    gst_invoice_id BIGINT REFERENCES gst_invoices(id) ON DELETE CASCADE,
    product_id BIGINT REFERENCES products(id) NOT NULL,
    item_description TEXT NOT NULL,
    hsn_code VARCHAR(15) NOT NULL,
    gst_rate NUMERIC(5, 2) NOT NULL,
    qty INT NOT NULL,
    official_unit_price NUMERIC(12, 2) NOT NULL,
    taxable_value NUMERIC(12, 2) NOT NULL,
    cgst_amount NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
    sgst_amount NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
    igst_amount NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
    line_total NUMERIC(12, 2) NOT NULL
);

-- Trigger: Auto-Void linked GST Invoice & restore stock when Master Invoice is voided
CREATE OR REPLACE FUNCTION sync_void_master_invoice()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
    v_item RECORD;
    v_prod RECORD;
BEGIN
    IF NEW.status = 'VOID' AND OLD.status <> 'VOID' THEN
        UPDATE gst_invoices SET status = 'VOID' WHERE master_invoice_id = NEW.id;
        FOR v_item IN SELECT * FROM invoice_items WHERE invoice_id = NEW.id LOOP
            SELECT * INTO v_prod FROM products WHERE id = v_item.product_id FOR UPDATE;
            IF v_prod.item_type = 'PART' THEN
                UPDATE products
                SET actual_stock_qty = actual_stock_qty + v_item.qty,
                    statutory_stock_qty = CASE
                        WHEN v_prod.tax_category IN ('GST_FULL', 'GST_PARTIAL') AND v_item.qty > 0
                        THEN statutory_stock_qty + v_item.qty
                        ELSE statutory_stock_qty
                    END
                WHERE id = v_item.product_id;
            END IF;
        END LOOP;
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_sync_void_master ON invoices;
CREATE TRIGGER trg_sync_void_master
AFTER UPDATE OF status ON invoices
FOR EACH ROW EXECUTE FUNCTION sync_void_master_invoice();

-- 8. PURCHASES & INTERNAL STOCK TRANSFERS
CREATE TABLE IF NOT EXISTS purchase_invoices (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    purchase_no VARCHAR(35) UNIQUE NOT NULL,
    supplier_id BIGINT REFERENCES suppliers(id) NOT NULL,
    supplier_bill_no VARCHAR(60),
    is_official_gst BOOLEAN DEFAULT FALSE,
    gross_amount NUMERIC(12, 2) NOT NULL,
    tax_amount NUMERIC(12, 2) DEFAULT 0.00,
    net_amount NUMERIC(12, 2) NOT NULL,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS purchase_items (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    purchase_id BIGINT REFERENCES purchase_invoices(id) ON DELETE CASCADE,
    product_id BIGINT REFERENCES products(id) NOT NULL,
    qty INT NOT NULL CHECK (qty > 0),
    purchase_rate NUMERIC(12, 2) NOT NULL,
    subtotal NUMERIC(12, 2) NOT NULL
);

CREATE TABLE IF NOT EXISTS stock_transfers (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    product_id BIGINT REFERENCES products(id) NOT NULL,
    from_bin VARCHAR(20) NOT NULL CHECK (from_bin IN ('SELLABLE', 'DEFECTIVE')),
    to_bin VARCHAR(20) NOT NULL CHECK (to_bin IN ('SELLABLE', 'DEFECTIVE')),
    qty INT NOT NULL CHECK (qty > 0),
    fault_reason TEXT,
    transferred_by VARCHAR(40) DEFAULT 'STAFF',
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- 9. LEDGERS, BANK SUSPENSE & DOUBLE-ENTRY JOURNALS
CREATE TABLE IF NOT EXISTS customer_ledger (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    customer_id BIGINT REFERENCES customers(id) NOT NULL,
    is_statutory BOOLEAN DEFAULT FALSE,
    txn_type VARCHAR(30) NOT NULL,
    reference_no VARCHAR(50),
    debit_amount NUMERIC(12, 2) DEFAULT 0.00,
    credit_amount NUMERIC(12, 2) DEFAULT 0.00,
    running_balance NUMERIC(12, 2) NOT NULL,
    payment_mode VARCHAR(20),
    notes TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS vendor_ledger (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    supplier_id BIGINT REFERENCES suppliers(id) NOT NULL,
    is_statutory BOOLEAN DEFAULT FALSE,
    txn_type VARCHAR(30) NOT NULL,
    reference_no VARCHAR(50),
    debit_amount NUMERIC(12, 2) DEFAULT 0.00,
    credit_amount NUMERIC(12, 2) DEFAULT 0.00,
    running_payable NUMERIC(12, 2) NOT NULL,
    payment_mode VARCHAR(20),
    notes TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS bank_suspense (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    txn_date DATE DEFAULT CURRENT_DATE,
    utr_ref VARCHAR(80) UNIQUE NOT NULL,
    sender_note TEXT,
    amount NUMERIC(12, 2) NOT NULL CHECK (amount > 0),
    status VARCHAR(20) DEFAULT 'UNALLOCATED' CHECK (status IN ('UNALLOCATED', 'CLAIMED')),
    claimed_customer_id BIGINT REFERENCES customers(id),
    created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS journal_vouchers (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    voucher_no VARCHAR(35) UNIQUE NOT NULL,
    voucher_date DATE NOT NULL DEFAULT CURRENT_DATE,
    is_statutory BOOLEAN DEFAULT TRUE,
    narration TEXT NOT NULL,
    total_amount NUMERIC(12, 2) NOT NULL,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS journal_lines (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    voucher_id BIGINT REFERENCES journal_vouchers(id) ON DELETE CASCADE,
    account_head VARCHAR(100) NOT NULL,
    account_group VARCHAR(30) DEFAULT 'EXPENSE' CHECK (account_group IN ('ASSET', 'LIABILITY', 'INCOME', 'EXPENSE', 'EQUITY')),
    debit_amount NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
    credit_amount NUMERIC(12, 2) NOT NULL DEFAULT 0.00
);

-- 10. SERVICE JOB CARDS & ISOLATED NON-GST PAWN BROKING
CREATE TABLE IF NOT EXISTS service_jobs (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    job_no VARCHAR(25) UNIQUE NOT NULL,
    customer_id BIGINT REFERENCES customers(id) NOT NULL,
    device_model VARCHAR(120) NOT NULL,
    imei_serial VARCHAR(60),
    lock_code VARCHAR(50),
    issue_reported TEXT NOT NULL,
    estimated_amount NUMERIC(12, 2) DEFAULT 0.00,
    advance_paid NUMERIC(12, 2) DEFAULT 0.00,
    job_status VARCHAR(25) DEFAULT 'RECEIVED' CHECK (job_status IN ('RECEIVED', 'DIAGNOSED', 'READY', 'DELIVERED', 'RETURNED_UNREPAIRED')),
    invoice_id BIGINT REFERENCES invoices(id),
    created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS pawn_tickets (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    ticket_no VARCHAR(25) UNIQUE NOT NULL, -- PWN-YYYY-XXXX
    pledger_name VARCHAR(120) NOT NULL,
    pledger_phone VARCHAR(15) NOT NULL,
    pledger_id_proof VARCHAR(80),
    item_description TEXT NOT NULL,
    gross_weight_grams NUMERIC(8, 3) DEFAULT 0.000,
    principal_amount NUMERIC(12, 2) NOT NULL CHECK (principal_amount > 0),
    monthly_interest_rate NUMERIC(5, 2) DEFAULT 2.00,
    pledge_date DATE NOT NULL DEFAULT CURRENT_DATE,
    status VARCHAR(20) DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'REDEEMED', 'FORFEITED')),
    redeemed_date DATE,
    interest_collected NUMERIC(12, 2) DEFAULT 0.00,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- ============================================================================
-- 11. ATOMIC STORED PROCEDURES (RPCS)
-- ============================================================================

-- A. VERIFY ROLE PIN
CREATE OR REPLACE FUNCTION verify_role_pin(p_pin TEXT)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE
    v_cfg RECORD;
BEGIN
    SELECT * INTO v_cfg FROM app_settings WHERE id = 1;
    IF p_pin = v_cfg.pin_admin THEN
        RETURN jsonb_build_object('valid', true, 'role', 'ADMIN');
    ELSIF p_pin = v_cfg.pin_accountant THEN
        RETURN jsonb_build_object('valid', true, 'role', 'ACCOUNTANT');
    ELSIF p_pin = v_cfg.pin_counter THEN
        RETURN jsonb_build_object('valid', true, 'role', 'COUNTER');
    ELSE
        RETURN jsonb_build_object('valid', false, 'role', NULL);
    END IF;
END;
$$;

-- B. DUAL-TRACK POS BILLING (Idempotent, Negative-Stock Safe, Dual-Stock, Capped Partial GST)
CREATE OR REPLACE FUNCTION process_dual_track_sale(
    p_customer_id BIGINT,
    p_cash_paid NUMERIC DEFAULT 0,
    p_upi_paid NUMERIC DEFAULT 0,
    p_neft_paid NUMERIC DEFAULT 0,
    p_neft_utr TEXT DEFAULT NULL,
    p_points_redeemed NUMERIC DEFAULT 0,
    p_invoice_discount NUMERIC DEFAULT 0,
    p_bill_type VARCHAR DEFAULT 'SALE',
    p_items JSONB DEFAULT '[]'::JSONB,
    p_client_txn_uuid UUID DEFAULT NULL
)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE
    v_existing RECORD;
    v_memo_no VARCHAR;
    v_master_id BIGINT;
    v_gross NUMERIC := 0;
    v_net_payable NUMERIC;
    v_total_paid NUMERIC;
    v_pay_status VARCHAR;
    v_item RECORD;
    v_prod RECORD;
    v_cust RECORD;
    v_has_gst BOOLEAN := FALSE;
    v_gst_no VARCHAR;
    v_gst_id BIGINT;
    v_is_interstate BOOLEAN := FALSE;
    v_declared_inc NUMERIC;
    v_line_taxable NUMERIC;
    v_line_tax NUMERIC;
    v_sum_taxable NUMERIC := 0;
    v_sum_cgst NUMERIC := 0;
    v_sum_sgst NUMERIC := 0;
    v_sum_igst NUMERIC := 0;
    v_sum_gst_grand NUMERIC := 0;
    v_new_bal NUMERIC;
    v_new_stat_bal NUMERIC;
BEGIN
    -- Idempotency check for offline sync retries
    IF p_client_txn_uuid IS NOT NULL THEN
        SELECT * INTO v_existing FROM invoices WHERE client_txn_uuid = p_client_txn_uuid;
        IF FOUND THEN
            RETURN jsonb_build_object('success', true, 'duplicate_skipped', true, 'memo_no', v_existing.invoice_no);
        END IF;
    END IF;

    -- Validate products & compute gross total
    FOR v_item IN SELECT * FROM jsonb_to_recordset(p_items) AS x(
        product_id BIGINT, name TEXT, qty INT, actual_price NUMERIC, line_discount NUMERIC
    ) LOOP
        SELECT * INTO v_prod FROM products WHERE id = v_item.product_id FOR UPDATE;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'Product ID % not found.', v_item.product_id;
        END IF;

        v_gross := v_gross + ((v_item.qty * v_item.actual_price) - COALESCE(v_item.line_discount, 0));

        IF v_item.qty > 0 AND v_prod.tax_category IN ('GST_FULL', 'GST_PARTIAL') THEN
            v_has_gst := TRUE;
        END IF;
    END LOOP;

    v_net_payable := v_gross - COALESCE(p_invoice_discount, 0) - COALESCE(p_points_redeemed, 0);
    v_total_paid := COALESCE(p_cash_paid, 0) + COALESCE(p_upi_paid, 0) + COALESCE(p_neft_paid, 0);

    IF v_total_paid >= v_net_payable THEN
        v_pay_status := 'PAID';
    ELSIF v_total_paid > 0 THEN
        v_pay_status := 'PARTIAL';
    ELSE
        v_pay_status := 'UNPAID';
    END IF;

    v_memo_no := 'MEMO-' || TO_CHAR(NOW(), 'YYYYMMDD') || '-' || LPAD(NEXTVAL('seq_memo_invoice_no')::TEXT, 4, '0');

    INSERT INTO invoices (
        client_txn_uuid, invoice_no, customer_id, bill_type, gross_amount, discount,
        loyalty_redeemed_amount, net_payable, paid_amount, payment_status, is_gst_billed
    ) VALUES (
        p_client_txn_uuid, v_memo_no, p_customer_id, p_bill_type, v_gross, COALESCE(p_invoice_discount, 0),
        COALESCE(p_points_redeemed, 0), v_net_payable, v_total_paid, v_pay_status, v_has_gst
    ) RETURNING id INTO v_master_id;

    -- Record tender splits
    IF COALESCE(p_cash_paid, 0) > 0 THEN
        INSERT INTO invoice_payments (invoice_id, payment_mode, amount) VALUES (v_master_id, 'CASH', p_cash_paid);
    END IF;
    IF COALESCE(p_upi_paid, 0) > 0 THEN
        INSERT INTO invoice_payments (invoice_id, payment_mode, amount) VALUES (v_master_id, 'UPI', p_upi_paid);
    END IF;
    IF COALESCE(p_neft_paid, 0) > 0 THEN
        INSERT INTO invoice_payments (invoice_id, payment_mode, amount, utr_ref) VALUES (v_master_id, 'NEFT', p_neft_paid, p_neft_utr);
    END IF;

    -- Prepare Statutory GST Header if eligible lines exist
    SELECT * INTO v_cust FROM customers WHERE id = p_customer_id FOR UPDATE;
    IF v_has_gst THEN
        v_is_interstate := (COALESCE(v_cust.state_code, '29') <> '29');
        v_gst_no := 'GST/26-27/' || LPAD(NEXTVAL('seq_gst_invoice_no')::TEXT, 4, '0');

        INSERT INTO gst_invoices (
            gst_invoice_no, master_invoice_id, customer_id, customer_name, customer_gstin,
            place_of_supply, neft_utr_ref
        ) VALUES (
            v_gst_no, v_master_id, p_customer_id, v_cust.shop_name, v_cust.gstin,
            COALESCE(v_cust.state_code, '29'), p_neft_utr
        ) RETURNING id INTO v_gst_id;
    END IF;

    -- Process lines & Dual Stock
    FOR v_item IN SELECT * FROM jsonb_to_recordset(p_items) AS x(
        product_id BIGINT, name TEXT, qty INT, actual_price NUMERIC, line_discount NUMERIC
    ) LOOP
        SELECT * INTO v_prod FROM products WHERE id = v_item.product_id;

        INSERT INTO invoice_items (
            invoice_id, product_id, product_name, unit_price, line_discount, qty, subtotal
        ) VALUES (
            v_master_id, v_item.product_id, v_item.name, v_item.actual_price, COALESCE(v_item.line_discount, 0),
            v_item.qty, (v_item.qty * v_item.actual_price) - COALESCE(v_item.line_discount, 0)
        );

        IF v_prod.item_type = 'PART' THEN
            UPDATE products
            SET actual_stock_qty = actual_stock_qty - v_item.qty,
                statutory_stock_qty = CASE
                    WHEN v_prod.tax_category IN ('GST_FULL', 'GST_PARTIAL') AND v_item.qty > 0
                    THEN statutory_stock_qty - v_item.qty
                    ELSE statutory_stock_qty
                END
            WHERE id = v_item.product_id;
        END IF;

        IF v_has_gst AND v_item.qty > 0 AND v_prod.tax_category IN ('GST_FULL', 'GST_PARTIAL') THEN
            IF v_prod.tax_category = 'GST_FULL' THEN
                v_declared_inc := (v_item.actual_price * v_item.qty) - COALESCE(v_item.line_discount, 0);
            ELSE
                v_declared_inc := LEAST(
                    COALESCE(NULLIF(v_prod.gst_official_price, 0), v_item.actual_price),
                    v_item.actual_price
                ) * v_item.qty;
            END IF;

            v_line_taxable := ROUND(v_declared_inc / (1 + (v_prod.gst_rate / 100.0)), 2);
            v_line_tax := v_declared_inc - v_line_taxable;

            IF v_is_interstate THEN
                INSERT INTO gst_invoice_items (
                    gst_invoice_id, product_id, item_description, hsn_code, gst_rate, qty,
                    official_unit_price, taxable_value, igst_amount, line_total
                ) VALUES (
                    v_gst_id, v_item.product_id, v_item.name, v_prod.hsn_code, v_prod.gst_rate, v_item.qty,
                    ROUND(v_declared_inc / v_item.qty, 2), v_line_taxable, v_line_tax, v_declared_inc
                );
                v_sum_igst := v_sum_igst + v_line_tax;
            ELSE
                INSERT INTO gst_invoice_items (
                    gst_invoice_id, product_id, item_description, hsn_code, gst_rate, qty,
                    official_unit_price, taxable_value, cgst_amount, sgst_amount, line_total
                ) VALUES (
                    v_gst_id, v_item.product_id, v_item.name, v_prod.hsn_code, v_prod.gst_rate, v_item.qty,
                    ROUND(v_declared_inc / v_item.qty, 2), v_line_taxable,
                    ROUND(v_line_tax / 2.0, 2), v_line_tax - ROUND(v_line_tax / 2.0, 2), v_declared_inc
                );
                v_sum_cgst := v_sum_cgst + ROUND(v_line_tax / 2.0, 2);
                v_sum_sgst := v_sum_sgst + (v_line_tax - ROUND(v_line_tax / 2.0, 2));
            END IF;

            v_sum_taxable := v_sum_taxable + v_line_taxable;
            v_sum_gst_grand := v_sum_gst_grand + v_declared_inc;
        END IF;
    END LOOP;

    IF v_has_gst THEN
        UPDATE gst_invoices
        SET taxable_total = v_sum_taxable, cgst_total = v_sum_cgst,
            sgst_total = v_sum_sgst, igst_total = v_sum_igst, gst_grand_total = v_sum_gst_grand
        WHERE id = v_gst_id;

        -- Post to Statutory Customer Ledger
        v_new_stat_bal := v_cust.statutory_balance + v_sum_gst_grand - COALESCE(p_neft_paid, 0);
        INSERT INTO customer_ledger (customer_id, is_statutory, txn_type, reference_no, debit_amount, credit_amount, running_balance, notes)
        VALUES (p_customer_id, TRUE, 'GST_INVOICE', v_gst_no, v_sum_gst_grand, COALESCE(p_neft_paid, 0), v_new_stat_bal, 'Statutory GST Bill');
        UPDATE customers SET statutory_balance = v_new_stat_bal WHERE id = p_customer_id;
    END IF;

    -- Post to True Consolidated Khata Ledger
    v_new_bal := v_cust.current_balance + v_net_payable - v_total_paid;
    INSERT INTO customer_ledger (customer_id, is_statutory, txn_type, reference_no, debit_amount, credit_amount, running_balance, notes)
    VALUES (p_customer_id, FALSE, 'INVOICE', v_memo_no, GREATEST(0, v_net_payable), GREATEST(0, -v_net_payable) + v_total_paid, v_new_bal, 'Counter Memo');

    UPDATE customers
    SET current_balance = v_new_bal,
        loyalty_points = GREATEST(0, loyalty_points - COALESCE(p_points_redeemed, 0)::INT + FLOOR(v_total_paid / 100)::INT)
    WHERE id = p_customer_id;

    RETURN jsonb_build_object(
        'success', true,
        'memo_no', v_memo_no,
        'gst_saved', v_has_gst,
        'gst_invoice_no', v_gst_no
    );
END;
$$;

-- C. QUICK ADD LOCAL ITEM
CREATE OR REPLACE FUNCTION quick_add_local_product(
    p_model_name TEXT,
    p_sku_barcode TEXT,
    p_company VARCHAR DEFAULT 'Local / Market',
    p_variant_grade VARCHAR DEFAULT 'STANDARD',
    p_selling_price NUMERIC DEFAULT 0.00,
    p_cost_price NUMERIC DEFAULT 0.00,
    p_opening_qty INT DEFAULT 0,
    p_tax_category VARCHAR DEFAULT 'NON_GST',
    p_gst_official_price NUMERIC DEFAULT 0.00
)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE
    v_id BIGINT;
    v_code VARCHAR;
BEGIN
    v_code := COALESCE(NULLIF(TRIM(p_sku_barcode), ''), 'LOC-' || TO_CHAR(NOW(), 'YYMMDDHH24MISS'));
    INSERT INTO products (
        item_type, sku_barcode, company, model_name, variant_grade,
        cost_price, price_trade_a, price_trade_b, price_trade_c, price_retail,
        actual_stock_qty, statutory_stock_qty, tax_category, gst_official_price
    ) VALUES (
        'PART', v_code, p_company, TRIM(p_model_name), p_variant_grade,
        p_cost_price, p_selling_price, p_selling_price, p_selling_price, p_selling_price,
        p_opening_qty,
        CASE WHEN p_tax_category IN ('GST_FULL', 'GST_PARTIAL') THEN p_opening_qty ELSE 0 END,
        p_tax_category, p_gst_official_price
    ) RETURNING id INTO v_id;

    RETURN jsonb_build_object('success', true, 'product_id', v_id, 'sku_barcode', v_code);
END;
$$;

-- D. INTERNAL STOCK TRANSFER (Sellable <-> Defective Bin)
CREATE OR REPLACE FUNCTION process_internal_stock_transfer(
    p_product_id BIGINT,
    p_qty INT,
    p_from_bin VARCHAR,
    p_to_bin VARCHAR,
    p_reason TEXT,
    p_user VARCHAR DEFAULT 'STAFF'
)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE
    v_prod RECORD;
BEGIN
    IF p_from_bin = p_to_bin THEN
        RAISE EXCEPTION 'Source and destination bins must differ.';
    END IF;
    SELECT * INTO v_prod FROM products WHERE id = p_product_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Product not found.';
    END IF;

    IF p_from_bin = 'SELLABLE' THEN
        IF v_prod.actual_stock_qty < p_qty THEN
            RAISE EXCEPTION 'Insufficient sellable stock.';
        END IF;
        UPDATE products SET actual_stock_qty = actual_stock_qty - p_qty, defective_stock_qty = defective_stock_qty + p_qty WHERE id = p_product_id;
    ELSE
        IF v_prod.defective_stock_qty < p_qty THEN
            RAISE EXCEPTION 'Insufficient defective stock.';
        END IF;
        UPDATE products SET defective_stock_qty = defective_stock_qty - p_qty, actual_stock_qty = actual_stock_qty + p_qty WHERE id = p_product_id;
    END IF;

    INSERT INTO stock_transfers (product_id, from_bin, to_bin, qty, fault_reason, transferred_by)
    VALUES (p_product_id, p_from_bin, p_to_bin, p_qty, p_reason, p_user);

    RETURN jsonb_build_object('success', true);
END;
$$;

-- E. MULTI-SUPPLIER NEGATIVE-STOCK RECONCILIATION
CREATE OR REPLACE FUNCTION process_reconcile_purchases(p_entries JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE
    v_batch RECORD;
    v_item RECORD;
    v_prod RECORD;
    v_pur_no VARCHAR;
    v_pur_id BIGINT;
    v_total NUMERIC;
    v_new_pay NUMERIC;
BEGIN
    FOR v_batch IN SELECT * FROM jsonb_to_recordset(p_entries) AS b(
        supplier_id BIGINT, supplier_bill_no TEXT, is_official_gst BOOLEAN, items JSONB
    ) LOOP
        v_total := 0;
        v_pur_no := 'PUR-' || TO_CHAR(NOW(), 'YYYYMMDD') || '-' || LPAD(NEXTVAL('seq_purchase_no')::TEXT, 4, '0');

        FOR v_item IN SELECT * FROM jsonb_to_recordset(v_batch.items) AS x(product_id BIGINT, qty INT, purchase_rate NUMERIC) LOOP
            v_total := v_total + (v_item.qty * v_item.purchase_rate);
        END LOOP;

        INSERT INTO purchase_invoices (purchase_no, supplier_id, supplier_bill_no, is_official_gst, gross_amount, net_amount)
        VALUES (v_pur_no, v_batch.supplier_id, v_batch.supplier_bill_no, COALESCE(v_batch.is_official_gst, FALSE), v_total, v_total)
        RETURNING id INTO v_pur_id;

        FOR v_item IN SELECT * FROM jsonb_to_recordset(v_batch.items) AS x(product_id BIGINT, qty INT, purchase_rate NUMERIC) LOOP
            SELECT * INTO v_prod FROM products WHERE id = v_item.product_id FOR UPDATE;
            INSERT INTO purchase_items (purchase_id, product_id, qty, purchase_rate, subtotal)
            VALUES (v_pur_id, v_item.product_id, v_item.qty, v_item.purchase_rate, (v_item.qty * v_item.purchase_rate));

            UPDATE products
            SET actual_stock_qty = actual_stock_qty + v_item.qty,
                statutory_stock_qty = CASE
                    WHEN COALESCE(v_batch.is_official_gst, FALSE) OR v_prod.tax_category IN ('GST_FULL', 'GST_PARTIAL')
                    THEN statutory_stock_qty + v_item.qty
                    ELSE statutory_stock_qty
                END,
                cost_price = v_item.purchase_rate,
                last_3_costs = (ARRAY[v_item.purchase_rate] || last_3_costs)[1:3]
            WHERE id = v_item.product_id;
        END LOOP;

        UPDATE suppliers
        SET current_payable = current_payable + v_total,
            statutory_payable = CASE WHEN COALESCE(v_batch.is_official_gst, FALSE) THEN statutory_payable + v_total ELSE statutory_payable END
        WHERE id = v_batch.supplier_id
        RETURNING current_payable INTO v_new_pay;

        INSERT INTO vendor_ledger (supplier_id, is_statutory, txn_type, reference_no, credit_amount, running_payable, notes)
        VALUES (v_batch.supplier_id, COALESCE(v_batch.is_official_gst, FALSE), 'PURCHASE', v_pur_no, v_total, v_new_pay, 'Reconciliation Purchase');
    END LOOP;

    RETURN jsonb_build_object('success', true);
END;
$$;

-- F. DUAL-MODE CUSTOMER RECEIPT (ON_ACCOUNT or INVOICE_WISE)
CREATE OR REPLACE FUNCTION process_customer_receipt(
    p_customer_id BIGINT,
    p_mode VARCHAR, -- 'ON_ACCOUNT' or 'INVOICE_WISE'
    p_cash_amount NUMERIC DEFAULT 0,
    p_upi_amount NUMERIC DEFAULT 0,
    p_neft_amount NUMERIC DEFAULT 0,
    p_neft_utr TEXT DEFAULT NULL,
    p_waiver_amount NUMERIC DEFAULT 0,
    p_allocations JSONB DEFAULT '[]'::JSONB -- [{invoice_id, amount}]
)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE
    v_total_credit NUMERIC := COALESCE(p_cash_amount,0) + COALESCE(p_upi_amount,0) + COALESCE(p_neft_amount,0) + COALESCE(p_waiver_amount,0);
    v_new_bal NUMERIC;
    v_alloc RECORD;
    v_inv RECORD;
    v_ref VARCHAR := 'RCP-' || TO_CHAR(NOW(), 'YYYYMMDD-HH24MISS');
BEGIN
    SELECT current_balance INTO v_new_bal FROM customers WHERE id = p_customer_id FOR UPDATE;
    v_new_bal := v_new_bal - v_total_credit;

    INSERT INTO customer_ledger (customer_id, is_statutory, txn_type, reference_no, credit_amount, running_balance, payment_mode, notes)
    VALUES (p_customer_id, (COALESCE(p_neft_amount,0) > 0), 'RECEIPT', v_ref, v_total_credit, v_new_bal, p_mode, COALESCE(p_neft_utr, 'Customer Receipt'));

    UPDATE customers
    SET current_balance = v_new_bal,
        statutory_balance = CASE WHEN COALESCE(p_neft_amount,0) > 0 THEN statutory_balance - p_neft_amount ELSE statutory_balance END
    WHERE id = p_customer_id;

    IF p_mode = 'INVOICE_WISE' THEN
        FOR v_alloc IN SELECT * FROM jsonb_to_recordset(p_allocations) AS x(invoice_id BIGINT, amount NUMERIC) LOOP
            SELECT * INTO v_inv FROM invoices WHERE id = v_alloc.invoice_id FOR UPDATE;
            UPDATE invoices
            SET paid_amount = paid_amount + v_alloc.amount,
                payment_status = CASE WHEN (paid_amount + v_alloc.amount) >= net_payable THEN 'PAID' ELSE 'PARTIAL' END
            WHERE id = v_alloc.invoice_id;
        END LOOP;
    END IF;

    RETURN jsonb_build_object('success', true, 'receipt_no', v_ref, 'new_balance', v_new_bal);
END;
$$;

-- G. BALANCED DOUBLE-ENTRY JOURNAL VOUCHER
CREATE OR REPLACE FUNCTION process_journal_voucher(
    p_voucher_date DATE,
    p_narration TEXT,
    p_is_statutory BOOLEAN DEFAULT TRUE,
    p_lines JSONB DEFAULT '[]'::JSONB
)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE
    v_jv_no VARCHAR := 'JV-' || TO_CHAR(NOW(), 'YYYYMMDD') || '-' || LPAD(NEXTVAL('seq_jv_no')::TEXT, 4, '0');
    v_jv_id BIGINT;
    v_sum_dr NUMERIC := 0;
    v_sum_cr NUMERIC := 0;
    v_line RECORD;
BEGIN
    FOR v_line IN SELECT * FROM jsonb_to_recordset(p_lines) AS x(account TEXT, group_name TEXT, dr NUMERIC, cr NUMERIC) LOOP
        v_sum_dr := v_sum_dr + COALESCE(v_line.dr, 0);
        v_sum_cr := v_sum_cr + COALESCE(v_line.cr, 0);
    END LOOP;

    IF v_sum_dr <= 0 OR ROUND(v_sum_dr, 2) <> ROUND(v_sum_cr, 2) THEN
        RAISE EXCEPTION 'Unbalanced Journal Voucher (Dr: %, Cr: %)', v_sum_dr, v_sum_cr;
    END IF;

    INSERT INTO journal_vouchers (voucher_no, voucher_date, is_statutory, narration, total_amount)
    VALUES (v_jv_no, p_voucher_date, p_is_statutory, p_narration, v_sum_dr)
    RETURNING id INTO v_jv_id;

    FOR v_line IN SELECT * FROM jsonb_to_recordset(p_lines) AS x(account TEXT, group_name TEXT, dr NUMERIC, cr NUMERIC) LOOP
        INSERT INTO journal_lines (voucher_id, account_head, account_group, debit_amount, credit_amount)
        VALUES (v_jv_id, v_line.account, COALESCE(v_line.group_name, 'EXPENSE'), COALESCE(v_line.dr, 0), COALESCE(v_line.cr, 0));
    END LOOP;

    RETURN jsonb_build_object('success', true, 'voucher_no', v_jv_no);
END;
$$;

-- H. TRIAL SANDBOX RESET (Preserves Catalog, Customers, Suppliers & Settings)
CREATE OR REPLACE FUNCTION reset_trial_sandbox()
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER AS $$
BEGIN
    TRUNCATE TABLE invoice_payments, invoice_items, gst_invoice_items, gst_invoices, invoices,
                   purchase_items, purchase_invoices, stock_transfers, customer_ledger,
                   vendor_ledger, bank_suspense, journal_lines, journal_vouchers, service_jobs, pawn_tickets
    RESTART IDENTITY CASCADE;

    UPDATE customers SET current_balance = 0, statutory_balance = 0, loyalty_points = 0;
    UPDATE suppliers SET current_payable = 0, statutory_payable = 0;
    UPDATE products SET actual_stock_qty = 0, statutory_stock_qty = 0, defective_stock_qty = 0;

    RETURN jsonb_build_object('success', true);
END;
$$;

-- ============================================================================
-- 12. STAFF-SAFE VIEWS & ROW-LEVEL SECURITY (RLS)
-- ============================================================================

-- Counter-Safe Product View (Hides tax_category, gst_official_price, cost_price, statutory_stock_qty)
CREATE OR REPLACE VIEW view_pos_catalog AS
SELECT
    id, item_type, sku_barcode, company, model_name, model_aliases, variant_grade,
    price_trade_a, price_trade_b, price_trade_c, price_retail,
    actual_stock_qty AS stock_qty,
    defective_stock_qty
FROM products;

-- Counter-Safe Customer View (Hides current_balance, statutory_balance, credit_limit)
CREATE OR REPLACE VIEW view_pos_customers AS
SELECT id, phone, shop_name, customer_type, gstin, state_code, loyalty_points, status
FROM customers
WHERE status = 'ACTIVE';

GRANT SELECT ON view_pos_catalog, view_pos_customers TO anon, authenticated;

-- Enable RLS across sensitive financial & stock tables
ALTER TABLE products ENABLE ROW LEVEL SECURITY;
ALTER TABLE customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE customer_ledger ENABLE ROW LEVEL SECURITY;
ALTER TABLE vendor_ledger ENABLE ROW LEVEL SECURITY;
ALTER TABLE suppliers ENABLE ROW LEVEL SECURITY;
ALTER TABLE gst_invoices ENABLE ROW LEVEL SECURITY;
ALTER TABLE gst_invoice_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE pawn_tickets ENABLE ROW LEVEL SECURITY;
ALTER TABLE journal_vouchers ENABLE ROW LEVEL SECURITY;
ALTER TABLE journal_lines ENABLE ROW LEVEL SECURITY;

-- Counter/Anon can read GST Register for on-demand Tax Invoice printing, and read app_settings
CREATE POLICY "Read gst_invoices" ON gst_invoices FOR SELECT TO anon, authenticated USING (true);
CREATE POLICY "Read gst_invoice_items" ON gst_invoice_items FOR SELECT TO anon, authenticated USING (true);

-- Authenticated/Admin access policies (sensitive ledgers & pawn blocked from direct anon SELECT)
CREATE POLICY "Auth full products" ON products FOR ALL TO authenticated USING (true);
CREATE POLICY "Auth full customers" ON customers FOR ALL TO authenticated USING (true);
CREATE POLICY "Auth full customer_ledger" ON customer_ledger FOR ALL TO authenticated USING (true);
CREATE POLICY "Auth full vendor_ledger" ON vendor_ledger FOR ALL TO authenticated USING (true);
CREATE POLICY "Auth full suppliers" ON suppliers FOR ALL TO authenticated USING (true);
CREATE POLICY "Auth full pawn_tickets" ON pawn_tickets FOR ALL TO authenticated USING (true);
CREATE POLICY "Auth full journal_vouchers" ON journal_vouchers FOR ALL TO authenticated USING (true);
CREATE POLICY "Auth full journal_lines" ON journal_lines FOR ALL TO authenticated USING (true);