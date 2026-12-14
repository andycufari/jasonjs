// core/security/outboundFetch.js
//
// Server-side fetch for the asset proxies (/api/proxy/*). The proxies take a
// URL from the visitor, so this is the one place that decides what the box is
// allowed to call:
//
//   - https only, default port, no user:pass@ in the URL;
//   - never a private, loopback, link-local (169.254.169.254 = AWS metadata),
//     CGNAT, multicast or reserved address — checked on the address the socket
//     actually connects to (custom DNS lookup), so DNS rebinding does not help;
//   - redirects are followed by hand, max 3, and every hop is checked again
//     (scheme, port, address and the caller's host allowlist);
//   - Authorization/Cookie are dropped when a redirect changes host;
//   - body capped (maxBytes) and the whole request capped in time.
//
// No dependencies: node:https with our own lookup. We ask for
// `Accept-Encoding: identity`; if the upstream compresses anyway (an S3 object
// stored with Content-Encoding: gzip), the body is decompressed with the same
// size cap and the header is dropped.

import https from 'node:https';
import dns from 'node:dns';
import net from 'node:net';
import zlib from 'node:zlib';

const BLOCKED_V4 = [
  ['0.0.0.0', 8],        // "this network"
  ['10.0.0.0', 8],       // private
  ['100.64.0.0', 10],    // CGNAT
  ['127.0.0.0', 8],      // loopback
  ['169.254.0.0', 16],   // link-local, AWS IMDS 169.254.169.254
  ['172.16.0.0', 12],    // private
  ['192.0.0.0', 24],     // IETF protocol assignments
  ['192.0.2.0', 24],     // TEST-NET-1
  ['192.88.99.0', 24],   // 6to4 relay anycast
  ['192.168.0.0', 16],   // private
  ['198.18.0.0', 15],    // benchmarking
  ['198.51.100.0', 24],  // TEST-NET-2
  ['203.0.113.0', 24],   // TEST-NET-3
  ['224.0.0.0', 4],      // multicast
  ['240.0.0.0', 4],      // reserved + broadcast
];

const BLOCKED_V6 = [
  ['::', 128],           // unspecified
  ['::1', 128],          // loopback
  ['100::', 64],         // discard-only
  ['2001:db8::', 32],    // documentation
  ['fc00::', 7],         // unique local (AWS IMDS over IPv6 is fd00:ec2::254)
  ['fe80::', 10],        // link-local
  ['ff00::', 8],         // multicast
];

const blockList = new net.BlockList();
for (const [addr, prefix] of BLOCKED_V4) blockList.addSubnet(addr, prefix, 'ipv4');
for (const [addr, prefix] of BLOCKED_V6) blockList.addSubnet(addr, prefix, 'ipv6');

export class OutboundError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = 'OutboundError';
    this.code = code;
  }
}

// '::ffff:7f00:1' / '::ffff:127.0.0.1' → [0,0,0,0,0,0xffff,0x7f00,1]
function expandIPv6(ip) {
  let s = ip;
  const tail = s.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (tail) {
    const o = tail[1].split('.').map(Number);
    s = s.slice(0, -tail[1].length) + ((o[0] << 8) | o[1]).toString(16) + ':' + ((o[2] << 8) | o[3]).toString(16);
  }
  const [head, rest] = s.split('::');
  const h = head ? head.split(':') : [];
  const r = rest !== undefined ? (rest ? rest.split(':') : []) : null;
  const groups = r === null ? h : [...h, ...Array(8 - h.length - r.length).fill('0'), ...r];
  return groups.map((g) => parseInt(g || '0', 16));
}

function v4FromGroups(hi, lo) {
  return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
}

// IPv6 forms that carry an IPv4 address inside (mapped, compatible, NAT64, 6to4).
function embeddedIPv4(ip) {
  const g = expandIPv6(ip);
  if (g.length !== 8 || g.some((n) => Number.isNaN(n))) return null;
  const zeros = (from, to) => g.slice(from, to).every((n) => n === 0);
  if (zeros(0, 5) && g[5] === 0xffff) return v4FromGroups(g[6], g[7]);           // ::ffff:a.b.c.d
  if (zeros(0, 6)) return v4FromGroups(g[6], g[7]);                              // ::a.b.c.d
  if (g[0] === 0x64 && g[1] === 0xff9b && zeros(2, 6)) return v4FromGroups(g[6], g[7]); // 64:ff9b::/96
  if (g[0] === 0x2002) return v4FromGroups(g[1], g[2]);                          // 6to4
  return null;
}

/**
 * true if the address must never be contacted from the server.
 * Anything that is not a valid IP counts as blocked (resolve first).
 */
