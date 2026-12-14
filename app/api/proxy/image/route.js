// app/api/proxy/image/route.js
import { NextResponse } from 'next/server';
import jasonConfig from '@/jason.config';
import {
  getNormalizedUrl,
  getFromCache,
  saveToCache,
} from '@/core/db/adapters/notion/imageCache';
import { safeFetch, OutboundError } from '@/core/security/outboundFetch';
import { imageContentType, isMediaUrlAllowed, proxySecurityHeaders } from '@/core/security/proxyPolicy';
import { createGate, GateBusyError } from '@/core/security/mediaCache';

// Export configuration
export const dynamic = 'force-dynamic';

// Cache settings
const CACHE_MAX_AGE = 60 * 60 * 24 * 7; // 7 days in seconds
const MAX_UPSTREAM_BYTES = 25 * 1024 * 1024;
// Each download is buffered in memory: at most 6 at once, a short queue, then 503-ish
// (the stale cached copy if there is one). Disk cap: core/db/adapters/notion/imageCache.js.
const downloads = createGate({ max: 6, maxQueue: 64, waitMs: 20000 });

// Security: this route answers from the site's own origin. The content type is
// taken from the bytes (PNG/JPEG/GIF/WEBP/AVIF, or SVG with a sandbox CSP),
// never from the upstream header or the cache metadata — an "image" that the
// upstream labels text/html would otherwise be a page on the site.
function serveImage(data, declaredType, cacheState) {
  const contentType = imageContentType(data, declaredType);
  if (!contentType) return null;
  return new NextResponse(data, {
    headers: {
      ...proxySecurityHeaders(contentType),
      'Content-Type': contentType,
      'Cache-Control': `public, max-age=${CACHE_MAX_AGE}`,
      'X-Cache': cacheState,
    },
  });
}

