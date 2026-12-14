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
const { NextRequest } = await import('next/server');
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
  const get = (target) => remote.GET(new Request(`https://a.example.org/api/proxy/remote-image?url=${encodeURIComponent(target)}`));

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
  const missing = await remote.GET(new Request('https://a.example.org/api/proxy/remote-image'));
  assert.equal(missing.status, 400);
  assert.equal(srv.hits, 0, 'nothing connected to 127.0.0.1');
  srv.close();
}

console.log('ok — next-image-ssrf');
