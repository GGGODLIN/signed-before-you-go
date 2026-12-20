// ADR 0001: items, versions and cards live only in this browser's IndexedDB.
const DATABASE = "signed-before-you-go";
const STORE = "state";
const KEY = "app";

export type Snapshot = { state: unknown; revision: number };
type SaveResult = { status: "saved"; revision: number } | { status: "conflict"; snapshot: Snapshot };

let opening: Promise<IDBDatabase | null> | null = null;
let closed = false;

function open(): Promise<IDBDatabase | null> {
  opening ??= new Promise((resolve) => {
    try {
      if (typeof indexedDB === "undefined") return resolve(null);
      const request = indexedDB.open(DATABASE, 1);
      let blocked = false;
      request.onupgradeneeded = () => request.result.createObjectStore(STORE);
      request.onsuccess = () => {
        const database = request.result;
        if (blocked) {
          database.close();
          return;
        }
        // If site data is being cleared, releasing this connection also prevents a later save from restoring it.
        database.onversionchange = () => {
          closed = true;
          database.close();
        };
        resolve(database);
      };
      request.onerror = () => resolve(null);
      request.onblocked = () => { blocked = true; resolve(null); };
    } catch {
      resolve(null);
    }
  });
  return opening;
}

async function transact<T>(
  mode: IDBTransactionMode,
  work: (store: IDBObjectStore, ready: (value: T) => void) => void,
): Promise<T | null> {
  const database = await open();
  if (!database || closed) return null;
  return new Promise((resolve) => {
    try {
      const tx = database.transaction(STORE, mode);
      let result: T | null = null;
      tx.oncomplete = () => resolve(result);
      tx.onabort = () => resolve(null);
      work(tx.objectStore(STORE), (value) => { result = value; });
    } catch {
      resolve(null);
    }
  });
}

function snapshot(state: unknown): Snapshot {
  const revision = state && typeof state === "object" && "revision" in state ? state.revision : null;
  return { state, revision: typeof revision === "number" && Number.isSafeInteger(revision) && revision >= 0 ? revision : 0 };
}

export function loadSaved(): Promise<Snapshot | null> {
  return transact("readonly", (store, ready) => {
    const read = store.get(KEY);
    read.onsuccess = () => ready(snapshot(read.result));
  });
}

export function save(state: object, expectedRevision: number): Promise<SaveResult | null> {
  return transact("readwrite", (store, ready) => {
    const read = store.get(KEY);
    read.onsuccess = () => {
      const previous = snapshot(read.result);
      if (previous.revision !== expectedRevision) {
        ready({ status: "conflict", snapshot: previous });
        return;
      }
      const revision = expectedRevision + 1;
      try {
        const write = store.put({ ...state, revision }, KEY);
        write.onsuccess = () => ready({ status: "saved", revision });
      } catch {
        store.transaction.abort();
      }
    };
  });
}
