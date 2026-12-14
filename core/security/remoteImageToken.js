// core/security/remoteImageToken.js
//
// /api/proxy/remote-image is only for Next's image optimizer: middleware.js
// rewrites /_next/image?url=https://… to it, and the optimizer then asks for it
// from inside the process. Called directly it would be an open proxy (any
// public URL, raw bytes, up to 25 MB), so the rewrite adds `t`, an HMAC of the
// target URL, and the route answers 404 without a valid one.
//
// The key comes from the box's secret (PROXY_URL_SECRET, NEXTAUTH_SECRET,
// WEBAPP_AUTH_SECRET or JASONJS_ENCRYPTION_KEY), read at runtime by both sides:
// the middleware runs in the Edge sandbox and the route in Node, so a random
// per-process key would not be shared. Without a secret there is no token: in
// production remote images then fail closed (404) and a warning is logged once.
//
// Web Crypto only (crypto.subtle, btoa/atob), no imports: it runs in the Edge
// runtime and in Node (Next polyfills globalThis.crypto on Node 18).

const LABEL = 'jasonjs remote-image v1\n';
const enc = new TextEncoder();
let cached = null; // { secret, key: Promise<CryptoKey|null> }
let warned = false;

function secretFrom(env) {
  return (env && (env.PROXY_URL_SECRET || env.NEXTAUTH_SECRET || env.WEBAPP_AUTH_SECRET || env.JASONJS_ENCRYPTION_KEY)) || '';
}

function hmacKey(env = process.env) {
  const secret = secretFrom(env);
  if (!cached || cached.secret !== secret) {
    cached = {
      secret,
      key: secret
        ? crypto.subtle.importKey('raw', enc.encode(LABEL + secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'])
        : Promise.resolve(null),
    };
  }
  if (!secret && !warned) {
    warned = true;
    console.warn('[remote-image] no PROXY_URL_SECRET / NEXTAUTH_SECRET in the env: remote images through /_next/image are disabled');
  }
  return cached.key;
}

function toBase64Url(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(text) {
  const b64 = text.replace(/-/g, '+').replace(/_/g, '/') + '=';
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Token for a target URL, or null when the box has no secret. */
export async function remoteImageToken(targetUrl, env = process.env) {
  const key = await hmacKey(env);
  if (!key) return null;
  const mac = await crypto.subtle.sign('HMAC', key, enc.encode(String(targetUrl)));
  return toBase64Url(new Uint8Array(mac));
}

/** true only for the token remoteImageToken() gives for this exact URL. */
export async function verifyRemoteImageToken(targetUrl, token, env = process.env) {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) return false;
  const key = await hmacKey(env);
  if (!key) return false;
  return crypto.subtle.verify('HMAC', key, fromBase64Url(token), enc.encode(String(targetUrl)));
}
