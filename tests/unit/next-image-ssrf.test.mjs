// node --import ./tests/unit/support/alias-loader.mjs tests/unit/next-image-ssrf.test.mjs
//
// /_next/image used to fetch any https URL itself (next.config remotePatterns
// hostname '**'), following redirects to any address: a blind SSRF to the box
// (127.0.0.1) and to AWS metadata, with the upstream status as an oracle. Now:
//   - in production the optimizer may fetch no remote host (remotePatterns []);
//   - middleware.js rewrites a remote `url` to /api/proxy/remote-image, which
//     only connects to public addresses and re-checks every redirect.
// The end-to-end run (real optimizer, a redirect to 127.0.0.1) is in
// tests/e2e/security-second.e2e.mjs.
import assert from 'node:assert/strict';
import dns from 'node:dns';
import net from 'node:net';
import { createRequire } from 'node:module';

const FAKE_DNS = { 'loop.images.test': [{ address: '127.0.0.1', family: 4 }] };
const realLookup = dns.lookup;
dns.lookup = (hostname, options, callback) => {
  if (typeof options === 'function') { callback = options; options = {}; }
  const answer = FAKE_DNS[hostname];
  if (!answer) return realLookup(hostname, options, callback);
  if (options && options.all) return process.nextTick(callback, null, answer);
  return process.nextTick(callback, null, answer[0].address, answer[0].family);
};

process.env.NODE_ENV = 'production';
process.env.NEXTAUTH_SECRET = 'next-image-ssrf-test-secret';
delete process.env.PROXY_URL_SECRET;
const { NextRequest } = await import('next/server');
const { remoteImageToken, verifyRemoteImageToken } = await import('../../core/security/remoteImageToken.js');
const { securityMiddleware } = await import('../../core/security/securityMiddleware.js');
const { middleware } = await import('../../middleware.js');
const remote = await import('../../app/api/proxy/remote-image/route.js');
const require = createRequire(import.meta.url);

// 1. next.config: no remote host for the optimizer in production; '**' only in dev.
{
  const cfgPath = require.resolve('../../next.config.js');
  delete require.cache[cfgPath];
  const prod = require(cfgPath).images;
  assert.deepEqual(prod.remotePatterns, [], 'production: optimizer fetches no remote host');
  assert.equal(prod.domains, undefined, 'no legacy domains list either');
  process.env.NODE_ENV = 'development';
  delete require.cache[cfgPath];
  assert.equal(require(cfgPath).images.remotePatterns[0].hostname, '**', 'dev keeps **');
  process.env.NODE_ENV = 'production';
}

// 2. middleware: a remote url goes through /api/proxy/remote-image; local ones are untouched.
const mw = (qs) => middleware(new NextRequest(`https://a.example.org/_next/image?${qs}`, {
  headers: { host: 'a.example.org', 'user-agent': 'Mozilla/5.0', 'cf-connecting-ip': '198.51.97.1' },
}));
{
  const target = 'https://postman-echo.com/redirect-to?url=http://127.0.0.1:3000/api/health';
  const res = await mw(`url=${encodeURIComponent(target)}&w=640&q=75`);
  const rewrite = res.headers.get('x-middleware-rewrite');
  assert.ok(rewrite, 'rewritten');
  const u = new URL(rewrite);
  assert.equal(u.pathname, '/_next/image');
  // (NextURL rewrites "127.0.0.1" to "localhost" inside the URL string; irrelevant here)
  const inner = u.searchParams.get('url');
  assert.ok(inner.startsWith('/api/proxy/remote-image?url='), inner);
  assert.match(new URL(`https://x${inner}`).searchParams.get('url'), /^https:\/\/postman-echo\.com\/redirect-to\?url=http:\/\/(127\.0\.0\.1|localhost):3000\/api\/health$/);
  assert.equal(u.searchParams.get('w'), '640');
  assert.equal(u.searchParams.get('q'), '75');
  // the rewrite carries the token for that exact target
  const innerParams = new URL(`https://x${inner}`).searchParams;
  assert.match(innerParams.get('t'), /^[A-Za-z0-9_-]{43}$/);
  const plain = 'https://images.example.org/cat.jpg?w=1&x=a+b';
  const r2 = new URL((await mw(`url=${encodeURIComponent(plain)}&w=64&q=75`)).headers.get('x-middleware-rewrite'));
  const p2 = new URL(`https://x${r2.searchParams.get('url')}`).searchParams;
  assert.equal(p2.get('url'), plain);
  assert.equal(await verifyRemoteImageToken(p2.get('url'), p2.get('t')), true, 'route accepts what the rewrite minted');

  for (const local of ['/api/proxy/image?url=https%3A%2F%2Fprod-files-secure.s3.us-west-2.amazonaws.com%2Fx.png', '/logo.png']) {
    const r = await mw(`url=${encodeURIComponent(local)}&w=64&q=75`);
    assert.equal(r.headers.get('x-middleware-rewrite'), null, `local url untouched: ${local}`);
  }
  for (const odd of ['http://127.0.0.1/x.png', 'HTTPS://169.254.169.254/latest', 'data:image/png;base64,AAAA']) {
    const r = await mw(`url=${encodeURIComponent(odd)}&w=64&q=75`);
    assert.match(new URL(r.headers.get('x-middleware-rewrite')).searchParams.get('url'), /^\/api\/proxy\/remote-image\?url=/, `${odd} goes to the guarded route too`);
  }
}

