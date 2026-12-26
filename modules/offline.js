// Cache snapshots separately from durable intent. An evicted snapshot must
// never remove an unacknowledged purchase. Each intent has its own key so
// simultaneous tabs cannot replace a shared read-modify-write queue.
const database = new Promise((resolve, reject) => {
  const request = indexedDB.open('wishclaw-offline', 1);
  request.onupgradeneeded = () => request.result.createObjectStore('snapshots');
  request.onerror = () => reject(request.error);
  request.onsuccess = () => resolve(request.result);
});
database.catch(() => {}); // report unavailable storage when used
export async function cache(account, value) {
  const db = await database;
  return new Promise((resolve, reject) => {
    const tx = db.transaction('snapshots', value === undefined ? 'readonly' : 'readwrite');
    const store = tx.objectStore('snapshots');
    const request =
      value === undefined
        ? store.get(account)
        : value === null
          ? store.delete(account)
          : store.put(value, account);
    tx.oncomplete = () => resolve(request.result);
    tx.onabort = () => reject(tx.error);
  });
}
export function outbox(account) {
  const prefix = 'wishclaw:operation:' + account + ':';
  return {
    prefix,
    read() {
      return Object.keys(localStorage)
        .filter((k) => k.startsWith(prefix))
        .map((k) => JSON.parse(localStorage.getItem(k)))
        .filter(Boolean)
        .sort((a, b) => a.request.time.localeCompare(b.request.time));
    },
    save(entry) {
      localStorage.setItem(prefix + entry.id, JSON.stringify(entry));
    },
    remove(id) {
      localStorage.removeItem(prefix + id);
    },
  };
}
export async function installShell() {
  if (!navigator.serviceWorker) throw Error('Service workers unavailable');
  // A browser reopening the cached shell while offline can reject registration
  // before reconnect. Use the active controller that served this navigation.
  if (!navigator.onLine && navigator.serviceWorker.controller) return;
  const registration = await navigator.serviceWorker.register('./sw.js');
  if (registration.installing) {
    const worker = registration.installing;
    await new Promise((resolve, reject) => {
      worker.onstatechange = () => {
        if (worker.state === 'activated') resolve();
        if (worker.state === 'redundant') reject(Error('Offline installation failed'));
      };
    });
  }
  await navigator.serviceWorker.ready;
}
