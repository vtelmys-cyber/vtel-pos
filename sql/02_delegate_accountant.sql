-- ============================================================================
-- ADDITIVE MIGRATION: DELEGATE ACCOUNTANT ROLE (PIN 3333)
-- ============================================================================
ALTER TABLE app_settings
ADD COLUMN IF NOT EXISTS pin_delegate VARCHAR(10) DEFAULT '3333',
ADD COLUMN IF NOT EXISTS delegate_permissions JSONB DEFAULT '["pos","stock","purchase","ledger","gst-register","gst-accounts","service"]'::JSONB;

CREATE OR REPLACE FUNCTION verify_role_pin(p_pin TEXT)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE
    v_cfg RECORD;
BEGIN
    SELECT * INTO v_cfg FROM app_settings WHERE id = 1;
    IF p_pin = v_cfg.pin_admin THEN
        RETURN jsonb_build_object('valid', true, 'role', 'ADMIN', 'permissions', '["*"]'::JSONB);
    ELSIF p_pin = v_cfg.pin_delegate THEN
        RETURN jsonb_build_object('valid', true, 'role', 'DELEGATE_ACCOUNTANT', 'permissions', v_cfg.delegate_permissions);
    ELSIF p_pin = v_cfg.pin_accountant THEN
        RETURN jsonb_build_object('valid', true, 'role', 'ACCOUNTANT', 'permissions', '["gst-register","gst-accounts","purchase-gst"]'::JSONB);
    ELSIF p_pin = v_cfg.pin_counter THEN
        RETURN jsonb_build_object('valid', true, 'role', 'COUNTER', 'permissions', '["pos","stock","service","gst-register"]'::JSONB);
    ELSE
        RETURN jsonb_build_object('valid', false, 'role', NULL, 'permissions', '[]'::JSONB);
    END IF;
END;
$$;