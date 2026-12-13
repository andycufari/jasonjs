// node --import ./tests/unit/support/alias-loader.mjs tests/unit/site-host.test.mjs
//
// The site a request is for comes from Host. X-Forwarded-Host is a header the
// client can set and the edge passes through, so it only names the site when
// Host is localhost or a private IP literal (a proxy on the box that rewrote
// Host). Every "which site" lookup (resolveSite, the page renderer,
// metadata, logs) and the X-Forwarded-Host handed to NextAuth follow it.
//
// End to end (two sites, two .env, next start): tests/e2e/xfh-env.e2e.mjs.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.NODE_ENV = 'production';
const ROOT = fileURLToPath(new URL('../..', import.meta.url));

const { siteHostHeader, siteHostFromHeaders } = await import('../../core/security/siteHost.js');
const { NextRequest } = await import('next/server');
const { middleware } = await import('../../middleware.js');
const { resolveSite } = await import('../../core/sites/resolve.js');

// Every section runs, so a run against the old code lists everything it gets wrong.
const failures = [];
const section = async (name, fn) => {
  try { await fn(); } catch (e) { failures.push(`${name}: ${e.message.split('\n')[0]}`); }
};

// 1. The helper.
await section('1 helper', () => {
const cases = [
  // [Host, X-Forwarded-Host, expected]
  ['a.test', 'b.test', 'a.test'],                       // public Host: XFH ignored
  ['a.test', null, 'a.test'],
  ['a.test:3000', '10.0.0.1', 'a.test:3000'],
  ['10.cm64.site', 'b.test', '10.cm64.site'],           // a name, not an address
  ['127.0.0.1:3000', 'b.test', 'b.test'],               // local proxy that rewrote Host
  ['localhost:3000', 'b.test:443', 'b.test:443'],
  ['10.0.0.5', 'b.test, c.test', 'b.test'],             // first value
  ['127.0.0.1:3000', null, '127.0.0.1:3000'],
  ['127.0.0.1:3000', '127.0.0.1:3000', '127.0.0.1:3000'], // Next copies Host into XFH
  ['127.0.0.1:3000', '../../etc', '127.0.0.1:3000'],    // not a host: ignored
  ['localhost', 'b.test/x', 'localhost'],
  ['', 'b.test', ''],                                   // no Host: nothing
  [null, 'b.test', ''],
];
for (const [host, xfh, want] of cases) {
  assert.equal(siteHostHeader(host, xfh), want, `siteHostHeader(${host}, ${xfh})`);
}
assert.equal(siteHostFromHeaders(new Headers({ host: 'a.test', 'x-forwarded-host': 'b.test' })), 'a.test');
assert.equal(siteHostFromHeaders({ host: 'a.test', 'x-forwarded-host': 'b.test' }), 'a.test');
});

// 2. resolveSite(request) (API routes) — same rule.
await section('2 resolveSite', async () => {
const req = (host, xfh) => new Request('http://127.0.0.1:3000/api/x', {
  headers: { host, ...(xfh ? { 'x-forwarded-host': xfh } : {}) },
});
assert.equal((await resolveSite(req('a.test', 'b.test'))).host, 'a.test');
assert.equal((await resolveSite(req('127.0.0.1:3000', 'b.test:443'))).host, 'b.test', 'local proxy: site from X-Forwarded-Host');
});

// 3. middleware.js hands the same site to everything downstream (pages, route
//    handlers, NextAuth): X-Forwarded-Host is overwritten with it.
await section('3 middleware passes the site downstream', async () => {
let n = 1;
const call = (path, host, headers = {}) => middleware(new NextRequest(`https://site.test${path}`, {
  headers: { host, 'cf-connecting-ip': `198.51.97.${n++}`, 'user-agent': 'unit-test', ...headers },
}));
const forwardedDownstream = (res) => {
  const overridden = (res?.headers.get('x-middleware-override-headers') || '').split(',').map((s) => s.trim());
  assert.ok(overridden.includes('x-forwarded-host'), 'middleware overrides x-forwarded-host for the request');
  return res.headers.get('x-middleware-request-x-forwarded-host');
};
for (const path of ['/', '/some/page', '/api/auth/providers', '/api/hello', '/sitemap.xml']) {
  const res = await call(path, 'a.test', { 'x-forwarded-host': 'b.test' });
  assert.notEqual(res?.status, 403, `${path}: not blocked`);
  assert.equal(forwardedDownstream(res), 'a.test', `${path}: Host a.test + XFH b.test → downstream XFH a.test`);
}
assert.equal(forwardedDownstream(await call('/', 'a.test')), 'a.test', 'no XFH → Host');
assert.equal(forwardedDownstream(await call('/', '127.0.0.1:3000', { 'x-forwarded-host': 'b.test' })), 'b.test',
  'Host 127.0.0.1 (local proxy) keeps its X-Forwarded-Host');
});

// 4. Nothing else reads X-Forwarded-Host for "which site". Allowed: the helper,
//    middleware.js (the WAF's "internal" check and the overwrite) and the
//    security logger's diagnostic header dump.
await section('4 no raw X-Forwarded-Host reads', () => {
const ALLOWED = new Set([
  'core/security/siteHost.js',
  'middleware.js',
]);
const DUMP_LINE = /^\s*'x-forwarded-host':\s*req\.headers\.get\('x-forwarded-host'\),?\s*$/;
const offenders = [];
const walk = (dir) => {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '.next' || name === '.git') continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p);
    else if (/\.(m?js|jsx|ts|tsx)$/.test(name)) {
      const rel = relative(ROOT, p);
      if (ALLOWED.has(rel)) continue;
      readFileSync(p, 'utf8').split('\n').forEach((line, i) => {
        if (/x-forwarded-host/i.test(line) && /\.get\(|\[\s*['"]x-forwarded-host/i.test(line) && !DUMP_LINE.test(line)) {
          offenders.push(`${rel}:${i + 1}: ${line.trim()}`);
        }
      });
    }
  }
};
for (const dir of ['app', 'core', 'lib', 'addons', 'components', 'middleware']) walk(join(ROOT, dir));
assert.deepEqual(offenders, [], `raw X-Forwarded-Host reads: ${offenders.join(' | ')}`);
});

if (failures.length) {
  console.error(`FAIL — site-host (${failures.length})\n  ${failures.join('\n  ')}`);
  process.exit(1);
}
console.log('ok — site-host');
process.exit(0);
