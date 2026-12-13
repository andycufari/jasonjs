// End to end: the site, its .env and NextAuth's URLs come from Host, not from a
// client-sent X-Forwarded-Host.
//
//   npm run build
//   node tests/e2e/xfh-env.e2e.mjs [framework dir]
//
// Two local-mode sites (a.xfh.test, b.xfh.test) with the same page and the same
// database config, whose values are [[env.X]], and a different .env each. The
// page prints the row it got, so the HTML says whose .env resolved. By default
// the database is a `json` one with the row inline (`who: "[[env.XFH_WHO]]"`),
// no services needed. With XFH_E2E_MONGO_URI (a throwaway MongoDB, e.g.
// `docker run -d --rm -p 127.0.0.1:27099:27017 mongo:7`) it is a `mongodb` one
// whose `connection` and `database` come from the .env, like a real site.
// Runs `next start` on a built framework (this repo, or the directory given),
// with no .env.local of its own. Every check runs; exit 1 if any fails.
// Cleans up its temp dir (and its databases).
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const MONGO = process.env.XFH_E2E_MONGO_URI || null;
const DIR = resolve(process.argv[2] || fileURLToPath(new URL('../..', import.meta.url)));
const PORT = Number(process.env.XFH_E2E_PORT || 3077);
const A = 'a.xfh.test';
const B = 'b.xfh.test';
const EVIL = 'evil.example';
const DB = { [A]: 'xfh_e2e_a', [B]: 'xfh_e2e_b' };

let mongo = null;
if (MONGO) {
  const { MongoClient } = createRequire(join(DIR, 'package.json'))('mongodb');
  mongo = new MongoClient(MONGO);
  await mongo.connect();
  for (const [site, db] of Object.entries(DB)) {
    await mongo.db(db).collection('items').deleteMany({});
    await mongo.db(db).collection('items').insertOne({ who: `row-of-${site}` });
  }
}

// Two sites, identical except for their .env.
const SITES = mkdtempSync(join(tmpdir(), 'xfh-e2e-'));
for (const site of [A, B]) {
  mkdirSync(join(SITES, site, 'settings'), { recursive: true });
  mkdirSync(join(SITES, site, 'pages'), { recursive: true });
  writeFileSync(join(SITES, site, 'settings', '.env.json'), JSON.stringify(
    MONGO ? { XFH_MONGO_URI: MONGO, XFH_DB: DB[site] } : { XFH_WHO: `row-of-${site}` },
  ));
  writeFileSync(join(SITES, site, 'settings', 'database.json'), JSON.stringify({
    items: MONGO ? {
      id: 'items',
      type: 'mongodb',
      config: { connection: '[[env.XFH_MONGO_URI]]', database: '[[env.XFH_DB]]', collection: 'items' },
      schema: { who: { type: 'string' } },
    } : {
      id: 'items',
      type: 'json',
      config: { data: [{ id: 'only', who: '[[env.XFH_WHO]]' }] },
      schema: { who: { type: 'string' } },
    },
  }));
  writeFileSync(join(SITES, site, 'pages', 'index.json'), JSON.stringify({
    meta: { title: `page of ${site}` },
    fetch_data: { id: 'row', database: 'items', findOne: true },
    components: [{ component: 'p', components: [`PAGE[${site}] ROW[{{row.who}}]`] }],
  }));
}

const server = spawn(join(DIR, 'node_modules/.bin/next'), ['start', '--port', String(PORT)], {
  cwd: DIR,
  env: {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    NODE_ENV: 'production',
    MODE: 'local',
    SITES_PATH: SITES,
    DEFAULT_DOMAIN: A,
    NEXTAUTH_SECRET: 'xfh-e2e-not-a-secret',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout.on('data', (d) => { serverLog += d; });
server.stderr.on('data', (d) => { serverLog += d; });

function get(path, headers) {
  return new Promise((ok, fail) => {
    const req = http.request({ host: '127.0.0.1', port: PORT, path, method: 'GET', headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => ok({ status: res.statusCode, body }));
    });
    req.on('error', fail);
    req.setTimeout(30000, () => req.destroy(new Error('timeout')));
    req.end();
  });
}
const row = (body) => (/ROW\[([^\]]*)\]/.exec(body) || [])[1] ?? null;
const page = (body) => (/PAGE\[([^\]]*)\]/.exec(body) || [])[1] ?? null;

const failures = [];
const check = async (name, fn) => {
  try { await fn(); console.log(`OK   ${name}`); } catch (e) { failures.push(name); console.log(`FAIL ${name}: ${e.message.split('\n')[0]}`); }
};

try {
  let up = false;
  for (let i = 0; i < 60 && !up; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    up = await get('/api/health', { host: A }).then((r) => r.status < 500, () => false);
  }
  assert.ok(up, `next start did not come up on :${PORT}\n${serverLog.slice(-2000)}`);

  await check('control: a.xfh.test renders its own row', async () => {
    const r = await get('/?case=control-a', { host: A });
    assert.equal(page(r.body), A);
    assert.equal(row(r.body), `row-of-${A}`);
  });
  await check('control: b.xfh.test renders its own row', async () => {
    const r = await get('/?case=control-b', { host: B });
    assert.equal(page(r.body), B);
    assert.equal(row(r.body), `row-of-${B}`);
  });
  await check("Host a + X-Forwarded-Host b: a's page does NOT resolve b's .env", async () => {
    const r = await get('/?case=xfh', { host: A, 'x-forwarded-host': B });
    assert.equal(page(r.body), A, 'page');
    assert.equal(row(r.body), `row-of-${A}`, 'row (which .env resolved [[env.X]])');
  });
  await check('a visitor without the header after it gets a\'s own data (page-data cache)', async () => {
    await get('/?case=cache', { host: A, 'x-forwarded-host': B });
    const r = await get('/?case=cache', { host: A });
    assert.equal(row(r.body), `row-of-${A}`);
  });
  await check('NextAuth URLs use Host, not X-Forwarded-Host (/api/auth/providers)', async () => {
    const r = await get('/api/auth/providers', { host: A, 'x-forwarded-host': EVIL });
    assert.equal(r.status, 200, `status ${r.status}: ${r.body.slice(0, 200)}`);
    assert.ok(!r.body.includes(EVIL), `mentions ${EVIL}: ${r.body.slice(0, 300)}`);
    assert.ok(r.body.includes(`//${A}/api/auth/`), `no ${A} URLs: ${r.body.slice(0, 300)}`);
  });
  await check('og:url / canonical use Host', async () => {
    const r = await get('/?case=meta', { host: A, 'x-forwarded-host': EVIL });
    assert.ok(!r.body.includes(EVIL), `HTML mentions ${EVIL}`);
  });
  await check('local proxy (Host 127.0.0.1, X-Forwarded-Host b) still serves b, with b\'s .env', async () => {
    const r = await get('/?case=proxy', { host: `127.0.0.1:${PORT}`, 'x-forwarded-host': B });
    assert.equal(page(r.body), B, 'page');
    assert.equal(row(r.body), `row-of-${B}`, 'row');
  });
} catch (e) {
  failures.push('setup');
  console.log(`FAIL setup: ${e.message}`);
} finally {
  server.kill('SIGTERM');
  if (mongo) {
    for (const db of Object.values(DB)) await mongo.db(db).dropDatabase().catch(() => {});
    await mongo.close();
  }
  if (existsSync(SITES)) rmSync(SITES, { recursive: true, force: true });
}

console.log(failures.length ? `\nFAIL — xfh-env e2e (${failures.length})` : '\nok — xfh-env e2e');
process.exit(failures.length ? 1 : 0);
