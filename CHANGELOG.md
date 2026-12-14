# Changelog

All notable changes to JasonJS are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Security
- **`/_next/image` no longer fetches remote images itself (blind SSRF).** The
  optimizer fetched any https URL (`remotePatterns` hostname `'**'`) with the
  global `fetch`, following redirects to any address without looking at the
  IP: a public URL redirecting to `127.0.0.1:3000` or `169.254.169.254`
  reached the server itself or cloud metadata, with the status as an oracle.
  `middleware.js` now rewrites an absolute `url` to
  `/api/proxy/remote-image?url=…` (relative ones are untouched), which goes
  through `safeFetch` (public addresses only, every redirect re-checked, 443,
  25 MB, 20 s, 8 concurrent downloads) and only answers image bytes. That
  route only serves the rewrite: the middleware adds `t`, an HMAC of the target
  URL keyed on the instance secret (`PROXY_URL_SECRET`, else
  `NEXTAUTH_SECRET`/`WEBAPP_AUTH_SECRET`/`JASONJS_ENCRYPTION_KEY`;
  `core/security/remoteImageToken.js`), and it answers 404 without a valid one
  or to any request carrying a client IP (Next echoes the rewritten URL in
  `x-middleware-rewrite`; only the optimizer's in-process request has no
  client IP), so it is not an open proxy. The security middleware only skips
  it for that request. Without a secret, remote images fail closed in
  production. The client-IP rule assumes port 3000 is only reachable through
  the proxy (see the deployment docs). In production `remotePatterns` is `[]` and `domains` is gone, so
  a request that skipped the rewrite fails closed; `next dev` keeps `'**'`.
  Any public https host still works. Tests:
  `tests/unit/next-image-ssrf.test.mjs`; end to end,
  `node tests/e2e/security-second.e2e.mjs` after `npm run build`.
- **Outbound fetches only reach global unicast IPv6 (`2000::/3`).**
  `safeFetch` (proxies, `/_next/image`, `app.CURL`) refuses every IPv6 address
  outside it: IPv4-mapped (also of a public address), IPv4-translated
  (`::ffff:0:7f00:1`), IPv4-compatible, NAT64 (`64:ff9b::/96`,
  `64:ff9b:1::/48`), unique local (AWS metadata `fd00:ec2::254`), link-local,
  multicast, discard. Inside `2000::/3`, Teredo, 6to4 carrying a private IPv4
  and documentation stay blocked. Tests: `tests/unit/outbound-fetch.test.mjs`.
- **Security middleware bans expire.** A ban (10 warnings) also put the IP in
  the threat detector's blocklist, which never expired: after the ban's hour
  every request from it was a critical threat again and re-banned it, until
  the process restarted. That block now expires with the ban
  (`SECURITY_BAN_DURATION_MS`), and warnings only add up within
  `SECURITY_BAN_WINDOW_MS` (10 minutes), so a shared IP (a school, an office)
  doesn't collect its way to a ban. A manual `blockIP` without a duration
  still lasts until unblocked. Tests: `tests/unit/waf-ban-expiry.test.mjs`.
- **`app.CURL` and `utils.sendWebhook` only connect to public addresses, also
  after a redirect.** The `allowedExternalDomains` allowlist was checked on
  the URL text only, so a listed name resolving to a private or metadata
  address, or a listed URL redirecting to one, was fetched. They now go
  through `core/functions/curlTransport.js`: the socket's DNS lookup refuses
  private, loopback, link-local and reserved addresses (no rebinding), literal
  ones are refused in any notation, every redirect is re-checked (https, public
  address; max 5) and no proxy from the environment is used. The allowlist and
  its messages are unchanged. Tests: `tests/unit/curl-transport.test.mjs`.
- **`/api/proxy?url=` only serves URLs the renderer issued for that site.**
  `getScripts` (`scripts.custom`) and `include_css` emit
  `/api/proxy?url=…&sig=…`, an HMAC-SHA256 of the site host and the URL
  (`core/security/proxySignature.js`; key derived from `PROXY_URL_SECRET`,
  else `NEXTAUTH_SECRET`/`WEBAPP_AUTH_SECRET`/`JASONJS_ENCRYPTION_KEY`, else a
  per-process random key). Without a valid signature for the request's site
  the proxy answers 403, so it can't be pointed at an arbitrary script and
  used as a same-origin gadget. Tests: `tests/unit/proxy-signature.test.mjs`.
