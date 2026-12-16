-- ============================================================================
-- VTEL POS: 08_SECURITY_AND_LEDGER_FIXES.SQL (SCHEMA-ALIGNED)
-- Server-side 2FA verification, brute-force PIN lockout, Service items &
-- Customer Balance <-> Ledger reconciliation
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- Ensure optional security/delegate columns exist on app_settings
ALTER TABLE public.app_settings
    ADD COLUMN IF NOT EXISTS pin_delegate VARCHAR(10) DEFAULT '3333',
    ADD COLUMN IF NOT EXISTS delegate_permissions JSONB DEFAULT '["pos","stock","godowns","purchase","accounts","gst-register","reports"]'::JSONB,
    ADD COLUMN IF NOT EXISTS totp_secrets JSONB DEFAULT '{}'::JSONB;

-- 1. Brute-force PIN lockout tracking table
CREATE TABLE IF NOT EXISTS public.login_attempts (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    client_key TEXT NOT NULL DEFAULT 'default',
    failed_count INT NOT NULL DEFAULT 0,
    locked_until TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (client_key)
);

-- 2. Base32 decoder + RFC-6238 HMAC-SHA1 TOTP verification inside PostgreSQL
CREATE OR REPLACE FUNCTION public.base32_decode_bytes(p_b32 TEXT)
RETURNS BYTEA
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
    alphabet CONSTANT TEXT := 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    clean TEXT := regexp_replace(upper(COALESCE(p_b32, '')), '[^A-Z2-7]', '', 'g');
    bits TEXT := '';
    i INT;
    idx INT;
    out_hex TEXT := '';
    byte_val INT;
BEGIN
    IF length(clean) = 0 THEN
        RETURN ''::BYTEA;
    END IF;
    FOR i IN 1..length(clean) LOOP
        idx := strpos(alphabet, substr(clean, i, 1)) - 1;
        IF idx >= 0 THEN
            bits := bits || lpad(idx::BIT(5)::TEXT, 5, '0');
        END IF;
    END LOOP;
    i := 1;
    WHILE i + 7 <= length(bits) LOOP
        byte_val := substr(bits, i, 8)::BIT(8)::INT;
        out_hex := out_hex || lpad(to_hex(byte_val), 2, '0');
        i := i + 8;
    END LOOP;
    RETURN decode(out_hex, 'hex');
END;
$$;

CREATE OR REPLACE FUNCTION public.verify_totp_server(p_secret TEXT, p_code TEXT, p_window INT DEFAULT 1)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SET search_path = public, extensions
AS $$
DECLARE
    key_bytes BYTEA;
    now_step BIGINT;
    step_val BIGINT;
    counter_hex TEXT;
    digest BYTEA;
    pos INT;
    bin_code INT;
    otp TEXT;
BEGIN
    IF p_code IS NULL OR p_code !~ '^\d{6}$' THEN
        RETURN FALSE;
    END IF;
    key_bytes := public.base32_decode_bytes(p_secret);
    IF octet_length(key_bytes) = 0 THEN
        RETURN FALSE;
    END IF;

    now_step := floor(extract(epoch FROM now()) / 30)::BIGINT;
    FOR step_val IN (now_step - p_window)..(now_step + p_window) LOOP
        counter_hex := lpad(to_hex(step_val), 16, '0');
        digest := hmac(decode(counter_hex, 'hex'), key_bytes, 'sha1');
        pos := (get_byte(digest, octet_length(digest) - 1) & 15);
        bin_code := ((get_byte(digest, pos) & 127) << 24)
                 | ((get_byte(digest, pos + 1) & 255) << 16)
                 | ((get_byte(digest, pos + 2) & 255) << 8)
                 | (get_byte(digest, pos + 3) & 255);
        otp := lpad((bin_code % 1000000)::TEXT, 6, '0');
        IF otp = trim(p_code) THEN
            RETURN TRUE;
        END IF;
    END LOOP;
    RETURN FALSE;
END;
$$;

