// core/security/proxyPolicy.js
//
// What the asset proxies (/api/proxy/*) may fetch and how they answer.
// The proxies answer from the site's own origin, so anything they return that a
// browser can render as a page (HTML, SVG, XML) is XSS on every CM64 site.
// Rules:
//   - the content type is chosen here (from the extension or the bytes),
//     never copied from the upstream server;
//   - no HTML; SVG only from the image proxy, with a sandbox CSP;
//   - every answer carries `X-Content-Type-Options: nosniff`;
//   - no `Access-Control-Allow-Origin: *`;
//   - the in-memory cache is per site (Host) and bounded in bytes.

// ---------------------------------------------------------------------------
// /api/proxy/ext/<host>/<path> — only these hosts. It exists for js-dos, which
// builds URLs by appending paths to a prefix. Extra hosts: PROXY_EXT_ALLOWED_HOSTS
// (comma separated, exact host names) in the server env.
// ---------------------------------------------------------------------------
export const EXT_PROXY_DEFAULT_HOSTS = ['v8.js-dos.com'];

export function extProxyHosts(env = process.env) {
  const extra = String(env.PROXY_EXT_ALLOWED_HOSTS || '')
    .split(',')
    .map((h) => h.trim().toLowerCase().replace(/\.$/, ''))
    .filter((h) => /^[a-z0-9.-]+\.[a-z]{2,}$/.test(h));
  return [...new Set([...EXT_PROXY_DEFAULT_HOSTS, ...extra])];
}

export function isExtHostAllowed(hostname, env = process.env) {
  const h = String(hostname || '').toLowerCase().replace(/\.$/, '');
  return extProxyHosts(env).includes(h);
}

// Content types by extension for the generic proxies (?url= and ext/).
// No .html/.htm/.svg/.xml/.xhtml: those render as documents.
export const ASSET_CONTENT_TYPES = {
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
  '.data': 'application/octet-stream',
  '.jsdos': 'application/octet-stream',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.eot': 'application/vnd.ms-fontobject',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
};

/** Extension of a URL path that we know how to serve, or null. */
export function assetExtension(pathname, allowed = ASSET_CONTENT_TYPES) {
  const p = String(pathname || '').toLowerCase();
  return Object.keys(allowed).find((ext) => p.endsWith(ext)) || null;
}

// ---------------------------------------------------------------------------
// Image / audio proxies: Notion files (S3 presigned), CM64's public bucket,
// Tally uploads. Only KNOWN buckets: any `<bucket>.s3.amazonaws.com` used to
// pass, so anyone could make every site download (and keep on disk) whatever
// they put in a bucket of their own.
//   - Notion: prod-files-secure (virtual host), secure.notion-static.com (old,
//     path style), file.notion.so / www.notion.so (covers, redirects);
//   - CM64: cm64-ss-public, plus S3_BUCKET_NAME of the box;
//   - more buckets: PROXY_MEDIA_BUCKETS (comma separated) in the server env.
// Checked on the whole URL (path-style S3 names the bucket in the path) and on
// every redirect hop.
// ---------------------------------------------------------------------------
export const MEDIA_DEFAULT_BUCKETS = ['prod-files-secure', 'secure.notion-static.com', 'cm64-ss-public'];
const MEDIA_HOSTS = ['storage.tally.so'];
const BUCKET_NAME = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;

export function mediaBuckets(env = process.env) {
  const extra = [env.S3_BUCKET_NAME, ...String(env.PROXY_MEDIA_BUCKETS || '').split(',')]
    .map((b) => String(b || '').trim().toLowerCase())
    .filter((b) => BUCKET_NAME.test(b));
  return [...new Set([...MEDIA_DEFAULT_BUCKETS, ...extra])];
}

// s3.amazonaws.com, s3.us-west-2.amazonaws.com, s3-us-west-2.amazonaws.com, s3.dualstack.us-east-1.amazonaws.com
const S3_PATH_STYLE = /^s3(?:[.-](?:dualstack\.)?[a-z0-9-]+)?\.amazonaws\.com$/;
// <bucket>.s3.amazonaws.com, <bucket>.s3.us-west-2.amazonaws.com, <bucket>.s3-us-west-2.amazonaws.com
const S3_VIRTUAL_HOST = /^(.+?)\.s3(?:[.-](?:dualstack\.)?[a-z0-9-]+)?\.amazonaws\.com$/;

/** S3 bucket named by a URL (virtual host or path style), or null. */
export function s3BucketOf(input) {
  let u;
  try {
    u = input instanceof URL ? input : new URL(String(input));
  } catch {
    return null;
  }
  const h = u.hostname.toLowerCase().replace(/\.$/, '');
  if (S3_PATH_STYLE.test(h)) {
    let first = u.pathname.split('/')[1] || '';
    try { first = decodeURIComponent(first); } catch { return null; }
    return first.toLowerCase() || null;
  }
  const m = h.match(S3_VIRTUAL_HOST);
  return m ? m[1] : null;
}

