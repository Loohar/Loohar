// Storage interface (async): put(job), get(key), getAll(), delete(key).
// Records are plain JSON objects keyed by `key`.

export function createMemoryPrintStore() {
  const map = new Map();
  return {
    async put(job) { map.set(job.key, structuredClone(job)); },
    async get(key) { const v = map.get(key); return v ? structuredClone(v) : null; },
    async getAll() { return [...map.values()].map((v) => structuredClone(v)); },
    async delete(key) { map.delete(key); }
  };
}

// Durable store on IndexedDB, the same mechanism the POS already uses for offline sales
// (apps/web/src/apps/pos/offlineStorage.js). Separate database so it cannot disturb offline sales.
const DB_NAME = "loohar-print-queue-v1";
const DB_VERSION = 1;
const STORE = "printJobs";

function reqResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("IndexedDB request failed."));
  });
}
function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error || new Error("IndexedDB transaction aborted."));
    tx.onerror = () => reject(tx.error || new Error("IndexedDB transaction failed."));
  });
}

export function createIndexedDbPrintStore(indexedDb = globalThis.indexedDB) {
  let dbPromise = null;
  function open() {
    if (!indexedDb?.open) return Promise.reject(new Error("Durable print storage is unavailable."));
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        const request = indexedDb.open(DB_NAME, DB_VERSION);
        request.onupgradeneeded = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: "key" });
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => { dbPromise = null; reject(request.error || new Error("Print storage could not be opened.")); };
      });
    }
    return dbPromise;
  }
  return {
    async put(job) {
      const db = await open();
      const tx = db.transaction(STORE, "readwrite");
      tx.objectStore(STORE).put(job);
      await txDone(tx);
    },
    async get(key) {
      const db = await open();
      const tx = db.transaction(STORE, "readonly");
      const value = await reqResult(tx.objectStore(STORE).get(key));
      return value || null;
    },
    async getAll() {
      const db = await open();
      const tx = db.transaction(STORE, "readonly");
      return (await reqResult(tx.objectStore(STORE).getAll())) || [];
    },
    async delete(key) {
      const db = await open();
      const tx = db.transaction(STORE, "readwrite");
      tx.objectStore(STORE).delete(key);
      await txDone(tx);
    }
  };
}
