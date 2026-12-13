/**
 * Path-based Asset Proxy - /api/proxy/ext/{host}/{path}
 *
 * For libraries like js-dos that build URLs by appending a path to a prefix:
 * pathPrefix "/api/proxy/ext/v8.js-dos.com/latest/" + "emulators.js".
 *
 * Security (it answers from the site's own origin):
 * - only the hosts in core/security/proxyPolicy.js (v8.js-dos.com by default,
 *   more with PROXY_EXT_ALLOWED_HOSTS); anything else → 404;
 * - only known asset extensions, with our content type (never HTML or SVG);
 * - nosniff, no Access-Control-Allow-Origin: *;
 * - outbound call through safeFetch (public https only, redirects re-checked);
 * - cache per site (Host), bounded in bytes;
 * - never as a service worker (js-dos may start ordinary workers from here).
 * The old "/api/proxy/https:/host/path" form is gone (it was an open proxy).
 */

import { NextResponse } from 'next/server';
import { safeFetch, OutboundError, outboundErrorStatus } from '@/core/security/outboundFetch';
import {
  ASSET_CONTENT_TYPES,
  assetExtension,
  createAssetCache,
  isExtHostAllowed,
  proxyCacheKey,
  proxySecurityHeaders,
  refuseRequestKind,
} from '@/core/security/proxyPolicy';

export const dynamic = 'force-dynamic';

const MAX_UPSTREAM_BYTES = 32 * 1024 * 1024; // js-dos wasm/data bundles
const cache = createAssetCache({ maxBytes: 64 * 1024 * 1024, maxEntryBytes: 16 * 1024 * 1024 });

function errorResponse(status, error) {
  return NextResponse.json({ error }, {
    status,
    headers: { ...proxySecurityHeaders(), 'Cache-Control': 'no-store' },
  });
}

export async function GET(request, context) {
  try {
    const refused = refuseRequestKind(request, null);
    if (refused) {
      return errorResponse(403, `Not allowed for this request (${refused})`);
    }

    const { path: pathSegments } = await context.params;

    if (!pathSegments || pathSegments[0] !== 'ext') {
      return errorResponse(404, 'Not found');
    }

    const [, domain, ...rest] = pathSegments;
    if (!domain || !isExtHostAllowed(domain)) {
      return errorResponse(404, 'Not found');
    }

    let targetUrl;
    try {
      targetUrl = new URL(`https://${domain}/${rest.map(encodeURIComponent).join('/')}`);
    } catch {
      return errorResponse(400, 'Invalid URL');
    }

    const extension = assetExtension(targetUrl.pathname);
    if (!extension) {
      return errorResponse(415, 'File type not allowed');
    }
    const contentType = ASSET_CONTENT_TYPES[extension];

    const key = proxyCacheKey(request, targetUrl.href);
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

    const upstream = await safeFetch(targetUrl, {
      allowHost: (h) => isExtHostAllowed(h),
      maxBytes: MAX_UPSTREAM_BYTES,
    });

    if (upstream.status < 200 || upstream.status >= 300) {
      return errorResponse(upstream.status === 404 ? 404 : 502, `Upstream answered ${upstream.status}`);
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
    console.error('Path proxy error:', error);
    return errorResponse(502, 'Proxy failed');
  }
}