- **Image and audio proxies: known S3 buckets only, and bounded caches.**
  `/api/proxy/image` and `/api/proxy/audio` accepted any S3 bucket. They now
  accept Notion's (`prod-files-secure`, `secure.notion-static.com`),
  `cm64-ss-public`, `S3_BUCKET_NAME` and `PROXY_MEDIA_BUCKETS`, plus
  `*.notion.so` and `storage.tally.so`, redirects included. The disk caches
  have a size cap with LRU eviction (`PROXY_IMAGE_CACHE_MAX_MB`,
  `PROXY_AUDIO_CACHE_MAX_MB`, 2048 each), downloads go through a bounded queue
  (503 when full), audio is streamed from disk with `Range` support instead of
  read into memory, and its upstream limit is 100 MB (was 200). The Notion
  transformers only rewrite URLs the proxy accepts; other hosts are linked
  directly. Tests: `tests/unit/media-limits.test.mjs`.
- **A service worker planted under `/api/` unregisters itself.** Before the
  proxy fix, `/api/proxy*` answered `application/javascript` from the site's
  origin for any URL, so a service worker could have been registered from
  there. A request with `Service-Worker: script` (or `Sec-Fetch-Dest:
  serviceworker`) under `/api/` now gets a worker that unregisters itself and
  reloads its pages (a 403 would leave the old one installed). Tests:
  `tests/unit/service-worker-kill.test.mjs`.
- **`POST /api/upload`: size cap, real sites only, nothing that renders.**
  Uploads without a session are still accepted, but the body is capped
  (`UPLOAD_MAX_MB`, 50) before parsing (413); a Host that is not a site gets
  404 instead of a `public-<host>` folder; HTML, XML, JavaScript and similar
  types are stored as `application/octet-stream` with `Content-Disposition:
  attachment`, SVG keeps its type but as attachment, and other non-media types
  download too (images, audio, video, PDF and text are unchanged); `path` is
  reduced to safe segments; every upload is logged with
  `auth=session|anonymous`. Tests: `tests/unit/upload-policy.test.mjs`.
- **Docs: keep port 3000 closed at the network level.** `docs/deployment.md`
  says only the reverse proxy or tunnel should reach the port (security group,
  firewall; `127.0.0.1:3000:3000` in Docker): a request sent straight to it
  carries no client IP, and `/api/proxy/remote-image` relies on that. It also
  warns against `next start -H 127.0.0.1`, which makes the middleware's own
  rewrites (`/sitemap.xml`, remote `/_next/image`, function routes) fail with
  a 500. `tests/e2e/prod-start.e2e.mjs` runs the documented command with a
  proxy's headers and checks the home, `/sitemap.xml`, a function rewrite and
  a remote `/_next/image`.
- **Site identity is derived from `Host` only.** `resolveSite()`, the page
  renderer (including the `.env` used for `[[env.X]]`), metadata and request
  logs pick the site from the `Host` header. `X-Forwarded-Host` (first value)
  is used only when `Host` is `localhost` or a private IP literal — a reverse
  proxy on the same machine or network that rewrote `Host`
  (`core/security/siteHost.js`) — and middleware hands that same value on as
  `X-Forwarded-Host` to route handlers and libraries. Behind a proxy, pass
  the original `Host` (nginx `proxy_set_header Host $host`; Caddy does it by
  default). `X-Forwarded-Proto` is read as `http` or `https` only. Tests:
  `node --import ./tests/unit/support/alias-loader.mjs
  tests/unit/site-host.test.mjs`; end to end,
  `node tests/e2e/xfh-env.e2e.mjs` after `npm run build`.