/** May the image/audio proxies fetch this URL? https, known host or known bucket. */
export function isMediaUrlAllowed(input, env = process.env) {
  let u;
  try {
    u = input instanceof URL ? input : new URL(String(input));
  } catch {
    return false;
  }
  if (u.protocol !== 'https:' || u.username || u.password) return false;
  if (u.port && u.port !== '443') return false;
  const h = u.hostname.toLowerCase().replace(/\.$/, '');
  if (MEDIA_HOSTS.includes(h)) return true;
  if (h === 'notion.so' || h.endsWith('.notion.so')) return true;
  if (!h.endsWith('.amazonaws.com')) return false;
  const bucket = s3BucketOf(u);
  return Boolean(bucket) && mediaBuckets(env).includes(bucket);
}

// ---------------------------------------------------------------------------
// Content type from the bytes (image proxy).
// ---------------------------------------------------------------------------
function looksLikeSvg(buf) {
  const head = buf.toString('utf8', 0, Math.min(buf.length, 1024)).replace(/^﻿/, '').trimStart();
  return /^(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*(<!doctype svg[^>]*>\s*)?<svg[\s>]/i.test(head);
}

/**
 * Safe image content type for the bytes, or null if they are not an image.
 * SVG counts only when the upstream said so (or the cache did) and the bytes start with <svg.
 */
export function imageContentType(buf, declaredType = '') {
  if (!buf || buf.length < 4) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return 'image/gif';
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (buf.length >= 12 && buf.toString('ascii', 4, 8) === 'ftyp' && /^(avif|avis)/.test(buf.toString('ascii', 8, 12))) return 'image/avif';
  const declared = String(declaredType || '').toLowerCase();
  if ((declared.includes('svg')) && looksLikeSvg(buf)) return 'image/svg+xml';
  return null;
}

const AUDIO_TYPE = /^audio\/[a-z0-9.+-]+$/;

/**
 * Audio content type: the upstream one only if it is audio/*; otherwise the
 * format detected from the bytes (detect(buf) → 'audio/…').
 */
export function audioContentType(declaredType, buf, detect) {
  const t = String(declaredType || '').split(';')[0].trim().toLowerCase();
  if (AUDIO_TYPE.test(t)) return t;
  return detect(buf);
}

// ---------------------------------------------------------------------------
// Response headers
// ---------------------------------------------------------------------------
// SVG can run script when opened as a page. `<img src>` ignores both headers
// below, so it keeps working; opening the URL directly downloads the file
// instead of rendering it on the site's origin. (The site-wide CSP rule in
// next.config.js replaces a CSP set here, hence the extra next.config rule for
// /api/proxy/image and the Content-Disposition, which nothing overrides.)
export const SVG_SANDBOX_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

export function proxySecurityHeaders(contentType = '') {
  const headers = { 'X-Content-Type-Options': 'nosniff' };
  if (String(contentType).toLowerCase().includes('svg')) {
    headers['Content-Security-Policy'] = SVG_SANDBOX_CSP;
    headers['Content-Disposition'] = 'attachment; filename="image.svg"';
  }
  return headers;
}

// ---------------------------------------------------------------------------
// What kind of request may use a proxy.
// A proxied script is same-origin JS from someone else: registered as a service
// worker it would sit in front of the site's /api/ for good. Browsers say what a
// request is for (Service-Worker, Sec-Fetch-Dest); requests that don't say
// (server-side, curl, old browsers) are let through.
// ---------------------------------------------------------------------------
export const ASSET_FETCH_DESTS = ['script', 'style', 'font', 'empty'];

/** Reason to refuse the request, or null. `allowedDests` null = any destination. */
export function refuseRequestKind(request, allowedDests = ASSET_FETCH_DESTS) {
  const h = request?.headers;
  if (!h?.get) return null;
  if (h.get('service-worker') !== null) return 'service_worker';
  const dest = (h.get('sec-fetch-dest') || '').trim().toLowerCase();
  if (!dest) return null;
  if (dest === 'serviceworker') return 'service_worker';
  if (allowedDests && !allowedDests.includes(dest)) return `dest_${dest}`;
  return null;
}

// ---------------------------------------------------------------------------
// Per-site, byte-bounded in-memory cache for the generic proxies.
// ---------------------------------------------------------------------------
export function proxyCacheKey(request, targetUrl) {
  const host = String(request?.headers?.get?.('host') || '').toLowerCase().split(':')[0];
  return `${host}\n${targetUrl}`;
}

export function createAssetCache({ maxBytes = 48 * 1024 * 1024, maxEntryBytes = 8 * 1024 * 1024, ttlMs = 60 * 60 * 1000, maxEntries = 500 } = {}) {
  const map = new Map(); // key → { body, contentType, expiresAt }
  let bytes = 0;

  const drop = (key) => {
    const e = map.get(key);
    if (e) {
      bytes -= e.body.length;
      map.delete(key);
    }
  };

  return {
    get(key) {
      const e = map.get(key);
      if (!e) return null;
      if (Date.now() >= e.expiresAt) {
        drop(key);
        return null;
      }
      return e;
    },
    set(key, body, contentType) {
      if (!Buffer.isBuffer(body) || body.length > maxEntryBytes) return false;
      drop(key);
      while (map.size && (bytes + body.length > maxBytes || map.size >= maxEntries)) {
        drop(map.keys().next().value);
      }
      map.set(key, { body, contentType, expiresAt: Date.now() + ttlMs });
      bytes += body.length;
      return true;
    },
    get size() {
      return map.size;
    },
    get bytes() {
      return bytes;
    },
  };
}
