import { supabase, isConfigured } from '../config/supabase.js';
import { ROLE_PERMISSIONS } from '../config/defaults.js';

const SESSION_KEY = 'vtel_active_session';

const DEFAULT_DELEGATE_PERMS = ['pos', 'stock', 'purchase', 'ledger', 'gst-register', 'gst-accounts', 'service'];

const OFFLINE_FALLBACKS = {
  '1111': { role: 'COUNTER', permissions: ROLE_PERMISSIONS.COUNTER },
  '2222': { role: 'ACCOUNTANT', permissions: ROLE_PERMISSIONS.ACCOUNTANT },
  '3333': { role: 'DELEGATE_ACCOUNTANT', permissions: DEFAULT_DELEGATE_PERMS },
  '1234': { role: 'ADMIN', permissions: ['*'] }
};

export async function loginWithPin(pin) {
  const cleanPin = String(pin || '').trim();
  if (!cleanPin) return { valid: false, role: null, permissions: [] };

  // Prefer server-side RPC verification when online
  if (supabase && isConfigured() && navigator.onLine) {
    const { data, error } = await supabase.rpc('verify_role_pin', { p_pin: cleanPin });
    if (!error && data && data.valid) {
      const perms = Array.isArray(data.permissions) ? data.permissions : (ROLE_PERMISSIONS[data.role] || []);
      const session = { role: data.role, permissions: perms, loginAt: Date.now() };
      sessionStorage.setItem(SESSION_KEY, JSON.stringify(session));
      return { valid: true, role: data.role, permissions: perms };
    }
    if (!error && data && !data.valid) {
      return { valid: false, role: null, permissions: [] };
    }
  }

  // Offline / local fallback verification
  const fallback = OFFLINE_FALLBACKS[cleanPin] || null;
  if (fallback) {
    const session = { role: fallback.role, permissions: fallback.permissions, loginAt: Date.now(), offline: true };
    sessionStorage.setItem(SESSION_KEY, JSON.stringify(session));
    return { valid: true, role: fallback.role, permissions: fallback.permissions };
  }

  return { valid: false, role: null, permissions: [] };
}

export function getSession() {
  try {
    const raw = sessionStorage.getItem(SESSION_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function canAccessModule(role, moduleName, customPermissions = null) {
  if (!role) return false;
  if (role === 'ADMIN') return true;

  // Settings & PIN management are strictly Super Admin only
  if (moduleName === 'settings') return false;

  if (role === 'DELEGATE_ACCOUNTANT') {
    const session = getSession();
    const perms = customPermissions || (session?.role === 'DELEGATE_ACCOUNTANT' ? session.permissions : DEFAULT_DELEGATE_PERMS);
    return perms.includes(moduleName);
  }

  return Array.isArray(ROLE_PERMISSIONS[role]) && ROLE_PERMISSIONS[role].includes(moduleName);
}

export function logout() {
  sessionStorage.removeItem(SESSION_KEY);
}