- **The asset proxies no longer serve third-party pages from the site's
  origin (XSS on every site, SSRF).** `/api/proxy/ext/<host>/<path>` fetched
  any https URL and, for an unknown extension, copied the upstream content
  type, so a link to it could serve someone else's HTML as `text/html` from
  your site's origin — with `Access-Control-Allow-Origin: *` and one memory
  cache shared by every host. `/api/proxy/image` and `/api/proxy/audio`
  accepted any URL that merely *contained* an allowed domain name, and audio
  (and image, for anything with an image magic number) copied the upstream
  content type too. All of them followed redirects to any address, the cloud
  metadata endpoint included. Now:
  - `ext/` proxies only `v8.js-dos.com` (what it exists for: js-dos
    `pathPrefix`) plus `PROXY_EXT_ALLOWED_HOSTS`; anything else is 404. The
    legacy `/api/proxy/https:/host/path` form is gone.
  - The content type comes from the extension (`?url=`, `ext/`) or from the
    bytes (image: PNG/JPEG/GIF/WebP/AVIF, SVG only when declared and then
    as an attachment, plus a `sandbox` CSP on `/api/proxy/image`; audio:
    `audio/*` only). Never HTML. Entries already in
    the disk caches are re-typed when served.
  - Image/audio sources are matched by exact host name (S3, `*.notion.so`,
    `storage.tally.so`), https only.
  - Outbound calls go through `core/security/outboundFetch.js` (`safeFetch`):
    https on 443, no credentials in the URL, never a private, loopback,
    link-local, CGNAT, multicast or reserved address — checked on the address
    the socket connects to, so DNS rebinding doesn't help — redirects
    followed by hand (max 3) and re-checked, `Authorization`/`Cookie` dropped
    when a redirect changes host, body size and total time capped.
  - `X-Content-Type-Options: nosniff` on every `/api/proxy/*` answer, no
    `Access-Control-Allow-Origin: *`, and the `?url=`/`ext/` memory cache is
    keyed by Host and bounded in bytes.
  - The proxies only serve subresources: a request with a `Service-Worker`
    header is refused (403), and `?url=` also refuses any `Sec-Fetch-Dest`
    other than `script`, `style`, `font` or `empty`. Requests without those
    headers (server side, curl) are unaffected.
  - `/api/cache-image` is removed. Nothing used it, and it had the same
    weaknesses as the media proxies.
  Tests: `tests/unit/outbound-fetch.test.mjs`, `tests/unit/proxy-routes.test.mjs`,
  `tests/unit/proxy-request-kind.test.mjs`, `tests/unit/cache-image-removed.test.mjs`
  (in `npm run test:unit`).
- **The security middleware can only be skipped by the server itself.** Rate
  limits, bans, threat detection and honeypots are skipped for "internal"
  requests (the server calling itself, health checks). Three ways in from
  outside are closed: `?dev=true` on any `/api/*` URL; a private address in
  `X-Forwarded-Host`, which was read before `Host`; and a `Host` *name* that
  merely starts like a private address (`10.example.com`), because the check
  was a regex over the text. A request is now internal only when `Host` is
  `localhost` or a private IP literal, parsed as an address
  (`core/security/internalHost.js`), and `X-Forwarded-Host`, if present, is
  one as well: that header can turn the checks on (a proxy that rewrites
  `Host`), never off. Tests: `tests/unit/waf-bypass.test.mjs`,
  `tests/unit/waf-internal-host.test.mjs`.
- **`*.domain` in `allowedExternalDomains` no longer matches any host that
  merely ends the same.** `*.twilio.com` was checked with
  `endsWith('twilio.com')`, so `eviltwilio.com` passed too. It now matches
  the base domain or a real subdomain (`'.' + base`).
- **next 15.5.28 + sharp 0.35.5.** Fixes unauthenticated RCE in the image
  optimizer (`/_next/image`): GHSA-2464-fhr4-w9xw (libvips in sharp < 0.35.5)
  and GHSA-2xp9-vwfh-vxw4 (AVIF/libheif, next < 15.5.24). With the default
  `images.remotePatterns` (any https host) anyone could make the server process
  an image of their choice. `sharp` is now a direct dependency so installs don't
  keep an old version from the lockfile. sharp 0.35 declares `node >=20.9`.

### Added
- **Database triggers.** A database file can declare
  `"triggers": { "onAdd" | "onUpdate" | "onDelete": { "type": "function", "target": "<function>" } }`.
  After a successful write — from the data API, a component or another
  function — `core/db/index.js` runs the target in the background through
  `runFunction` with `params = { event, database, record }` and
  `app.source === 'trigger'` (an HTTP caller can't fake it, so a function can
  refuse to run any other way). The write never waits for the function nor
  fails because of it; a rejection or an error result (throw, 404, 401, an
  error response) goes to the logs. `onDelete` receives the record as it was
  (read as admin before deleting). Loop guard: a trigger function writing to
  the database that fired it doesn't fire it again (`triggeredBy` in the
  function's db context). Tests: `node tests/unit/database-triggers.test.mjs`
  (also in `npm run test:unit`). Docs: `skills/database.md` → Triggers,
  `docs/databases.md` → Triggers.

