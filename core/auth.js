import { supabase, isConfigured } from '../config/supabase.js';
import { ROLE_PERMISSIONS } from '../config/defaults.js';

const SESSION_KEY = 'vtel_auth_session';
const DEVICE_FP_KEY = 'vtel_device_fingerprint';
const LOCKOUT_KEY = 'vtel_login_lockout';
const MAX_ATTEMPTS = 5;
const LOCKOUT_MS = 15 * 60 * 1000; // 15 minutes

// --- 1. DEVICE FINGERPRINT & HASHING HELPERS ---
export function getDeviceFingerprint() {
  let fp = localStorage.getItem(DEVICE_FP_KEY);
  if (!fp) {
    const rand = (crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2));
    fp = `DEV-${rand.slice(0, 12).toUpperCase()}`;
    localStorage.setItem(DEVICE_FP_KEY, fp);
  }
  return fp;
}

export async function hashPin(pin) {
  const data = new TextEncoder().encode(`vtel::${String(pin).trim()}`);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

// --- 2. RFC 6238 TOTP (GOOGLE / MICROSOFT AUTHENTICATOR) ---
function base32ToBytes(base32) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = String(base32 || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = '';
  for (const ch of clean) {
    const idx = alphabet.indexOf(ch);
    if (idx !== -1) bits += idx.toString(2).padStart(5, '0');
  }
  const bytes = new Uint8Array(Math.floor(bits.length / 8));
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(bits.slice(i * 8, i * 8 + 8), 2);
  }
  return bytes;
}

async function generateTotpAtStep(secretBase32, stepCounter) {
  const keyBytes = base32ToBytes(secretBase32);
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    keyBytes,
    { name: 'HMAC', hash: 'SHA-1' },
    false,
    ['sign']
  );
  const msg = new ArrayBuffer(8);
  const view = new DataView(msg);
  view.setUint32(4, stepCounter, false);

  const hmac = new Uint8Array(await crypto.subtle.sign('HMAC', cryptoKey, msg));
  const offset = hmac[hmac.length - 1] & 0x0f;
  const code =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(code % 1000000).padStart(6, '0');
}

export async function verifyTotpCode(secretBase32, token, windowSteps = 1) {
  if (!secretBase32) return true;
  const cleanToken = String(token || '').replace(/\s+/g, '');
  if (!/^\d{6}$/.test(cleanToken)) return false;

  const currentStep = Math.floor(Date.now() / 1000 / 30);
  for (let delta = -windowSteps; delta <= windowSteps; delta++) {
    const expected = await generateTotpAtStep(secretBase32, currentStep + delta);
    if (expected === cleanToken) return true;
  }
  return false;
}

// --- 3. 5-ATTEMPT LOCKOUT GUARD ---
export function getLockoutState() {
  try {
    const raw = JSON.parse(localStorage.getItem(LOCKOUT_KEY) || '{}');
    const now = Date.now();
    if (raw.lockedUntil && raw.lockedUntil > now) {
      return { locked: true, remainingSec: Math.ceil((raw.lockedUntil - now) / 1000), attempts: raw.attempts || MAX_ATTEMPTS };
    }
    return { locked: false, remainingSec: 0, attempts: raw.attempts || 0 };
  } catch {
    return { locked: false, remainingSec: 0, attempts: 0 };
  }
}

function recordFailedAttempt(role = 'UNKNOWN') {
  const state = getLockoutState();
  const attempts = (state.attempts || 0) + 1;
  const lockedUntil = attempts >= MAX_ATTEMPTS ? Date.now() + LOCKOUT_MS : 0;
  localStorage.setItem(LOCKOUT_KEY, JSON.stringify({ attempts, lockedUntil }));

  logSecurityEvent(lockedUntil ? 'LOCKOUT' : 'LOGIN_FAIL', role, `Failed attempt ${attempts}/${MAX_ATTEMPTS}`);
  return { attempts, locked: Boolean(lockedUntil) };
}

function clearFailedAttempts() {
  localStorage.removeItem(LOCKOUT_KEY);
}

// --- 4. SECURITY AUDIT LOG & KILL SWITCH ---
export async function logSecurityEvent(eventType, role, details = '') {
  if (!supabase || !isConfigured()) return { success: true, offlineMock: true };
  try {
    const { data } = await supabase.rpc('log_security_event', {
      p_event_type: eventType,
      p_role: role || 'UNKNOWN',
      p_device_fingerprint: getDeviceFingerprint(),
      p_details: details
    });
    return data || { success: true };
  } catch {
    return { success: false };
  }
}

export async function forceLogoutAllDevices() {
  if (!supabase || !isConfigured()) return { success: true, offlineMock: true };
  const { data, error } = await supabase.rpc('force_logout_all_devices', { p_actor_role: 'ADMIN' });
  if (error) throw error;
  return data;
}

export async function checkSessionVersion() {
  const session = getSession();
  if (!session || !supabase || !isConfigured()) return true;
  const { data, error } = await supabase.from('app_settings').select('session_version').eq('id', 1).single();
  if (error || !data) return true;
  if (Number(data.session_version || 1) > Number(session.session_version || 1)) {
    logout('FORCE_LOGOUT');
    return false;
  }
  return true;
}

