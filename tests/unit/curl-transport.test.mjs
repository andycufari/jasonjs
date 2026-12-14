// Standalone (node tests/unit/curl-transport.test.mjs) — no jest needed.
// app.CURL: a host on the site's allowlist must not reach the box itself or the
// AWS metadata service, neither through its DNS answer nor through a redirect.
import assert from 'node:assert/strict';
import dns from 'node:dns';
import http from 'node:http';
import net from 'node:net';

// Fake DNS answers BEFORE loading the module (guardedLookup wraps dns.lookup).
const FAKE_DNS = {
  'imds.allowed.test': [{ address: '169.254.169.254', family: 4 }],
  'loop.allowed.test': [{ address: '127.0.0.1', family: 4 }],
  'mixed.allowed.test': [{ address: '93.184.215.14', family: 4 }, { address: '10.0.0.5', family: 4 }],
};
const realLookup = dns.lookup;
dns.lookup = (hostname, options, callback) => {
  if (typeof options === 'function') { callback = options; options = {}; }
  const answer = FAKE_DNS[hostname];
  if (!answer) return realLookup(hostname, options, callback);
  if (options && options.all) return process.nextTick(callback, null, answer);
  return process.nextTick(callback, null, answer[0].address, answer[0].family);
};

const { simpleCURL, guardAxiosConfig, curlTargetError } = await import('../../core/functions/curlTransport.js');
const { default: axios } = await import('axios');

const settings = (...domains) => ({ general: { allowedExternalDomains: domains } });

// A local TCP listener that counts connections: whatever reaches it reached the box.
function listener() {
  return new Promise((resolve) => {
    const s = net.createServer((sock) => { s.hits++; sock.destroy(); });
    s.hits = 0;
    s.listen(0, '127.0.0.1', () => resolve(s));
  });
}

// 1. A listed name whose DNS answer is the metadata service / loopback / mixed.
{
  const r = await simpleCURL('https://imds.allowed.test/latest/meta-data/', {}, 'GET', null, settings('imds.allowed.test'));
  assert.equal(r.status, null);
  assert.match(String(r.error), /non-public address/, 'IMDS by DNS is refused at connect time');

  const r2 = await simpleCURL('https://mixed.allowed.test/', {}, 'GET', null, settings('mixed.allowed.test'));
  assert.match(String(r2.error), /non-public address/, 'one private address in the answer is enough to refuse');
}

// 2. Loopback through DNS: nothing connects to the box. Control: plain axios (the
//    old app.CURL transport) does connect, so the scenario is real.
{
  const srv = await listener();
  const port = srv.address().port;
  const url = `https://loop.allowed.test:${port}/`;

  await axios({ url, timeout: 3000, proxy: false }).catch(() => {});
  assert.equal(srv.hits, 1, 'control: an unguarded axios call reaches 127.0.0.1');

  const r = await simpleCURL(url, {}, 'GET', null, settings('loop.allowed.test'));
  assert.match(String(r.error), /non-public address/);
  assert.equal(srv.hits, 1, 'app.CURL never opened a socket to 127.0.0.1');
  srv.close();
}

// 3. Literal private addresses in notations the old regex missed.
{
  for (const u of [
    'https://[::ffff:127.0.0.1]/',
    'https://[::1]/',
    'https://[fd00:ec2::254]/',
    'https://0x7f000001/',
    'https://2130706433/',
    'https://100.100.100.200/',   // CGNAT (Alibaba metadata)
    'https://192.0.0.192/',       // Oracle metadata
  ]) {
    const host = new URL(u).hostname;
    const r = await simpleCURL(u, {}, 'GET', null, settings(host));
    assert.ok(r.error && /not allowed/.test(r.error), `${u} refused (${r.error})`);
  }
  assert.equal(curlTargetError('https://api.stripe.com/v1/charges'), null);
  assert.equal(curlTargetError('https://api.example.com:8443/x'), null, 'other ports are fine on public hosts');
  assert.match(curlTargetError('https://printer.local/'), /Internal host/);
}

// 4. Redirects: every hop is checked before connecting. The first hop here is a
//    plain http server on 127.0.0.1 (the guard on the first URL is simpleCURL's
//    job, tested above); what matters is where the redirect goes.
{
  const target = http.createServer((req, res) => { target.hits++; res.end('secret'); });
  target.hits = 0;
  await new Promise((r) => target.listen(0, '127.0.0.1', r));
  const tPort = target.address().port;

  let next = '';
  const start = http.createServer((req, res) => { res.writeHead(302, { location: next }); res.end(); });
  await new Promise((r) => start.listen(0, '127.0.0.1', r));
  const sUrl = `http://127.0.0.1:${start.address().port}/start`;

  // Control: unguarded axios follows the redirect to the internal service.
  next = `http://127.0.0.1:${tPort}/latest/meta-data/`;
  const control = await axios({ url: sUrl, proxy: false, timeout: 3000 });
  assert.equal(control.data, 'secret');
  assert.equal(target.hits, 1, 'control: the redirect reached the internal service');

  // Guarded: http hop refused, and an https hop to IMDS refused, no new hit.
  for (const loc of [
    `http://127.0.0.1:${tPort}/latest/meta-data/`,
    'https://169.254.169.254/latest/meta-data/',
    'https://[::ffff:a9fe:a9fe]/latest/meta-data/',
    `https://loop.allowed.test:${tPort}/`,
  ]) {
    next = loc;
    const err = await axios(guardAxiosConfig({ url: sUrl, timeout: 3000 })).then(() => null, (e) => e);
    assert.ok(err, `redirect to ${loc} must fail`);
    assert.match(String(err.message), /Redirect blocked|non-public address/, `${loc}: ${err.message}`);
  }
  assert.equal(target.hits, 1, 'no guarded call reached the internal service');

  start.close();
  target.close();
}

// 5. The guarded config: own agent with the checked lookup, no env proxy.
{
  const cfg = guardAxiosConfig({ url: 'https://api.stripe.com/', maxRedirects: 50 });
  assert.equal(cfg.proxy, false);
  assert.equal(cfg.maxRedirects, 5);
  assert.equal(typeof cfg.beforeRedirect, 'function');
  assert.equal(typeof cfg.httpsAgent.options.lookup, 'function');
}

// 6. Allowlist behaviour unchanged.
{
  const r = await simpleCURL('https://evil.example.com/', {}, 'GET', null, settings('api.stripe.com'));
  assert.match(r.error, /not in the allowed domains list/);
  const r2 = await simpleCURL('http://api.stripe.com/', {}, 'GET', null, settings('api.stripe.com'));
  assert.equal(r2.error, 'Only HTTPS URLs are allowed for security reasons');
}

console.log('ok — curl-transport');