-- 3. Blind Login RPC (Never returns role name until 2FA succeeds; locks after 5 fails)
CREATE OR REPLACE FUNCTION public.verify_login_with_2fa(
    p_pin TEXT,
    p_totp TEXT DEFAULT NULL,
    p_client_key TEXT DEFAULT 'web-terminal'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
    cfg RECORD;
    att RECORD;
    matched_role TEXT := NULL;
    perms JSONB := '[]'::JSONB;
    role_secret TEXT := NULL;
BEGIN
    SELECT * INTO att FROM public.login_attempts WHERE client_key = COALESCE(p_client_key, 'web-terminal');
    IF FOUND AND att.locked_until IS NOT NULL AND att.locked_until > now() THEN
        RETURN jsonb_build_object(
            'valid', false,
            'error', 'Too many failed attempts. Locked for 15 minutes.'
        );
    END IF;

    SELECT * INTO cfg FROM public.app_settings WHERE id = 1;

    IF p_pin = COALESCE(cfg.pin_admin, '1234') THEN
        matched_role := 'ADMIN';
        perms := '["*"]'::JSONB;
    ELSIF p_pin = COALESCE(cfg.pin_accountant, '2222') THEN
        matched_role := 'ACCOUNTANT';
        perms := '["gst-register", "accounts"]'::JSONB;
    ELSIF p_pin = COALESCE(cfg.pin_delegate, '3333') THEN
        matched_role := 'DELEGATE_ACCOUNTANT';
        perms := COALESCE(cfg.delegate_permissions, '["pos","stock","godowns","purchase","accounts","gst-register","reports"]'::JSONB);
    ELSIF p_pin = COALESCE(cfg.pin_counter, '1111') THEN
        matched_role := 'COUNTER';
        perms := '["pos", "stock", "godowns", "service", "gst-register"]'::JSONB;
    END IF;

    IF matched_role IS NULL THEN
        INSERT INTO public.login_attempts (client_key, failed_count, locked_until, updated_at)
        VALUES (COALESCE(p_client_key, 'web-terminal'), 1, NULL, now())
        ON CONFLICT (client_key) DO UPDATE SET
            failed_count = public.login_attempts.failed_count + 1,
            locked_until = CASE
                WHEN public.login_attempts.failed_count + 1 >= 5 THEN now() + interval '15 minutes'
                ELSE NULL
            END,
            updated_at = now();

        RETURN jsonb_build_object('valid', false, 'error', 'Invalid credentials.');
    END IF;

    role_secret := COALESCE(
        cfg.totp_secrets ->> matched_role,
        cfg.totp_secrets ->> lower(matched_role)
    );

    IF role_secret IS NOT NULL AND length(trim(role_secret)) > 0 THEN
        IF p_totp IS NULL OR length(trim(p_totp)) = 0 THEN
            RETURN jsonb_build_object(
                'valid', false,
                'requires2FA', true,
                'error', 'Enter your 6-digit Authenticator 2FA code.'
            );
        END IF;

        IF NOT public.verify_totp_server(role_secret, p_totp, 1) THEN
            RETURN jsonb_build_object(
                'valid', false,
                'requires2FA', true,
                'error', 'Invalid or expired 6-digit 2FA code.'
            );
        END IF;
    END IF;

    DELETE FROM public.login_attempts WHERE client_key = COALESCE(p_client_key, 'web-terminal');

    RETURN jsonb_build_object(
        'valid', true,
        'role', matched_role,
        'permissions', perms
    );
END;
$$;

GRANT EXECUTE ON FUNCTION public.verify_login_with_2fa(TEXT, TEXT, TEXT) TO anon, authenticated;

-- 4. Safe Public Settings RPC (Strips totp_secrets & raw PINs from browser reads)
CREATE OR REPLACE FUNCTION public.get_safe_app_settings()
RETURNS JSONB
LANGUAGE sql
SECURITY DEFINER
AS $$
    SELECT to_jsonb(s) - 'totp_secrets' - 'pin_admin' - 'pin_counter' - 'pin_accountant' - 'pin_delegate'
    FROM public.app_settings s
    WHERE id = 1;
$$;

GRANT EXECUTE ON FUNCTION public.get_safe_app_settings() TO anon, authenticated;

-- 5. Customer Balance <-> Customer Ledger Reconciliation (Uses exact txn_type / reference_no / debit_amount / credit_amount columns)
CREATE OR REPLACE FUNCTION public.reconcile_customer_balances()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_backfilled INT := 0;
    v_synced INT := 0;
BEGIN
    INSERT INTO public.customer_ledger (
        customer_id, is_statutory, txn_type, reference_no, debit_amount, credit_amount, running_balance, notes
    )
    SELECT
        c.id,
        FALSE,
        'OPENING_BAL',
        'OPEN-' || c.id,
        GREATEST(c.current_balance, 0),
        GREATEST(-c.current_balance, 0),
        c.current_balance,
        'Opening Balance / Store Credit Carryforward'
    FROM public.customers c
    WHERE COALESCE(c.current_balance, 0) <> 0
      AND NOT EXISTS (
          SELECT 1 FROM public.customer_ledger cl WHERE cl.customer_id = c.id AND COALESCE(cl.is_statutory, FALSE) = FALSE
      );
    GET DIAGNOSTICS v_backfilled = ROW_COUNT;

    UPDATE public.customers c
    SET current_balance = COALESCE(sub.net_bal, 0)
    FROM (
        SELECT customer_id, ROUND(SUM(COALESCE(debit_amount, 0) - COALESCE(credit_amount, 0))::NUMERIC, 2) AS net_bal
        FROM public.customer_ledger
        WHERE COALESCE(is_statutory, FALSE) = FALSE
        GROUP BY customer_id
    ) sub
    WHERE c.id = sub.customer_id
      AND COALESCE(c.current_balance, 0) <> COALESCE(sub.net_bal, 0);
    GET DIAGNOSTICS v_synced = ROW_COUNT;

    RETURN jsonb_build_object(
        'success', true,
        'opening_entries_created', v_backfilled,
        'balances_corrected', v_synced
    );
END;
$$;

GRANT EXECUTE ON FUNCTION public.reconcile_customer_balances() TO anon, authenticated;

CREATE OR REPLACE FUNCTION public.set_customer_opening_balance(
    p_customer_id BIGINT,
    p_opening_balance NUMERIC(12, 2),
    p_notes TEXT DEFAULT 'Opening Balance Update'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_new_bal NUMERIC(12, 2);
BEGIN
    DELETE FROM public.customer_ledger
    WHERE customer_id = p_customer_id AND txn_type = 'OPENING_BAL' AND COALESCE(is_statutory, FALSE) = FALSE;

    IF COALESCE(p_opening_balance, 0) <> 0 THEN
        INSERT INTO public.customer_ledger (
            customer_id, is_statutory, txn_type, reference_no, debit_amount, credit_amount, running_balance, notes
        )
        VALUES (
            p_customer_id,
            FALSE,
            'OPENING_BAL',
            'OPEN-' || p_customer_id,
            GREATEST(p_opening_balance, 0),
            GREATEST(-p_opening_balance, 0),
            p_opening_balance,
            COALESCE(p_notes, 'Opening Balance Update')
        );
    END IF;

    SELECT COALESCE(ROUND(SUM(COALESCE(debit_amount, 0) - COALESCE(credit_amount, 0))::NUMERIC, 2), 0)
    INTO v_new_bal
    FROM public.customer_ledger
    WHERE customer_id = p_customer_id AND COALESCE(is_statutory, FALSE) = FALSE;

    UPDATE public.customers SET current_balance = v_new_bal WHERE id = p_customer_id;

    RETURN jsonb_build_object('success', true, 'customer_id', p_customer_id, 'current_balance', v_new_bal);
END;
$$;

GRANT EXECUTE ON FUNCTION public.set_customer_opening_balance(BIGINT, NUMERIC, TEXT) TO anon, authenticated;

-- 6. Quick-Add Service Item RPC (For Counter POS & Items Master)
CREATE OR REPLACE FUNCTION public.quick_add_service_item(
    p_service_name TEXT,
    p_rate NUMERIC(12, 2),
    p_hsn TEXT DEFAULT '998719'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_row RECORD;
    v_sku TEXT := 'SRV-' || substr(md5(upper(trim(p_service_name))), 1, 6);
BEGIN
    INSERT INTO public.products (
        item_type, sku_barcode, category, company, model_name, variant_grade,
        tax_category, hsn_code, gst_rate, cost_price,
        price_default, price_trade_a, price_trade_b, price_trade_c, price_trade_d, price_retail,
        actual_stock_qty, statutory_stock_qty, is_active
    )
    VALUES (
        'SERVICE', v_sku, 'SERVICE', 'VTEL', trim(p_service_name), 'LABOUR',
        'NON_GST', COALESCE(NULLIF(trim(p_hsn), ''), '998719'), 18.00, 0,
        p_rate, p_rate, p_rate, p_rate, p_rate, p_rate,
        0, 0, TRUE
    )
    ON CONFLICT (sku_barcode) DO UPDATE SET
        price_default = EXCLUDED.price_default,
        price_trade_a = EXCLUDED.price_trade_a,
        price_trade_b = EXCLUDED.price_trade_b,
        price_trade_c = EXCLUDED.price_trade_c,
        price_trade_d = EXCLUDED.price_trade_d,
        price_retail = EXCLUDED.price_retail,
        is_active = TRUE
    RETURNING * INTO v_row;

    RETURN to_jsonb(v_row);
END;
$$;

GRANT EXECUTE ON FUNCTION public.quick_add_service_item(TEXT, NUMERIC, TEXT) TO anon, authenticated;

-- Run initial customer balance reconciliation immediately
SELECT public.reconcile_customer_balances();

NOTIFY pgrst, 'reload schema';
