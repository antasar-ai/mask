// The latest recovery key, kept in this browser so the next batch can continue on it without the user finding the
// file again. It holds the real names, as the downloaded file does: it stays on this device (IndexedDB, this site
// only), the done page says so, Forget removes it, and it removes itself KEEP_DAYS after it was saved. The download
// stays the copy to keep: clearing the site's data removes this one.

const DB = 'antasar-mask';
const STORE = 'keys';
const SLOT = 'latest';

/** Days a kept key stays without a new save. */
export const KEEP_DAYS = 90;

export interface StoredKey {
  name: string;
  bytes: ArrayBuffer;
  /** When it was saved, in ms. */
  saved: number;
}

export const expired = (k: Pick<StoredKey, 'saved'>, now = Date.now()) => now - k.saved > KEEP_DAYS * 864e5;

function open(): Promise<IDBDatabase> {
  return new Promise((done, fail) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE);
    r.onsuccess = () => done(r.result);
    r.onerror = () => fail(r.error);
  });
}

async function slot<T>(mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open();
  try {
    return await new Promise<T>((done, fail) => {
      const tx = db.transaction(STORE, mode);
      const r = run(tx.objectStore(STORE));
      tx.oncomplete = () => done(r.result);
      tx.onerror = tx.onabort = () => fail(tx.error ?? r.error);
    });
  } finally {
    db.close();
  }
}

/** Keeps the key; false where the browser stores nothing (a private window, storage switched off). */
export async function rememberKey(k: StoredKey): Promise<boolean> {
  try {
    await slot('readwrite', (s) => s.put(k, SLOT));
    return true;
  } catch {
    return false;
  }
}

/** The kept key, if there is one; one past its time is removed instead. */
export async function recallKey(): Promise<StoredKey | undefined> {
  try {
    const k = await slot<StoredKey | undefined>('readonly', (s) => s.get(SLOT));
    if (!k?.bytes || typeof k.saved !== 'number') return undefined;
    if (expired(k)) return void (await forgetKey());
    return k;
  } catch {
    return undefined;
  }
}

export async function forgetKey(): Promise<void> {
  try {
    await slot('readwrite', (s) => s.delete(SLOT));
  } catch {
    // nothing is stored where nothing can be
  }
}
