import { NextResponse } from 'next/server';
import { existsSync, mkdirSync, createReadStream } from 'fs';
import { writeFile, readFile, stat, open } from 'fs/promises';
import { Readable } from 'stream';
import path from 'path';
import crypto from 'crypto';
import { safeFetch, OutboundError } from '@/core/security/outboundFetch';
import { audioContentType, isMediaUrlAllowed, proxySecurityHeaders } from '@/core/security/proxyPolicy';
import { createGate, GateBusyError, cacheCapBytes, scheduleDirCap, touch } from '@/core/security/mediaCache';

// Export configuration
export const dynamic = 'force-dynamic';

// Cache settings
const CACHE_MAX_AGE = 60 * 60 * 24 * 7; // 7 days in seconds
const CACHE_DIR = path.join(process.cwd(), '.audio-cache');
// Limits (core/security/mediaCache.js): an upstream download is buffered in
// memory, so at most 2 at once of at most 100 MB each; cached files are
// streamed from disk (a Range request reads only its range); the disk cache is
// capped (PROXY_AUDIO_CACHE_MAX_MB, default 2048) and evicts the least recently used.
const MAX_UPSTREAM_BYTES = 100 * 1024 * 1024;
const CACHE_MAX_BYTES = cacheCapBytes('PROXY_AUDIO_CACHE_MAX_MB', 2048);
const downloads = createGate({ max: 2, maxQueue: 16, waitMs: 30000 });

// Security: this route answers from the site's own origin, so it only ever
// answers audio/* (the upstream header is used only if it is audio/*, otherwise
// the format comes from the bytes) and always with nosniff.
const SAFE = proxySecurityHeaders();

