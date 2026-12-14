// middleware.js
import { NextResponse } from 'next/server';
import securityMiddleware from './core/security/securityMiddleware.js';
import { getFunctionRewrite } from './core/routes/functionRewrites.js';
import { defaultDomain } from './core/sites/resolve.js';
import { isInternalHost, isLoopbackHost } from './core/security/internalHost.js';
import { siteHostHeader } from './core/security/siteHost.js';
import { isServiceWorkerScriptRequest, serviceWorkerKillSwitchResponse } from './core/security/serviceWorkerKill.js';
import { remoteImageToken } from './core/security/remoteImageToken.js';

export async function middleware(request) {
  const { pathname } = request.nextUrl;
  const url = request.nextUrl.clone();

  // "Internal" (the box itself, a health check) skips the security checks.
  // It is decided on literals only (core/security/internalHost.js): the Host
  // must be `localhost` or a private IP address — `10.example.com` is a name,
  // not an address. X-Forwarded-Host can come from the client, so it can only
  // turn the checks on — a proxy that rewrites Host to localhost but forwards
  // the public name — never off.
  const host = request.headers.get('host') || '';
  const forwardedHost = request.headers.get('x-forwarded-host');
  const isInternal = isInternalHost(host) && (!forwardedHost || isInternalHost(forwardedHost));

  // The site is the Host (core/security/siteHost.js). Whatever X-Forwarded-Host
  // the client sent, what reaches pages, route handlers and libraries is that
  // same site: NextAuth builds sign-in links and callback URLs from
  // X-Forwarded-Host, and Next copies Host into it only when it is missing.
  const siteHost = siteHostHeader(host, forwardedHost);
  const requestHeaders = new Headers(request.headers);
  if (siteHost) requestHeaders.set('x-forwarded-host', siteHost);
  else requestHeaders.delete('x-forwarded-host');
  const passOn = { request: { headers: requestHeaders } };

  // Nothing under /api/ is a service worker. A browser asking for one here is
  // registering or updating a worker someone planted through the old asset
  // proxies: answer one that unregisters itself (a 403 would keep the old one).
  if (pathname.startsWith('/api/') && isServiceWorkerScriptRequest(request.headers)) {
    return serviceWorkerKillSwitchResponse();
  }

  // Next's image optimizer fetches remote URLs itself, follows redirects and
  // checks no address (SSRF: 127.0.0.1, 169.254.169.254…). Remote images go
  // through /api/proxy/remote-image instead (safeFetch: public addresses only,
  // every redirect re-checked); next.config.js allows no remote host in
  // production, so a request that skipped this rewrite fails closed.
  // The route only answers URLs carrying `t` (core/security/remoteImageToken.js),
  // so it can't be called directly as an open proxy.
  if (pathname === '/_next/image') {
    const target = request.nextUrl.searchParams.get('url');
    if (target && !target.startsWith('/')) {
      const token = await remoteImageToken(target);
      // next dev without a secret: the optimizer as before (remotePatterns '**' in dev)
      if (!token && process.env.NODE_ENV !== 'production') return NextResponse.next(passOn);
      const rewritten = request.nextUrl.clone();
      rewritten.searchParams.set('url', `/api/proxy/remote-image?url=${encodeURIComponent(target)}${token ? `&t=${token}` : ''}`);
      return NextResponse.rewrite(rewritten, passOn);
    }
    return NextResponse.next(passOn);
  }

  // Early return for health checks - no logging, no processing
  if (pathname === '/health') {
    return NextResponse.next(passOn);
  }

  // Handle private IP requests from load balancers (not localhost)
  if (isInternal && !isLoopbackHost(host) && pathname === '/') {
    // Redirect to health check endpoint
    url.pathname = '/api/health';
    return NextResponse.rewrite(url, passOn);
  }

  // Early return for static files - BEFORE rate limiting to avoid counting them
  // This prevents static assets (JS, CSS, images, fonts) from counting toward rate limits
  if (
    pathname.startsWith('/_next') ||
    pathname.startsWith('/static') ||
    pathname.includes('/chunks/') ||
    pathname.includes('.js.map') ||
    pathname.includes('.css.map') ||
    /\.(js|css|map|json|png|jpg|jpeg|gif|ico|svg|webp|woff|woff2|ttf|eot)$/i.test(pathname)
  ) {
    return NextResponse.next(passOn);
  }

  // Reject server-side script extensions outright. JasonJS doesn't run PHP /
  // ASP / CGI etc., so any request for one of these is a vulnerability scan.
  // Returning 404 here keeps them out of dynamic-page detection (which would
  // otherwise log "Testing dynamic pattern: :slug" for every bot probe) and
  // avoids counting them against rate limits.
  if (/\.(php\d?|phtml|asp|aspx|cgi|jsp|jspx|do|action|pl|cfm|shtml)(\?|$)/i.test(pathname)) {
    return new NextResponse(null, { status: 404 });
  }

  // Handle sitemap.xml requests specially
  if (pathname === '/sitemap.xml') {
    const url = request.nextUrl.clone();
    url.pathname = '/api/sitemap';
    return NextResponse.rewrite(url, passOn);
  }

  // Handle rss.xml requests similarly
  if (pathname === '/rss.xml') {
    const url = request.nextUrl.clone();
    url.pathname = '/api/rss';
    return NextResponse.rewrite(url, passOn);
  }

  // Handle robots.txt — framework-generated with sitemap reference
  if (pathname === '/robots.txt') {
    const url = request.nextUrl.clone();
    url.pathname = '/api/robots.txt';
    return NextResponse.rewrite(url, passOn);
  }

  // Apply security middleware (only for non-private IPs and in production)
  // Now only applies to actual page/API requests, not static assets
  const isDevelopment = process.env.NODE_ENV === 'development';

  // No query parameter skips it: `?dev=true` on /api/* used to turn off rate
  // limits, bans, threat detection and honeypots for anyone who added it.
  if (!isInternal && !isDevelopment) {
    const securityResponse = await securityMiddleware(request);
    if (securityResponse) {
      // Request was blocked by security middleware
      return securityResponse;
    }
  }

  // Check for function route rewrites before API passthrough
  // This allows clean URLs like /llm to execute functions/llm.js
  if (!pathname.startsWith('/api') && !pathname.startsWith('/_next')) {
    // Resolve host for route lookup (strip port, handle localhost/tunnels)
    let resolvedHost = siteHost.split(':')[0];
    if (resolvedHost === 'localhost' || resolvedHost === '127.0.0.1') {
      resolvedHost = defaultDomain() || resolvedHost;
    }

    const rewrite = await getFunctionRewrite(request, resolvedHost);
    if (rewrite) {
      const rewriteUrl = request.nextUrl.clone();
      rewriteUrl.pathname = `/api/${rewrite.functionName}`;
      // Forward route params as query string
      for (const [key, value] of Object.entries(rewrite.params)) {
        if (key !== '*') {
          rewriteUrl.searchParams.set(key, value);
        }
      }
      return NextResponse.rewrite(rewriteUrl, passOn);
    }
  }

  // Allow API routes to pass through (after security checks)
  if (pathname.startsWith('/api')) {
    return NextResponse.next(passOn);
  }

  // Add security headers to all responses
  const response = NextResponse.next(passOn);
  addSecurityHeaders(response);
  return response;
}

