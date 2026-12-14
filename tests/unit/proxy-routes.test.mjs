// node --import ./tests/unit/support/alias-loader.mjs tests/unit/proxy-routes.test.mjs
//
// The asset proxies answer from each site's own origin. Before this test:
//   /api/proxy/ext/<any host>/<path>  served any page of the internet as text/html (XSS on every site),
//     with Access-Control-Allow-Origin: * and one cache shared by all hosts;
//   /api/proxy/image and /audio accepted any URL that merely CONTAINED "s3.amazonaws.com"
//     and copied the upstream content type (text/html too).
// No network here: every case is refused before the outbound call.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// The image/audio routes create their disk cache in cwd at import time.
process.chdir(mkdtempSync(path.join(tmpdir(), 'proxy-routes-')));

const policy = await import('../../core/security/proxyPolicy.js');
const ext = await import('../../app/api/proxy/[...path]/route.js');
const generic = await import('../../app/api/proxy/route.js');
const image = await import('../../app/api/proxy/image/route.js');
const audio = await import('../../app/api/proxy/audio/route.js');

const req = (url, headers = {}) => new Request(url, { headers: { host: new URL(url).host, ...headers } });
const extGet = (segments, host = 'cm64.io') =>
  ext.GET(req(`https://${host}/api/proxy/${segments.join('/')}`), { params: Promise.resolve({ path: segments }) });

function assertSafeHeaders(res, label) {
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff', `${label}: nosniff`);
  assert.equal(res.headers.get('access-control-allow-origin'), null, `${label}: no ACAO`);
  assert.ok(!/text\/html|svg/i.test(res.headers.get('content-type') || ''), `${label}: not html/svg (${res.headers.get('content-type')})`);
}

// ---- policy -------------------------------------------------------------
assert.equal(policy.isExtHostAllowed('v8.js-dos.com'), true);
assert.equal(policy.isExtHostAllowed('V8.JS-DOS.COM.'), true);
for (const h of ['example.com', 'evil.com', 'v8.js-dos.com.evil.com', 'evil.com@v8.js-dos.com', 'v8.js-dos.com:8443', '', null]) {
  assert.equal(policy.isExtHostAllowed(h), false, `ext host refused: ${h}`);
}
assert.deepEqual(policy.extProxyHosts({ PROXY_EXT_ALLOWED_HOSTS: ' cdn.example.org , bad host, 10.0.0.1, x' }), ['v8.js-dos.com', 'cdn.example.org']);
assert.equal(policy.isExtHostAllowed('cdn.example.org', { PROXY_EXT_ALLOWED_HOSTS: 'cdn.example.org' }), true);

for (const p of ['/x.html', '/x.htm', '/x.svg', '/x.xml', '/x.xhtml', '/', '/index', '/x.js.html']) {
  assert.equal(policy.assetExtension(p), null, `no type for ${p}`);
}
assert.equal(policy.assetExtension('/latest/emulators/wdosbox.wasm'), '.wasm');
assert.equal(policy.assetExtension('/LATEST/JS-DOS.CSS'), '.css');