function textError(body, status, extra = {}) {
  return new NextResponse(body, {
    status,
    headers: { ...proxySecurityHeaders(), 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', ...extra },
  });
}

// When a live fetch fails (e.g. an expired Notion presigned URL), fall back to
// any bytes we already cached for this file — the render-time warmer normally
// put them there. If we have nothing, return a real error status (NOT a 200
// with a placeholder pixel), so next/image treats it as a failure and retries
// on a later render instead of caching a permanent blank.
async function failureResponse(imageUrl, reason) {
  const stale = imageUrl ? await getFromCache(imageUrl) : { cacheHit: false };
  if (stale.cacheHit) {
    const res = serveImage(stale.data, stale.contentType, 'STALE');
    if (res) return res;
  }
  return textError(`Image unavailable: ${reason}`, 502, { 'X-Image-Error': reason });
}

// Properly clean and decode URLs
function sanitizeUrl(url) {
  if (!url) return '';
  
  // Replace HTML-encoded ampersands and other entities
  let cleanUrl = url.replace(/&amp;/g, '&')
                    .replace(/&quot;/g, '"')
                    .replace(/&lt;/g, '<')
                    .replace(/&gt;/g, '>')
                    .replace(/&#x2F;/g, '/');
  
  // Try to fix double encoding issues if present
  try {
    if (cleanUrl.includes('%25')) {
      cleanUrl = decodeURIComponent(cleanUrl);
    }
  } catch (e) {
    console.warn('Error decoding URL parameter:', e);
  }
  
  return cleanUrl;
}

export async function GET(request) {
  // Hoisted so the catch block can still attempt a cache fallback for it.
  let imageUrl;
  try {
    // Get image URL from query
    const url = new URL(request.url);
    imageUrl = url.searchParams.get('url');

    if (!imageUrl) {
      return textError('Missing URL parameter', 400);
    }

    // Apply URL sanitization to fix encoding issues
    imageUrl = sanitizeUrl(imageUrl);
    
    // Check if this is an AWS signed URL that needs special handling
    const isAwsSignedUrl = imageUrl.includes('X-Amz-Signature') && 
                           (imageUrl.includes('amazonaws.com') || 
                            imageUrl.includes('prod-files-secure.s3'));

    // Allowed sources: S3, Notion and Tally, by exact host name (not substring),
    // https only. Redirects are re-checked against the same list in safeFetch.
    let parsedUrl;
    try {
      parsedUrl = new URL(imageUrl);
    } catch (error) {
      return textError('Invalid URL', 400);
    }
    if (!isMediaUrlAllowed(parsedUrl)) {
      console.warn(`Blocked image from non-allowed source: ${parsedUrl.protocol}//${parsedUrl.hostname}`);
      return textError('Invalid image source', 403);
    }

    // Get the normalized URL for logging
    const normalizedUrl = getNormalizedUrl(imageUrl);
    
    // Check if we have this image cached
    const cached = await getFromCache(imageUrl);
    if (cached.cacheHit) {
      const hit = serveImage(cached.data, cached.contentType, 'HIT');
      if (hit) {
        console.log(`Cache HIT for: ${normalizedUrl.substring(0, 50)}...`);
        return hit;
      }
      // Cached bytes are not an image we can serve: refetch instead.
    }

    console.log(`Cache MISS for: ${normalizedUrl.substring(0, 50)}...`);

    // Set up request headers (especially important for private/signed URLs)
    const requestHeaders = {
      'User-Agent': jasonConfig.proxyUserAgent,
      'Accept': 'image/*,*/*',
      'Referer': url.origin,
      'Origin': url.origin
    };

    // For AWS/Notion URLs, add specific headers
    if (isAwsSignedUrl) {
      requestHeaders['Cache-Control'] = 'no-cache';
      requestHeaders['Pragma'] = 'no-cache';
    }

    // For tally.so, add authorization if present in the original URL
    if (imageUrl.includes('storage.tally.so') && imageUrl.includes('accessToken=')) {
      const accessToken = parsedUrl.searchParams.get('accessToken');
      if (accessToken) {
        requestHeaders['Authorization'] = `Bearer ${accessToken}`;
      }
    }

    // Fetch the image with retry logic
    let imageResponse;
    let retryCount = 0;
    const maxRetries = 3;
    
    while (retryCount <= maxRetries) {
      try {
        // Add retry delay if not the first attempt
        if (retryCount > 0) {
          await new Promise(resolve => setTimeout(resolve, 500 * retryCount));
          console.log(`Retry ${retryCount} for: ${normalizedUrl.substring(0, 50)}...`);
        }
        
        // safeFetch: public https only, redirects re-checked against the
        // same host list, size and time capped.
        imageResponse = await downloads.run(() => safeFetch(parsedUrl, {
          allowUrl: (u) => isMediaUrlAllowed(u),
          headers: requestHeaders,
          maxBytes: MAX_UPSTREAM_BYTES,
        }));
        imageResponse.ok = imageResponse.status >= 200 && imageResponse.status < 300;

        if (imageResponse.ok) {
          console.log(`Successfully fetched image: ${normalizedUrl.substring(0, 50)}... (${imageResponse.status})`);
          break;
        }
        
        // If status is 403 or 404, log the full error details and try one more time
        if (imageResponse.status === 403 || imageResponse.status === 404) {
          console.error(`Error ${imageResponse.status} fetching image:`, normalizedUrl.substring(0, 100));
          
          // For 403 errors with AWS URLs, try once more with modified headers
          if (imageResponse.status === 403 && isAwsSignedUrl && retryCount === 0) {
            // Try with different headers
            requestHeaders['Cache-Control'] = 'no-cache';
            requestHeaders['Pragma'] = 'no-cache';
            retryCount++;
            continue;
          }
          
          break;
        }
        
        retryCount++;
      } catch (fetchError) {
        // A refused URL (blocked host/address, too large) will not get better on
        // retry, and a full download queue should not be retried from here.
        if (fetchError instanceof GateBusyError) throw fetchError;
        if (fetchError instanceof OutboundError && fetchError.code !== 'timeout' && fetchError.code !== 'aborted') {
          throw fetchError;
        }
        console.error(`Fetch retry ${retryCount}/${maxRetries} failed:`, fetchError);
        retryCount++;
        
        if (retryCount > maxRetries) {
          throw fetchError;
        }
      }
    }

    if (!imageResponse || !imageResponse.ok) {
      console.error(`Failed to fetch image: ${imageResponse?.status} from URL: ${normalizedUrl.substring(0, 100)}`);
      return failureResponse(imageUrl, `upstream ${imageResponse?.status || 'error'}`);
    }

    const imageBuffer = imageResponse.body;

    // The type comes from the bytes; the upstream header only decides whether SVG is acceptable.
    const contentType = imageContentType(imageBuffer, imageResponse.headers['content-type']);
    if (!contentType) {
      console.error('Invalid image data received from URL:', normalizedUrl.substring(0, 100));
      return failureResponse(imageUrl, 'invalid image data');
    }

    // Cache the image
    await saveToCache(imageUrl, imageBuffer, contentType);

    return new NextResponse(imageBuffer, {
      headers: {
        ...proxySecurityHeaders(contentType),
        'Content-Type': contentType,
        'Cache-Control': `public, max-age=${CACHE_MAX_AGE}`,
        'X-Cache': 'MISS'
      }
    });
  } catch (error) {
    if (error instanceof GateBusyError) {
      return failureResponse(imageUrl, 'busy');
    }
    if (error instanceof OutboundError && error.code !== 'timeout' && error.code !== 'aborted') {
      console.warn(`Image proxy refused (${error.code}): ${String(imageUrl || '').substring(0, 100)}`);
      return textError('Invalid image source', error.code === 'too_large' ? 413 : 403);
    }
    console.error('Image proxy error:', error);
    // imageUrl may be undefined if we threw before parsing it; guard the fallback.
    try {
      return await failureResponse(imageUrl, 'server error');
    } catch {
      return textError('Image unavailable', 502, { 'X-Image-Error': 'server error' });
    }
  }
}