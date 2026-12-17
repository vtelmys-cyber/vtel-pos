-- 1. Add Default Price tier + ensure 18% default GST rate on products
ALTER TABLE products
    ADD COLUMN IF NOT EXISTS price_default NUMERIC(10, 2) NOT NULL DEFAULT 0.00,
    ADD COLUMN IF NOT EXISTS price_trade_d NUMERIC(10, 2) NOT NULL DEFAULT 0.00,
    ALTER COLUMN gst_rate SET DEFAULT 18.00;

-- Backfill price_default from price_trade_b if blank
UPDATE products SET price_default = price_trade_b WHERE COALESCE(price_default, 0) = 0;

-- Allow DEFAULT & TRADE_D customer types
ALTER TABLE customers
    DROP CONSTRAINT IF EXISTS customers_customer_type_check;
ALTER TABLE customers
    ADD CONSTRAINT customers_customer_type_check
    CHECK (customer_type IN ('DEFAULT', 'TRADE_A', 'TRADE_B', 'TRADE_C', 'TRADE_D', 'RETAIL'));

-- 2. Add Editable Tier Markup %, Round-Off Rule, and Custom Tax Categories to app_settings
ALTER TABLE app_settings
    ADD COLUMN IF NOT EXISTS price_list_names JSONB DEFAULT '{
        "DEFAULT": "Default Price",
        "TRADE_A": "Super Distributors",
        "TRADE_B": "Micro Distributors",
        "TRADE_C": "Gold Customers",
        "TRADE_D": "Silver Customers",
        "RETAIL": "Retail Customers"
    }'::JSONB,
    ADD COLUMN IF NOT EXISTS tier_markup_rules JSONB DEFAULT '{
        "mode": "MARKUP_ON_COST",
        "round_off": "SMART_50",
        "default_pct": {
            "DEFAULT": 25,
            "TRADE_A": 8,
            "TRADE_B": 12,
            "TRADE_C": 15,
            "TRADE_D": 20,
            "RETAIL": 45
        },
        "category_overrides": {}
    }'::JSONB,
    ADD COLUMN IF NOT EXISTS tax_categories JSONB DEFAULT '[
        {"id": "GST_18", "name": "GST 18% (Default)", "rate": 18, "is_default": true, "active": true},
        {"id": "GST_5",  "name": "GST 5%",            "rate": 5,  "is_default": false, "active": true},
        {"id": "GST_12", "name": "GST 12%",           "rate": 12, "is_default": false, "active": true},
        {"id": "GST_28", "name": "GST 28%",           "rate": 28, "is_default": false, "active": true},
        {"id": "EXEMPT", "name": "Exempt / 0%",       "rate": 0,  "is_default": false, "active": true}
    ]'::JSONB;

-- 3. Refresh Counter Staff Zero-Leak View (Includes price_default, Strictly Hides Tax & Cost Columns)
CREATE OR REPLACE VIEW view_pos_catalog AS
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
FROM products
WHERE is_active = TRUE;

GRANT SELECT ON view_pos_catalog TO anon, authenticated;