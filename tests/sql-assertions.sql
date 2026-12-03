-- ============================================================================
-- AUTOMATED SQL ASSERTION SUITE (MILESTONE 1 QA)
-- Executes inside a self-cleaning transaction block (ROLLBACK at end)
-- ============================================================================
BEGIN;

DO $$
DECLARE
    v_cust_id BIGINT;
    v_sup_id BIGINT;
    v_prod_nongst BIGINT;
    v_prod_part BIGINT;
    v_sale_res JSONB;
    v_inv_id BIGINT;
    v_gst_total NUMERIC;
    v_act_stock INT;
    v_stat_stock INT;
    v_jv_ok BOOLEAN := FALSE;
BEGIN
    -- 1. Seed Test Customer & Supplier
    INSERT INTO customers (phone, shop_name, customer_type, gstin, state_code)
    VALUES ('9999900001', 'QA Test Mobiles', 'TRADE_B', '29ABCDE1234F1Z5', '29')
    RETURNING id INTO v_cust_id;

    INSERT INTO suppliers (name, market_location) VALUES ('QA Local Vendor', 'SP Road') RETURNING id INTO v_sup_id;

    -- 2. Seed Distinct SKUs (NON_GST & GST_PARTIAL) + Test Alias Normalization
    INSERT INTO products (sku_barcode, company, model_name, tax_category, gst_official_price, price_trade_b, actual_stock_qty, statutory_stock_qty)
    VALUES ('BAR-NONGST-01', 'OnePlus', '1+NORD CE3 LITE/C55 (MEMO)', 'NON_GST', 0, 1200, 1, 0)
    RETURNING id INTO v_prod_nongst;

    INSERT INTO products (sku_barcode, company, model_name, tax_category, gst_official_price, price_trade_b, actual_stock_qty, statutory_stock_qty)
    VALUES ('BAR-PART-01', 'OnePlus', '1+NORD CE3 LITE/C55 (GST-P)', 'GST_PARTIAL', 800, 1250, 5, 5)
    RETURNING id INTO v_prod_part;

    -- ASSERTION 1: Alias Trigger Normalized '/' Tokens
    ASSERT EXISTS (
        SELECT 1 FROM products WHERE id = v_prod_nongst AND 'c55' = ANY(model_aliases)
    ), 'FAIL: Alias trigger did not normalize C55 token';

    -- 3. Execute Sale: 1 NON_GST (1200) + 1 GST_PARTIAL (sold at 700, lower than 800 official price to test LEAST cap)
    v_sale_res := process_dual_track_sale(
        v_cust_id, 1000, 0, 700, 'UTR-QA-001', 0, 0, 'SALE',
        jsonb_build_array(
            jsonb_build_object('product_id', v_prod_nongst, 'name', 'Nord CE3 Lite', 'qty', 1, 'actual_price', 1200),
            jsonb_build_object('product_id', v_prod_part, 'name', 'Nord CE3 Lite', 'qty', 1, 'actual_price', 700)
        ),
        '11111111-1111-1111-1111-111111111111'::UUID
    );

    -- ASSERTION 2: Idempotency Duplicate Check
    ASSERT (
        (process_dual_track_sale(
            v_cust_id, 1000, 0, 700, 'UTR-QA-001', 0, 0, 'SALE', '[]'::JSONB,
            '11111111-1111-1111-1111-111111111111'::UUID
        )->>'duplicate_skipped')::BOOLEAN = TRUE
    ), 'FAIL: Duplicate client_txn_uuid was not skipped';

    -- ASSERTION 3: Partial GST Cap (LEAST(800, 700) = 700)
    SELECT id INTO v_inv_id FROM invoices WHERE invoice_no = (v_sale_res->>'memo_no');
    SELECT gst_grand_total INTO v_gst_total FROM gst_invoices WHERE master_invoice_id = v_inv_id;
    ASSERT v_gst_total = 700.00, 'FAIL: GST_PARTIAL cap failed; expected 700.00, got ' || COALESCE(v_gst_total::TEXT, 'NULL');

    -- ASSERTION 4: Dual Stock Isolation (NON_GST statutory_stock stays 0; GST_PARTIAL drops 5 -> 4)
    SELECT actual_stock_qty, statutory_stock_qty INTO v_act_stock, v_stat_stock FROM products WHERE id = v_prod_nongst;
    ASSERT v_act_stock = 0 AND v_stat_stock = 0, 'FAIL: NON_GST dual-stock mismatch';

    SELECT actual_stock_qty, statutory_stock_qty INTO v_act_stock, v_stat_stock FROM products WHERE id = v_prod_part;
    ASSERT v_act_stock = 4 AND v_stat_stock = 4, 'FAIL: GST_PARTIAL dual-stock mismatch';

    -- 4. Void Master Invoice & Verify Sync
    UPDATE invoices SET status = 'VOID', void_reason = 'QA Test Void' WHERE id = v_inv_id;

    -- ASSERTION 5: Linked GST Invoice Auto-Voided & Stock Restored
    ASSERT EXISTS (
        SELECT 1 FROM gst_invoices WHERE master_invoice_id = v_inv_id AND status = 'VOID'
    ), 'FAIL: Linked GST invoice did not auto-void';

    SELECT actual_stock_qty, statutory_stock_qty INTO v_act_stock, v_stat_stock FROM products WHERE id = v_prod_part;
    ASSERT v_act_stock = 5 AND v_stat_stock = 5, 'FAIL: Stock did not restore on invoice void';

    -- 5. Unbalanced Journal Voucher Rejection Test
    BEGIN
        PERFORM process_journal_voucher(CURRENT_DATE, 'Bad JV', TRUE, '[{"account":"Cash","dr":500,"cr":0},{"account":"Sales","dr":0,"cr":400}]'::JSONB);
    EXCEPTION WHEN OTHERS THEN
        v_jv_ok := TRUE;
    END;
    ASSERT v_jv_ok = TRUE, 'FAIL: Unbalanced Journal Voucher was not rejected';

    RAISE NOTICE 'ALL MILESTONE 1 AUTOMATED SQL ASSERTIONS PASSED!';
END $$;

ROLLBACK;