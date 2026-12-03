-- ============================================================================
-- ADDITIVE MIGRATION: VENDOR PAYMENTS & STANDALONE PURCHASE RETURNS (RTV)
-- ============================================================================

-- 1. WEEKLY / ON-ACCOUNT VENDOR PAYMENT RPC
CREATE OR REPLACE FUNCTION process_vendor_payment(
    p_supplier_id BIGINT,
    p_amount_paid NUMERIC,
    p_discount_received NUMERIC DEFAULT 0.00,
    p_payment_mode VARCHAR DEFAULT 'UPI',
    p_is_statutory BOOLEAN DEFAULT FALSE,
    p_notes TEXT DEFAULT ''
)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE
    v_new_payable NUMERIC;
    v_ref VARCHAR := 'PAY-' || TO_CHAR(NOW(), 'YYYYMMDD-HH24MISS');
BEGIN
    SELECT current_payable INTO v_new_payable FROM suppliers WHERE id = p_supplier_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Supplier ID % not found.', p_supplier_id;
    END IF;

    IF COALESCE(p_amount_paid, 0) > 0 THEN
        v_new_payable := v_new_payable - p_amount_paid;
        INSERT INTO vendor_ledger (supplier_id, is_statutory, txn_type, reference_no, debit_amount, credit_amount, running_payable, payment_mode, notes)
        VALUES (p_supplier_id, p_is_statutory, 'PAYMENT', v_ref, p_amount_paid, 0, v_new_payable, p_payment_mode, p_notes);
    END IF;

    IF COALESCE(p_discount_received, 0) > 0 THEN
        v_new_payable := v_new_payable - p_discount_received;
        INSERT INTO vendor_ledger (supplier_id, is_statutory, txn_type, reference_no, debit_amount, credit_amount, running_payable, payment_mode, notes)
        VALUES (p_supplier_id, p_is_statutory, 'DISCOUNT_RECEIVED', v_ref, p_discount_received, 0, v_new_payable, 'ADJUSTMENT', 'Settlement discount');
    END IF;

    UPDATE suppliers
    SET current_payable = v_new_payable,
        statutory_payable = CASE WHEN p_is_statutory THEN statutory_payable - COALESCE(p_amount_paid, 0) - COALESCE(p_discount_received, 0) ELSE statutory_payable END
    WHERE id = p_supplier_id;

    RETURN jsonb_build_object('success', true, 'payment_ref', v_ref, 'new_payable', v_new_payable);
END;
$$;

-- 2. STANDALONE DEFECTIVE PURCHASE RETURN (RTV) RPC
CREATE OR REPLACE FUNCTION process_purchase_return(
    p_supplier_id BIGINT,
    p_product_id BIGINT,
    p_qty INT,
    p_credit_rate NUMERIC,
    p_notes TEXT DEFAULT 'Defective RTV Return'
)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE
    v_total_credit NUMERIC := p_qty * p_credit_rate;
    v_new_payable NUMERIC;
    v_ref VARCHAR := 'RTV-' || TO_CHAR(NOW(), 'YYYYMMDD-HH24MISS');
BEGIN
    UPDATE products
    SET defective_stock_qty = GREATEST(0, defective_stock_qty - p_qty)
    WHERE id = p_product_id;

    UPDATE suppliers
    SET current_payable = current_payable - v_total_credit
    WHERE id = p_supplier_id
    RETURNING current_payable INTO v_new_payable;

    INSERT INTO vendor_ledger (supplier_id, is_statutory, txn_type, reference_no, debit_amount, credit_amount, running_payable, notes)
    VALUES (p_supplier_id, FALSE, 'PURCHASE_RETURN', v_ref, v_total_credit, 0, v_new_payable, p_notes);

    RETURN jsonb_build_object('success', true, 'rtv_ref', v_ref, 'credited_amount', v_total_credit, 'new_payable', v_new_payable);
END;
$$;