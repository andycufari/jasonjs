// node --import ./tests/unit/support/alias-loader.mjs tests/unit/waf-bypass.test.mjs
//
// middleware.js runs the security middleware (rate limits, bans, threat
// detection, honeypots) for every public request. Two ways around it existed:
//   1. `?dev=true` (or `?dev=1`) on any /api/* URL skipped it entirely;
//   2. `X-Forwarded-Host: 10.1.1.1` (or localhost) made the request look like an
//      internal one — and a client can send that header.
// Now neither works. Internal = Host private AND X-Forwarded-Host (if any)
// private: the header can only turn the checks on.
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'production';
const { NextRequest } = await import('next/server');
const { middleware } = await import('../../middleware.js');

// A path the threat rules block: /api/(admin|internal|debug|test)… → 403 "high".
const BLOCKED_PATH = '/api/test-waf-check';
let ipCounter = 1;

function call(pathAndQuery, headers = {}, host = 'example.cm64.site') {
  // A fresh public IP per call so earlier strikes never ban the next case.
  const ip = `198.51.99.${ipCounter++}`;
  return middleware(new NextRequest(`https://${host}${pathAndQuery}`, {
    headers: { host, 'cf-connecting-ip': ip, 'user-agent': 'unit-test', ...headers },
  }));
}

const blocked = async (res, label) => {
  assert.ok(res, `${label}: got a response`);
  assert.equal(res.status, 403, `${label}: expected 403, got ${res.status}`);
  assert.match(await res.text(), /Request blocked by security policy/, label);
};
const passed = (res, label) => {
  assert.ok(res, `${label}: got a response`);
  assert.notEqual(res.status, 403, `${label}: should not be blocked`);
  assert.equal(res.headers.get('x-middleware-next'), '1', `${label}: passed through`);
};

// Control: the rule blocks the path.
await blocked(await call(BLOCKED_PATH), 'plain');

// 1. ?dev=true / ?dev=1 no longer skip the WAF.
await blocked(await call(`${BLOCKED_PATH}?dev=true`), '?dev=true');
await blocked(await call(`${BLOCKED_PATH}?dev=1`), '?dev=1');
await blocked(await call(`${BLOCKED_PATH}?foo=1&dev=true`), '&dev=true');

// 2. X-Forwarded-Host does not make a request "private".
for (const xfh of ['10.1.1.1', '127.0.0.1', 'localhost', '169.254.169.254', '192.168.0.10:3000']) {
  await blocked(await call(BLOCKED_PATH, { 'x-forwarded-host': xfh }), `X-Forwarded-Host: ${xfh}`);
}

// 2b. …nor does it turn the home page into the health check (the old tell).
{
  const res = await call('/', { 'x-forwarded-host': '10.1.1.1' });
  const rewrite = res?.headers.get('x-middleware-rewrite') || '';
  assert.ok(!rewrite.includes('/api/health'), `home with XFH must not rewrite to /api/health (${rewrite})`);
}

// Legit traffic still passes.
passed(await call('/api/hello?dev=true'), 'normal function with ?dev=true');
passed(await call('/api/proxy?url=https%3A%2F%2Fv8.js-dos.com%2Flatest%2Fjs-dos.css'), 'proxy');

// Internal callers (Host is a private address: the box's own healthcheck, the
// middleware's fetch to /api/internal/routes) still skip it, as before.
passed(await call(BLOCKED_PATH, {}, '127.0.0.1:3000'), 'Host 127.0.0.1 (internal)');
passed(await call(BLOCKED_PATH, { 'x-forwarded-host': '127.0.0.1:3000' }, '127.0.0.1:3000'), 'Host and XFH private (Next copies Host into XFH)');

// A proxy that rewrites Host to localhost but forwards the public name keeps the checks on.
await blocked(await call(BLOCKED_PATH, { 'x-forwarded-host': 'example.cm64.site' }, 'localhost:3000'), 'Host private, XFH public');
{
  const res = await call('/', {}, '10.0.0.5');
  assert.ok((res?.headers.get('x-middleware-rewrite') || '').includes('/api/health'), 'private Host on / → /api/health (LB health check)');
}

console.log('ok — waf-bypass');
