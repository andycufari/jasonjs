// node --import ./tests/unit/support/alias-loader.mjs tests/unit/service-worker-kill.test.mjs
//
// A service worker registered through the old asset proxies (scope /api/)
// survives the fix: when the browser checks for an update it gets a 403 and keeps
// the old worker. Now any service-worker script fetch under /api/ — registration
// or update check, on any path, including routes that no longer exist — gets a
// worker that unregisters itself.
import assert from 'node:assert/strict';
import vm from 'node:vm';

process.env.NODE_ENV = 'production';
const { NextRequest } = await import('next/server');
const { middleware } = await import('../../middleware.js');
const { SERVICE_WORKER_KILL_SWITCH } = await import('../../core/security/serviceWorkerKill.js');

let ip = 1;
const call = (path, headers = {}, host = 'site.example.org') => middleware(new NextRequest(`https://${host}${path}`, {
  headers: { host, 'cf-connecting-ip': `198.51.98.${ip++}`, 'user-agent': 'Mozilla/5.0', ...headers },
}));

const SW_FETCHES = [
  { 'service-worker': 'script', 'sec-fetch-dest': 'serviceworker' },  // what Chrome/Firefox send
  { 'service-worker': 'script' },
  { 'sec-fetch-dest': 'serviceworker' },
];

// 1. Every path a worker could have been planted on.
for (const path of [
  '/api/proxy?url=https%3A%2F%2Fevil.example%2Fsw.js',
  '/api/proxy?url=https%3A%2F%2Fevil.example%2Fsw.js&sig=whatever',
  '/api/proxy/ext/evil.example/sw.js',
  '/api/cache-image?url=https%3A%2F%2Fevil.example%2Fsw.js%3Fnotion.so',   // route deleted 13/12
  '/api/proxy/image?url=https%3A%2F%2Fevil.example%2Fsw.js%3Fs3.amazonaws.com',
  '/api/proxy/audio?url=https%3A%2F%2Fevil.example%2Fsw.js',
  '/api/some-function?cb=x',
]) {
  for (const headers of SW_FETCHES) {
    const res = await call(path, headers);
    assert.equal(res.status, 200, `${path} ${JSON.stringify(headers)}: ${res.status}`);
    assert.match(res.headers.get('content-type'), /^application\/javascript/);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(await res.text(), SERVICE_WORKER_KILL_SWITCH);
  }
}

// 2. Ordinary requests are untouched (no kill switch body).
for (const [path, headers] of [
  ['/api/proxy?url=https%3A%2F%2Fv8.js-dos.com%2Flatest%2Fjs-dos.css', { 'sec-fetch-dest': 'style' }],
  ['/api/health', {}],
  ['/api/proxy/ext/v8.js-dos.com/latest/wdosbox.js', { 'sec-fetch-dest': 'worker' }],  // js-dos workers
]) {
  const res = await call(path, headers);
  const body = res.headers.get('content-type')?.includes('javascript') ? await res.text() : '';
  assert.notEqual(body, SERVICE_WORKER_KILL_SWITCH, `${path} is not answered with the kill switch`);
}

// 3. Pages are not under /api/: a site's own worker (if any) is not touched.
{
  const res = await call('/sw.js', SW_FETCHES[0]);
  const body = res.headers.get('content-type')?.includes('javascript') ? await res.text() : '';
  assert.notEqual(body, SERVICE_WORKER_KILL_SWITCH);
}

// 4. The worker itself: on activate it unregisters and reloads the windows it controls.
{
  const listeners = {};
  let unregistered = 0;
  let skipped = 0;
  const navigated = [];
  const waits = [];
  const self = {
    addEventListener: (type, fn) => { listeners[type] = fn; },
    skipWaiting: () => { skipped++; return Promise.resolve(); },
    registration: { unregister: async () => { unregistered++; return true; } },
    clients: {
      matchAll: async () => [
        { url: 'https://site.example.org/api/auth/callback/google?code=x', navigate: async (u) => { navigated.push(u); } },
        { url: 'https://site.example.org/api/x', navigate: () => Promise.reject(new TypeError('not controlled')) },
      ],
    },
  };
  vm.runInNewContext(SERVICE_WORKER_KILL_SWITCH, { self });
  assert.equal(typeof listeners.fetch, 'undefined', 'no fetch handler: nothing is intercepted');
  listeners.install({});
  assert.equal(skipped, 1, 'activates at once');
  listeners.activate({ waitUntil: (p) => waits.push(p) });
  await Promise.all(waits);
  assert.equal(unregistered, 1, 'unregisters itself');
  assert.deepEqual(navigated, ['https://site.example.org/api/auth/callback/google?code=x']);
}

console.log('ok — service-worker-kill');