### Fixed
- **`app.CURL` reads `allowedExternalDomains` from `settings/general.json`,
  as documented.** `simpleCURL` looked for `settings.allowedExternalDomains`
  at the top level, but `getAllSettings()` returns one key per setting file
  (`{ general: {...}, ... }`), so an allowlist in `general.json` was never
  seen and every `app.CURL` / `utils.sendWebhook` answered
  `No external domains configured`. A setting file literally named
  `allowedExternalDomains` holding the array keeps working, and both lists
  are merged (lowercased, deduped). Malformed config (a string, non-string
  entries) no longer surfaces as `Invalid URL format`. Validation moved to
  `core/functions/curlGuard.js` (no imports); tests:
  `tests/unit/curl-guard.test.mjs`.
- **Schema validation errors are 400 with their reason, not a generic 500.**
  A `POST /api/data/<db>` missing a required field answered
  `500 {"error":"Operation failed"}`; the real message only reached the logs.
  `validateSchema` now marks its errors (`status: 400`,
  `code: VALIDATION_FAILED`, `expose`), `performOperation` keeps those marks
  on its `{ success: false }` result, and the data route (and `db.add()` in
  functions) rethrow them via `resultError`, so the client gets e.g.
  `Required field 'email' is missing`. They describe the caller's own input,
  so nothing internal leaks; every other error stays sanitized.
- **An edited database schema applies within seconds, not ~6 minutes.**
  `getAllDatabases` cached the schemas for 5 minutes with no invalidation, on
  top of a 60 s cache in the data route, so in production after changing a
  database file the site kept validating against the old schema (e.g.
  rejecting writes for a field that no longer exists). It now compares a
  cheap fingerprint of the site's database files before using the cache —
  local mode: `stat` only (`databases/` dir mtime, file count, newest file
  mtime, `settings/database.json` mtime); a file-source adapter can provide
  an optional `getClassSignature(domain, 'database')` — the same idea as the
  per-file timestamp check pages and components already have. The data
  route's own cache went from 60 s to 5 s. Pinned versions are unaffected.
- **`POST /api/flush-cache?domain=<d>` flushes the whole site, including its
  page data.** It only invalidated the domain's FileSystem entries, so
  rendered page data (1 min `PageData` cache) survived the flush. It now also
  invalidates that domain's `PageData` entries, matching the exact `domain`
  field of the key so `example.com` doesn't flush `shop.example.com`. Other
  sites keep their caches — no need for `?all=true`.
- **`git clone && npm run dev` now actually serves the demo site with no
  `.env`.** The README promised zero-config, but `resolveSite()` fell back to
  the literal host `localhost` when `DEFAULT_DOMAIN` was unset, and no
  `sites/localhost/` exists — a fresh clone rendered "Site Not Found" until
  you copied `.env.example`. `jason.config.js` now carries
  `defaultDomain: 'example.com'` and `core/sites/resolve.js` exports a
  `defaultDomain()` helper (`DEFAULT_DOMAIN` env → `jason.config.js` →
  null) used by every consumer: the six ad-hoc `process.env.DEFAULT_DOMAIN`
  reads in `apiAccess.js`, `componentRegistry.js`, `page.js`, `files.js` and
  `middleware.js` all route through it, so env and config can't disagree.
- **Docs showed a database method that doesn't exist.** README, quickstart
  and the components guide all called `app.db.use(...).find({...})` — the
  API is `.query({...})` (as `docs/databases.md` and the skills correctly
  say). Every `.find()` occurrence fixed; caught by following the README
  verbatim on a fresh clone.

### Fixed (addon seam)
- **File-source adapter registration now actually reaches route code.** The
  `.cm64/` overlay registers its adapter from `instrumentation.js`, but
  Next.js bundles instrumentation separately from routes — each bundle gets
  its own module instance of `core/sites/files.js`, so the registration was
  stranded in the instrumentation bundle and every route still ran in local
  mode ("Site not found" for database-mode tenants). The adapter slot now
  lives on `globalThis` (`Symbol.for('jasonjs.siteFiles.adapter')`), which
  is per-process and crosses bundle boundaries. First verified database-mode
  render end-to-end (pages, settings, api.json and sandboxed functions
  served from MongoDB) rode on this fix.

