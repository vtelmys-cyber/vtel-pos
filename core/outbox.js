import { supabase, isConfigured } from '../config/supabase.js';

const DB_NAME = 'vtel_pos_offline_db';
const DB_VERSION = 1;

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains('catalog')) db.createObjectStore('catalog', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('customers')) db.createObjectStore('customers', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('outbox')) db.createObjectStore('outbox', { keyPath: 'client_txn_uuid' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

// Cache staff-safe views ONLY (never Khata balances, costs, or pawn records)
export async function cacheSafeCatalog(items) {
  const db = await openDB();
  const tx = db.transaction('catalog', 'readwrite');
  const store = tx.objectStore('catalog');
  store.clear();
  for (const item of items) store.put(item);
  return new Promise((res, rej) => { tx.oncomplete = () => res(true); tx.onerror = () => rej(tx.error); });
}

export async function getCachedCatalog() {
  const db = await openDB();
  return new Promise((res, rej) => {
    const req = db.transaction('catalog', 'readonly').objectStore('catalog').getAll();
    req.onsuccess = () => res(req.result || []);
    req.onerror = () => rej(req.error);
  });
}

export async function cacheSafeCustomers(customers) {
  const db = await openDB();
  const tx = db.transaction('customers', 'readwrite');
  const store = tx.objectStore('customers');
  store.clear();
  for (const c of customers) store.put(c);
  return new Promise((res, rej) => { tx.oncomplete = () => res(true); tx.onerror = () => rej(tx.error); });
}

export async function getCachedCustomers() {
  const db = await openDB();
  return new Promise((res, rej) => {
    const req = db.transaction('customers', 'readonly').objectStore('customers').getAll();
    req.onsuccess = () => res(req.result || []);
    req.onerror = () => rej(req.error);
  });
}

// Queue offline sale event with idempotency UUID
export async function queueOfflineSale(salePayload) {
  const db = await openDB();
  const record = {
    ...salePayload,
    client_txn_uuid: salePayload.client_txn_uuid || crypto.randomUUID(),
    queued_at: new Date().toISOString()
  };
  const tx = db.transaction('outbox', 'readwrite');
  tx.objectStore('outbox').put(record);
  return new Promise((res, rej) => {
    tx.oncomplete = () => res(record);
    tx.onerror = () => rej(tx.error);
  });
}

export async function getPendingOutbox() {
  const db = await openDB();
  return new Promise((res, rej) => {
    const req = db.transaction('outbox', 'readonly').objectStore('outbox').getAll();
    req.onsuccess = () => res(req.result || []);
    req.onerror = () => rej(req.error);
  });
}

export async function flushOutbox(rpcExecutor = null) {
  const pending = await getPendingOutbox();
  if (!pending.length) return { synced: 0, failed: 0 };

  let synced = 0;
  let failed = 0;

  for (const item of pending) {
    try {
      if (rpcExecutor) {
        await rpcExecutor(item);
      } else if (supabase && isConfigured() && navigator.onLine) {
        const { error } = await supabase.rpc('process_dual_track_sale', {
          p_customer_id: item.p_customer_id,
          p_cash_paid: item.p_cash_paid,
          p_upi_paid: item.p_upi_paid,
          p_neft_paid: item.p_neft_paid,
          p_neft_utr: item.p_neft_utr,
          p_points_redeemed: item.p_points_redeemed,
          p_invoice_discount: item.p_invoice_discount,
          p_bill_type: item.p_bill_type || 'SALE',
          p_items: item.p_items,
          p_client_txn_uuid: item.client_txn_uuid
        });
        if (error) throw error;
      } else {
        continue;
      }

      const db = await openDB();
      const tx = db.transaction('outbox', 'readwrite');
      tx.objectStore('outbox').delete(item.client_txn_uuid);
      await new Promise((r) => { tx.oncomplete = r; });
      synced++;
    } catch {
      failed++;
    }
  }

  return { synced, failed };
}
