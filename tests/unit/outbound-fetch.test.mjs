// Standalone (node tests/unit/outbound-fetch.test.mjs) — no jest needed.
// safeFetch is what the asset proxies use to call the outside: public https
// hosts only, never 169.254.169.254 or a private address (also after a redirect
// or through DNS), size and time capped.
import assert from 'node:assert/strict';
import dns from 'node:dns';
import zlib from 'node:zlib';

// Point DNS at fake answers BEFORE loading the module, so the real socket path
// (https.request → guardedLookup → dns.lookup) is exercised without network.
const FAKE_DNS = {
  'imds.example.com': [{ address: '169.254.169.254', family: 4 }],
  'mixed.example.com': [{ address: '93.184.215.14', family: 4 }, { address: '10.0.0.5', family: 4 }],
  'v6local.example.com': [{ address: 'fd00:ec2::254', family: 6 }],
  'mapped.example.com': [{ address: '::ffff:127.0.0.1', family: 6 }],
};
const realLookup = dns.lookup;
dns.lookup = (hostname, options, callback) => {
  if (typeof options === 'function') { callback = options; options = {}; }
  const answer = FAKE_DNS[hostname];
  if (!answer) return realLookup(hostname, options, callback);
  if (options && options.all) return process.nextTick(callback, null, answer);
  return process.nextTick(callback, null, answer[0].address, answer[0].family);
};

const {
  isBlockedAddress, checkOutboundUrl, makeGuardedLookup, safeFetch, OutboundError, outboundErrorStatus,
} = await import('../../core/security/outboundFetch.js');

// 1. Addresses
for (const ip of [
  '127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.29.112', '192.168.1.1', '169.254.169.254', '100.64.0.1',
  '0.0.0.0', '224.0.0.1', '255.255.255.255', '::1', '::', 'fd00:ec2::254', 'fe80::1', 'ff02::1',
  '::ffff:127.0.0.1', '::ffff:a9fe:a9fe', '::ffff:169.254.169.254', '64:ff9b::a9fe:a9fe', '2002:a9fe:a9fe::1',
  '2001:0:4136:e378::1', '[::1]', 'fe80::1%en0', 'not-an-ip', '',
  // outside 2000::/3: IPv4-translated, local-use NAT64, IPv4-mapped (even of a
  // public address), IPv4-compatible, discard, ULA / AWS IMDS over IPv6
  '::ffff:0:7f00:1', '[::ffff:0:7f00:1]', '64:ff9b:1::7f00:1', '[64:ff9b:1::7f00:1]', '64:ff9b::7f00:1',
  '::ffff:1.1.1.1', '::7f00:1', '::808:808', '100::1', 'fd00:ec2::254', 'fc00::1', '4000::1', 'e000::1',
]) {
  assert.equal(isBlockedAddress(ip), true, `blocked: ${ip}`);
}
for (const ip of ['93.184.215.14', '1.1.1.1', '54.242.38.252', '2606:4700:4700::1111', '2a00:1450:4001:81c::200e', '3fff:ffff::1', '2002:0101:0101::1']) {
  assert.equal(isBlockedAddress(ip), false, `public: ${ip}`);
}

// 2. URLs (before any network call)
const reason = (u, o) => { const r = checkOutboundUrl(u, o); return r.ok ? 'ok' : r.reason; };
assert.equal(reason('https://v8.js-dos.com/latest/js-dos.js'), 'ok');
assert.equal(reason('http://v8.js-dos.com/x.js'), 'https_only');
assert.equal(reason('ftp://x.com/a'), 'https_only');
assert.equal(reason('file:///etc/passwd'), 'https_only');
assert.equal(reason('https://169.254.169.254/latest/meta-data/'), 'blocked_address');
assert.equal(reason('https://2852039166/'), 'blocked_address', 'decimal IPv4 = 169.254.169.254');
assert.equal(reason('https://0xa9.0xfe.0xa9.0xfe/'), 'blocked_address', 'hex IPv4');
assert.equal(reason('https://127.1/'), 'blocked_address', 'short IPv4');
assert.equal(reason('https://[::ffff:a9fe:a9fe]/'), 'blocked_address', 'mapped IPv6 literal');
assert.equal(reason('https://[::ffff:0:7f00:1]/'), 'blocked_address', 'IPv4-translated literal');
assert.equal(reason('https://[64:ff9b:1::7f00:1]/'), 'blocked_address', 'local-use NAT64 literal');
assert.equal(reason('https://[fd00:ec2::254]/'), 'blocked_address', 'IMDS over IPv6');
assert.equal(reason('https://localhost/x.js'), 'blocked_host');
assert.equal(reason('https://foo.localhost/x.js'), 'blocked_host');
assert.equal(reason('https://metadata.google.internal/x'), 'blocked_host');
assert.equal(reason('https://intranet/x.js'), 'blocked_host', 'single-label name');
assert.equal(reason('https://user:pw@v8.js-dos.com/x.js'), 'credentials_in_url');
assert.equal(reason('https://v8.js-dos.com:8443/x.js'), 'port_not_allowed');
assert.equal(reason('https://v8.js-dos.com:443/x.js'), 'ok', 'explicit default port');
assert.equal(reason('not a url'), 'invalid_url');
const onlyDos = { allowHost: (h) => h === 'v8.js-dos.com' };
assert.equal(reason('https://v8.js-dos.com./x.js', onlyDos), 'ok', 'trailing dot normalized');
assert.equal(reason('https://V8.JS-DOS.COM/x.js', onlyDos), 'ok', 'case');
assert.equal(reason('https://example.com/x.js', onlyDos), 'host_not_allowed');
assert.equal(reason('https://v8.js-dos.com.evil.com/x.js', onlyDos), 'host_not_allowed');