### Changed
- **`npm test` now exists and runs everything** (`test:unit` + `smoke`), and
  `test:unit` includes the database-security regression tests
  (`tests/unit/security-fieldFilter.test.js`), not just `deepMerge`. Removed
  two Jest-era test files (`tests/unit/database.test.js`,
  `client-database.test.js`) that could never run — Jest isn't a dependency —
  and a Startup-Studio-framed manual test doc left in `tests/`.
- **`npm run dev` / `npm run start` respect `PORT`** — the scripts hardcoded
  `--port 3000`, so anyone with something already on 3000 (very common) got
  `EADDRINUSE` with no way to override except editing package.json.
- **The external-API 403 tells you how to fix it.** Non-browser calls to
  `/api/<fn>` (curl, Postman) answered only "External API access not
  configured"; the response now includes a hint pointing at
  `settings/api.json` / `docs/settings/api.md`, and `docs/functions.md` +
  README explain the same-origin-by-default rule up front.
- **Dependency refresh via `npm audit fix`** — 48 advisories down to 6, all
  criticals cleared (next-auth 4.24.15, @auth/core 0.41.3, form-data 4.0.6,
  protobufjs 7.6.5, …). `next` stays pinned; remaining 6 are the
  `mercadopago` v3 major bump, deferred deliberately.

### Docs
- **Multi-site local testing recipe** in `docs/site-anatomy.md`: hit any
  site folder with `curl -H "Host: …"` or an `/etc/hosts` entry — new site
  folders are picked up live in dev, no restart.

### Security
- **`DEFAULT_AUTH_CONFIG` is now deeply frozen** — hardening follow-up to the
  deepMerge purity fix. The shared auth defaults singleton can no longer be
  mutated by any future code path: ESM strict mode turns an accidental write
  into a loud `TypeError` instead of a silent cross-site config bleed. Merged
  per-site configs are unaffected (the pure `deepMerge` layers overrides onto
  a new object).
- **CI now runs the unit tests** — `npm run test:unit`
  (`core/utils/deepMerge.test.js`) added to the build-and-smoke job so the
  tenant-isolation regression tests actually gate PRs.

### Fixed
- **Signup no longer demands fields it never renders — cross-tenant auth
  config bleed.** A site whose `settings/auth.json` is `{}` could reject
  registration with `"Phone number is required"` while showing no phone input
  at all, leaving the form unfillable. Root cause: `deepMerge` in
  `core/utils/deepMerge.js` **mutated its target**, and `getAuthConfig`
  (`core/auth/options.js:37`) calls
  `deepMerge(DEFAULT_AUTH_CONFIG, pageData.auth)` against the module-level
  singleton from `core/auth/defaults.js`. The first tenant with
  `signup.fields` configured wrote those fields permanently into the shared
  defaults object, so every site handled by that Node process afterwards
  inherited them until restart — which is also why it looked intermittent and
  load-balancer-dependent. The mismatch was visible because the two sides read
  different sources: `/api/auth/config` builds the form from the site's own
  raw settings (clean → no input drawn) while `/api/auth/register` validates
  against the polluted merged config (→ field required). `deepMerge` is now
  pure — it returns a new object and never writes to `target` at any depth;
  arrays are copied rather than aliased, and
  `__proto__`/`constructor`/`prototype` keys are skipped since source objects
  come from tenant JSON. The local non-mutating `deepMerge` in
  `core/render/getTheme.js` was already safe and is untouched. Regression
  tests in `core/utils/deepMerge.test.js`
  (`node core/utils/deepMerge.test.js`, 18 assertions). Note: the pollution
  lived in process memory, so Node processes must be restarted on deploy to
  clear already-poisoned defaults.

### Docs
- **Fresh front-door documentation for the open-source release** — new
  `README.md` (pitch + 5-minute quickstart), rewritten `docs/quickstart.md`
  (standalone, zero-config), new `docs/site-anatomy.md` and
  `docs/deployment.md` (Docker/VPS, the component build-time rebuild rule,
  functions live-editable asymmetry). `docs/intro.md` retired into the README;
  `BILLING.md`/`RUNTIME_TAILWIND.md` renamed to `billing.md`/`tailwind.md`.

