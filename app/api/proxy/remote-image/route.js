// app/api/proxy/remote-image/route.js
//
// Where Next's image optimizer gets remote images from. middleware.js rewrites
// `/_next/image?url=https://host/x.jpg&w=…` to
// `/_next/image?url=/api/proxy/remote-image?url=https://host/x.jpg&w=…`, and
// next.config.js allows no remote hosts in production: the optimizer itself
// never calls out (it used to fetch any https URL and follow redirects, also to
// 127.0.0.1 or 169.254.169.254, answering with the upstream status).
//
// Only for that rewrite, so it is not an open proxy for raw bytes. Two checks,
// both → 404:
//   - the request has no client IP: the optimizer asks from inside the process,
//     while anything from a browser carries one (Cloudflare's CF-Connecting-IP,
//     a proxy's X-Forwarded-For). Same rule the WAF uses to exempt it;
//   - the URL carries `t`, an HMAC of the target the middleware adds
//     (core/security/remoteImageToken.js). Not enough on its own: Next sends
//     the rewritten URL back to the browser in x-middleware-rewrite.
//
// Any public https host is still allowed (sites show images from anywhere,
// e.g. a news feed), through safeFetch: the socket only connects to public
// addresses, every redirect hop is checked again, 443 only, 25 MB, 20 s.
// Answers only image bytes (type from the bytes; SVG only if declared, with the
// sandbox headers). No disk cache here: the optimizer keeps its own.
import { NextResponse } from 'next/server';
import { safeFetch, OutboundError } from '@/core/security/outboundFetch';
import { imageContentType, proxySecurityHeaders } from '@/core/security/proxyPolicy';
import { createGate, GateBusyError } from '@/core/security/mediaCache';
import { verifyRemoteImageToken } from '@/core/security/remoteImageToken';
import threatDetector from '@/core/security/threatDetection';

export const dynamic = 'force-dynamic';

const MAX_UPSTREAM_BYTES = 25 * 1024 * 1024;
const downloads = createGate({ max: 8, maxQueue: 64, waitMs: 20000 });

function textError(body, status) {
  return new NextResponse(body, {
    status,
    headers: { ...proxySecurityHeaders(), 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

// Keep the upstream's freshness (the optimizer caches by it); nothing else.
function cacheControlFrom(upstream) {
  const cc = String(upstream || '');
  const m = /(?:^|,)\s*(?:s-maxage|max-age)\s*=\s*(\d+)/i.exec(cc);
  if (!m || /no-store|no-cache|private/i.test(cc)) return 'public, max-age=0';
  return `public, max-age=${Math.min(Number(m[1]), 60 * 60 * 24 * 30)}`;
}

export async function GET(request) {
  const params = new URL(request.url).searchParams;
  const target = params.get('url');
  if (threatDetector.extractIP(request) !== 'unknown') return textError('Not found', 404);
  if (!target || !(await verifyRemoteImageToken(target, params.get('t')))) return textError('Not found', 404);

  let upstream;
  try {
    upstream = await downloads.run(() => safeFetch(target, {
      headers: { accept: 'image/avif,image/webp,image/*;q=0.9,*/*;q=0.5', 'user-agent': 'Mozilla/5.0 (compatible; JasonJS-Image/1.0)' },
      maxBytes: MAX_UPSTREAM_BYTES,
      timeoutMs: 20000,
    }));
  } catch (error) {
    if (error instanceof GateBusyError) return textError('Busy, try again', 503);
    if (error instanceof OutboundError) {
      const refused = !['timeout', 'aborted', 'too_many_redirects', 'dns_empty', 'bad_encoding'].includes(error.code);
      if (refused) console.warn(`[remote-image] refused (${error.code}): ${String(target).slice(0, 120)}`);
      return textError(refused ? 'Image source not allowed' : 'Upstream error', refused ? (error.code === 'too_large' ? 413 : 403) : 502);
    }
    return textError('Upstream error', 502);
  }

  if (upstream.status < 200 || upstream.status >= 300) {
    return textError('Upstream error', upstream.status === 404 ? 404 : 502);
  }
  const contentType = imageContentType(upstream.body, upstream.headers['content-type']);
  if (!contentType) return textError('Not an image', 415);

  return new NextResponse(upstream.body, {
    headers: {
      ...proxySecurityHeaders(contentType),
      'Content-Type': contentType,
      'Cache-Control': cacheControlFrom(upstream.headers['cache-control']),
    },
  });
}
