// Detects USB HID barcode scanner bursts (<45ms per character ending with Enter)
export function initBarcodeScanner(onBarcodeScan, maxIntervalMs = 45) {
  let buffer = '';
  let lastKeyTime = 0;

  const handler = (e) => {
    const now = performance.now();
    if (now - lastKeyTime > maxIntervalMs) {
      buffer = '';
    }
    lastKeyTime = now;

    if (e.key === 'Enter') {
      if (buffer.length >= 3) {
        e.preventDefault();
        const code = buffer.trim();
        buffer = '';
        onBarcodeScan(code);
        window.dispatchEvent(new CustomEvent('vtel:barcode-scanned', { detail: { code } }));
      }
      buffer = '';
      return;
    }

    if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      buffer += e.key;
    }
  };

  window.addEventListener('keydown', handler);
  return () => window.removeEventListener('keydown', handler);
}