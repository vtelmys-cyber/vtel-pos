-- ============================================================================
-- VTEL POS v2.0 — MILESTONE 7 (BATCH B) ADDITIVE EXTENSIONS
-- Non-destructive migration: Category Price Matrix, Editable Print Formats,
-- Multi-Godown Transfers, Messaging Config & Period-End Carry-Forward Rollover
-- ============================================================================

-- 1. Extend app_settings with Batch B JSONB configuration dictionaries
ALTER TABLE public.app_settings
  ADD COLUMN IF NOT EXISTS price_list_names JSONB DEFAULT '{"TRADE_A":"Super Wholesale","TRADE_B":"Technician Regular","TRADE_C":"Walk-in Trade","RETAIL":"MRP / Fitted"}'::JSONB,
  ADD COLUMN IF NOT EXISTS godowns JSONB DEFAULT '["MAIN_COUNTER","GODOWN_1","SERVICE_BENCH","DEFECTIVE_RTV"]'::JSONB,
  ADD COLUMN IF NOT EXISTS category_reorder_days JSONB DEFAULT '{"COMBO":4,"BATTERY":12,"CHARGING_STRIP":15,"DEFAULT":7}'::JSONB,
  ADD COLUMN IF NOT EXISTS print_formats JSONB DEFAULT '{}'::JSONB,
  ADD COLUMN IF NOT EXISTS messaging_config JSONB DEFAULT '{"wa_mode":"FREE_WA_ME","sms_webhook_url":"","sms_api_key":"","auto_send_on_bill":false,"reminder_interval_days":7,"wa_reminder_template":"Hello {{shop_name}}, gentle reminder from {{my_shop}}: your pending balance is Rs. {{balance}}."}'::JSONB;

-- 2. Customer Category-Specific Price List Matrix
CREATE TABLE IF NOT EXISTS public.customer_category_prices (
  id BIGSERIAL PRIMARY KEY,
  customer_id BIGINT NOT NULL REFERENCES public.customers(id) ON DELETE CASCADE,
  item_category VARCHAR(60) NOT NULL,
  price_tier VARCHAR(20) NOT NULL CHECK (price_tier IN ('TRADE_A', 'TRADE_B', 'TRADE_C', 'RETAIL')),
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE (customer_id, item_category)
);

ALTER TABLE public.customer_category_prices ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.customer_category_prices TO anon, authenticated;
GRANT USAGE, SELECT ON SEQUENCE public.customer_category_prices_id_seq TO anon, authenticated;

DROP POLICY IF EXISTS "allow_cust_cat_prices_all" ON public.customer_category_prices;
CREATE POLICY "allow_cust_cat_prices_all"
ON public.customer_category_prices FOR ALL TO anon, authenticated USING (true) WITH CHECK (true);

-- 3. Multi-Godown Stock Balances & Inter-Godown Transfer Log
CREATE TABLE IF NOT EXISTS public.product_godown_stock (
  id BIGSERIAL PRIMARY KEY,
  product_id BIGINT NOT NULL REFERENCES public.products(id) ON DELETE CASCADE,
  godown_code VARCHAR(40) NOT NULL,
  qty NUMERIC(12,2) NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE (product_id, godown_code)
);

