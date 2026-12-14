/**
 * app.CURL / app.integrations.sendWebhook: the HTTP call itself.
 *
 * The allowlist (settings/general.json → allowedExternalDomains) says which
 * hosts a site may name; it is the site's own setting, so it is not what keeps
 * the box safe. What does, on every call:
 *   - the socket only connects to public addresses: the DNS answer is checked
 *     in the lookup the socket uses (core/security/outboundFetch.js), so a
 *     listed name that resolves to 127.0.0.1, 10.x or 169.254.169.254 (AWS
 *     metadata) is refused, and so is a literal private IP in any notation;
 *   - every redirect hop is checked again: https only, public address;
 *   - no HTTP(S)_PROXY from the environment, so the guarded agent is the one used.
 *
 * Relative imports on purpose: tests/unit/curl-transport.test.mjs loads this
 * file with plain node.
 *
 * @module core/functions/curlTransport
 */

import https from 'node:https';
import axios from 'axios';
import { checkCurlUrl } from './curlGuard.js';
import { checkOutboundUrl, guardedLookup, OutboundError } from '../security/outboundFetch.js';

const MAX_REDIRECTS = 5;

// Own agent: every socket it opens went through guardedLookup.
const curlAgent = new https.Agent({ keepAlive: true, maxSockets: 64, lookup: guardedLookup });

const REASONS = {
  https_only: 'Only HTTPS URLs are allowed for security reasons',
  credentials_in_url: 'Credentials in the URL are not allowed; use the auth argument',
  blocked_address: 'Private, loopback and cloud metadata addresses are not allowed',
  blocked_host: 'Internal host names are not allowed',
  invalid_url: 'Invalid URL format',
};

/** Error message for a URL app.CURL must not call (any hop), or null. */
export function curlTargetError(url) {
  const check = checkOutboundUrl(url, { anyPort: true });
  return check.ok ? null : (REASONS[check.reason] || `Blocked URL (${check.reason})`);
}

// follow-redirects calls this with the next hop's options before connecting.
function checkRedirect(options) {
  const href = options.href
    || `${options.protocol}//${options.hostname || options.host}${options.port ? `:${options.port}` : ''}${options.path || '/'}`;
  const error = curlTargetError(href);
  if (error) throw new OutboundError('redirect_blocked', `Redirect blocked: ${error}`);
}

/** The axios options that keep a call on public https hosts, redirects included. */
export function guardAxiosConfig(config) {
  return {
    ...config,
    httpsAgent: curlAgent,
    proxy: false,
    maxRedirects: Math.min(config.maxRedirects ?? MAX_REDIRECTS, MAX_REDIRECTS),
    beforeRedirect: checkRedirect,
  };
}

/**
 * app.CURL(url, params, method, auth). Never throws: { response, status, error }.
 * @param {object} settings - getAllSettings() of the site (allowlist)
 * @param {Function} [_axios] - test hook
 */
export async function simpleCURL(url, params = {}, method = 'GET', auth = null, settings = {}, _axios = axios) {
  const blocked = checkCurlUrl(url, settings) || curlTargetError(url);
  if (blocked) {
    return { response: null, status: null, error: blocked };
  }

  const config = guardAxiosConfig({
    method: String(method || 'GET').toUpperCase(),
    url,
    headers: { 'User-Agent': 'JasonJS-Framework/1.0' },
    timeout: 30000,
    maxRedirects: MAX_REDIRECTS,
  });

  if (auth) {
    if (typeof auth === 'string') {
      config.headers['Authorization'] = `Bearer ${auth}`;
    } else if (auth.username && auth.password) {
      config.auth = auth;
    } else if (auth.token) {
      config.headers['Authorization'] = `Bearer ${auth.token}`;
    }
  }

  if (['POST', 'PUT', 'PATCH'].includes(config.method)) {
    config.data = params;
  } else {
    config.params = params;
  }

  try {
    const response = await _axios(config);
    return { response: response.data, status: response.status, error: null };
  } catch (error) {
    return {
      response: error.response ? error.response.data : null,
      status: error.response ? error.response.status : null,
      error: error.message
    };
  }
}