// Known buckets only (tests/unit/media-limits.test.mjs has the rest).
for (const u of ['https://prod-files-secure.s3.us-west-2.amazonaws.com/x', 'https://cm64-ss-public.s3.amazonaws.com/x',
  'https://s3.amazonaws.com/cm64-ss-public/x', 'https://s3.us-west-2.amazonaws.com/secure.notion-static.com/x',
  'https://s3-us-west-2.amazonaws.com/secure.notion-static.com/x', 'https://file.notion.so/x', 'https://www.notion.so/x',
  'https://notion.so/x', 'https://storage.tally.so/x']) {
  assert.equal(policy.isMediaUrlAllowed(u), true, `media url ok: ${u}`);
}
for (const h of ['evil.com', 's3.amazonaws.com.evil.com', 'evils3.amazonaws.com', 'notion.so.evil.com', 'evilnotion.so',
  'tally.so', 'ec2-1-2-3-4.compute-1.amazonaws.com', '169.254.169.254', 's3.amazonaws.com']) {
  assert.equal(policy.isMediaUrlAllowed(`https://${h}/x`), false, `media host refused: ${h}`);
}

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const polyglot = Buffer.concat([PNG, Buffer.from('<html><script>alert(document.domain)</script>')]);
assert.equal(policy.imageContentType(polyglot, 'text/html'), 'image/png', 'type comes from the bytes, not the header');
assert.equal(policy.imageContentType(Buffer.from('<html><script>alert(1)</script></html>'), 'image/png'), null, 'html is not an image');
assert.equal(policy.imageContentType(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'), 'image/svg+xml'), 'image/svg+xml');
assert.equal(policy.imageContentType(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'), 'text/html'), null, 'svg only if declared');
assert.equal(policy.imageContentType(Buffer.from('<html><svg></svg></html>'), 'image/svg+xml'), null, 'html that mentions <svg>');
assert.match(policy.proxySecurityHeaders('image/svg+xml')['Content-Security-Policy'], /sandbox/);
assert.match(policy.proxySecurityHeaders('image/svg+xml')['Content-Disposition'], /^attachment/, 'svg opened directly downloads');
assert.equal(policy.proxySecurityHeaders('image/png')['Content-Disposition'], undefined);
assert.equal(policy.proxySecurityHeaders('application/javascript')['Content-Security-Policy'], undefined);

const detect = () => 'audio/mpeg';
assert.equal(policy.audioContentType('text/html; charset=utf-8', Buffer.alloc(16), detect), 'audio/mpeg');
assert.equal(policy.audioContentType('image/svg+xml', Buffer.alloc(16), detect), 'audio/mpeg');
assert.equal(policy.audioContentType('audio/ogg', Buffer.alloc(16), detect), 'audio/ogg');

{
  const a = req('https://cm64.io/x');
  const b = req('https://example.com/x');
  assert.notEqual(policy.proxyCacheKey(a, 'https://v8.js-dos.com/x.js'), policy.proxyCacheKey(b, 'https://v8.js-dos.com/x.js'), 'cache per site');
  const cache = policy.createAssetCache({ maxBytes: 10, maxEntryBytes: 6 });
  assert.equal(cache.set('a', Buffer.alloc(7), 't'), false, 'entry too big');
  cache.set('a', Buffer.alloc(5), 't');
  cache.set('b', Buffer.alloc(5), 't');
  cache.set('c', Buffer.alloc(5), 't');
  assert.equal(cache.get('a'), null, 'oldest evicted');
  assert.ok(cache.get('c'));
  assert.ok(cache.bytes <= 10);
}

// ---- /api/proxy/ext ------------------------------------------------------
for (const [segments, status, label] of [
  [['ext', 'example.com'], 404, 'the audit URL'],
  [['ext', 'example.com', 'x.js'], 404, 'host not allowed'],
  [['ext', 'evil.com', 'payload.html'], 404, 'third-party html'],
  [['ext', '169.254.169.254', 'latest', 'meta-data', 'x.json'], 404, 'IMDS'],
  [['ext', 'localhost', 'x.js'], 404, 'localhost'],
  [['https:', 'example.com', 'x.html'], 404, 'old https:/ form'],
  [['ext'], 404, 'no host'],
  [['ext', 'v8.js-dos.com', 'latest', 'index.html'], 415, 'allowed host, html'],
  [['ext', 'v8.js-dos.com', 'latest', 'logo.svg'], 415, 'allowed host, svg'],
  [['ext', 'v8.js-dos.com', 'latest'], 415, 'allowed host, no extension'],
]) {
  for (const host of ['cm64.io', 'example.com']) {
    const res = await extGet(segments, host);
    assert.equal(res.status, status, `ext ${label} on ${host}: ${res.status}`);
    assertSafeHeaders(res, `ext ${label}`);
  }
}
assert.equal(typeof ext.OPTIONS, 'undefined', 'no wildcard CORS preflight handler');

// ---- /api/proxy?url= -----------------------------------------------------
// Signed like the renderer does, so the checks after the signature run (tests/unit/proxy-signature.test.mjs).
const { signedProxyPath } = await import('../../core/security/proxySignature.js');
const genericGet = (target) => generic.GET(req(`https://cm64.io${signedProxyPath(target, 'cm64.io')}`));
for (const [target, status, label] of [
  ['https://example.com/', 400, 'html page (no asset extension)'],
  ['https://evil.com/x.html', 400, 'html'],
  ['https://evil.com/x.svg', 400, 'svg'],
  ['http://v8.js-dos.com/x.js', 400, 'http'],
  ['https://169.254.169.254/latest/meta-data/iam.json', 403, 'IMDS'],
  ['https://2852039166/latest/x.json', 403, 'IMDS as a number'],
  ['https://[::ffff:a9fe:a9fe]/x.js', 403, 'IMDS as mapped IPv6'],
  ['https://127.0.0.1/x.js', 403, 'loopback'],
  ['https://172.31.29.112/x.js', 403, 'VPC (Mongo box)'],
  ['https://localhost/x.js', 403, 'localhost'],
  ['https://user:pass@cdn.example.com/x.js', 403, 'credentials'],
  ['https://cdn.example.com:8443/x.js', 403, 'port'],
]) {
  const res = await genericGet(target);
  assert.equal(res.status, status, `?url= ${label}: ${res.status}`);
  assertSafeHeaders(res, `?url= ${label}`);
}

// ---- /api/proxy/image ----------------------------------------------------
const imageGet = (target) => image.GET(req(`https://cm64.io/api/proxy/image?url=${encodeURIComponent(target)}`));
for (const [target, label] of [
  ['https://evil.com/x.png?s3.amazonaws.com', 'allowlisted name only in the query'],
  ['https://evil.com/s3.amazonaws.com/x.png', 'allowlisted name only in the path'],
  ['https://s3.amazonaws.com.evil.com/x.png', 'allowlisted name as a prefix'],
  ['http://cm64-ss-public.s3.amazonaws.com/x.png', 'http'],
  ['http://169.254.169.254/latest/meta-data/?notion.so', 'IMDS'],
]) {
  const res = await imageGet(target);
  assert.equal(res.status, 403, `image ${label}: ${res.status}`);
  assertSafeHeaders(res, `image ${label}`);
}

// ---- /api/proxy/audio ----------------------------------------------------
const audioGet = (target) => audio.GET(req(`https://cm64.io/api/proxy/audio?url=${encodeURIComponent(target)}`));
for (const [target, label] of [
  ['https://example.com/?s3.amazonaws.com', 'allowlisted name only in the query'],
  ['https://evil.com/x.mp3#notion.so', 'allowlisted name in the fragment'],
  ['http://169.254.169.254/latest/meta-data/?x=s3.amazonaws.com', 'IMDS'],
]) {
  const res = await audioGet(target);
  assert.equal(res.status, 403, `audio ${label}: ${res.status}`);
  assertSafeHeaders(res, `audio ${label}`);
}

console.log('ok — proxy-routes');
