// node --import ./tests/unit/support/alias-loader.mjs tests/unit/media-limits.test.mjs
//
// /api/proxy/image and /api/proxy/audio: only known S3 buckets (any
// `<bucket>.s3.amazonaws.com` used to pass, so anyone could make every site
// download and keep on disk whatever they put in a bucket of their own), at most
// a few downloads in memory at once, disk caches with a size cap, and cached
// audio streamed from disk instead of read whole for every Range request.
// No network: every remote case is refused before the outbound call.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, utimesSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

// The routes create their disk caches in cwd at import time.
const CWD = mkdtempSync(path.join(tmpdir(), 'media-limits-'));
process.chdir(CWD);

const policy = await import('../../core/security/proxyPolicy.js');
const { createGate, GateBusyError, enforceDirCap } = await import('../../core/security/mediaCache.js');
const image = await import('../../app/api/proxy/image/route.js');
const audio = await import('../../app/api/proxy/audio/route.js');
const { processNotionMediaUrl } = await import('../../addons/notion-blog/utils/mediaProxy.js');
const { transformNotionData } = await import('../../core/db/adapters/notion/transformers/notion.js');

const req = (url, headers = {}) => new Request(url, { headers: { host: new URL(url).host, ...headers } });

// ---- 1. Known buckets ------------------------------------------------------
for (const u of [
  'https://prod-files-secure.s3.us-west-2.amazonaws.com/6f8f/abc/photo.png',    // Notion
  'https://s3.us-west-2.amazonaws.com/secure.notion-static.com/abc/photo.png',  // Notion, old path style
  'https://cm64-ss-public.s3.amazonaws.com/69d6/photo.jpg',                     // CM64 uploads
  'https://cm64-ss-public.s3.us-east-1.amazonaws.com/69d6/photo.jpg',
  'https://s3.amazonaws.com/cm64-ss-public/69d6/photo.jpg',
  'https://www.notion.so/images/page-cover/nasa.jpg',
  'https://file.notion.so/f/x.png',
  'https://storage.tally.so/private/x.png',
]) assert.equal(policy.isMediaUrlAllowed(u), true, `allowed: ${u}`);

for (const u of [
  'https://attacker-bucket.s3.amazonaws.com/huge.mp3',          // any bucket used to pass
  'https://attacker-bucket.s3.us-west-2.amazonaws.com/x.png',
  'https://s3.amazonaws.com/attacker-bucket/x.png',             // path style, unknown bucket
  'https://s3.us-west-2.amazonaws.com/attacker/secure.notion-static.com/x.png',
  'https://prod-files-secure.attacker.s3.amazonaws.com/x.png',
  'https://substack-post-media.s3.amazonaws.com/public/x.png',
  'https://s3.amazonaws.com/',
  'http://cm64-ss-public.s3.amazonaws.com/x.png',
  'https://cm64-ss-public.s3.amazonaws.com:8443/x.png',
  'https://ec2-1-2-3-4.compute-1.amazonaws.com/x.png',
  'https://evil.com/x.png?s3.amazonaws.com',
  'not a url',
]) assert.equal(policy.isMediaUrlAllowed(u), false, `refused: ${u}`);

assert.equal(policy.isMediaUrlAllowed('https://my-site-assets.s3.amazonaws.com/x.png', { PROXY_MEDIA_BUCKETS: 'my-site-assets, Bad Bucket!' }), true, 'extra bucket from env');
assert.equal(policy.isMediaUrlAllowed('https://other-bucket.s3.amazonaws.com/x.png', { S3_BUCKET_NAME: 'other-bucket' }), true, "the box's own bucket");
assert.deepEqual(policy.mediaBuckets({ PROXY_MEDIA_BUCKETS: 'a, Bad Bucket!, ok-bucket' }), [...policy.MEDIA_DEFAULT_BUCKETS, 'ok-bucket']);

// ---- 2. The routes refuse unknown buckets before any download --------------
for (const target of [
  'https://attacker-bucket.s3.amazonaws.com/huge.png',
  'https://s3.amazonaws.com/attacker-bucket/huge.png',
]) {
  const res = await image.GET(req(`https://b.example.org/api/proxy/image?url=${encodeURIComponent(target)}`));
  assert.equal(res.status, 403, `image ${target}: ${res.status}`);
  assert.match(await res.text(), /Invalid image source/);
}
for (const target of [
  'https://attacker-bucket.s3.amazonaws.com/huge.mp3',
  'https://s3.us-west-2.amazonaws.com/attacker-bucket/huge.mp3',
]) {
  const res = await audio.GET(req(`https://b.example.org/api/proxy/audio?url=${encodeURIComponent(target)}`));
  assert.equal(res.status, 403, `audio ${target}: ${res.status}`);
  assert.match(await res.text(), /Invalid audio source/);
}