/**
 * Add security headers to response
 */
function addSecurityHeaders(response) {
  // Prevent clickjacking
  response.headers.set('X-Frame-Options', 'SAMEORIGIN');

  // Prevent MIME type sniffing
  response.headers.set('X-Content-Type-Options', 'nosniff');

  // Enable XSS protection
  response.headers.set('X-XSS-Protection', '1; mode=block');

  // Referrer policy
  response.headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');

  // Permissions policy (limit browser features)
  // camera=(self): pages served by the site itself may request the camera;
  // third-party iframes still cannot. This used to be `camera=()` — an EMPTY
  // allowlist, which blocks the camera for everyone including the site's own
  // pages. Chrome then does not expose `navigator.mediaDevices` at all, so any
  // QR / barcode scanner dies with:
  //   TypeError: can't access property "getUserMedia",
  //   navigator.mediaDevices is undefined
  // Microphone and geolocation remain blocked.
  response.headers.set(
    'Permissions-Policy',
    'camera=(self), microphone=(), geolocation=()'
  );

  // Content Security Policy is set in next.config.js - don't override here

  // HSTS (Strict Transport Security) - only in production
  if (process.env.NODE_ENV === 'production') {
    response.headers.set(
      'Strict-Transport-Security',
      'max-age=31536000; includeSubDomains'
    );
  }

  return response;
}

export const config = {
  matcher: [
    '/health',
    '/_next/image',
    '/sitemap.xml',
    '/rss.xml',
    '/robots.txt',
    // Exclude: _next internals, favicon, source maps, static assets
    '/((?!_next/static|_next/image|_next/webpack-hmr|favicon\\.ico|.*\\.ico$|.*\\.png$|.*\\.jpg$|.*\\.jpeg$|.*\\.gif$|.*\\.svg$|.*\\.webp$|.*\\.js\\.map|.*\\.css\\.map|chunks/).*)',
    '/api/:path*'
  ],
}