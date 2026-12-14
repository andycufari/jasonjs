// node tests/unit/upload-policy.test.mjs
//
// POST /api/upload stores files in the public bucket, also without a session.
// Before: any Host (even a made-up one) got a `public-<host>` key, the client's
// fileType went straight to S3 as Content-Type (text/html → a page on the asset
// domain), `path` went into the key as sent, and the body had no size limit
// (request.formData() buffers it all). The route-level cases are in
// tests/e2e/security-second.e2e.mjs.
import assert from 'node:assert/strict';
import {
  safeUploadType, sanitizeUploadPath, readBodyCapped, uploadMaxBytes, UploadTooLargeError,
} from '../../core/security/uploadPolicy.js';

// 1. Types that render or run are never stored with their own type, and download.
for (const t of [
  'text/html', 'TEXT/HTML; charset=utf-8', 'application/xhtml+xml', 'text/xml', 'application/xml',
  'application/rss+xml', 'text/javascript', 'application/javascript', 'application/x-javascript',
  'application/ecmascript', 'multipart/x-mixed-replace', 'text/xsl',
]) {
  const r = safeUploadType(t, 'x.html');
  assert.equal(r.contentType, 'application/octet-stream', t);
  assert.match(r.contentDisposition, /^attachment; filename="x\.html"$/, t);
}

// 2. SVG keeps its type (works in <img>) but opening it downloads it.
assert.deepEqual(safeUploadType('image/svg+xml', 'logo.svg'), { contentType: 'image/svg+xml', contentDisposition: 'attachment; filename="logo.svg"' });

// 3. Media, PDF and text stay as they are (no visible change for what sites upload).
for (const [t, expected] of [
  ['image/png', 'image/png'], ['image/jpeg', 'image/jpeg'], ['image/webp', 'image/webp'], ['image/gif', 'image/gif'],
  ['audio/mpeg', 'audio/mpeg'], ['video/mp4', 'video/mp4'], ['application/pdf', 'application/pdf'],
  ['text/plain; charset=utf-8', 'text/plain; charset=utf-8'], ['text/csv', 'text/csv'], ['application/json', 'application/json'],
  ['IMAGE/PNG', 'image/png'],
]) {
  assert.deepEqual(safeUploadType(t, 'f'), { contentType: expected, contentDisposition: null }, t);
}

// 4. Other well-formed types keep their type, as a download; garbage → octet-stream.
assert.deepEqual(safeUploadType('application/zip', 'a.zip'), { contentType: 'application/zip', contentDisposition: 'attachment; filename="a.zip"' });
assert.deepEqual(
  safeUploadType('application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'cv.docx').contentDisposition,
  'attachment; filename="cv.docx"',
);
for (const t of ['', null, undefined, 'html', 'text/html\r\nX-Evil: 1', 'image/png"><script>', '../../x']) {
  assert.equal(safeUploadType(t, 'f').contentType, 'application/octet-stream', JSON.stringify(t));
}
assert.match(safeUploadType('text/html', 'a"b\r\n.html').contentDisposition, /^attachment; filename="a_b__\.html"$/, 'filename quoted safely');

// 5. path: no traversal, no odd characters, bounded.
assert.equal(sanitizeUploadPath('uploads'), 'uploads');
assert.equal(sanitizeUploadPath('biblioteca'), 'biblioteca');
assert.equal(sanitizeUploadPath('fotos/2026'), 'fotos/2026');
assert.equal(sanitizeUploadPath('../66e9a4bd636d581ac7573690/uploads'), '66e9a4bd636d581ac7573690/uploads');
assert.equal(sanitizeUploadPath('..\\..\\x'), 'x');
assert.equal(sanitizeUploadPath('a/./b//c'), 'a/b/c');
assert.equal(sanitizeUploadPath('<script>'), '_script_');
assert.equal(sanitizeUploadPath(''), 'uploads');
assert.equal(sanitizeUploadPath('../..'), 'uploads');
assert.equal(sanitizeUploadPath('a/b/c/d/e/f/g'), 'a/b/c/d/e');

// 6. Body size: refused on Content-Length, and while streaming when it lies or is absent.
assert.equal(uploadMaxBytes({}), 50 * 1024 * 1024);
assert.equal(uploadMaxBytes({ UPLOAD_MAX_MB: '5' }), 5 * 1024 * 1024);
{
  const big = new Request('https://x/api/upload', { method: 'POST', body: 'x', headers: { 'content-length': String(51 * 1024 * 1024) } });
  await assert.rejects(readBodyCapped(big, 50 * 1024 * 1024), UploadTooLargeError, 'declared too big');

  let pulled = 0;
  const stream = new ReadableStream({
    pull(controller) {
      pulled++;
      controller.enqueue(new Uint8Array(64 * 1024));
      if (pulled > 10000) controller.close();
    },
  });
  const chunked = new Request('https://x/api/upload', { method: 'POST', body: stream, duplex: 'half' });
  await assert.rejects(readBodyCapped(chunked, 1024 * 1024), UploadTooLargeError, 'streamed too big');
  assert.ok(pulled < 40, `stopped reading early (${pulled} chunks)`);

  const ok = new Request('https://x/api/upload', { method: 'POST', body: 'hello' });
  assert.equal((await readBodyCapped(ok, 10)).toString(), 'hello');
}

console.log('ok — upload-policy');
