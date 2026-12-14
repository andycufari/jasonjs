// End to end for the second security batch (F, D, J, K) on a real `next start`.
//
//   npm run build
//   node tests/e2e/security-second.e2e.mjs [framework dir]
//
// A local-mode site in a temp dir, no .env.local, no AWS credentials (nothing
// here reaches S3). A canary TCP listener on 127.0.0.1 counts every connection:
// the image optimizer must never open one.
//
// Needs internet for the parts marked [net] (a public image, nip.io,
// postman-echo's redirect); without it those checks are reported as SKIP, not as OK.
// SEC2_E2E_PARITY=a.example.org also asks the live site for its /_next/image
// URLs and checks each one answers here as it does there.
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = resolve(process.argv[2] || fileURLToPath(new URL('../..', import.meta.url)));
const PORT = Number(process.env.SEC2_E2E_PORT || 3078);
const SITE = 'sec2.test';
const PUBLIC_IMAGE = 'https://images.unsplash.com/photo-1518770660439-4636190af475?w=200';
const PARITY = process.env.SEC2_E2E_PARITY || '';

// Canary: anything connecting here is the SSRF.
let canaryHits = 0;
const canary = net.createServer((s) => { canaryHits++; s.destroy(); });
await new Promise((r) => canary.listen(0, '127.0.0.1', r));
const CANARY = canary.address().port;

const SITES = mkdtempSync(join(tmpdir(), 'sec2-e2e-'));
mkdirSync(join(SITES, SITE, 'settings'), { recursive: true });
mkdirSync(join(SITES, SITE, 'pages'), { recursive: true });
writeFileSync(join(SITES, SITE, 'pages', 'index.json'), JSON.stringify({
  meta: { title: 'sec2' },
  scripts: { custom: [{ src: 'https://cdn.jsdelivr.net/npm/canvas-confetti@1.9.3/dist/confetti.browser.min.js' }] },
  include_css: ['https://cdn.jsdelivr.net/npm/modern-normalize@2.0.0/modern-normalize.min.css'],
  components: [{ component: 'p', components: ['SEC2'] }],
}));

