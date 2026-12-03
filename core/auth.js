import { supabase, isConfigured } from '../config/supabase.js';
import { ROLE_PERMISSIONS } from '../config/defaults.js';

const SESSION_KEY = 'vtel_active_session';

export async function loginWithPin(pin, offlineFallbackPins = { '1111': 'COUNTER', '2222': 'ACCOUNTANT', '1234': 'ADMIN' }) {
  const cleanPin = String(pin || '').trim();
  if (!cleanPin) return { valid: false, role: null };

  // Prefer server-side RPC verification when online
  if (supabase && isConfigured() && navigator.onLine) {
    const { data, error } = await supabase.rpc('verify_role_pin', { p_pin: cleanPin });
    if (!error && data && data.valid) {
      const session = { role: data.role, loginAt: Date.now() };
      sessionStorage.setItem(SESSION_KEY, JSON.stringify(session));
      return { valid: true, role: data.role };
    }
    if (!error && data && !data.valid) {
      return { valid: false, role: null };
    }
  }

  // Offline / local fallback verification
  const fallbackRole = offlineFallbackPins[cleanPin] || null;
  if (fallbackRole) {
    const session = { role: fallbackRole, loginAt: Date.now(), offline: true };
    sessionStorage.setItem(SESSION_KEY, JSON.stringify(session));
    return { valid: true, role: fallbackRole };
  }

  return { valid: false, role: null };
}

export function getSession() {
  try {
    const raw = sessionStorage.getItem(SESSION_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function canAccessModule(role, moduleName) {
  if (!role || !ROLE_PERMISSIONS[role]) return false;
  return ROLE_PERMISSIONS[role].includes(moduleName);
}

export function logout() {
  sessionStorage.removeItem(SESSION_KEY);
}