export function isBlockedAddress(address) {
  let ip = String(address || '').trim();
  if (ip.startsWith('[') && ip.endsWith(']')) ip = ip.slice(1, -1);
  const zone = ip.indexOf('%');
  if (zone !== -1) ip = ip.slice(0, zone);

  const family = net.isIP(ip);
  if (family === 4) return blockList.check(ip, 'ipv4');
  if (family === 6) {
    const lower = ip.toLowerCase();
    // Only global unicast (2000::/3). Everything outside it is refused: loopback,
    // unspecified, IPv4-mapped and -translated (::ffff:a.b.c.d, ::ffff:0:a.b.c.d),
    // IPv4-compatible, NAT64 (64:ff9b::/96 and the local-use 64:ff9b:1::/48),
    // discard, unique local (AWS IMDS is fd00:ec2::254), link-local, multicast.
    const g = expandIPv6(lower);
    if (g.length !== 8 || g.some((n) => Number.isNaN(n))) return true;
    if ((g[0] & 0xe000) !== 0x2000) return true;
    if (/^2001:0{0,4}:/.test(lower)) return true; // Teredo 2001::/32
    const v4 = embeddedIPv4(lower);               // 6to4 2002::/16 carries an IPv4
    if (v4 && blockList.check(v4, 'ipv4')) return true;
    return blockList.check(lower, 'ipv6');
  }
  return true;
}

const BLOCKED_NAME = /(^|\.)(localhost|local|internal|localdomain|home\.arpa)$/;

/**
 * Validate a URL before any network call.
 * `anyPort`: accept a port other than 443 (app.CURL); the proxies leave it off.
 * @returns {{ok: true, url: URL, hostname: string} | {ok: false, reason: string}}
 */
export function checkOutboundUrl(input, { allowHost, anyPort = false } = {}) {
  let url;
  try {
    url = new URL(input instanceof URL ? input.href : String(input));
  } catch {
    return { ok: false, reason: 'invalid_url' };
  }
  if (url.protocol !== 'https:') return { ok: false, reason: 'https_only' };
  if (url.username || url.password) return { ok: false, reason: 'credentials_in_url' };
  // The proxies only need :443. app.CURL may call an API on another port: the
  // address check below and the socket's lookup still keep it off private ones.
  if (!anyPort && url.port && url.port !== '443') return { ok: false, reason: 'port_not_allowed' };

  let hostname = url.hostname.toLowerCase();
  if (hostname.startsWith('[') && hostname.endsWith(']')) hostname = hostname.slice(1, -1);
  hostname = hostname.replace(/\.$/, '');
  if (!hostname) return { ok: false, reason: 'invalid_url' };

  if (net.isIP(hostname)) {
    if (isBlockedAddress(hostname)) return { ok: false, reason: 'blocked_address' };
  } else if (!hostname.includes('.') || BLOCKED_NAME.test(hostname)) {
    return { ok: false, reason: 'blocked_host' };
  }

  if (allowHost && !allowHost(hostname)) return { ok: false, reason: 'host_not_allowed' };
  return { ok: true, url, hostname };
}

// dns.lookup wrapper used by the socket: refuses if ANY resolved address is blocked.
// `resolver` is injectable for tests (same signature as dns.lookup with all: true).
export function makeGuardedLookup(resolver = dns.lookup) {
  return function guardedLookup(hostname, options, callback) {
    if (typeof options === 'function') {
      callback = options;
      options = {};
    }
    const opts = typeof options === 'number' ? { family: options } : { ...(options || {}) };
    resolver(hostname, { ...opts, all: true }, (err, addresses) => {
      if (err) return callback(err);
      const list = Array.isArray(addresses) ? addresses : [];
      if (list.length === 0) {
        return callback(new OutboundError('dns_empty', `${hostname} did not resolve`));
      }
      if (list.some((a) => isBlockedAddress(a.address))) {
        return callback(new OutboundError('blocked_address', `${hostname} resolves to a non-public address`));
      }
      if (opts.all) return callback(null, list);
      return callback(null, list[0].address, list[0].family);
    });
  };
}

export const guardedLookup = makeGuardedLookup();

// Own agent: sockets made here always went through guardedLookup.
const agent = new https.Agent({ keepAlive: true, maxSockets: 32, lookup: guardedLookup });

function decodeBody(headers, body, maxBytes) {
  const encoding = String(headers['content-encoding'] || '').trim().toLowerCase();
  if (!encoding || encoding === 'identity') return { headers, body };
  const opts = { maxOutputLength: maxBytes };
  let out;
  try {
    if (encoding === 'gzip' || encoding === 'x-gzip') out = zlib.gunzipSync(body, opts);
    else if (encoding === 'deflate') out = zlib.inflateSync(body, opts);
    else if (encoding === 'br') out = zlib.brotliDecompressSync(body, opts);
    else throw new OutboundError('bad_encoding', `Unsupported content-encoding: ${encoding}`);
  } catch (e) {
    if (e instanceof OutboundError) throw e;
    if (e && e.code === 'ERR_BUFFER_TOO_LARGE') throw new OutboundError('too_large', `Decompressed body is over ${maxBytes} bytes`);
    throw new OutboundError('bad_encoding', `Could not decode ${encoding} body`);
  }
  const rest = { ...headers };
  delete rest['content-encoding'];
  delete rest['content-length'];
  return { headers: rest, body: out };
}

