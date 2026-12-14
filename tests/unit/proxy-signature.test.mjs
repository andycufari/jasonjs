// node --import ./tests/unit/support/alias-loader.mjs tests/unit/proxy-signature.test.mjs
//
// /api/proxy?url= serves third-party JS/CSS from the site's own origin. Before
// this test it served ANY public https URL to anyone who built the link: every
// site was a free CDN for arbitrary scripts. Now it only serves URLs the
// page renderer signed for that same site (getScripts / include_css).
// No network: the targets are refused right after the signature check.
import assert from 'node:assert/strict';

process.env.NEXTAUTH_SECRET = 'test-secret-one';
const sig = await import('../../core/security/proxySignature.js');
const generic = await import('../../app/api/proxy/route.js');

const TARGET = 'https://127.0.0.1/x.js'; // refused by safeFetch: a request past the signature says blocked_address
const get = (path, host = 'a.example.org', headers = {}) =>
  generic.GET(new Request(`https://${host}${path}`, { headers: { host, ...headers } }));
const errorOf = async (res) => (await res.json()).error || '';

// 1. Unsigned or wrongly signed → 403 before any outbound call.
const good = sig.signedProxyPath(TARGET, 'a.example.org');
assert.match(good, /^\/api\/proxy\?url=https%3A%2F%2F127\.0\.0\.1%2Fx\.js&sig=[A-Za-z0-9_-]{43}$/);
const goodSig = new URL(`https://x${good}`).searchParams.get('sig');

for (const [path, label] of [
  [`/api/proxy?url=${encodeURIComponent(TARGET)}`, 'no sig (the old URL format)'],
  [`/api/proxy?url=${encodeURIComponent(TARGET)}&sig=`, 'empty sig'],
  [`/api/proxy?url=${encodeURIComponent(TARGET)}&sig=${goodSig.slice(0, -1)}A`, 'tampered sig'],
  [`/api/proxy?url=${encodeURIComponent(TARGET)}&sig=${goodSig}x`, 'sig too long'],
  [`/api/proxy?url=${encodeURIComponent('https://evil.example/x.js')}&sig=${goodSig}`, 'sig of another URL'],
  [`/api/proxy?url=${encodeURIComponent(TARGET + '?')}&sig=${goodSig}`, 'URL changed after signing'],
]) {
  const res = await get(path);
  assert.equal(res.status, 403, `${label}: ${res.status}`);
  assert.match(await errorOf(res), /not issued by this site/, label);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
}

// 2. A URL signed for one site does not work on another.
{
  const res = await get(good, 'b.example.org');
  assert.equal(res.status, 403);
  assert.match(await errorOf(res), /not issued by this site/, 'signed for a.example.org, asked on b.example.org');
}

// 3. Signed for this site → past the signature (then the outbound guard decides).
for (const host of ['a.example.org', 'A.EXAMPLE.ORG', 'a.example.org:443', 'a.example.org.']) {
  const res = await get(good, host);
  assert.match(await errorOf(res), /blocked_address/, `${host}: signature accepted`);
}

// 4. The key comes from the env secret; another secret → other signatures.
{
  const a = sig.signProxyTarget('a.example.org', TARGET);
  sig._resetProxySigningKey();
  assert.equal(sig.signProxyTarget('a.example.org', TARGET), a, 'same secret → same signature (survives restarts)');
  process.env.NEXTAUTH_SECRET = 'test-secret-two';
  sig._resetProxySigningKey();
  assert.notEqual(sig.signProxyTarget('a.example.org', TARGET), a, 'other secret → other signature');
  assert.equal(sig.verifyProxyTarget('a.example.org', TARGET, a), false);
  process.env.PROXY_URL_SECRET = 'dedicated';
  sig._resetProxySigningKey();
  assert.notEqual(sig.signProxyTarget('a.example.org', TARGET), sig.signProxyTarget('b.example.org', TARGET), 'bound to the host');
}

// 5. Odd inputs never verify.
for (const bad of [undefined, null, 42, {}, '', 'x'.repeat(43) + '=']) {
  assert.equal(sig.verifyProxyTarget('a.example.org', TARGET, bad), false, `sig ${JSON.stringify(bad)}`);
}
assert.equal(sig.normalizeSignHost('[::1]:3000'), '[::1]');
assert.equal(sig.normalizeSignHost('Example.COM:8080'), 'example.com');

console.log('ok — proxy-signature');
