-- ============================================================================
-- MILESTONE 6 (BATCH A): ADDITIVE SCHEMA, SECURITY, AUDIT, ESTIMATES & RPCS
-- Non-destructive migration for VTEL POS v2.0
-- ============================================================================

-- 1. APP SETTINGS EXTENSIONS (Security, Lock Date, Prev Bal Toggle, UPI Rules)
ALTER TABLE app_settings
  ADD COLUMN IF NOT EXISTS session_version INT NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS pin_hashes JSONB DEFAULT '{}'::JSONB,
  ADD COLUMN IF NOT EXISTS totp_secrets JSONB DEFAULT '{}'::JSONB,
  ADD COLUMN IF NOT EXISTS show_prev_bal_counter BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS gst_filing_lock_date DATE DEFAULT NULL,
  ADD COLUMN IF NOT EXISTS shop_open_hour INT NOT NULL DEFAULT 9,
  ADD COLUMN IF NOT EXISTS shop_close_hour INT NOT NULL DEFAULT 21,
  ADD COLUMN IF NOT EXISTS upi_commission_rules JSONB DEFAULT '[]'::JSONB;

-- 2. OPTIONAL UTR REFERENCE ON BANK SUSPENSE
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'bank_suspense' AND column_name = 'utr_ref'
  ) THEN
    ALTER TABLE bank_suspense ALTER COLUMN utr_ref DROP NOT NULL;
  END IF;
END $$;

