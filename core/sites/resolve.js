// core/sites/resolve.js - The single host → site resolution point
//
// Every request-scoped lookup of "which site is this?" goes through
// resolveSite(). Pass the Request when you have one (API routes,
// middleware); call with no arguments in server components, where the
// headers come from next/headers.
//
// Resolution rules, applied once here and nowhere else:
// - the Host header names the site. X-Forwarded-Host (first value) only
//   counts when Host is localhost or a private IP literal — a reverse proxy
//   on the same machine or network that rewrote Host
//   (core/security/siteHost.js; middleware.js and the page renderer use the
//   same rule)
// - localhost and dev tunnels (ngrok, localtunnel, ...) resolve to
//   DEFAULT_DOMAIN, falling back to jason.config.js defaultDomain —
//   that's what makes `git clone && npm run dev` serve the demo site
//   with no .env at all
// - the port suffix is stripped
//
// siteId is the domain (siteId := domain everywhere in JasonJS).

import jasonConfig from '../../jason.config.js';
import { siteHostFromHeaders } from '../security/siteHost.js';

const DEV_TUNNEL_PATTERNS = [
  /\.ngrok-free\.app$/,
  /\.ngrok\.io$/,
  /\.loca\.lt$/,        // localtunnel
  /\.serveo\.net$/,     // serveo
  /\.localhost\.run$/,  // localhost.run
];

function isDevTunnel(host) {
  if (!host) return false;
  return DEV_TUNNEL_PATTERNS.some((pattern) => pattern.test(host));
}

/**
 * The site served when the host doesn't name one (localhost, tunnels,
 * unmatched domains). Env wins over jason.config.js; null when neither
 * is set so call sites can chain their own last resort.
 *
 * @returns {string|null}
 */
export function defaultDomain() {
  return process.env.DEFAULT_DOMAIN || jasonConfig.defaultDomain || null;
}

async function readHostHeader(request) {
  if (request) {
    return siteHostFromHeaders(request.headers);
  }

  try {
    // Imported lazily so this module stays usable outside request scope
    // (and out of client bundles)
    const { headers } = await import('next/headers');
    const headersList = await headers();
    return siteHostFromHeaders(headersList);
  } catch {
    // Static generation / no request scope
    return '';
  }
}

/**
 * Resolve the site targeted by the current request.
 *
 * @param {Request} [request] - Pass when available; omit in server components
 * @returns {Promise<{host: string, siteId: string}>}
 */
export async function resolveSite(request = null) {
  let host = (await readHostHeader(request)).split(',')[0].trim();

  if (!host || host === 'localhost' || host.startsWith('localhost:') || isDevTunnel(host)) {
    host = defaultDomain() || 'localhost';
  }

  host = host.split(':')[0];

  return { host, siteId: host };
}
