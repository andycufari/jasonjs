/**
 * Generic Asset Proxy - /api/proxy?url=https://example.com/script.js
 *
 * Serves a site's external scripts/styles/fonts (setting scripts.custom,
 * include_css) from the site's own origin so the CSP lets them load.
 *
 * Security:
 * - only scripts, styles, wasm, json and fonts, with OUR content type for the
 *   extension (the upstream one is ignored; never HTML or SVG);
 * - outbound call through safeFetch: public https hosts only (no private IPs,
 *   no 169.254.169.254), redirects re-checked, size and time capped;
 * - nosniff, no Access-Control-Allow-Origin: *;
 * - cache per site (Host), bounded in bytes;
 * - only as a subresource: no service worker registration (`Service-Worker`
 *   header) and no Sec-Fetch-Dest other than script, style, font or empty;
 * - only URLs the page renderer minted for this site: `sig` is an HMAC of the
 *   site host and the target URL (core/security/proxySignature.js).
 *
 * Media has its own routes: /api/proxy/image and /api/proxy/audio.
 */

import { NextResponse } from 'next/server';
import { safeFetch, OutboundError, outboundErrorStatus } from '@/core/security/outboundFetch';
import { verifyProxyTarget } from '@/core/security/proxySignature';
import { resolveSite } from '@/core/sites/resolve';
import {
  ASSET_CONTENT_TYPES,
  assetExtension,
  createAssetCache,
  proxyCacheKey,
  proxySecurityHeaders,
  refuseRequestKind,
} from '@/core/security/proxyPolicy';

export const dynamic = 'force-dynamic';

const ALLOWED_EXTENSIONS = [
  '.js', '.mjs',                              // Scripts
  '.css',                                     // Styles
  '.wasm', '.data',                           // WebAssembly
  '.json',                                    // Data
  '.woff', '.woff2', '.ttf', '.otf', '.eot',  // Fonts
];
const CONTENT_TYPES = Object.fromEntries(ALLOWED_EXTENSIONS.map((ext) => [ext, ASSET_CONTENT_TYPES[ext]]));

const MAX_UPSTREAM_BYTES = 15 * 1024 * 1024;
const cache = createAssetCache({ maxBytes: 48 * 1024 * 1024, maxEntryBytes: 8 * 1024 * 1024 });

function errorResponse(status, error) {
  return NextResponse.json({ error }, {
    status,
    headers: { ...proxySecurityHeaders(), 'Cache-Control': 'no-store' },
  });
}

export async function GET(request) {
  try {
    const refused = refuseRequestKind(request);
    if (refused) {
      return errorResponse(403, `Not allowed for this request (${refused})`);
    }

    const { searchParams } = new URL(request.url);
    const targetUrl = searchParams.get('url');

    if (!targetUrl) {
      return errorResponse(400, 'Missing url parameter');
    }

    const { host: siteHost } = await resolveSite(request);
    if (!verifyProxyTarget(siteHost, targetUrl, searchParams.get('sig'))) {
      return errorResponse(403, 'Not allowed: this URL was not issued by this site');
    }

    let parsedUrl;
    try {
      parsedUrl = new URL(targetUrl);
    } catch {
      return errorResponse(400, 'Invalid URL');
    }

    if (parsedUrl.protocol !== 'https:') {
      return errorResponse(400, 'Only HTTPS URLs allowed');
    }

    const extension = assetExtension(parsedUrl.pathname, CONTENT_TYPES);
    if (!extension) {
      return errorResponse(400, 'File type not allowed. Use /api/proxy/image or /api/proxy/audio for media.');
    }
    const contentType = CONTENT_TYPES[extension];

    const key = proxyCacheKey(request, parsedUrl.href);
    const cached = cache.get(key);
    if (cached) {
      return new NextResponse(cached.body, {
        status: 200,
        headers: {
          ...proxySecurityHeaders(cached.contentType),
          'Content-Type': cached.contentType,
          'Cache-Control': 'public, max-age=3600',
          'X-Proxy-Cache': 'HIT',
        },
      });
    }

    const upstream = await safeFetch(parsedUrl, { maxBytes: MAX_UPSTREAM_BYTES });

    if (upstream.status < 200 || upstream.status >= 300) {
      return errorResponse(upstream.status === 404 ? 404 : 502, `Failed to fetch: ${upstream.status}`);
    }

    cache.set(key, upstream.body, contentType);

    return new NextResponse(upstream.body, {
      status: 200,
      headers: {
        ...proxySecurityHeaders(contentType),
        'Content-Type': contentType,
        'Cache-Control': 'public, max-age=3600',
        'X-Proxy-Cache': 'MISS',
      },
    });
  } catch (error) {
    if (error instanceof OutboundError) {
      return errorResponse(outboundErrorStatus(error.code), `Proxy refused: ${error.code}`);
    }
    console.error('Proxy error:', error);
    return errorResponse(500, 'Proxy failed');
  }
}