// 3. The DNS guard refuses when ANY answer is private
const lookupErr = (lookup, host, opts) => new Promise((resolve) => lookup(host, opts, (err, a) => resolve(err ? err.code : a)));
const fakeResolver = (answers) => (h, o, cb) => process.nextTick(cb, null, answers);
assert.equal(await lookupErr(makeGuardedLookup(fakeResolver([{ address: '169.254.169.254', family: 4 }])), 'x.com', {}), 'blocked_address');
assert.equal(await lookupErr(makeGuardedLookup(fakeResolver([{ address: '1.1.1.1', family: 4 }, { address: '10.0.0.1', family: 4 }])), 'x.com', {}), 'blocked_address');
assert.equal(await lookupErr(makeGuardedLookup(fakeResolver([])), 'x.com', {}), 'dns_empty');
assert.equal(await lookupErr(makeGuardedLookup(fakeResolver([{ address: '1.1.1.1', family: 4 }])), 'x.com', {}), '1.1.1.1');
assert.deepEqual(
  await lookupErr(makeGuardedLookup(fakeResolver([{ address: '1.1.1.1', family: 4 }])), 'x.com', { all: true }),
  [{ address: '1.1.1.1', family: 4 }],
  'all:true (Happy Eyeballs) gets the list'
);

// 4. Real socket path: a public-looking name that resolves to IMDS / a private address is refused at connect time
for (const host of ['imds.example.com', 'mixed.example.com', 'v6local.example.com', 'mapped.example.com']) {
  await assert.rejects(
    safeFetch(`https://${host}/latest/meta-data/x.js`, { timeoutMs: 5000 }),
    (e) => (e.code === 'blocked_address'),
    `DNS rebinding to private: ${host}`
  );
}
await assert.rejects(safeFetch('https://169.254.169.254/latest/meta-data/'), (e) => e instanceof OutboundError && e.code === 'blocked_address');

// 5. Redirects: every hop is checked again; credentials don't follow to another host
const transport = (script, seen = []) => async (url, { headers }) => {
  seen.push({ url: url.href, headers: { ...headers } });
  const step = script[seen.length - 1];
  if (!step) throw new Error('unexpected extra request');
  return step;
};
const redirect = (location) => ({ status: 302, headers: { location }, location });
const ok = (body = 'ok', headers = {}) => ({ status: 200, headers, body: Buffer.from(body) });

await assert.rejects(
  safeFetch('https://cdn.example.com/a.js', { _transport: transport([redirect('https://169.254.169.254/latest/meta-data/')]) }),
  (e) => e.code === 'blocked_address', 'redirect to IMDS'
);
await assert.rejects(
  safeFetch('https://cdn.example.com/a.js', { _transport: transport([redirect('http://cdn.example.com/a.js')]) }),
  (e) => e.code === 'https_only', 'redirect to http'
);
await assert.rejects(
  safeFetch('https://v8.js-dos.com/a.js', { allowHost: (h) => h === 'v8.js-dos.com', _transport: transport([redirect('https://evil.example.com/a.js')]) }),
  (e) => e.code === 'host_not_allowed', 'redirect out of the allowlist'
);
await assert.rejects(
  safeFetch('https://a.example.com/x', { _transport: transport([redirect('/1'), redirect('/2'), redirect('/3'), redirect('/4')]) }),
  (e) => e.code === 'too_many_redirects'
);
{
  const seen = [];
  const res = await safeFetch('https://file.notion.so/f/x.png', {
    headers: { Authorization: 'Bearer secret', Range: 'bytes=0-9' },
    _transport: transport([redirect('/same-host'), redirect('https://bucket.s3.amazonaws.com/x.png'), ok('png')], seen),
  });
  assert.equal(res.body.toString(), 'png');
  assert.equal(res.url, 'https://bucket.s3.amazonaws.com/x.png');
  assert.equal(seen[1].headers.authorization, 'Bearer secret', 'same host keeps Authorization');
  assert.equal(seen[2].headers.authorization, undefined, 'other host drops Authorization');
  assert.equal(seen[2].headers.range, 'bytes=0-9', 'Range is kept');
  assert.equal(seen[0].headers['accept-encoding'], 'identity');
}

// 6. Compressed bodies are decoded with the same cap
{
  const gz = zlib.gzipSync(Buffer.from('console.log(1)'));
  const res = await safeFetch('https://cdn.example.com/a.js', { _transport: transport([{ status: 200, headers: { 'content-encoding': 'gzip', 'content-length': String(gz.length) }, body: gz }]) });
  assert.equal(res.body.toString(), 'console.log(1)');
  assert.equal(res.headers['content-encoding'], undefined);
  const bomb = zlib.gzipSync(Buffer.alloc(5 * 1024 * 1024));
  await assert.rejects(
    safeFetch('https://cdn.example.com/a.js', { maxBytes: 1024 * 1024, _transport: transport([{ status: 200, headers: { 'content-encoding': 'gzip' }, body: bomb }]) }),
    (e) => e.code === 'too_large', 'gzip bomb'
  );
}

// 7. Status mapping for the routes
assert.equal(outboundErrorStatus('blocked_address'), 403);
assert.equal(outboundErrorStatus('host_not_allowed'), 403);
assert.equal(outboundErrorStatus('too_large'), 413);
assert.equal(outboundErrorStatus('timeout'), 502);

dns.lookup = realLookup;
console.log('ok — outbound-fetch');