CREATE TABLE IF NOT EXISTS public.godown_transfers (
  id BIGSERIAL PRIMARY KEY,
  transfer_no VARCHAR(40) UNIQUE NOT NULL,
  product_id BIGINT NOT NULL REFERENCES public.products(id) ON DELETE CASCADE,
  from_godown VARCHAR(40) NOT NULL,
  to_godown VARCHAR(40) NOT NULL,
  qty NUMERIC(12,2) NOT NULL CHECK (qty > 0),
  notes TEXT DEFAULT '',
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE SEQUENCE IF NOT EXISTS public.seq_godown_transfer_no START 1;

ALTER TABLE public.product_godown_stock ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.godown_transfers ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.product_godown_stock TO anon, authenticated;
GRANT SELECT, INSERT ON TABLE public.godown_transfers TO anon, authenticated;
GRANT USAGE, SELECT ON SEQUENCE public.product_godown_stock_id_seq TO anon, authenticated;
GRANT USAGE, SELECT ON SEQUENCE public.godown_transfers_id_seq TO anon, authenticated;
GRANT USAGE, SELECT ON SEQUENCE public.seq_godown_transfer_no TO anon, authenticated;

DROP POLICY IF EXISTS "allow_godown_stock_all" ON public.product_godown_stock;
CREATE POLICY "allow_godown_stock_all"
ON public.product_godown_stock FOR ALL TO anon, authenticated USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "allow_godown_transfers_all" ON public.godown_transfers;
CREATE POLICY "allow_godown_transfers_all"
ON public.godown_transfers FOR ALL TO anon, authenticated USING (true) WITH CHECK (true);

-- 4. Atomic Inter-Godown Transfer RPC (syncs DEFECTIVE_RTV with products.defective_stock_qty)
CREATE OR REPLACE FUNCTION public.process_godown_transfer(
  p_product_id BIGINT,
  p_from_godown TEXT,
  p_to_godown TEXT,
  p_qty NUMERIC,
  p_notes TEXT DEFAULT ''
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
  v_from TEXT := UPPER(TRIM(p_from_godown));
  v_to TEXT := UPPER(TRIM(p_to_godown));
  v_prod RECORD;
  v_seq BIGINT;
  v_xfer_no TEXT;
BEGIN
  IF v_from = '' OR v_to = '' OR v_from = v_to THEN
    RAISE EXCEPTION 'Source and destination godowns must be distinct.';
  END IF;
  IF COALESCE(p_qty, 0) <= 0 THEN
    RAISE EXCEPTION 'Transfer quantity must be greater than zero.';
  END IF;

  SELECT * INTO v_prod FROM public.products WHERE id = p_product_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Product ID % not found.', p_product_id;
  END IF;

  -- Seed MAIN_COUNTER row from actual_stock_qty if not yet initialized
  INSERT INTO public.product_godown_stock (product_id, godown_code, qty)
  VALUES (p_product_id, 'MAIN_COUNTER', COALESCE(v_prod.actual_stock_qty, 0))
  ON CONFLICT (product_id, godown_code) DO NOTHING;

  -- Ensure source & destination rows exist
  INSERT INTO public.product_godown_stock (product_id, godown_code, qty)
  VALUES (p_product_id, v_from, 0), (p_product_id, v_to, 0)
  ON CONFLICT (product_id, godown_code) DO NOTHING;

  UPDATE public.product_godown_stock
  SET qty = qty - p_qty, updated_at = NOW()
  WHERE product_id = p_product_id AND godown_code = v_from;

  UPDATE public.product_godown_stock
  SET qty = qty + p_qty, updated_at = NOW()
  WHERE product_id = p_product_id AND godown_code = v_to;

  -- Keep products.actual_stock_qty and defective_stock_qty synchronized when moving to/from DEFECTIVE_RTV
  IF v_to = 'DEFECTIVE_RTV' AND v_from <> 'DEFECTIVE_RTV' THEN
    UPDATE public.products
    SET actual_stock_qty = COALESCE(actual_stock_qty, 0) - p_qty,
        defective_stock_qty = COALESCE(defective_stock_qty, 0) + p_qty
    WHERE id = p_product_id;
  ELSIF v_from = 'DEFECTIVE_RTV' AND v_to <> 'DEFECTIVE_RTV' THEN
    UPDATE public.products
    SET defective_stock_qty = GREATEST(0, COALESCE(defective_stock_qty, 0) - p_qty),
        actual_stock_qty = COALESCE(actual_stock_qty, 0) + p_qty
    WHERE id = p_product_id;
  END IF;

  v_seq := NEXTVAL('public.seq_godown_transfer_no');
  v_xfer_no := 'TRF-' || TO_CHAR(NOW(), 'YYYYMMDD') || '-' || LPAD(v_seq::TEXT, 4, '0');

  INSERT INTO public.godown_transfers (transfer_no, product_id, from_godown, to_godown, qty, notes)
  VALUES (v_xfer_no, p_product_id, v_from, v_to, p_qty, COALESCE(p_notes, ''));

  RETURN jsonb_build_object(
    'success', true,
    'transfer_no', v_xfer_no,
    'product_id', p_product_id,
    'from_godown', v_from,
    'to_godown', v_to,
    'qty', p_qty
  );
END;
$$;

-- 5. Period-End Carry-Forward Rollover RPC (Preserves Active Pawn Tickets & Open Service Jobs)
CREATE OR REPLACE FUNCTION public.execute_period_rollover(
  p_mode TEXT DEFAULT 'EXPORT_SEED_ONLY',
  p_period_label TEXT DEFAULT 'FY-ROLLOVER'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
  v_mode TEXT := UPPER(TRIM(p_mode));
  v_cust_seed JSONB;
  v_sup_seed JSONB;
  v_stock_seed JSONB;
  v_active_pawns INT := 0;
  v_open_jobs INT := 0;
  v_rec RECORD;
BEGIN
  IF v_mode NOT IN ('EXPORT_SEED_ONLY', 'IN_PLACE_PURGE') THEN
    RAISE EXCEPTION 'Invalid rollover mode: %. Expected EXPORT_SEED_ONLY or IN_PLACE_PURGE.', p_mode;
  END IF;

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'id', id, 'shop_name', shop_name, 'phone', phone, 'customer_type', customer_type, 'opening_balance', current_balance
  )), '[]'::JSONB)
  INTO v_cust_seed
  FROM public.customers WHERE COALESCE(current_balance, 0) <> 0;

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'id', id, 'name', name, 'phone', phone, 'opening_payable', current_payable
  )), '[]'::JSONB)
  INTO v_sup_seed
  FROM public.suppliers WHERE COALESCE(current_payable, 0) <> 0;

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'id', id, 'sku_barcode', sku_barcode, 'model_name', model_name,
    'actual_stock_qty', actual_stock_qty, 'statutory_stock_qty', statutory_stock_qty, 'cost_price', cost_price
  )), '[]'::JSONB)
  INTO v_stock_seed
  FROM public.products WHERE COALESCE(actual_stock_qty, 0) <> 0 OR COALESCE(statutory_stock_qty, 0) <> 0;

  SELECT COUNT(*) INTO v_active_pawns FROM public.pawn_tickets WHERE status = 'ACTIVE';
  SELECT COUNT(*) INTO v_open_jobs FROM public.service_jobs WHERE status <> 'DELIVERED';

  IF v_mode = 'IN_PLACE_PURGE' THEN
    -- Purge closed transactional registers while keeping active pawn tickets & open service jobs intact
    DELETE FROM public.invoice_items;
    DELETE FROM public.invoices;
    DELETE FROM public.gst_invoice_items;
    DELETE FROM public.gst_invoices;
    DELETE FROM public.purchase_items;
    DELETE FROM public.purchases;
    DELETE FROM public.customer_ledger;
    DELETE FROM public.vendor_ledger;
    DELETE FROM public.journal_entries;
    DELETE FROM public.pawn_tickets WHERE status <> 'ACTIVE';
    DELETE FROM public.service_jobs WHERE status = 'DELIVERED';

    -- Re-seed Day-1 OPENING_BAL lines for non-zero customer Khata balances
    FOR v_rec IN SELECT id, current_balance FROM public.customers WHERE COALESCE(current_balance, 0) <> 0 LOOP
      INSERT INTO public.customer_ledger (customer_id, txn_type, ref_no, debit_amount, credit_amount, running_balance, notes)
      VALUES (
        v_rec.id,
        'OPENING_BAL',
        p_period_label,
        CASE WHEN v_rec.current_balance > 0 THEN v_rec.current_balance ELSE 0 END,
        CASE WHEN v_rec.current_balance < 0 THEN ABS(v_rec.current_balance) ELSE 0 END,
        v_rec.current_balance,
        'Carry-Forward Opening Balance (' || p_period_label || ')'
      );
    END LOOP;

    -- Re-seed Day-1 OPENING_BAL lines for non-zero supplier payables
    FOR v_rec IN SELECT id, current_payable FROM public.suppliers WHERE COALESCE(current_payable, 0) <> 0 LOOP
      INSERT INTO public.vendor_ledger (supplier_id, txn_type, ref_no, credit_amount, debit_amount, running_payable, notes)
      VALUES (
        v_rec.id,
        'OPENING_BAL',
        p_period_label,
        CASE WHEN v_rec.current_payable > 0 THEN v_rec.current_payable ELSE 0 END,
        CASE WHEN v_rec.current_payable < 0 THEN ABS(v_rec.current_payable) ELSE 0 END,
        v_rec.current_payable,
        'Carry-Forward Opening Payable (' || p_period_label || ')'
      );
    END LOOP;
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'mode', v_mode,
    'period_label', p_period_label,
    'preserved_active_pawns', v_active_pawns,
    'preserved_open_service_jobs', v_open_jobs,
    'seed_bundle', jsonb_build_object(
      'customers', v_cust_seed,
      'suppliers', v_sup_seed,
      'stock', v_stock_seed
    )
  );
END;
$$;

GRANT EXECUTE ON FUNCTION public.process_godown_transfer(BIGINT, TEXT, TEXT, NUMERIC, TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.execute_period_rollover(TEXT, TEXT) TO anon, authenticated;

NOTIFY pgrst, 'reload schema';