### Docs
- **Four SEO docs consolidated into one `docs/seo.md`** (2,392 lines → 557) —
  meta pipeline, structured-data `seo` field with per-type examples,
  sitemap/robots/llms.txt, troubleshooting. Also fixes docs that pointed at a
  nonexistent `settings/seo.json`: site-wide meta defaults live in
  `settings/meta.json`.

### Docs
- **All six shipped addons documented** — new docs/addons pages for
  booking-calendar, comments, react-bits, and tally (notion-blog and
  qr-scanner already had them) plus a docs/addons/index.md overview.
  Addon metadata (addon.json author/urls/examples) de-branded.

### Docs
- **Skills-only subsystems now have human docs** — new `docs/geolocation.md`,
  `docs/realtime.md`, `docs/email.md`, written from the skills and verified
  against the code (notably: DB subscriptions are SSE, not WebSocket; geo
  operators and subscriptions require MongoDB — the file store throws; email
  is `app.utils.sendEmail`, server-side only). Stale Studio-era email quota
  response shape removed from the email skill. New `docs/README.md` index of
  the whole tree.

### Removed
- **Internal working material dropped from the public tree** — the root
  `prompts/` directory (internal task prompts, security analyses,
  screenshots) and the overlay-only skills (`skills/deploy.md` — Studio
  snapshot tooling, `skills/settings/workers.md` — background workers are not
  in the open-source runtime; `app.worker` throws with a clear error).

### Docs
- **De-studio sweep** — remaining CM64/Startup Studio references removed from
  docs and skills (css.md now documents the real `data-jason-css` attribute;
  analytics/env/settings/component/geolocation/scripts cleaned; functions.md
  is honest about `app.worker` being unavailable).

### Fixed
- **Demo site CSS now actually loads** — `sites/example.com/css/custom.css`
  renamed to `css/global.css`, the filename the renderer reads.

### Changed
- **Dockerfile modernized** — node:20-alpine (matches `engines`), legacy
  CM64 build args removed; `docker-compose.yml` now runs the app itself with
  `sites/` volume-mounted plus an optional MongoDB service (was Mongo-only).

### Added
- **Local-mode asset serving** — `/assets/<path>` now serves files from
  `sites/<domain>/assets/` when no storage adapter is registered (previously
  returned 501 outside CM64 adapter mode). ETag/304 and per-type cache headers
  included; demo asset at `sites/example.com/assets/logo.svg`.
- **Route-level smoke-test suite** (`npm run smoke`) — spawns `next dev` and
  verifies page render, dynamic `[slug]` routes, site-local component mounting,
  native function GET/POST, an `app.db` write/read round-trip on the file
  store, and asset serving. Set `SMOKE_BASE_URL` to target a running server.
  This suite gates every refactor commit.

### Added
- **`jason.config.js`** — instance-level defaults (default title/description,
  email footer, site-network naming, proxy User-Agent). The framework's
  last-resort branding now comes from this editable root file instead of
  hardcoded CM64 strings.

### Changed
- **De-branding**: the injected global-CSS `<style>` tag attribute is now
  `data-jason-css` (was `data-cm64-css`; no readers depended on it).
  "Startup not found" API errors now read "Site not found".
- **Vocabulary**: framework code says site/siteId (getStartup() removed —
  use getSite(); sitemap/robots generation params renamed). Persisted data
  contracts are untouched: the `startups` collection name, `startupId` in
  user records/JWTs, and `startup_id` on site records still use the legacy
  names — renaming those is a Phase 5 data-migration decision.
- **Host resolution consolidated into `core/sites/resolve.js`** — one
  `resolveSite(request?) => { host, siteId }` replaces `getHost`,
  `getHostFromRequest`, and three ad-hoc idioms (62 call sites migrated).
  Behavior change: `x-forwarded-host` is now honored consistently on every
  path (previously only the page renderer and middleware checked it); dead
  `getResolvedHost`/`getStandaloneHost`/`isStandaloneMode` exports removed.
- `sites/*/data/` (runtime data written by the file-backed `app.db` store) is
  now gitignored.
- Demo site: `/about` mounts the site-local `./Header` component.
