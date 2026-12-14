// core/security/proxySignature.js
//
// /api/proxy?url= serves a third-party script or stylesheet from the site's own
// origin. Only the framework should mint those URLs: the page renderer, for the
// site's `scripts.custom[].src` (core/render/getScripts.js) and `include_css`
// (core/render/page.js). Anything else — a link someone crafted, a URL from
// another site — would turn every site into a CDN for arbitrary JS (and,
// with a host-based CSP, a bypass of it).
//
// So each URL carries `sig` = HMAC-SHA256(key, "v1\n<site host>\n<target url>"),
// bound to the site that rendered it. The key is derived from the first secret
// the box has: PROXY_URL_SECRET, NEXTAUTH_SECRET, WEBAPP_AUTH_SECRET or
// JASONJS_ENCRYPTION_KEY; with none, a random one per process (fine for one
// process; links die on restart).
//
// Server only (node:crypto).

import crypto from 'node:crypto';

const LABEL = 'jasonjs /api/proxy url v1';
let key = null;

function signingKey(env = process.env) {
  if (key) return key;
  const base = env.PROXY_URL_SECRET || env.NEXTAUTH_SECRET || env.WEBAPP_AUTH_SECRET || env.JASONJS_ENCRYPTION_KEY;
  if (base) {
    key = crypto.createHmac('sha256', String(base)).update(LABEL).digest();
  } else {
    key = crypto.randomBytes(32);
    console.warn('[proxy] No secret in the env (PROXY_URL_SECRET / NEXTAUTH_SECRET / WEBAPP_AUTH_SECRET): /api/proxy links are signed with a per-process key');
  }
  return key;
}

/** Host as the signature sees it: lower case, no port, no trailing dot. */
export function normalizeSignHost(host) {
  let h = String(host || '').trim().toLowerCase();
  if (h.startsWith('[')) {
    const end = h.indexOf(']');
    return end === -1 ? h : h.slice(0, end + 1);
  }
  h = h.split(':')[0];
  return h.replace(/\.$/, '');
}

export function signProxyTarget(host, targetUrl) {
  return crypto
    .createHmac('sha256', signingKey())
    .update(`v1\n${normalizeSignHost(host)}\n${String(targetUrl)}`)
    .digest('base64url');
}

export function verifyProxyTarget(host, targetUrl, sig) {
  if (typeof sig !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(sig)) return false;
  const expected = Buffer.from(signProxyTarget(host, targetUrl));
  const given = Buffer.from(sig);
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

/** `/api/proxy?url=…&sig=…` for a page of `host`. */
export function signedProxyPath(targetUrl, host) {
  return `/api/proxy?url=${encodeURIComponent(targetUrl)}&sig=${signProxyTarget(host, targetUrl)}`;
}

/** Test hook: forget the derived key (the env changed). */
export function _resetProxySigningKey() {
  key = null;
}
