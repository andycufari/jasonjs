// End to end: the server started with the exact command docs/deployment.md
// gives for a VPS (the `npm run start …` line of "VPS / bare Node"), asked what
// a reverse proxy or Cloudflare tunnel on the same machine sends.
//
//   npm run build
//   node tests/e2e/prod-start.e2e.mjs [framework dir]
//
// A local-mode site in a temp dir (no .env, no Mongo, no Redis, no S3). Every
// request carries what cloudflared sends: Host = the site, X-Forwarded-Proto:
// https, CF-Connecting-IP / X-Forwarded-For with a public address, CF-Visitor.
//
// Why: the docs used to say `npm run start -- -H 127.0.0.1`. With it, Next
// builds request.nextUrl on localhost:<port>, takes the middleware's own
// rewrites for external ones and proxies them to https://localhost:<port>,
// which fails (EPROTO) → 500 for /sitemap.xml, remote /_next/image and every
// routes.json function rewrite, while pages still work.
//
// PROD_START_CMD overrides the command; PORT (default 3000) is the port.
// The remote image needs internet; without it that check is SKIP, not OK.
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = resolve(process.argv[2] || fileURLToPath(new URL('../..', import.meta.url)));
const SITE = 'site.example.org';
const PUBLIC_IMAGE = 'https://images.unsplash.com/photo-1518770660439-4636190af475?w=200';
const CLIENT_IP = '198.51.97.30';
const TUNNEL = {
  host: SITE,
  'user-agent': 'Mozilla/5.0 (prod-start-e2e)',
  'x-forwarded-proto': 'https',
  'x-forwarded-for': CLIENT_IP,
  'cf-connecting-ip': CLIENT_IP,
  'cf-visitor': '{"scheme":"https"}',
  'cf-ray': '0000000000000000-EZE',
};

// ── The production command ──────────────────────────────────────────────────
const PORT = Number(process.env.PORT || 3000);
let command = process.env.PROD_START_CMD || '';
if (!command) {
  const docs = readFileSync(join(DIR, 'docs', 'deployment.md'), 'utf8');
  const section = docs.slice(docs.indexOf('## VPS / bare Node'));
  command = (section.match(/^npm run start\b.*$/m) || [])[0] || '';
}
assert.match(command, /^npm run start\b/, 'no `npm run start` line in docs/deployment.md (VPS / bare Node)');
const [, ...args] = command.trim().split(/\s+/);
const pkg = JSON.parse(readFileSync(join(DIR, 'package.json'), 'utf8'));
console.log(`command: ${command}  →  ${pkg.scripts.start} ${args.slice(2).filter((a) => a !== '--').join(' ')} (PORT=${PORT})`);

const busy = await new Promise((ok) => {
  const s = net.connect(PORT, '127.0.0.1');
  s.on('connect', () => { s.destroy(); ok(true); });
  s.on('error', () => ok(false));
});
assert.ok(!busy, `port ${PORT} is in use (PORT=… to pick another)`);

// ── A local-mode site with a page, a sitemap and a function route ────────────
const SITES = mkdtempSync(join(tmpdir(), 'prod-start-e2e-'));
for (const d of ['pages', 'settings', 'functions']) mkdirSync(join(SITES, SITE, d), { recursive: true });
writeFileSync(join(SITES, SITE, 'pages', 'index.json'), JSON.stringify({
  meta: { title: 'prod-start' },
  components: [{ component: 'p', components: ['PRODSTART-HOME'] }],
}));
writeFileSync(join(SITES, SITE, 'pages', 'about.json'), JSON.stringify({
  meta: { title: 'about' },
  components: [{ component: 'p', components: ['PRODSTART-ABOUT'] }],
}));
writeFileSync(join(SITES, SITE, 'settings', 'routes.json'), JSON.stringify({ 'hola/:name': { function: 'hola' } }));
// a link to /hola/… opened from anywhere: the function is public (settings/api.json)
writeFileSync(join(SITES, SITE, 'settings', 'api.json'), JSON.stringify({ routes: { hola: { public: true } } }));
writeFileSync(join(SITES, SITE, 'functions', 'hola.js'),
  'export const config = { public: true, methods: [\'GET\'] };\n'
  + 'export default async function ({ params }) {\n  return { hola: params.name || null, marker: "PRODSTART-FN" };\n}\n');

