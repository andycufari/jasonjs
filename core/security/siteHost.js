// core/security/siteHost.js
//
// Which site is this request for? The Host header says so. In production it is
// the one the edge checks before the request reaches this process (DNS,
// certificate, tunnel route); X-Forwarded-Host is just another header the
// client can set, and the edge passes it through untouched.
//
// X-Forwarded-Host only counts when Host is one of ours: `localhost` or a
// private IP literal (core/security/internalHost.js). That is a proxy on the
// same box or network that rewrote Host and kept the public name in
// X-Forwarded-Host — e.g. nginx with `proxy_pass http://127.0.0.1:3000` and no
// `proxy_set_header Host`. From outside, Host is never an internal literal.
//
// Every "which site / which .env / which cache key" decision goes through here
// (getHost, the page renderer, metadata, logs), and middleware.js rewrites the
// X-Forwarded-Host that reaches route handlers and libraries (NextAuth builds
// its URLs from it) to this same value.
//
// No node: imports — middleware runs in the Edge runtime.

import { isInternalHost } from './internalHost.js';

// `name[:port]` or `[v6][:port]` and nothing else: a forwarded value that does
// not look like a host is ignored, never used as a path or a key.
const HOST_SHAPE = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*|\[[0-9a-f:.]+\])(?::\d{1,5})?$/i;

/**
 * Host header (+ X-Forwarded-Host) → the host that names the site, port kept.
 * @param {string|null} hostHeader
 * @param {string|null} forwardedHostHeader
 * @returns {string} '' when there is no Host
 */
export function siteHostHeader(hostHeader, forwardedHostHeader) {
  const host = String(hostHeader || '').trim();
  if (!host || !isInternalHost(host)) return host;
  const forwarded = String(forwardedHostHeader || '').split(',')[0].trim();
  return forwarded && HOST_SHAPE.test(forwarded) ? forwarded : host;
}

/**
 * Same, from a Headers object (request.headers, next/headers) or a plain object.
 * @param {Headers|Object} headers
 * @returns {string}
 */
export function siteHostFromHeaders(headers) {
  if (!headers) return '';
  const get = (name) => (typeof headers.get === 'function' ? headers.get(name) : headers[name]);
  return siteHostHeader(get('host'), get('x-forwarded-host'));
}
