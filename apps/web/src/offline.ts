// The page's side of the service worker (sw.ts): register it, and ask it to store the rest of the app once the
// user starts on a folder. Production builds only: the dev server has no sw.js.

const BASE = import.meta.env.BASE_URL;

export function registerOffline() {
  if (!import.meta.env.PROD || !('serviceWorker' in navigator)) return;
  addEventListener('load', () => void navigator.serviceWorker.register(`${BASE}sw.js`, { scope: BASE }).catch(() => undefined));
}

/** Stores every file of the app in the browser, not only those the first page needs: from then on the page reloads
 * and masks with the network off. Repeating it costs nothing; files already stored are skipped. */
export function warmOffline() {
  if (!import.meta.env.PROD || !('serviceWorker' in navigator)) return;
  void navigator.serviceWorker.ready.then((r) => r.active?.postMessage('warm'));
}
