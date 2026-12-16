import { saveAppSettings } from '../modules/settings.js';

const ROLES_2FA = [
  { key: 'ADMIN', label: 'Super Admin (PIN 1234)' },
  { key: 'DELEGATE_ACCOUNTANT', label: 'Delegate Accountant (PIN 3333)' },
  { key: 'ACCOUNTANT', label: 'Auditor / Accountant (PIN 2222)' },
  { key: 'COUNTER', label: 'Counter Terminal (PIN 1111)' }
];

function generateBase32Secret(length = 20) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < length; i++) {
    out += alphabet[bytes[i] % alphabet.length];
  }
  return out;
}

export function renderTwoFaSetupPanel(mountEl, { appSettings = {}, onSettingsUpdated }) {
  if (!mountEl) return;

  let secrets = { ...(appSettings.totp_secrets || {}) };
  let activeSetupRole = null;
  let pendingSecret = '';

  function render() {
    const shopLabel = encodeURIComponent(appSettings.shop_name || 'VTEL-POS');

    mountEl.innerHTML = `
      <div class="section-box space-y-3">
        <div>
          <h3 class="font-bold text-slate-700 dark:text-slate-200">Authenticator App 2FA (TOTP) Security</h3>
          <p class="text-[11px] text-slate-500">Pair Google Authenticator / Microsoft Authenticator per role for offline-capable 6-digit 2FA.</p>
        </div>

        <div class="table-shell overflow-x-auto">
          <table class="text-xs text-left">
            <thead>
              <tr>
                <th>Role / Login</th>
                <th>2FA Status</th>
                <th class="text-right">Actions</th>
              </tr>
            </thead>
            <tbody>
              ${ROLES_2FA.map((r) => {
                const sec = secrets[r.key] || secrets[r.key.toLowerCase()];
                const enabled = Boolean(sec && String(sec).trim());
                return `
                  <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/50">
                    <td class="font-semibold">${r.label}</td>
                    <td>
                      <span class="px-2 py-0.5 rounded text-[10px] font-bold border ${
                        enabled
                          ? 'bg-emerald-50 text-emerald-700 border-emerald-300 dark:bg-emerald-950 dark:text-emerald-300 dark:border-emerald-800'
                          : 'surface-muted text-slate-500'
                      }">${enabled ? 'ENABLED' : 'OFF (PIN ONLY)'}</span>
                    </td>
                    <td class="text-right whitespace-nowrap space-x-1">
                      ${
                        enabled
                          ? `<button data-role="${r.key}" type="button" class="tfa-view surface-muted px-2 py-1 rounded font-semibold">View Key</button>
                             <button data-role="${r.key}" type="button" class="tfa-disable surface-muted px-2 py-1 rounded font-semibold text-rose-700 dark:text-rose-300">Disable</button>`
                          : `<button data-role="${r.key}" type="button" class="tfa-setup bg-indigo-600 hover:bg-indigo-700 text-white px-2.5 py-1 rounded font-semibold">Setup 2FA</button>`
                      }
                    </td>
                  </tr>`;
              }).join('')}
            </tbody>
          </table>
        </div>

        ${
          activeSetupRole
            ? `<div class="surface-card rounded-xl p-4 space-y-3 border-2 border-indigo-300 dark:border-indigo-700">
                <div class="flex justify-between items-center">
                  <div class="font-bold text-indigo-600 dark:text-indigo-400">Pair Authenticator App for ${activeSetupRole}</div>
                  <button id="tfa-cancel-setup" type="button" class="surface-muted px-2 py-1 rounded text-[11px] font-semibold">Cancel</button>
                </div>
                <div class="grid grid-cols-1 sm:grid-cols-2 gap-3 items-center">
                  <div id="tfa-qr-box" class="bg-white p-3 rounded-lg border border-slate-300 inline-flex items-center justify-center w-fit mx-auto"></div>
                  <div class="space-y-2">
                    <div class="text-[11px] text-slate-500">1. Scan the QR code in your Authenticator app, or enter this Setup Key manually:</div>
                    <div class="surface-muted p-2 rounded font-mono font-bold text-xs select-all break-all">${pendingSecret}</div>
                    <div class="text-[11px] text-slate-500">2. Click Save to activate 2FA for <strong>${activeSetupRole}</strong>:</div>
                    <button id="tfa-confirm-save" type="button" class="w-full bg-indigo-600 hover:bg-indigo-700 text-white font-bold py-2 rounded-lg">
                      Activate 2FA for ${activeSetupRole}
                    </button>
                  </div>
                </div>
              </div>`
            : ''
        }
      </div>`;

    if (activeSetupRole && pendingSecret) {
      const qrEl = document.getElementById('tfa-qr-box');
      const uri = `otpauth://totp/${shopLabel}:${encodeURIComponent(activeSetupRole)}?secret=${pendingSecret}&issuer=${shopLabel}`;
      if (qrEl && typeof globalThis.QRCode === 'function') {
        qrEl.innerHTML = '';
        new globalThis.QRCode(qrEl, { text: uri, width: 140, height: 140 });
      } else if (qrEl) {
        qrEl.innerHTML = `<span class="text-[11px] text-slate-600 p-2">Use manual key on right</span>`;
      }
    }

    mountEl.querySelectorAll('.tfa-setup').forEach((b) =>
      b.addEventListener('click', () => {
        activeSetupRole = b.dataset.role;
        pendingSecret = generateBase32Secret(20);
        render();
      })
    );

    mountEl.querySelectorAll('.tfa-view').forEach((b) =>
      b.addEventListener('click', () => {
        const role = b.dataset.role;
        const sec = secrets[role] || secrets[role.toLowerCase()] || '';
        alert(`2FA Secret Key for ${role}:\n\n${sec}\n\nKeep this key private.`);
      })
    );

    mountEl.querySelectorAll('.tfa-disable').forEach((b) =>
      b.addEventListener('click', async () => {
        const role = b.dataset.role;
        if (!confirm(`Disable 2FA Authenticator check for ${role}?`)) return;
        delete secrets[role];
        delete secrets[role.toLowerCase()];
        const saved = await saveAppSettings({ totp_secrets: secrets });
        if (typeof onSettingsUpdated === 'function') onSettingsUpdated({ ...appSettings, ...saved, totp_secrets: secrets });
        render();
      })
    );

    document.getElementById('tfa-cancel-setup')?.addEventListener('click', () => {
      activeSetupRole = null;
      pendingSecret = '';
      render();
    });

    document.getElementById('tfa-confirm-save')?.addEventListener('click', async () => {
      secrets[activeSetupRole] = pendingSecret;
      const saved = await saveAppSettings({ totp_secrets: secrets });
      if (typeof onSettingsUpdated === 'function') onSettingsUpdated({ ...appSettings, ...saved, totp_secrets: secrets });
      activeSetupRole = null;
      pendingSecret = '';
      alert('2FA Authenticator enabled!');
      render();
    });
  }

  render();
}