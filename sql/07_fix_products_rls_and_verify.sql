-- ============================================================================
-- VTEL POS: 07_FIX_PRODUCTS_RLS_AND_VERIFY.SQL
-- ============================================================================

-- 1. Ensure products table allows read/write via Data API (fixes 0-row RLS block)
ALTER TABLE public.products ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.products TO anon, authenticated;

DROP POLICY IF EXISTS "allow_products_all" ON public.products;
CREATE POLICY "allow_products_all"
ON public.products FOR ALL TO anon, authenticated USING (true) WITH CHECK (true);

-- 2. Ensure customers table allows read/write via Data API
ALTER TABLE public.customers ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.customers TO anon, authenticated;

DROP POLICY IF EXISTS "allow_customers_all" ON public.customers;
CREATE POLICY "allow_customers_all"
ON public.customers FOR ALL TO anon, authenticated USING (true) WITH CHECK (true);

-- 3. Refresh Counter Staff Zero-Leak View
DROP VIEW IF EXISTS public.view_pos_catalog CASCADE;
CREATE VIEW public.view_pos_catalog AS
SELECT
    id,
    item_type,
    sku_barcode,
    category,
    company,
    model_name,
    model_aliases,
    variant_grade,
    colour,
    price_default,
    price_trade_a,
    price_trade_b,
    price_trade_c,
    price_trade_d,
    price_retail,
    actual_stock_qty AS stock_qty,
    defective_stock_qty
FROM public.products
WHERE COALESCE(is_active, TRUE) = TRUE;

GRANT SELECT ON public.view_pos_catalog TO anon, authenticated;

NOTIFY pgrst, 'reload schema';

-- 4. Verify exact row counts currently stored in Supabase
SELECT 'products' AS table_name, COUNT(*) AS row_count FROM public.products
UNION ALL
SELECT 'customers' AS table_name, COUNT(*) AS row_count FROM public.customers
UNION ALL
SELECT 'suppliers' AS table_name, COUNT(*) AS row_count FROM public.suppliers;