// ADR 0001: items, versions and cards live only in this browser's IndexedDB.
const DATABASE = "signed-before-you-go";
const STORE = "state";
const KEY = "app";

let opening: Promise<IDBDatabase | null> | null = null;
let closed = false;

function open(): Promise<IDBDatabase | null> {
  opening ??= new Promise((resolve) => {
    if (typeof indexedDB === "undefined") return resolve(null);
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => {
      const database = request.result;
      // Someone is deleting the data (clearing site data): let go and stop writing,
      // otherwise the next save would bring the deleted items back.
      database.onversionchange = () => {
        closed = true;
        database.close();
      };
      resolve(database);
    };
    request.onerror = () => resolve(null);
  });
  return opening;
}

function run<T>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest<T>): Promise<T | undefined> {
  return open().then((database) => new Promise((resolve) => {
    if (!database || closed) return resolve(undefined);
    const request = work(database.transaction(STORE, mode).objectStore(STORE));
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => resolve(undefined);
  }));
}

export function loadSaved(): Promise<unknown> {
  return run("readonly", (store) => store.get(KEY));
}

export function save(state: unknown): Promise<unknown> {
  return run("readwrite", (store) => store.put(state, KEY));
}