// 3. /api/proxy/remote-image: never connects to a non-public address.
{
  const srv = net.createServer((s) => { srv.hits++; s.destroy(); });
  srv.hits = 0;
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const get = async (target) => remote.GET(new Request(`https://a.example.org/api/proxy/remote-image?url=${encodeURIComponent(target)}&t=${await remoteImageToken(target)}`));

  // 3a. Without the middleware's token it is not a proxy at all: 404, nothing fetched.
  const PUBLIC = 'https://images.example.org/cat.jpg';
  const good = await remoteImageToken(PUBLIC);
  const other = await remoteImageToken('https://images.example.org/dog.jpg');
  for (const [qs, label] of [
    [`url=${encodeURIComponent(PUBLIC)}`, 'no token'],
    [`url=${encodeURIComponent(PUBLIC)}&t=`, 'empty token'],
    [`url=${encodeURIComponent(PUBLIC)}&t=${other}`, 'token of another URL'],
    [`url=${encodeURIComponent(PUBLIC)}&t=${good.slice(0, -1)}${good.endsWith('A') ? 'B' : 'A'}`, 'tampered token'],
    [`url=${encodeURIComponent(PUBLIC + '?')}&t=${good}`, 'URL changed after signing'],
    ['', 'no url'],
  ]) {
    const res = await remote.GET(new Request(`https://a.example.org/api/proxy/remote-image?${qs}`));
    assert.equal(res.status, 404, `${label}: ${res.status}`);
  }
  // a valid token is not enough from a browser: Next echoes the rewritten URL
  // (x-middleware-rewrite), so a request with a client IP is refused too
  for (const h of [{ 'cf-connecting-ip': '198.51.97.9' }, { 'x-forwarded-for': '198.51.97.9' }, { 'x-real-ip': '198.51.97.9' }]) {
    const res = await remote.GET(new Request(`https://a.example.org/api/proxy/remote-image?url=${encodeURIComponent(PUBLIC)}&t=${good}`, { headers: h }));
    assert.equal(res.status, 404, `client IP ${JSON.stringify(h)}: ${res.status}`);
  }
  // another secret → other tokens (a token is only good for this box)
  assert.equal(await verifyRemoteImageToken(PUBLIC, good, { NEXTAUTH_SECRET: 'another' }), false);
  assert.equal(await remoteImageToken(PUBLIC, {}), null, 'no secret → no token');

  for (const [target, status] of [
    [`https://loop.images.test/x.png`, 403],                       // DNS → 127.0.0.1
    [`https://127.0.0.1:${port}/x.png`, 403],                      // literal, other port
    ['https://169.254.169.254/latest/meta-data/', 403],
    ['https://[::ffff:a9fe:a9fe]/latest/meta-data/', 403],
    ['https://2852039166/latest/meta-data/', 403],
    [`http://127.0.0.1:${port}/x.png`, 403],                       // http
    ['https://localhost/x.png', 403],
    ['not a url', 403],
  ]) {
    const res = await get(target);
    assert.equal(res.status, status, `${target}: ${res.status}`);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.ok(!/image\//.test(res.headers.get('content-type')), `${target}: no image body`);
  }
  assert.equal(srv.hits, 0, 'nothing connected to 127.0.0.1');
  srv.close();
}

// 4. WAF: only the optimizer's own request (no client IP) skips the checks; a
//    client calling the route directly is rate limited like any other API call.
{
  const waf = (headers) => securityMiddleware(new NextRequest('https://a.example.org/api/proxy/remote-image?url=x', {
    headers: { host: 'a.example.org', 'user-agent': 'Mozilla/5.0', ...headers },
  }));
  let limited = null;
  for (let i = 0; i < 260 && !limited; i++) {
    const r = await waf({ 'cf-connecting-ip': '198.51.97.77' });
    if (r && r.status === 429) limited = i;
  }
  assert.ok(limited !== null && limited >= 150, `direct client calls get rate limited (at ${limited})`);
  for (let i = 0; i < 300; i++) assert.equal(await waf({}), null, 'optimizer request (no client IP) is exempt');
}

console.log('ok — next-image-ssrf');