const SENSITIVE_ON_HOST_CHANGE = ['authorization', 'cookie', 'proxy-authorization'];

function requestOnce(url, { headers, maxBytes, deadline }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };

    const req = https.request(url, {
      method: 'GET',
      headers,
      agent,
      lookup: guardedLookup,
    }, (res) => {
      const status = res.statusCode || 0;
      if (status >= 300 && status < 400 && res.headers.location) {
        res.resume();
        return finish(resolve, { status, headers: res.headers, location: res.headers.location });
      }

      const declared = Number(res.headers['content-length']);
      if (Number.isFinite(declared) && declared > maxBytes) {
        res.destroy();
        return finish(reject, new OutboundError('too_large', `Upstream body is ${declared} bytes (max ${maxBytes})`));
      }

      const chunks = [];
      let size = 0;
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > maxBytes) {
          res.destroy();
          finish(reject, new OutboundError('too_large', `Upstream body is over ${maxBytes} bytes`));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => finish(resolve, { status, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', (e) => finish(reject, e));
      res.on('aborted', () => finish(reject, new OutboundError('aborted', 'Upstream closed the connection')));
    });

    const timer = setTimeout(() => {
      req.destroy();
      finish(reject, new OutboundError('timeout', 'Upstream took too long'));
    }, Math.max(1, deadline - Date.now()));

    req.on('error', (e) => finish(reject, e));
    req.end();
  });
}

/**
 * GET a public https URL with the checks above.
 *
 * @param {string|URL} input
 * @param {object} [opts]
 * @param {(hostname: string) => boolean} [opts.allowHost] - checked on every hop
 * @param {(url: URL) => boolean} [opts.allowUrl] - checked on every hop, whole URL (e.g. S3 bucket in the path)
 * @param {object} [opts.headers] - extra request headers (Range, Authorization…)
 * @param {number} [opts.maxBytes=10MB]
 * @param {number} [opts.maxRedirects=3]
 * @param {number} [opts.timeoutMs=20000] - for the whole call, redirects included
 * @returns {Promise<{status: number, headers: object, body: Buffer, url: string}>}
 * @throws {OutboundError} code: invalid_url | https_only | credentials_in_url | port_not_allowed |
 *   blocked_address | blocked_host | host_not_allowed | too_large | timeout | too_many_redirects | dns_empty
 */
export async function safeFetch(input, {
  allowHost,
  allowUrl,
  headers = {},
  maxBytes = 10 * 1024 * 1024,
  maxRedirects = 3,
  timeoutMs = 20000,
  // test hook only: replaces the network call (url, {headers, maxBytes, deadline}) → {status, headers, body} | {status, headers, location}
  _transport = requestOnce,
} = {}) {
  const deadline = Date.now() + timeoutMs;
  let current = input;
  let firstHost = null;
  let reqHeaders = {
    'user-agent': 'JasonJS-Proxy/1.0',
    accept: '*/*',
    ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])),
    'accept-encoding': 'identity',
  };

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const check = checkOutboundUrl(current, { allowHost });
    if (!check.ok) throw new OutboundError(check.reason, `Blocked URL (${check.reason})`);
    if (allowUrl && !allowUrl(check.url)) throw new OutboundError('host_not_allowed', 'Blocked URL (host_not_allowed)');

    if (firstHost === null) firstHost = check.hostname;
    else if (check.hostname !== firstHost) {
      reqHeaders = Object.fromEntries(
        Object.entries(reqHeaders).filter(([k]) => !SENSITIVE_ON_HOST_CHANGE.includes(k))
      );
    }

    const url = check.url;
    const res = await _transport(url, { headers: reqHeaders, maxBytes, deadline });

    if (res.location) {
      try {
        current = new URL(res.location, url);
      } catch {
        throw new OutboundError('invalid_url', 'Bad redirect location');
      }
      continue;
    }
    const { headers: resHeaders, body } = decodeBody(res.headers, res.body, maxBytes);
    return { status: res.status, headers: resHeaders, body, url: url.href };
  }
  throw new OutboundError('too_many_redirects', `More than ${maxRedirects} redirects`);
}

const REFUSED = new Set([
  'invalid_url', 'https_only', 'credentials_in_url', 'port_not_allowed',
  'blocked_address', 'blocked_host', 'host_not_allowed',
]);

/** HTTP status a proxy should answer for an OutboundError code. */
export function outboundErrorStatus(code) {
  if (REFUSED.has(code)) return 403;
  if (code === 'too_large') return 413;
  return 502; // timeout, aborted, too_many_redirects, dns_empty, bad_encoding
}

export default safeFetch;
