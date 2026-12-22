// Adds the COOP/COEP headers GitHub Pages can't send, so SharedArrayBuffer (threaded WASM) works.
if (typeof window === 'undefined') {
  self.addEventListener('install', () => self.skipWaiting());
  self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
  self.addEventListener('fetch', e => {
    const r = e.request;
    if (r.cache === 'only-if-cached' && r.mode !== 'same-origin') return;
    e.respondWith(fetch(r).then(res => {
      if (res.status === 0) return res;
      const h = new Headers(res.headers);
      h.set('Cross-Origin-Embedder-Policy', 'require-corp');
      h.set('Cross-Origin-Opener-Policy', 'same-origin');
      h.set('Cross-Origin-Resource-Policy', 'same-origin');
      return new Response(res.body, {status: res.status, statusText: res.statusText, headers: h});
    }));
  });
} else if (!window.crossOriginIsolated && window.isSecureContext && navigator.serviceWorker) {
  navigator.serviceWorker.register(document.currentScript.src).then(reg => {
    const reload = () => {
      if (!sessionStorage.getItem('coiReloaded')) { sessionStorage.setItem('coiReloaded', '1'); location.reload(); }
    };
    if (navigator.serviceWorker.controller) reload();
    else reg.addEventListener('updatefound', () => reg.installing.addEventListener('statechange', function () {
      if (this.state === 'activated') reload();
    }));
  });
} else if (window.crossOriginIsolated) {
  sessionStorage.removeItem('coiReloaded');
}
