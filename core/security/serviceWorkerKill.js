// core/security/serviceWorkerKill.js
//
// Nothing under /api/ is a service worker. Until 13/12/2026 the asset proxies
// (/api/proxy?url=, /api/proxy/ext/, /api/cache-image, and image/audio with a
// copied content type) answered same-origin JavaScript from any host, so a
// single XSS could register one with scope /api/ — in front of
// /api/auth/callback/* (OAuth codes, magic links) for good. Answering 403 to the
// browser's update check does not remove it: a failed update keeps the old
// worker. Answering a worker that unregisters itself does, the next time the
// browser checks (any navigation into its scope, or registration.update()).
//
// Browsers mark that fetch with `Service-Worker: script` (registration and
// update checks) and Sec-Fetch-Dest: serviceworker. Edge-safe: no imports.

export const SERVICE_WORKER_KILL_SWITCH = `// This URL never serves a service worker. One registered from here earlier removes itself.
self.addEventListener('install', function () { self.skipWaiting(); });
self.addEventListener('activate', function (event) {
  event.waitUntil((async function () {
    try { await self.registration.unregister(); } catch (e) {}
    try {
      var clients = await self.clients.matchAll({ type: 'window' });
      clients.forEach(function (client) { try { client.navigate(client.url).catch(function () {}); } catch (e) {} });
    } catch (e) {}
  })());
});
`;

/** Is this the browser fetching a service worker script (registration or update)? */
export function isServiceWorkerScriptRequest(headers) {
  if (!headers?.get) return false;
  if (headers.get('service-worker') !== null) return true;
  return (headers.get('sec-fetch-dest') || '').trim().toLowerCase() === 'serviceworker';
}

export function serviceWorkerKillSwitchResponse() {
  return new Response(SERVICE_WORKER_KILL_SWITCH, {
    status: 200,
    headers: {
      'Content-Type': 'application/javascript; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
