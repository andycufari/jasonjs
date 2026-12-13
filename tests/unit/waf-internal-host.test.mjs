// node --import ./tests/unit/support/alias-loader.mjs tests/unit/waf-internal-host.test.mjs
//
// The security middleware is skipped for "internal" requests (the box itself,
// health checks). That used to be a regex over the Host text (/^10\./, /^127\./…),
// so a NAME like 10.example.com or 127.example.com — reachable through a wildcard
// DNS record — skipped it too (and `/` was rewritten to /api/health). Now only
// `localhost` or a private IP literal counts.
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'production';
const { NextRequest } = await import('next/server');
const { middleware } = await import('../../middleware.js');

const BLOCKED_PATH = '/api/test-waf-check'; // threat rule → 403 "high"
let n = 1;
// The URL host is fixed; middleware reads the Host header, which is what the client controls.
const call = (path, host, headers = {}) => middleware(new NextRequest(`https://site.test${path}`, {
  headers: { host, 'cf-connecting-ip': `198.51.98.${n++}`, 'user-agent': 'unit-test', ...headers },
}));

// 1. Names that merely start like a private address are public sites: checks apply.
for (const host of ['10.example.com', '127.example.org', '127.0.0.1.example.com', '192.168.example.com', '172.16.x.example.net',
  '169.254.169.254.nip.io', 'localhost.example.com', '10.1.1.1.evil.com', '[::1].evil.com', 'fe80.example.com']) {
  const res = await call(BLOCKED_PATH, host);
  assert.equal(res?.status, 403, `Host ${host}: expected the WAF (403), got ${res?.status}`);
  const home = await call('/', host);
  assert.ok(!(home?.headers.get('x-middleware-rewrite') || '').includes('/api/health'), `Host ${host}: / must not become /api/health`);
}

// 2. Real literals still count as internal (box healthcheck, middleware self-fetch).
for (const host of ['127.0.0.1:3000', 'localhost:3000', '[::1]:3000', '10.0.0.5', '172.31.29.164:3000']) {
  const res = await call(BLOCKED_PATH, host);
  assert.equal(res?.headers.get('x-middleware-next'), '1', `Host ${host}: internal, passes`);
}
const lb = await call('/', '10.0.0.5');
assert.ok((lb?.headers.get('x-middleware-rewrite') || '').includes('/api/health'), 'private IP Host on / → /api/health');
const local = await call('/', '127.0.0.1:3000');
assert.ok(!(local?.headers.get('x-middleware-rewrite') || '').includes('/api/health'), 'loopback is not the LB health check');

// 3. The helper itself.
const { isInternalHost, isLoopbackHost, hostnameOf } = await import('../../core/security/internalHost.js');
assert.equal(hostnameOf('[::1]:3000'), '::1');
assert.equal(hostnameOf('Example.COM:443'), 'example.com');
assert.equal(isInternalHost('[::1].evil.com'), false, 'brackets must close the host');
assert.equal(isInternalHost('[::1]:3000x'), false, 'port is digits only');
assert.equal(isInternalHost('10.0.0.1:x'), false);
for (const h of ['10.0.0.1', '10.255.255.255:80', '127.0.0.1', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254',
  'localhost', 'localhost:3000', '[::1]', '[::1]:3000', '[fe80::1]', '[::ffff:10.0.0.1]']) {
  assert.equal(isInternalHost(h), true, `internal: ${h}`);
}
for (const h of ['10.example.com', '127.example.org', '10.0.0.1.nip.io', '172.15.0.1', '172.32.0.1', '192.169.1.1', '8.8.8.8',
  '010.0.0.1', '10.0.0', '10.0.0.256', '[::2]', '[::ffff:8.8.8.8]', 'localhost.evil.com', '', null, 'example.org']) {
  assert.equal(isInternalHost(h), false, `not internal: ${h}`);
}
assert.equal(isLoopbackHost('127.0.0.1:3000'), true);
assert.equal(isLoopbackHost('127.example.org'), false);
assert.equal(isLoopbackHost('10.0.0.5'), false);

console.log('ok — waf-internal-host');