const env = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  NODE_ENV: 'production',
  PORT: String(PORT),
  MODE: 'local',
  SITES_PATH: SITES,
  DEFAULT_DOMAIN: SITE,
  NEXTAUTH_SECRET: 'prod-start-e2e-not-a-secret',
};
// detached: npm → sh → next; the whole group is stopped at the end
const server = spawn('npm', args, { cwd: DIR, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
let serverLog = '';
server.stdout.on('data', (d) => { serverLog += d; });
server.stderr.on('data', (d) => { serverLog += d; });

function request(path, headers) {
  return new Promise((ok, fail) => {
    const req = http.request({ host: '127.0.0.1', port: PORT, path, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        ok({ status: res.statusCode, headers: res.headers, body: buf.toString('utf8'), bytes: buf.length });
      });
    });
    req.on('error', fail);
    req.setTimeout(60000, () => req.destroy(new Error('timeout')));
    req.end();
  });
}
const viaTunnel = (path) => request(path, TUNNEL);

async function online() {
  try { const r = await fetch('https://images.unsplash.com/', { method: 'HEAD', signal: AbortSignal.timeout(8000) }); return r.status < 500; } catch { return false; }
}

const failures = [];
const skipped = [];
const check = async (name, fn, { net: needsNet = false } = {}) => {
  if (needsNet && !NET) { skipped.push(name); console.log(`SKIP ${name} (no internet)`); return; }
  try { await fn(); console.log(`OK   ${name}`); } catch (e) { failures.push(name); console.log(`FAIL ${name}: ${e.message.split('\n')[0]}`); }
};
const NET = await online();

async function stop() {
  if (server.exitCode !== null) return;
  try { process.kill(-server.pid, 'SIGTERM'); } catch { /* already gone */ }
  for (let i = 0; i < 40 && server.exitCode === null; i++) await new Promise((r) => setTimeout(r, 250));
  try { process.kill(-server.pid, 'SIGKILL'); } catch { /* already gone */ }
}

try {
  let up = false;
  for (let i = 0; i < 90 && !up; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    up = await request('/api/health', { host: 'localhost' }).then((r) => r.status < 500, () => false);
  }
  assert.ok(up, `${command} did not come up on :${PORT}\n${serverLog.slice(-2000)}`);

  await check('home through the tunnel (Host + X-Forwarded-Proto https + CF-Connecting-IP)', async () => {
    const r = await viaTunnel('/');
    assert.equal(r.status, 200, `status ${r.status}`);
    assert.match(r.headers['content-type'] || '', /text\/html/);
    assert.ok(r.body.includes('PRODSTART-HOME'), 'page content missing');
  });
  await check('a second page through the tunnel', async () => {
    const r = await viaTunnel('/about');
    assert.equal(r.status, 200, `status ${r.status}`);
    assert.ok(r.body.includes('PRODSTART-ABOUT'), 'page content missing');
  });
  await check('/sitemap.xml (middleware rewrite to /api/sitemap)', async () => {
    const r = await viaTunnel('/sitemap.xml');
    assert.equal(r.status, 200, `status ${r.status}: ${r.body.slice(0, 120)}`);
    assert.match(r.headers['content-type'] || '', /xml/);
    assert.ok(r.body.includes('<urlset'), r.body.slice(0, 120));
  });
  await check('routes.json function rewrite (/hola/:name → function hola)', async () => {
    const r = await viaTunnel('/hola/mundo');
    assert.equal(r.status, 200, `status ${r.status}: ${r.body.slice(0, 120)}`);
    assert.ok(r.body.includes('PRODSTART-FN'), r.body.slice(0, 200));
    // The route params the middleware adds to the rewrite (?name=mundo) may not reach
    // app.params on this Next; not what this test is about, so only shown.
    if (!r.body.includes('mundo')) console.log(`     (route param not in app.params: ${r.body.slice(0, 80)})`);
  });
  await check('remote /_next/image (middleware rewrite to /api/proxy/remote-image) [net]', async () => {
    const r = await viaTunnel(`/_next/image?url=${encodeURIComponent(PUBLIC_IMAGE)}&w=64&q=75`);
    assert.equal(r.status, 200, `status ${r.status}: ${r.body.slice(0, 120)}`);
    assert.match(r.headers['content-type'] || '', /^image\//);
    assert.ok(r.bytes > 100, `${r.bytes} bytes`);
  }, { net: true });
} finally {
  await stop();
  if (existsSync(SITES)) rmSync(SITES, { recursive: true, force: true });
}

const proxyErrors = serverLog.split('\n').filter((l) => /Failed to proxy|EPROTO/.test(l)).slice(0, 3);
if (proxyErrors.length) console.log(`server log:\n  ${proxyErrors.map((l) => l.slice(0, 160)).join('\n  ')}`);
if (process.env.PROD_START_E2E_LOG) console.log(serverLog.slice(-4000));
console.log(skipped.length ? `\n(${skipped.length} skipped: no internet)` : '');
console.log(failures.length ? `FAIL — prod-start e2e (${failures.length})` : 'ok — prod-start e2e');
process.exit(failures.length ? 1 : 0);