// ---- 3. Download gate: N at once, short queue, then busy --------------------
{
  const gate = createGate({ max: 2, maxQueue: 1, waitMs: 1000 });
  let release;
  const blocker = new Promise((r) => { release = r; });
  const running = [gate.run(() => blocker), gate.run(() => blocker)];
  assert.equal(gate.active, 2);
  const queued = gate.run(async () => 'third');
  assert.equal(gate.queued, 1);
  await assert.rejects(gate.run(async () => 'fourth'), GateBusyError, 'queue full → busy');
  release();
  await Promise.all(running);
  assert.equal(await queued, 'third', 'queued job runs when a slot frees');
  assert.equal(gate.active, 0);

  const slow = createGate({ max: 1, maxQueue: 5, waitMs: 50 });
  let rel2;
  const hold = slow.run(() => new Promise((r) => { rel2 = r; }));
  await assert.rejects(slow.run(async () => 1), GateBusyError, 'waited too long → busy');
  rel2();
  await hold;
}

// ---- 4. Disk cap: least recently used entries go first, data + .meta together
{
  const dir = mkdtempSync(path.join(tmpdir(), 'media-cap-'));
  const t0 = Date.now() / 1000;
  for (let i = 0; i < 10; i++) {
    const f = path.join(dir, `k${i}`);
    writeFileSync(f, Buffer.alloc(1000));
    writeFileSync(`${f}.meta`, Buffer.alloc(24));
    utimesSync(f, t0 - 1000 + i, t0 - 1000 + i);            // k0 oldest … k9 newest
    utimesSync(`${f}.meta`, t0 - 1000 + i, t0 - 1000 + i);
  }
  utimesSync(path.join(dir, 'k0'), t0, t0);                  // k0 used just now
  const r = await enforceDirCap(dir, 6000);
  assert.equal(r.before, 10240);
  assert.ok(r.after <= 5400, `under 90% of the cap (${r.after})`);
  const left = readdirSync(dir);
  assert.ok(left.includes('k0') && left.includes('k0.meta'), 'recently used entry kept');
  assert.ok(!left.includes('k1') && !left.includes('k1.meta'), 'oldest entry evicted with its .meta');
  assert.ok(left.includes('k9'));
  assert.equal(left.filter((n) => n.endsWith('.meta')).length, left.filter((n) => !n.endsWith('.meta')).length, 'no orphan .meta');
  assert.deepEqual(await enforceDirCap(dir, 1e9), { before: r.after, after: r.after, removed: 0 }, 'under the cap: nothing removed');
}

// ---- 5. Cached audio is streamed, Range reads only its range ----------------
{
  const url = 'https://prod-files-secure.s3.us-west-2.amazonaws.com/space/file/song.mp3';
  const key = crypto.createHash('md5').update(url).digest('hex');
  const dir = path.join(CWD, '.audio-cache');
  assert.ok(existsSync(dir));
  const bytes = Buffer.concat([Buffer.from('ID3'), crypto.randomBytes(5000)]);
  writeFileSync(path.join(dir, key), bytes);
  writeFileSync(path.join(dir, `${key}.meta`), JSON.stringify({ contentType: 'text/html' }));
  const signed = `${url}?X-Amz-Signature=abc&X-Amz-Expires=3600`;
  const get = (headers) => audio.GET(req(`https://a.example.org/api/proxy/audio?url=${encodeURIComponent(signed)}`, headers));

  const full = await get({});
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('content-type'), 'audio/mpeg', 'type from the bytes, not the stored text/html');
  assert.equal(full.headers.get('content-length'), String(bytes.length));
  assert.ok(Buffer.from(await full.arrayBuffer()).equals(bytes));

  const part = await get({ range: 'bytes=100-199' });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-range'), `bytes 100-199/${bytes.length}`);
  assert.ok(Buffer.from(await part.arrayBuffer()).equals(bytes.subarray(100, 200)));

  const tail = await get({ range: `bytes=4990-` });
  assert.equal(tail.status, 206);
  assert.equal(tail.headers.get('content-range'), `bytes 4990-${bytes.length - 1}/${bytes.length}`);
  assert.equal((await tail.arrayBuffer()).byteLength, bytes.length - 4990);

  const past = await get({ range: `bytes=${bytes.length + 10}-` });
  assert.equal(past.status, 416);
  assert.equal(past.headers.get('content-range'), `bytes */${bytes.length}`);
}

// ---- 6. Only what the proxy accepts is sent to it --------------------------
{
  const substack = 'https://substackcdn.com/image/fetch/w_1456/https%3A%2F%2Fsubstack-post-media.s3.amazonaws.com%2Fpublic%2Fimages%2Fx.png';
  const notion = 'https://prod-files-secure.s3.us-west-2.amazonaws.com/space/file/x.png?X-Amz-Signature=abc';
  assert.equal(processNotionMediaUrl(substack), substack, 'substack image stays a direct link');
  assert.match(processNotionMediaUrl(notion), /^\/api\/proxy\/image\?url=/, 'Notion file goes through the proxy');

  const page = transformNotionData({
    id: 'p', created_time: '', last_edited_time: '', properties: {},
    cover: { type: 'external', external: { url: substack } },
  }, 'page');
  assert.equal(new URL(page.cover).hostname, 'substackcdn.com', `external cover with "s3.amazonaws.com" inside its path is not proxied (${page.cover})`);
  const page2 = transformNotionData({
    id: 'p', created_time: '', last_edited_time: '', properties: {},
    cover: { type: 'file', file: { url: notion } },
  }, 'page');
  assert.match(page2.cover, /^\/api\/proxy\/image\?url=https%3A%2F%2Fprod-files-secure/);
}

console.log('ok — media-limits');