function textError(body, status) {
  return new NextResponse(body, {
    status,
    headers: { ...SAFE, 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

// Ensure cache directory exists
if (!existsSync(CACHE_DIR)) {
  try {
    mkdirSync(CACHE_DIR, { recursive: true });
    console.log('Created audio cache directory:', CACHE_DIR);
  } catch (error) {
    console.error('Failed to create cache directory:', error);
  }
}

// Function to normalize URL for caching
// This removes AWS signature parameters that change over time
function getNormalizedUrl(url) {
  try {
    const parsedUrl = new URL(url);
    
    // For AWS S3 URLs, remove signature-related parameters
    if (
      url.includes('amazonaws.com') || 
      url.includes('prod-files-secure.s3') ||
      url.includes('notion.so')
    ) {
      // AWS signature params to remove
      const signatureParams = [
        'X-Amz-Signature',
        'X-Amz-Date',
        'X-Amz-SignedHeaders',
        'X-Amz-Expires',
        'X-Amz-Algorithm',
        'X-Amz-Credential',
        'X-Amz-Security-Token'
      ];
      
      // Remove signature params from the URL
      signatureParams.forEach(param => {
        parsedUrl.searchParams.delete(param);
      });
      
      // If the URL has an Amz prefix but without params, it's likely still pointing to the same resource
      return parsedUrl.origin + parsedUrl.pathname;
    }
    
    // For other URLs, keep as is
    return url;
  } catch (e) {
    console.warn('Error normalizing URL:', e);
    return url; // Return original URL if parsing fails
  }
}

// Function to generate a cache key from URL
function getCacheKey(url) {
  // Use the normalized URL to create a consistent cache key
  const normalizedUrl = getNormalizedUrl(url);
  return crypto.createHash('md5').update(normalizedUrl).digest('hex');
}

// Function to get cache path for a URL
function getCachePath(url) {
  const cacheKey = getCacheKey(url);
  return path.join(CACHE_DIR, cacheKey);
}

// Cached file for a URL: path, size and a content type re-derived from its
// first bytes (never trusted from the metadata alone). Does not read the file.
async function getCachedFile(url) {
  const cachePath = getCachePath(url);
  let st;
  try {
    st = await stat(cachePath);
  } catch {
    return null;
  }
  if (!st.isFile() || st.size === 0) return null;

  let declared = 'audio/mpeg';
  try {
    declared = JSON.parse(await readFile(`${cachePath}.meta`, 'utf8')).contentType || declared;
  } catch {
    console.warn('No metadata found for cached audio:', getNormalizedUrl(url));
  }
  const head = Buffer.alloc(16);
  let fh;
  try {
    fh = await open(cachePath, 'r');
    await fh.read(head, 0, 16, 0);
  } catch {
    return null;
  } finally {
    await fh?.close().catch(() => {});
  }
  touch(cachePath);
  return { path: cachePath, size: st.size, contentType: audioContentType(declared, head, detectAudioFormat) };
}

function fileBody(file, start, end) {
  return Readable.toWeb(createReadStream(file, { start, end }));
}

// Function to save data to cache
async function saveToCache(url, data, contentType) {
  try {
    const cachePath = getCachePath(url);
    const normalizedUrl = getNormalizedUrl(url);
    
    // Save the file
    await writeFile(cachePath, data);
    
    // Save metadata
    const metadataPath = `${cachePath}.meta`;
    const metadata = {
      url: normalizedUrl, // Store the normalized URL
      contentType,
      cachedAt: new Date().toISOString()
    };
    
    await writeFile(metadataPath, JSON.stringify(metadata));
    scheduleDirCap(CACHE_DIR, CACHE_MAX_BYTES);
    return true;
  } catch (error) {
    console.error('Failed to cache audio:', error);
    return false;
  }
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

// Function to detect audio format based on magic numbers/headers
function detectAudioFormat(data) {
  if (data.length < 12) return 'audio/mpeg'; // Default if too small to detect

  // Check for MP3 (ID3v2)
  if (data[0] === 0x49 && data[1] === 0x44 && data[2] === 0x33) {
    return 'audio/mpeg';
  }
  
  // Check for MP3 (without ID3, starts with sync word)
  if ((data[0] === 0xFF && (data[1] & 0xE0) === 0xE0)) {
    return 'audio/mpeg';
  }
  
  // Check for WAV (RIFF header)
  if (data[0] === 0x52 && data[1] === 0x49 && data[2] === 0x46 && data[3] === 0x46 &&
      data[8] === 0x57 && data[9] === 0x41 && data[10] === 0x56 && data[11] === 0x45) {
    return 'audio/wav';
  }
  
  // Check for OGG
  if (data[0] === 0x4F && data[1] === 0x67 && data[2] === 0x67 && data[3] === 0x53) {
    return 'audio/ogg';
  }

  // Check for M4A/AAC (ftyp header)
  if (data[4] === 0x66 && data[5] === 0x74 && data[6] === 0x79 && data[7] === 0x70) {
    return 'audio/mp4';
  }

  // Default to MP3 if we can't identify
  return 'audio/mpeg';
}

export async function GET(request) {
  try {
    // Get audio URL from query
    const url = new URL(request.url);
    let audioUrl = url.searchParams.get('url');
    
    if (!audioUrl) {
      return textError('Missing URL parameter', 400);
    }

    // Apply URL sanitization to fix encoding issues
    audioUrl = sanitizeUrl(audioUrl);
    
    // Check if this is an AWS signed URL that needs special handling
    const isAwsSignedUrl = audioUrl.includes('X-Amz-Signature') && 
                           (audioUrl.includes('amazonaws.com') || 
                            audioUrl.includes('prod-files-secure.s3'));

    // Allowed sources: S3, Notion and Tally, by exact host name (not substring),
    // https only. Redirects are re-checked against the same list in safeFetch.
    let parsedAudioUrl;
    try {
      parsedAudioUrl = new URL(audioUrl);
    } catch {
      return textError('Invalid URL', 400);
    }
    if (!isMediaUrlAllowed(parsedAudioUrl)) {
      console.warn(`Blocked audio from non-allowed source: ${parsedAudioUrl.protocol}//${parsedAudioUrl.hostname}`);
      return textError('Invalid audio source', 403);
    }
    
    // Get the normalized URL for logging
    const normalizedUrl = getNormalizedUrl(audioUrl);
    
    // Extract range header if present (for streaming audio)
    const rangeHeader = request.headers.get('range');
    
    // Check if we have this audio cached (streamed from disk, never loaded whole)
    const cached = await getCachedFile(audioUrl);
    if (cached) {
      console.log(`Cache HIT for audio: ${normalizedUrl.substring(0, 50)}...`);
      const common = {
        ...SAFE,
        'Content-Type': cached.contentType,
        'Cache-Control': `public, max-age=${CACHE_MAX_AGE}`,
        'X-Cache': 'HIT',
        'Accept-Ranges': 'bytes',
      };

      const matches = rangeHeader ? rangeHeader.match(/^bytes=(\d+)-(\d+)?$/) : null;
      if (matches) {
        const start = parseInt(matches[1], 10);
        const end = Math.min(matches[2] ? parseInt(matches[2], 10) : cached.size - 1, cached.size - 1);
        if (start >= cached.size || start > end) {
          return new NextResponse(null, {
            status: 416,
            headers: { ...SAFE, 'Content-Range': `bytes */${cached.size}`, 'Cache-Control': 'no-store' },
          });
        }
        console.log(`Serving range ${start}-${end}/${cached.size} for ${normalizedUrl.substring(0, 50)}...`);
        return new NextResponse(fileBody(cached.path, start, end), {
          status: 206,
          headers: {
            ...common,
            'Content-Range': `bytes ${start}-${end}/${cached.size}`,
            'Content-Length': String(end - start + 1),
          },
        });
      }
      if (rangeHeader) console.warn('Invalid range header:', rangeHeader);

      return new NextResponse(fileBody(cached.path, 0, cached.size - 1), {
        headers: { ...common, 'Content-Length': String(cached.size) },
      });
    }

    console.log(`Cache MISS for audio: ${normalizedUrl.substring(0, 50)}...`);
    
    // Build headers for fetch
    const fetchHeaders = {
      // Add standard headers for AWS signed URLs when needed
      ...(isAwsSignedUrl ? {
        'Accept': '*/*',
        'User-Agent': 'Mozilla/5.0 Studio Audio Proxy'
      } : {})
    };
    
    // Forward range header if present
    if (rangeHeader) {
      fetchHeaders['Range'] = rangeHeader;
    }

    // safeFetch: public https only, known buckets on every hop, size and time
    // capped; at most 2 downloads at once (each is buffered in memory).
    const response = await downloads.run(() => safeFetch(parsedAudioUrl, {
      allowUrl: (u) => isMediaUrlAllowed(u),
      headers: fetchHeaders,
      maxBytes: MAX_UPSTREAM_BYTES,
      timeoutMs: 60000,
    }));

    // Handle error response
    if (response.status < 200 || response.status >= 300) {
      console.error(`Failed to fetch audio (${response.status}): ${normalizedUrl}`);
      throw new Error(`Failed to fetch audio: ${response.status}`);
    }

    const buffer = response.body;

    // audio/* from upstream, otherwise detected from the bytes (never text/html & co.)
    const finalContentType = audioContentType(response.headers['content-type'], buffer, detectAudioFormat);

    // Save to cache for future requests (only if it's a full response)
    if (response.status !== 206) {
      await saveToCache(audioUrl, buffer, finalContentType);
    }
    
    // Forward the appropriate status and headers
    const headers = {
      ...SAFE,
      'Content-Type': finalContentType,
      'Content-Length': buffer.length.toString(),
      'Cache-Control': `public, max-age=${CACHE_MAX_AGE}`,
      'Accept-Ranges': 'bytes',
      'X-Cache': 'MISS'
    };
    
    // If it's a partial response, forward the Content-Range header
    if (response.status === 206) {
      headers['Content-Range'] = response.headers['content-range'];
      
      return new NextResponse(buffer, {
        status: 206,
        headers
      });
    }
    
    return new NextResponse(buffer, { headers });
  } catch (error) {
    if (error instanceof GateBusyError) {
      return textError('Busy, try again', 503);
    }
    if (error instanceof OutboundError && error.code !== 'timeout' && error.code !== 'aborted') {
      console.warn(`Audio proxy refused (${error.code})`);
      return textError('Invalid audio source', error.code === 'too_large' ? 413 : 403);
    }
    console.error('Audio proxy error:', error);
    return textError('Error fetching audio', 500);
  }
} 