// --- 5. LOGIN, SESSION STORAGE & ROLE PERMISSIONS ---
export async function loginWithPin(pin, totpCode = '') {
  const lock = getLockoutState();
  if (lock.locked) {
    return { valid: false, role: null, error: `Locked out. Try again in ${Math.ceil(lock.remainingSec / 60)} min.` };
  }

  const cleanPin = String(pin || '').trim();
  if (!cleanPin) {
    return { valid: false, role: null, error: 'Please enter a PIN.' };
  }

  let result = { valid: false, role: null, permissions: [] };
  let sessionVersion = 1;
  let totpSecret = null;

  if (supabase && isConfigured() && navigator.onLine) {
    try {
      const { data, error } = await supabase.rpc('verify_role_pin', { p_pin: cleanPin });
      if (error) {
        console.error('verify_role_pin RPC error:', error);
        return {
          valid: false,
          role: null,
          error: `Server error (${error.code || 'RPC'}): ${error.message}`
        };
      }
      if (data && data.valid) {
        result = data;
        const { data: cfg } = await supabase
          .from('app_settings')
          .select('session_version, totp_secrets')
          .eq('id', 1)
          .single();
        if (cfg) {
          sessionVersion = Number(cfg.session_version || 1);
          totpSecret = cfg.totp_secrets?.[result.role] || null;
        }
      }
    } catch (err) {
      console.error('verify_role_pin network exception:', err);
      return {
        valid: false,
        role: null,
        error: `Connection error: ${err.message || err}`
      };
    }
  } else {
    const offlineMap = {
      '1111': { valid: true, role: 'COUNTER', permissions: ROLE_PERMISSIONS.COUNTER },
      '2222': { valid: true, role: 'ACCOUNTANT', permissions: ROLE_PERMISSIONS.ACCOUNTANT },
      '3333': { valid: true, role: 'DELEGATE_ACCOUNTANT', permissions: ['pos', 'stock', 'purchase', 'ledger', 'gst-register', 'gst-accounts', 'service'] },
      '1234': { valid: true, role: 'ADMIN', permissions: ['*'] }
    };
    result = offlineMap[cleanPin] || result;
  }

  if (!result.valid) {
    const fail = recordFailedAttempt('UNKNOWN');
    return { valid: false, role: null, error: fail.locked ? 'Too many failed attempts. Locked for 15 minutes.' : 'Invalid PIN.' };
  }

  // Verify TOTP 2FA if configured for this role
  if (totpSecret) {
    if (!totpCode) {
      return { valid: false, requires2FA: true, role: result.role, error: 'Enter 6-digit Authenticator 2FA code.' };
    }
    const totpOk = await verifyTotpCode(totpSecret, totpCode);
    if (!totpOk) {
      recordFailedAttempt(result.role);
      return { valid: false, requires2FA: true, role: result.role, error: 'Invalid 2FA code.' };
    }
  }

  clearFailedAttempts();
  const sessionObj = {
    role: result.role,
    permissions: result.permissions || [],
    session_version: sessionVersion,
    device_fingerprint: getDeviceFingerprint(),
    loggedInAt: Date.now()
  };

  // Counter stays persistent in localStorage; Admin & Accountants use sessionStorage
  if (result.role === 'COUNTER') {
    localStorage.setItem(SESSION_KEY, JSON.stringify(sessionObj));
    sessionStorage.removeItem(SESSION_KEY);
  } else {
    sessionStorage.setItem(SESSION_KEY, JSON.stringify(sessionObj));
    localStorage.removeItem(SESSION_KEY);
  }

  logSecurityEvent('LOGIN_OK', result.role, 'Authenticated');
  return { valid: true, role: result.role, permissions: sessionObj.permissions };
}

export function getSession() {
  try {
    const raw = sessionStorage.getItem(SESSION_KEY) || localStorage.getItem(SESSION_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function logout(reason = 'MANUAL') {
  const session = getSession();
  if (session) {
    logSecurityEvent('LOGOUT', session.role, reason);
  }
  sessionStorage.removeItem(SESSION_KEY);
  localStorage.removeItem(SESSION_KEY);
}

export function canAccessModule(role, moduleKey, customPermissions = null) {
  if (!role) return false;
  if (role === 'ADMIN') return true;
  if (role === 'DELEGATE_ACCOUNTANT') {
    if (moduleKey === 'settings') return false;
    const perms = Array.isArray(customPermissions)
      ? customPermissions
      : (getSession()?.permissions || ['pos', 'stock', 'purchase', 'ledger', 'gst-register', 'gst-accounts', 'service']);
    return perms.includes('*') || perms.includes(moduleKey);
  }
  const allowed = ROLE_PERMISSIONS[role] || [];
  return allowed.includes(moduleKey);
}

// --- 6. IDLE AUTO-LOCK & CTRL+L SHORTCUT (ADMIN / ACCOUNTANTS ONLY) ---
export function initIdleAutoLock(onLockCallback, idleMinutes = 15) {
  let timer = null;
  const resetTimer = () => {
    const session = getSession();
    if (!session || session.role === 'COUNTER') return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      logout('IDLE_TIMEOUT');
      if (typeof onLockCallback === 'function') onLockCallback();
    }, idleMinutes * 60 * 1000);
  };

  const onKeyDown = (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'l') {
      const session = getSession();
      if (session && session.role !== 'COUNTER') {
        e.preventDefault();
        logout('CTRL_L_LOCK');
        if (typeof onLockCallback === 'function') onLockCallback();
      }
    }
  };

  ['mousemove', 'keydown', 'click'].forEach((ev) => window.addEventListener(ev, resetTimer, { passive: true }));
  window.addEventListener('keydown', onKeyDown);
  resetTimer();

  return () => {
    clearTimeout(timer);
    ['mousemove', 'keydown', 'click'].forEach((ev) => window.removeEventListener(ev, resetTimer));
    window.removeEventListener('keydown', onKeyDown);
  };
}