const server = spawn(join(DIR, 'node_modules/.bin/next'), ['start', '--port', String(PORT)], {
  cwd: DIR,
  env: {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    NODE_ENV: 'production',
    MODE: 'local',
    SITES_PATH: SITES,
    DEFAULT_DOMAIN: SITE,
    NEXTAUTH_SECRET: 'sec2-e2e-not-a-secret',
    UPLOAD_MAX_MB: '1',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout.on('data', (d) => { serverLog += d; });
server.stderr.on('data', (d) => { serverLog += d; });

function request(path, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((ok, fail) => {
    const req = http.request({ host: '127.0.0.1', port: PORT, path, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        ok({ status: res.statusCode, headers: res.headers, body: buf.toString('utf8'), bytes: buf.length });
      });
    });
    req.on('error', fail);
    req.setTimeout(60000, () => req.destroy(new Error('timeout')));
    if (body) req.write(body);
    req.end();
  });
}
const get = (path, headers = {}) => request(path, { headers: { host: SITE, 'user-agent': 'Mozilla/5.0 sec2-e2e', ...headers } });
// src="…" / href="…" attributes of the HTML (not the RSC payload, which escapes & as \u0026)
const proxyUrls = (html) => [...html.matchAll(/(?:src|href)="(\/api\/proxy\?url=[^"]+)"/g)].map((m) => m[1].replace(/&amp;/g, '&'));
const img = (url, w = 64) => get(`/_next/image?url=${encodeURIComponent(url)}&w=${w}&q=75`);

async function online() {
  try { const r = await fetch('https://images.unsplash.com/', { method: 'HEAD', signal: AbortSignal.timeout(8000) }); return r.status < 500; } catch { return false; }
}

let leakedInner = null;
const failures = [];
const skipped = [];
const check = async (name, fn, { net: needsNet = false } = {}) => {
  if (needsNet && !NET) { skipped.push(name); console.log(`SKIP ${name} (no internet)`); return; }
  try { await fn(); console.log(`OK   ${name}`); } catch (e) { failures.push(name); console.log(`FAIL ${name}: ${e.message.split('\n')[0]}`); }
};
const NET = await online();

function multipart(fields, file) {
  const b = '----sec2' + Math.random().toString(16).slice(2);
  const parts = [];
  for (const [k, v] of Object.entries(fields)) parts.push(`--${b}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`);
  if (file) parts.push(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: ${file.type}\r\n\r\n`, file.data, '\r\n');
  parts.push(`--${b}--\r\n`);
  const body = Buffer.concat(parts.map((p) => (Buffer.isBuffer(p) ? p : Buffer.from(p))));
  return { body, headers: { 'content-type': `multipart/form-data; boundary=${b}`, 'content-length': String(body.length) } };
}

try {
  let up = false;
  for (let i = 0; i < 60 && !up; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    up = await request('/api/health', { headers: { host: SITE } }).then((r) => r.status < 500, () => false);
  }
  assert.ok(up, `next start did not come up on :${PORT}\n${serverLog.slice(-2000)}`);

  // ── F: /_next/image ────────────────────────────────────────────────────────
  await check('F: https://127.0.0.1:<canary> is not fetched', async () => {
    const before = canaryHits;
    const r = await img(`https://127.0.0.1:${CANARY}/x.png`);
    assert.notEqual(r.status, 200, `status ${r.status}`);
    assert.equal(canaryHits - before, 0, 'optimizer connected to 127.0.0.1');
  });
  await check('F: https://169.254.169.254/ (metadata) is not fetched', async () => {
    const r = await img('https://169.254.169.254/latest/meta-data/');
    assert.notEqual(r.status, 200);
  });
  await check('F [net]: a public name resolving to 127.0.0.1 (nip.io) is not fetched', async () => {
    const before = canaryHits;
    const r = await img(`https://127.0.0.1.nip.io:${CANARY}/x.png`);
    assert.notEqual(r.status, 200, `status ${r.status}`);
    assert.equal(canaryHits - before, 0, 'optimizer connected to 127.0.0.1');
  }, { net: true });
  // The discriminating case (the optimizer of next 15.5 follows redirects to any
  // address): a public URL, no port (so it matches remotePatterns '**'), that
  // redirects to the canary. postman-echo's /redirect-to; httpbin.org answers
  // 403 to some networks. If the redirector itself doesn't redirect, SKIP.
  const REDIRECTOR = `https://postman-echo.com/redirect-to?url=${encodeURIComponent(`http://127.0.0.1:${CANARY}/x.png`)}`;
  const redirectorWorks = NET && await fetch(REDIRECTOR, { redirect: 'manual', signal: AbortSignal.timeout(15000) })
    .then((r) => r.status >= 300 && r.status < 400 && /127\.0\.0\.1/.test(r.headers.get('location') || ''), () => false);
  if (!redirectorWorks) { skipped.push('F redirect'); console.log('SKIP F [net]: redirect to 127.0.0.1 (postman-echo not redirecting from here)'); }
  else await check('F [net]: a public URL redirecting to 127.0.0.1 is not followed (postman-echo)', async () => {
    const before = canaryHits;
    const r = await img(REDIRECTOR);
    assert.equal(canaryHits - before, 0, `redirect followed to 127.0.0.1 (status ${r.status})`);
    assert.notEqual(r.status, 200, `status ${r.status}`);
  });
  await check('F [net]: a public remote image still works through /_next/image', async () => {
    const r = await img(PUBLIC_IMAGE, 64);
    assert.equal(r.status, 200, `status ${r.status}: ${r.body.slice(0, 200)}`);
    assert.match(r.headers['content-type'] || '', /^image\//);
    assert.ok(r.bytes > 100, `${r.bytes} bytes`);
    leakedInner = new URL(r.headers['x-middleware-rewrite'] || '/_next/image', 'http://x').searchParams.get('url');
  }, { net: true });
  await check('F: /api/proxy/remote-image called directly is not a proxy (404)', async () => {
    const r = await get(`/api/proxy/remote-image?url=${encodeURIComponent(PUBLIC_IMAGE)}`);
    assert.equal(r.status, 404, `no token: ${r.status}`);
    const forged = await get(`/api/proxy/remote-image?url=${encodeURIComponent(PUBLIC_IMAGE)}&t=${'A'.repeat(43)}`);
    assert.equal(forged.status, 404, `forged token: ${forged.status}`);
    // Next echoes the rewritten URL (and its token) in x-middleware-rewrite; from a
    // browser (here: a Cloudflare client IP) even that URL is refused
    if (leakedInner) {
      const r2 = await get(leakedInner, { 'cf-connecting-ip': '198.51.97.10' });
      assert.equal(r2.status, 404, `leaked token with a client IP: ${r2.status}`);
    }
  });
  await check('F: a local url is untouched (/_next/image?url=/assets/...)', async () => {
    const r = await img('/assets/default-favicon.ico', 32);
    // .ico is not optimizable: Next answers it as is (200) or 400; never through remote-image
    assert.ok([200, 400].includes(r.status), `status ${r.status}`);
  });

  // ── D: /api/proxy?url= signed ─────────────────────────────────────────────
  let page = null;
  await check('D: the page renders its external script and CSS through signed proxy URLs', async () => {
    page = await get('/');
    assert.equal(page.status, 200, `status ${page.status}`);
    const urls = proxyUrls(page.body);
    assert.ok(urls.length >= 2, `found ${urls.length} proxy URLs`);
    for (const u of urls) assert.match(u, /&sig=[A-Za-z0-9_-]{43}$/, u);
  });
  await check('D [net]: those signed URLs load (script and CSS)', async () => {
    const urls = [...new Set(proxyUrls(page.body))];
    for (const u of urls) {
      const r = await get(u, { 'sec-fetch-dest': u.includes('.css') ? 'style' : 'script' });
      assert.equal(r.status, 200, `${u}: ${r.status} ${r.body.slice(0, 120)}`);
    }
  }, { net: true });
  await check('D: an unsigned or foreign-signed /api/proxy?url= is refused (403)', async () => {
    const target = encodeURIComponent('https://cdn.jsdelivr.net/npm/canvas-confetti@1.9.3/dist/confetti.browser.min.js');
    assert.equal((await get(`/api/proxy?url=${target}`, { 'sec-fetch-dest': 'script' })).status, 403);
    const signed = proxyUrls(page.body)[0];
    const r = await get(signed, { host: 'other.sec2.test', 'sec-fetch-dest': 'script' });
    assert.equal(r.status, 403, 'a signature is only good for the site that issued it');
  });

  // ── K: a service worker script under /api/ unregisters itself ─────────────
  await check('K: the browser asking for a service worker under /api/ gets the kill switch', async () => {
    const r = await get('/api/proxy/ext/cdn.example.com/sw.js', { 'service-worker': 'script', 'sec-fetch-dest': 'serviceworker' });
    assert.equal(r.status, 200);
    assert.match(r.headers['content-type'], /javascript/);
    assert.match(r.body, /registration\.unregister\(\)/);
    assert.match(r.headers['cache-control'] || '', /no-store/);
  });
  await check('K: without those headers the same path is the normal route', async () => {
    const r = await get('/api/proxy/ext/cdn.example.com/sw.js');
    assert.ok(!/registration\.unregister\(\)/.test(r.body));
  });

  // ── J: /api/upload ────────────────────────────────────────────────────────
  const small = multipart({ path: '../x' }, { name: 'a.html', type: 'text/html', data: Buffer.from('<h1>hi</h1>') });
  await check('J: a Host that is not a site gets 404 (no public-<host> key)', async () => {
    const r = await request('/api/upload', { method: 'POST', headers: { host: 'made-up.sec2.test', ...small.headers }, body: small.body });
    assert.equal(r.status, 404, `status ${r.status}: ${r.body.slice(0, 200)}`);
  });
  await check('J: a real site passes the site check (then stops at the missing S3 credentials here)', async () => {
    const r = await request('/api/upload', { method: 'POST', headers: { host: SITE, ...small.headers }, body: small.body });
    assert.equal(r.status, 500, `status ${r.status}: ${r.body.slice(0, 200)}`);
    assert.match(r.body, /AWS credentials not configured/);
  });
  await check('J: a body over UPLOAD_MAX_MB is refused before parsing (413)', async () => {
    const big = multipart({}, { name: 'b.bin', type: 'application/octet-stream', data: Buffer.alloc(2 * 1024 * 1024, 1) });
    const r = await request('/api/upload', { method: 'POST', headers: { host: SITE, ...big.headers }, body: big.body });
    assert.equal(r.status, 413, `status ${r.status}: ${r.body.slice(0, 200)}`);
  });

  // ── Parity with a live site's /_next/image URLs ───────────────────────────
  if (PARITY && NET) {
    // The site's sitemap pages (up to 60), one /_next/image URL per remote host
    // and per local path. They are in the RSC payload too, so \u0026 and &amp;.
    const fetchText = async (u) => {
      try { return await (await fetch(u, { headers: { 'user-agent': 'Mozilla/5.0 sec2-e2e' }, signal: AbortSignal.timeout(20000) })).text(); } catch { return ''; }
    };
    const sitemap = await fetchText(`https://${PARITY}/sitemap.xml`);
    const pages = [...new Set([`https://${PARITY}/`, ...[...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1].trim())])].slice(0, 60);
    const seen = new Map();
    // Slowly: the live site's WAF bans an IP that goes over its rate limit
    // (300 pages/min), and the ban lasts until the server restarts.
    const pause = () => new Promise((r) => setTimeout(r, 500));
    for (const u of pages) {
      await pause();
      const t = (await fetchText(u)).replace(/&amp;/g, '&').replace(/\\u0026/g, '&');
      for (const m of t.matchAll(/\/_next\/image\?url=([^"'\s)\\&]+)/g)) {
        let url; try { url = decodeURIComponent(m[1]); } catch { continue; }
        let key; try { key = url.startsWith('/') ? url.split('?')[0] : new URL(url).hostname; } catch { continue; }
        if (!seen.has(key)) seen.set(key, url);
      }
    }
    console.log(`     parity: ${seen.size} image sources on ${pages.length} pages of ${PARITY}`);
    for (const [key, url] of seen) {
      await check(`parity ${PARITY}: /_next/image from ${key}`, async () => {
        await pause();
        const qs = `url=${encodeURIComponent(url)}&w=640&q=75`;
        const live = await fetch(`https://${PARITY}/_next/image?${qs}`, { headers: { 'user-agent': 'Mozilla/5.0 sec2-e2e' }, signal: AbortSignal.timeout(30000) });
        const here = await get(`/_next/image?${qs}`);
        // What a visitor sees: the image, or a broken one. Both broken (404 there,
        // 400 here) is parity; working here and not there is fine too.
        if (live.status === 200) {
          assert.equal(here.status, 200, `here ${here.status} vs live 200`);
          assert.match(here.headers['content-type'] || '', /^image\//);
        } else if (here.status === 200) {
          console.log(`     (${key}: works here, ${live.status} on ${PARITY})`);
        }
      });
    }
  }

  await check('F: the canary saw no connection during the whole run', async () => {
    assert.equal(canaryHits, 0);
  });
} catch (e) {
  failures.push('setup');
  console.log(`FAIL setup: ${e.message}`);
} finally {
  server.kill('SIGTERM');
  canary.close();
  if (existsSync(SITES)) rmSync(SITES, { recursive: true, force: true });
}

if (process.env.SEC2_E2E_LOG) console.log(serverLog.slice(-4000));
console.log(skipped.length ? `\n(${skipped.length} skipped: no internet)` : '');
console.log(failures.length ? `FAIL — security-second e2e (${failures.length})` : 'ok — security-second e2e');
process.exit(failures.length ? 1 : 0);
