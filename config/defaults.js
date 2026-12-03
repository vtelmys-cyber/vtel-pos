export const ROLE_PERMISSIONS = {
  COUNTER: ['pos', 'stock', 'service', 'gst-register'],
  ACCOUNTANT: ['gst-register', 'gst-accounts', 'purchase-gst'],
  ADMIN: ['pos', 'stock', 'purchase', 'ledger', 'gst-register', 'gst-accounts', 'service', 'pawn', 'settings']
};

export const DEFAULT_SETTINGS = {
  shop_name: 'VTEL Spares & Service',
  shop_address: '',
  shop_phone: '',
  shop_gstin: '',
  shop_state_code: '29',
  pawn_license_no: '',
  memo_footer_text: 'Goods once sold will be exchanged within 7 days only if seal & flex are intact.',
  allow_negative_stock: true,
  receipt_default_mode: 'ON_ACCOUNT',
  enable_loyalty_points: true,
  enable_whatsapp_reminders: true,
  column_labels: {
    model_name: 'Model / Item',
    qty: 'Qty',
    rate: 'Rate',
    amount: 'Amount'
  }
};
