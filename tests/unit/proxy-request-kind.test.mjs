// node --import ./tests/unit/support/alias-loader.mjs tests/unit/proxy-request-kind.test.mjs
//
// /api/proxy?url= answers same-origin JavaScript from other hosts. Registered as
// a service worker it would control the site's /api/ scope for good, so the proxy
// only serves subresources: no `Service-Worker` header, and Sec-Fetch-Dest (when
// the browser sends it) must be script, style, font or empty. No network: the
// target is https://127.0.0.1, which the proxy refuses anyway (blocked_address),
// so a request that gets past the kind check says so in the error.
import assert from 'node:assert/strict';

const generic = await import('../../app/api/proxy/route.js');
const ext = await import('../../app/api/proxy/[...path]/route.js');

// Signed like the renderer does (tests/unit/proxy-signature.test.mjs), so the
// kind check is the only thing that can refuse before the outbound call.
const { signedProxyPath } = await import('../../core/security/proxySignature.js');
const get = (headers) => generic.GET(new Request(`https://example.org${signedProxyPath('https://127.0.0.1/x.js', 'example.org')}`, { headers: { host: 'example.org', ...headers } }));
const errorOf = async (res) => (await res.json()).error || '';

for (const [headers, label] of [
  [{ 'service-worker': 'script' }, 'Service-Worker header'],
  [{ 'service-worker': 'script', 'sec-fetch-dest': 'script' }, 'Service-Worker header with dest script'],
  [{ 'sec-fetch-dest': 'serviceworker' }, 'dest serviceworker'],
  [{ 'sec-fetch-dest': 'document' }, 'dest document (opened in a tab)'],
  [{ 'sec-fetch-dest': 'iframe' }, 'dest iframe'],
  [{ 'sec-fetch-dest': 'worker' }, 'dest worker'],
  [{ 'sec-fetch-dest': 'sharedworker' }, 'dest sharedworker'],
  [{ 'sec-fetch-dest': 'object' }, 'dest object'],
]) {
  const res = await get(headers);
  assert.equal(res.status, 403, `${label}: ${res.status}`);
  assert.match(await errorOf(res), /Not allowed for this request/, label);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
}

for (const dest of ['script', 'style', 'font', 'empty', '']) {
  const res = await get(dest ? { 'sec-fetch-dest': dest } : {});
  assert.match(await errorOf(res), /blocked_address/, `dest "${dest}" gets past the kind check`);
}

// ext/: never as a service worker; ordinary workers are fine (js-dos).
const extGet = (segments, headers) => ext.GET(
  new Request(`https://example.org/api/proxy/${segments.join('/')}`, { headers: { host: 'example.org', ...headers } }),
  { params: Promise.resolve({ path: segments }) }
);
const html = ['ext', 'v8.js-dos.com', 'latest', 'index.html'];
assert.equal((await extGet(html, { 'service-worker': 'script' })).status, 403, 'ext: Service-Worker');
assert.equal((await extGet(html, { 'sec-fetch-dest': 'serviceworker' })).status, 403, 'ext: dest serviceworker');
assert.equal((await extGet(html, { 'sec-fetch-dest': 'worker' })).status, 415, 'ext: worker gets past the kind check');

console.log('ok — proxy-request-kind');
