// core/security/uploadPolicy.js
//
// POST /api/upload puts a file in the public bucket, served from the asset
// domain (CloudFront). Uploads without a session are still accepted (forms of
// visitors may rely on it), so what this module limits is what any visitor can
// do with it:
//   - size: UPLOAD_MAX_MB (default 50), checked on Content-Length and while
//     reading the body, before anything is parsed or kept in memory;
//   - type: the client's fileType is only trusted for types that cannot run
//     anything when opened. HTML, XML, JavaScript and the like are stored as
//     application/octet-stream; those and every other type that is not plain
//     media/PDF/text go out with `Content-Disposition: attachment`, so opening
//     the URL downloads it instead of rendering a page on the asset domain
//     (phishing, script). SVG keeps its type (so `<img>` works) and is attachment.
//   - key: `path` is reduced to safe segments (no `..`, no odd characters).

const SAFE_INLINE = new Set([
  'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'image/bmp',
  'image/x-icon', 'image/vnd.microsoft.icon', 'image/heic', 'image/heif', 'image/tiff',
  'application/pdf', 'text/plain', 'text/csv', 'application/json',
]);
const SAFE_INLINE_PREFIX = ['audio/', 'video/'];

// Render as a document (or run) if opened: never stored with their own type.
const ACTIVE = /^(text\/html|application\/xhtml\+xml|text\/xml|application\/xml|[a-z]+\/[a-z0-9.+-]*\+xml|text\/xsl|text\/javascript|application\/(x-)?javascript|application\/ecmascript|text\/ecmascript|multipart\/x-mixed-replace|application\/x-shockwave-flash|text\/x-[a-z0-9.+-]*)$/;

export function uploadMaxBytes(env = process.env) {
  const mb = Number(env.UPLOAD_MAX_MB);
  return Math.round((Number.isFinite(mb) && mb > 0 ? mb : 50) * 1024 * 1024);
}

/**
 * What to store as Content-Type / Content-Disposition for a client-declared type.
 * @returns {{contentType: string, contentDisposition: string|null}}
 */
export function safeUploadType(declaredType, safeFileName = 'file') {
  const raw = String(declaredType || '').trim().toLowerCase();
  const essence = raw.split(';')[0].trim();
  const attachment = `attachment; filename="${String(safeFileName).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 150) || 'file'}"`;

  if (!/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(essence)) {
    return { contentType: 'application/octet-stream', contentDisposition: attachment };
  }
  if (essence === 'image/svg+xml') {
    return { contentType: 'image/svg+xml', contentDisposition: attachment };
  }
  if (ACTIVE.test(essence)) {
    return { contentType: 'application/octet-stream', contentDisposition: attachment };
  }
  if (SAFE_INLINE.has(essence) || SAFE_INLINE_PREFIX.some((p) => essence.startsWith(p))) {
    // keep a charset on text types; drop any other parameter
    const charset = /;\s*charset=([a-z0-9._-]+)/.exec(raw);
    const contentType = essence.startsWith('text/') && charset ? `${essence}; charset=${charset[1]}` : essence;
    return { contentType, contentDisposition: null };
  }
  return { contentType: essence, contentDisposition: attachment };
}

/** `path` form field → safe key prefix ('uploads' if nothing usable is left). */
export function sanitizeUploadPath(input) {
  const segments = String(input || '')
    .split(/[\\/]+/)
    .map((s) => s.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/^_+$/, ''))
    .filter((s) => s && s !== '.' && s !== '..')
    .slice(0, 5)
    .map((s) => s.slice(0, 64));
  return segments.length ? segments.join('/') : 'uploads';
}

export class UploadTooLargeError extends Error {
  constructor(max) {
    super(`File too large (max ${Math.round(max / 1048576)} MB)`);
    this.name = 'UploadTooLargeError';
  }
}

/**
 * Read a request body into a Buffer, refusing as soon as it passes maxBytes
 * (Content-Length first; a chunked body is counted while it streams).
 */
export async function readBodyCapped(request, maxBytes) {
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) throw new UploadTooLargeError(maxBytes);
  if (!request.body) return Buffer.alloc(0);

  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      try { await reader.cancel(); } catch {}
      throw new UploadTooLargeError(maxBytes);
    }
    chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
  }
  return Buffer.concat(chunks, size);
}
