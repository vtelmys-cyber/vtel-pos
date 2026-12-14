import { verifyTotpCode } from '../core/auth.js';
import { saveAppSettings } from '../modules/settings.js';

const ROLES = [
  { key: 'ADMIN', label: 'Super Admin (Owner)' },
  { key: 'COUNTER', label: 'Counter Staff (Persistent PC Login)' },
  { key: 'ACCOUNTANT', label: 'Statutory Accountant' },
  { key: 'DELEGATE_ACCOUNTANT', label: 'Delegate Accountant' }
];

// Cryptographically random 16-char RFC 4648 Base32 secret (80-bit, exact 10 bytes)
export function generateTotpSecret(length = 16) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let secret = '';
  for (let i = 0; i < length; i++) {
    secret += alphabet[bytes[i] % 32];
  }
  return secret;
}

export function buildTotpOtpAuthUri({ secret, role, issuer = 'VTEL POS' }) {
  const cleanIssuer = encodeURIComponent(issuer);
  const label = encodeURIComponent(`${issuer}:${role}`);
  return `otpauth://totp/${label}?secret=${secret}&issuer=${cleanIssuer}&algorithm=SHA1&digits=6&period=30`;
}

export function renderTwoFaSetupPanel(container, { appSettings, onSettingsUpdated }) {
  let pendingRole = null;
  let pendingSecret = null;

  function draw() {
    const secrets = { ...(appSettings.totp_secrets || {}) };
    const issuer = appSettings.shop_name || 'VTEL POS';

    container.innerHTML = `
      <div class="border-t border-slate-800 pt-5 space-y-3">
        <div>
          <h3 class="font-bold text-sm text-amber-400">Authenticator App 2FA (TOTP) Setup</h3>
          <p class="text-[11px] text-slate-400 mt-0.5">
            Scan with Google Authenticator, Microsoft Authenticator, or Authy. A live 6-digit code must pass before 2FA is saved.
          </p>
        </div>

        <div class="space-y-2">
          ${ROLES.map((r) => {
            const isActive = Boolean(secrets[r.key]);
            return `
              <div class="flex flex-wrap items-center justify-between gap-2 bg-slate-800/70 border border-slate-700 rounded-lg px-3 py-2">
                <div class="flex items-center gap-2">
                  <span class="font-semibold text-slate-200">${r.label}</span>
                  <span class="text-[10px] px-2 py-0.5 rounded-full font-bold ${
                    isActive
                      ? 'bg-emerald-950 text-emerald-400 border border-emerald-700'
                      : 'bg-slate-900 text-slate-400 border border-slate-700'
                  }">${isActive ? '2FA ACTIVE' : 'DISABLED'}</span>
                </div>
                <div class="flex gap-1.5">
                  <button data-role="${r.key}" class="btn-start-2fa bg-sky-600 hover:bg-sky-500 text-white font-semibold px-2.5 py-1 rounded">
                    ${isActive ? 'Rotate Key' : 'Setup 2FA'}
                  </button>
                  ${isActive ? `<button data-role="${r.key}" class="btn-disable-2fa bg-rose-950 hover:bg-rose-900 text-rose-300 border border-rose-800 px-2.5 py-1 rounded">Disable</button>` : ''}
                </div>
              </div>`;
          }).join('')}
        </div>

        ${pendingRole && pendingSecret ? `
          <div class="bg-slate-950 border border-amber-500/60 rounded-xl p-4 space-y-3">
            <div class="flex justify-between items-center">
              <div class="font-bold text-amber-300">Pairing 2FA for: ${pendingRole}</div>
              <button id="btn-cancel-2fa" class="text-slate-400 hover:text-white">Cancel ✕</button>
            </div>

            <div class="flex flex-col sm:flex-row items-center gap-4">
              <div id="twofa-qr-box" class="bg-white p-2.5 rounded-lg inline-block"></div>
              <div class="flex-1 space-y-2 text-xs">
                <p class="text-slate-300"><strong>Step 1:</strong> Open your Authenticator app and scan this QR code (or tap <em>Enter a setup key</em> manually):</p>
                <div class="flex items-center gap-2">
                  <code class="bg-slate-900 border border-slate-700 px-2.5 py-1.5 rounded text-emerald-400 font-mono tracking-widest">${pendingSecret}</code>
                  <button id="btn-copy-secret" class="bg-slate-800 hover:bg-slate-700 border border-slate-700 px-2.5 py-1.5 rounded">Copy Key</button>
                </div>
                <p class="text-slate-300 pt-1"><strong>Step 2:</strong> Enter the 6-digit code shown on your phone to confirm pairing:</p>
                <div class="flex gap-2">
                  <input id="twofa-verify-input" type="text" maxlength="6" placeholder="123456"
                    class="w-32 text-center tracking-[0.25em] bg-slate-900 border border-slate-700 rounded px-2 py-1.5 text-white font-bold" />
                  <button id="btn-confirm-2fa" class="bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold px-3.5 py-1.5 rounded-lg">
                    Verify & Activate 2FA
                  </button>
                </div>
                <p id="twofa-verify-msg" class="text-rose-400 hidden"></p>
              </div>
            </div>
          </div>
        ` : ''}
      </div>`;

    // Render local in-browser QR code (secret never sent to any external server)
    if (pendingRole && pendingSecret) {
      const qrBox = container.querySelector('#twofa-qr-box');
      const uri = buildTotpOtpAuthUri({ secret: pendingSecret, role: pendingRole, issuer });
      if (typeof window.QRCode === 'function') {
        new window.QRCode(qrBox, { text: uri, width: 148, height: 148, correctLevel: window.QRCode.CorrectLevel.M });
      } else {
        qrBox.innerHTML = `<div class="text-slate-900 text-[10px] p-2 max-w-[148px]">QR library offline — use the Setup Key on the right.</div>`;
      }

      container.querySelector('#btn-cancel-2fa').addEventListener('click', () => {
        pendingRole = null;
        pendingSecret = null;
        draw();
      });

      container.querySelector('#btn-copy-secret').addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(pendingSecret);
          alert('Setup key copied!');
        } catch {
          prompt('Copy this Setup Key:', pendingSecret);
        }
      });

      container.querySelector('#btn-confirm-2fa').addEventListener('click', async () => {
        const code = container.querySelector('#twofa-verify-input').value.trim();
        const msgEl = container.querySelector('#twofa-verify-msg');
        const ok = await verifyTotpCode(pendingSecret, code);
        if (!ok) {
          msgEl.textContent = 'Code did not match. Check your phone clock and try the latest 6 digits.';
          msgEl.classList.remove('hidden');
          return;
        }
        try {
          const nextSecrets = { ...(appSettings.totp_secrets || {}), [pendingRole]: pendingSecret };
          const updated = await saveAppSettings({ totp_secrets: nextSecrets });
          appSettings = { ...appSettings, ...updated, totp_secrets: nextSecrets };
          if (typeof onSettingsUpdated === 'function') onSettingsUpdated(appSettings);
          alert(`2FA is now ACTIVE for ${pendingRole}!`);
          pendingRole = null;
          pendingSecret = null;
          draw();
        } catch (err) {
          msgEl.textContent = `Could not save 2FA: ${err.message}`;
          msgEl.classList.remove('hidden');
        }
      });
    }

    container.querySelectorAll('.btn-start-2fa').forEach((btn) => {
      btn.addEventListener('click', () => {
        pendingRole = btn.dataset.role;
        pendingSecret = generateTotpSecret(16);
        draw();
      });
    });

    container.querySelectorAll('.btn-disable-2fa').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const role = btn.dataset.role;
        if (!confirm(`Disable Authenticator 2FA for ${role}?`)) return;
        try {
          const nextSecrets = { ...(appSettings.totp_secrets || {}) };
          delete nextSecrets[role];
          const updated = await saveAppSettings({ totp_secrets: nextSecrets });
          appSettings = { ...appSettings, ...updated, totp_secrets: nextSecrets };
          if (typeof onSettingsUpdated === 'function') onSettingsUpdated(appSettings);
          alert(`2FA disabled for ${role}.`);
          draw();
        } catch (err) {
          alert(`Could not disable 2FA: ${err.message}`);
        }
      });
    });
  }

  draw();
}