-- 3. TRUSTED DEVICES & SECURITY AUDIT LOG (Day Book Security Strip)
CREATE TABLE IF NOT EXISTS trusted_devices (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    device_fingerprint VARCHAR(120) UNIQUE NOT NULL,
    device_label VARCHAR(100) NOT NULL,
    role VARCHAR(30) DEFAULT 'COUNTER',
    is_trusted BOOLEAN NOT NULL DEFAULT TRUE,
    last_seen_at TIMESTAMPTZ DEFAULT NOW(),
    created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS security_audit_log (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    event_type VARCHAR(40) NOT NULL, -- LOGIN_OK, LOGIN_FAIL, LOGOUT, LOCKOUT, FORCE_LOGOUT, EDIT_INVOICE
    role VARCHAR(30),
    device_fingerprint VARCHAR(120),
    device_label VARCHAR(100),
    is_unknown_device BOOLEAN NOT NULL DEFAULT FALSE,
    is_off_hours BOOLEAN NOT NULL DEFAULT FALSE,
    details TEXT DEFAULT '',
    created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE OR REPLACE FUNCTION log_security_event(
    p_event_type VARCHAR,
    p_role VARCHAR,
    p_device_fingerprint VARCHAR DEFAULT '',
    p_details TEXT DEFAULT ''
)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE
    v_dev RECORD;
    v_settings RECORD;
    v_hour INT := EXTRACT(HOUR FROM NOW() AT TIME ZONE 'Asia/Kolkata');
    v_is_off_hours BOOLEAN := FALSE;
    v_is_unknown BOOLEAN := FALSE;
    v_label VARCHAR := 'UNKNOWN DEVICE';
BEGIN
    SELECT shop_open_hour, shop_close_hour INTO v_settings FROM app_settings LIMIT 1;
    IF FOUND THEN
        v_is_off_hours := (v_hour < COALESCE(v_settings.shop_open_hour, 9) OR v_hour >= COALESCE(v_settings.shop_close_hour, 21));
    END IF;

    SELECT * INTO v_dev FROM trusted_devices WHERE device_fingerprint = p_device_fingerprint;
    IF FOUND AND v_dev.is_trusted THEN
        v_label := v_dev.device_label;
        v_is_unknown := FALSE;
        UPDATE trusted_devices SET last_seen_at = NOW() WHERE id = v_dev.id;
    ELSE
        v_is_unknown := TRUE;
    END IF;

    INSERT INTO security_audit_log (
        event_type, role, device_fingerprint, device_label, is_unknown_device, is_off_hours, details
    ) VALUES (
        p_event_type, p_role, p_device_fingerprint, v_label, v_is_unknown, v_is_off_hours, COALESCE(p_details, '')
    );

    RETURN jsonb_build_object(
        'success', true,
        'device_label', v_label,
        'is_unknown_device', v_is_unknown,
        'is_off_hours', v_is_off_hours
    );
END;
$$;

CREATE OR REPLACE FUNCTION force_logout_all_devices(p_actor_role VARCHAR DEFAULT 'ADMIN')
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE
    v_new_ver INT;
BEGIN
    UPDATE app_settings
    SET session_version = COALESCE(session_version, 1) + 1
    RETURNING session_version INTO v_new_ver;

    INSERT INTO security_audit_log (event_type, role, device_label, details)
    VALUES ('FORCE_LOGOUT', p_actor_role, 'ADMIN_KILL_SWITCH', 'Forced logout on all active devices (v' || v_new_ver || ')');

    RETURN jsonb_build_object('success', true, 'session_version', v_new_ver);
END;
$$;

-- 4. NON-POSTING ESTIMATES / QUOTATIONS
CREATE SEQUENCE IF NOT EXISTS seq_estimate_no START 1;

CREATE TABLE IF NOT EXISTS estimates (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    estimate_no VARCHAR(30) UNIQUE NOT NULL,
    customer_id BIGINT REFERENCES customers(id),
    customer_name VARCHAR(150),
    customer_phone VARCHAR(30),
    gross_amount NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
    discount NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
    net_amount NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
    status VARCHAR(20) NOT NULL DEFAULT 'OPEN', -- OPEN, CONVERTED, CANCELLED
    converted_invoice_id BIGINT REFERENCES invoices(id),
    notes TEXT DEFAULT '',
    created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS estimate_items (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    estimate_id BIGINT REFERENCES estimates(id) ON DELETE CASCADE,
    product_id BIGINT REFERENCES products(id),
    product_name TEXT NOT NULL,
    qty INT NOT NULL,
    unit_price NUMERIC(10, 2) NOT NULL,
    line_discount NUMERIC(10, 2) NOT NULL DEFAULT 0.00,
    subtotal NUMERIC(12, 2) NOT NULL
);

-- 5. MULTIPLE UPI PAYMENTS PER INVOICE & COMMISSIONS
CREATE TABLE IF NOT EXISTS invoice_payments (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    invoice_id BIGINT REFERENCES invoices(id) ON DELETE CASCADE,
    payment_mode VARCHAR(20) NOT NULL, -- CASH, UPI, NEFT, POINTS
    account_label VARCHAR(80) DEFAULT 'Default',
    amount NUMERIC(12, 2) NOT NULL,
    commission_amount NUMERIC(10, 2) NOT NULL DEFAULT 0.00,
    utr_ref VARCHAR(80),
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- 6. CONTROLLED EDITING OF SAVED SALES & PURCHASE INVOICES
ALTER TABLE invoices
  ADD COLUMN IF NOT EXISTS revision_no INT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_edited_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_edit_reason TEXT;

ALTER TABLE purchase_invoices
  ADD COLUMN IF NOT EXISTS revision_no INT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_edited_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_edit_reason TEXT,
  ADD COLUMN IF NOT EXISTS additional_charges JSONB DEFAULT '{}'::JSONB;

CREATE TABLE IF NOT EXISTS invoice_audit_log (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    entity_type VARCHAR(20) NOT NULL, -- SALES, PURCHASE
    entity_id BIGINT NOT NULL,
    reference_no VARCHAR(40) NOT NULL,
    revision_no INT NOT NULL,
    edit_reason TEXT NOT NULL,
    before_snapshot JSONB NOT NULL,
    after_snapshot JSONB NOT NULL,
    edited_by_role VARCHAR(30) DEFAULT 'ADMIN',
    created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE OR REPLACE FUNCTION edit_saved_invoice(
    p_invoice_id BIGINT,
    p_new_items JSONB,
    p_new_discount NUMERIC DEFAULT 0.00,
    p_new_paid_amount NUMERIC DEFAULT 0.00,
    p_edit_reason TEXT DEFAULT '',
    p_edited_by_role VARCHAR DEFAULT 'ADMIN'
)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE
    v_inv RECORD;
    v_lock_date DATE;
    v_old_items JSONB;
    v_item RECORD;
    v_new_gross NUMERIC := 0;
    v_new_net NUMERIC := 0;
    v_bal_diff NUMERIC := 0;
    v_new_bal NUMERIC := 0;
    v_new_rev INT;
BEGIN
    IF TRIM(COALESCE(p_edit_reason, '')) = '' THEN
        RAISE EXCEPTION 'Mandatory edit reason is required to modify a saved invoice.';
    END IF;

    SELECT * INTO v_inv FROM invoices WHERE id = p_invoice_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Invoice ID % not found.', p_invoice_id;
    END IF;

    SELECT gst_filing_lock_date INTO v_lock_date FROM app_settings LIMIT 1;
    IF v_lock_date IS NOT NULL AND v_inv.created_at::DATE <= v_lock_date THEN
        RAISE EXCEPTION 'Invoice % falls on or before GST Filing Lock Date (%) and cannot be edited.', v_inv.invoice_no, v_lock_date;
    END IF;

    SELECT COALESCE(jsonb_agg(row_to_json(ii)), '[]'::JSONB) INTO v_old_items
    FROM invoice_items ii WHERE ii.invoice_id = p_invoice_id;

    -- 1. Rollback prior stock impact
    FOR v_item IN SELECT product_id, qty FROM invoice_items WHERE invoice_id = p_invoice_id
    LOOP
        UPDATE products SET actual_stock_qty = actual_stock_qty + v_item.qty WHERE id = v_item.product_id;
    END LOOP;

    -- 2. Replace invoice lines & apply new stock impact
    DELETE FROM invoice_items WHERE invoice_id = p_invoice_id;

    FOR v_item IN SELECT * FROM jsonb_to_recordset(p_new_items) AS x(
        product_id BIGINT, name TEXT, qty INT, actual_price NUMERIC
    )
    LOOP
        v_new_gross := v_new_gross + (v_item.qty * v_item.actual_price);
        INSERT INTO invoice_items (invoice_id, product_id, product_name, unit_price, qty, subtotal, stock_destination)
        VALUES (p_invoice_id, v_item.product_id, v_item.name, v_item.actual_price, v_item.qty, (v_item.qty * v_item.actual_price), 'SELLABLE');

        UPDATE products SET actual_stock_qty = actual_stock_qty - v_item.qty WHERE id = v_item.product_id;
    END LOOP;

    v_new_net := v_new_gross - COALESCE(p_new_discount, 0) - COALESCE(v_inv.loyalty_redeemed_amount, 0);
    v_bal_diff := (v_new_net - COALESCE(p_new_paid_amount, 0)) - (v_inv.net_payable - v_inv.paid_amount);
    v_new_rev := COALESCE(v_inv.revision_no, 0) + 1;

    -- 3. Update Invoice Header preserving original invoice_no
    UPDATE invoices
    SET gross_amount = v_new_gross,
        discount = COALESCE(p_new_discount, 0),
        net_payable = v_new_net,
        paid_amount = COALESCE(p_new_paid_amount, 0),
        revision_no = v_new_rev,
        last_edited_at = NOW(),
        last_edit_reason = TRIM(p_edit_reason)
    WHERE id = p_invoice_id;

    -- 4. Adjust Customer Khata Delta if balance changed
    IF v_bal_diff <> 0 THEN
        UPDATE customers
        SET current_balance = current_balance + v_bal_diff
        WHERE id = v_inv.customer_id
        RETURNING current_balance INTO v_new_bal;

        INSERT INTO customer_ledger (
            customer_id, txn_type, reference_no, debit_amount, credit_amount, running_balance, notes
        ) VALUES (
            v_inv.customer_id, 'INVOICE_EDIT', v_inv.invoice_no,
            GREATEST(0, v_bal_diff), GREATEST(0, -v_bal_diff), v_new_bal,
            'Rev ' || v_new_rev || ': ' || TRIM(p_edit_reason)
        );
    END IF;

    -- 5. Immutable Before/After Audit Snapshot
    INSERT INTO invoice_audit_log (
        entity_type, entity_id, reference_no, revision_no, edit_reason,
        before_snapshot, after_snapshot, edited_by_role
    ) VALUES (
        'SALES', p_invoice_id, v_inv.invoice_no, v_new_rev, TRIM(p_edit_reason),
        jsonb_build_object('header', row_to_json(v_inv), 'items', v_old_items),
        jsonb_build_object('gross', v_new_gross, 'discount', p_new_discount, 'net', v_new_net, 'paid', p_new_paid_amount, 'items', p_new_items),
        p_edited_by_role
    );

    RETURN jsonb_build_object('success', true, 'invoice_no', v_inv.invoice_no, 'revision_no', v_new_rev, 'new_net', v_new_net);
END;
$$;

-- 7. P&L STOCK AUDIT ADJUSTMENT (Physical vs System)
CREATE TABLE IF NOT EXISTS stock_audit_logs (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    product_id BIGINT REFERENCES products(id) NOT NULL,
    system_qty INT NOT NULL,
    physical_qty INT NOT NULL,
    variance_qty INT NOT NULL,
    unit_cost NUMERIC(10, 2) NOT NULL DEFAULT 0.00,
    variance_value NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
    pnl_account VARCHAR(80) NOT NULL, -- 'Stock Shortage Loss' or 'Stock Surplus Gain'
    notes TEXT DEFAULT '',
    created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE OR REPLACE FUNCTION process_stock_audit(
    p_entries JSONB, -- [{"product_id": 1, "physical_qty": 5}]
    p_notes TEXT DEFAULT 'Physical Stock Audit'
)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE
    v_row RECORD;
    v_prod RECORD;
    v_var_qty INT;
    v_var_val NUMERIC;
    v_total_loss NUMERIC := 0;
    v_total_gain NUMERIC := 0;
    v_count INT := 0;
BEGIN
    FOR v_row IN SELECT * FROM jsonb_to_recordset(p_entries) AS x(product_id BIGINT, physical_qty INT)
    LOOP
        SELECT * INTO v_prod FROM products WHERE id = v_row.product_id FOR UPDATE;
        IF NOT FOUND THEN CONTINUE; END IF;

        v_var_qty := v_row.physical_qty - COALESCE(v_prod.actual_stock_qty, 0);
        IF v_var_qty = 0 THEN CONTINUE; END IF;

        v_var_val := ABS(v_var_qty) * COALESCE(v_prod.cost_price, 0);

        UPDATE products SET actual_stock_qty = v_row.physical_qty WHERE id = v_row.product_id;

        INSERT INTO stock_audit_logs (
            product_id, system_qty, physical_qty, variance_qty, unit_cost, variance_value, pnl_account, notes
        ) VALUES (
            v_row.product_id, COALESCE(v_prod.actual_stock_qty, 0), v_row.physical_qty, v_var_qty,
            COALESCE(v_prod.cost_price, 0), v_var_val,
            CASE WHEN v_var_qty < 0 THEN 'Stock Shortage Loss' ELSE 'Stock Surplus Gain' END,
            COALESCE(p_notes, 'Physical Stock Audit')
        );

        IF v_var_qty < 0 THEN
            v_total_loss := v_total_loss + v_var_val;
        ELSE
            v_total_gain := v_total_gain + v_var_val;
        END IF;
        v_count := v_count + 1;
    END LOOP;

    -- Post P&L Journal Vouchers for Shortage Loss / Surplus Gain
    IF v_total_loss > 0 THEN
        PERFORM process_journal_voucher(
            CURRENT_DATE,
            'Stock Audit Shortage: ' || COALESCE(p_notes, ''),
            FALSE,
            jsonb_build_array(
                jsonb_build_object('account', 'Stock Shortage Loss', 'group_name', 'EXPENSE', 'dr', v_total_loss, 'cr', 0),
                jsonb_build_object('account', 'Inventory / Closing Stock', 'group_name', 'ASSET', 'dr', 0, 'cr', v_total_loss)
            )
        );
    END IF;

    IF v_total_gain > 0 THEN
        PERFORM process_journal_voucher(
            CURRENT_DATE,
            'Stock Audit Surplus: ' || COALESCE(p_notes, ''),
            FALSE,
            jsonb_build_array(
                jsonb_build_object('account', 'Inventory / Closing Stock', 'group_name', 'ASSET', 'dr', v_total_gain, 'cr', 0),
                jsonb_build_object('account', 'Stock Surplus Gain', 'group_name', 'INCOME', 'dr', 0, 'cr', v_total_gain)
            )
        );
    END IF;

    RETURN jsonb_build_object(
        'success', true,
        'adjusted_items', v_count,
        'shortage_loss', v_total_loss,
        'surplus_gain', v_total_gain
    );
END;
$$;

-- 8. INTER-ACCOUNT TRANSFER (CONTRA VOUCHER) RPC
CREATE OR REPLACE FUNCTION process_contra_transfer(
    p_from_account TEXT,
    p_to_account TEXT,
    p_amount NUMERIC,
    p_voucher_date DATE DEFAULT CURRENT_DATE,
    p_narration TEXT DEFAULT 'Inter-account transfer',
    p_is_statutory BOOLEAN DEFAULT TRUE
)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER AS $$
BEGIN
    IF COALESCE(p_amount, 0) <= 0 THEN
        RAISE EXCEPTION 'Transfer amount must be greater than zero.';
    END IF;
    IF TRIM(p_from_account) = TRIM(p_to_account) THEN
        RAISE EXCEPTION 'Source and destination accounts must be different.';
    END IF;

    RETURN process_journal_voucher(
        p_voucher_date,
        'CONTRA: ' || TRIM(p_from_account) || ' -> ' || TRIM(p_to_account) || ' | ' || COALESCE(p_narration, ''),
        p_is_statutory,
        jsonb_build_array(
            jsonb_build_object('account', TRIM(p_to_account), 'group_name', 'ASSET', 'dr', p_amount, 'cr', 0),
            jsonb_build_object('account', TRIM(p_from_account), 'group_name', 'ASSET', 'dr', 0, 'cr', p_amount)
        )
    );
END;
$$;

ALTER TABLE products
  ADD COLUMN IF NOT EXISTS gst_full_price NUMERIC(10, 2) NOT NULL DEFAULT 0.00,
  ADD COLUMN IF NOT EXISTS category VARCHAR(40) NOT NULL DEFAULT 'COMBO',
  ADD COLUMN IF NOT EXISTS colour VARCHAR(30) DEFAULT '';
$$;