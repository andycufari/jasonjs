// core/security/mediaCache.js
//
// Limits for the media proxies (/api/proxy/image, /api/proxy/audio) and the
// render-time Notion warmer. Anyone can ask for a URL, so without limits they
// were a way to fill the box's RAM and disk:
//   - createGate: at most N upstream downloads at once (each one is buffered
//     in memory up to its byte cap); the rest wait in a short queue, and past
//     that the route answers 503 instead of piling up buffers;
//   - enforceDirCap: the on-disk caches have a size cap. Over the cap, the
//     least recently used files go first (a cache hit refreshes the file's
//     mtime with touch()), down to 90% of the cap. A scan runs at most once a
//     minute per directory.
// Caps (MB) from the env: PROXY_IMAGE_CACHE_MAX_MB, PROXY_AUDIO_CACHE_MAX_MB.

import { readdir, stat, unlink, utimes } from 'node:fs/promises';
import path from 'node:path';

export class GateBusyError extends Error {
  constructor() {
    super('Too many media downloads in progress');
    this.name = 'GateBusyError';
    this.code = 'busy';
  }
}

/**
 * @param {{max: number, maxQueue?: number, waitMs?: number}} opts
 * @returns {{run: <T>(fn: () => Promise<T>) => Promise<T>, readonly active: number, readonly queued: number}}
 */
export function createGate({ max, maxQueue = 32, waitMs = 30000 }) {
  let active = 0;
  const queue = [];

  const release = () => {
    active--;
    while (queue.length) {
      const next = queue.shift();
      if (next.done) continue;
      next.done = true;
      clearTimeout(next.timer);
      active++;
      next.resolve();
      return;
    }
  };

  const acquire = () => {
    if (active < max) {
      active++;
      return Promise.resolve();
    }
    if (queue.length >= maxQueue) return Promise.reject(new GateBusyError());
    return new Promise((resolve, reject) => {
      const entry = { resolve, done: false };
      entry.timer = setTimeout(() => {
        if (entry.done) return;
        entry.done = true;
        const i = queue.indexOf(entry);
        if (i !== -1) queue.splice(i, 1);
        reject(new GateBusyError());
      }, waitMs);
      queue.push(entry);
    });
  };

  return {
    async run(fn) {
      await acquire();
      try {
        return await fn();
      } finally {
        release();
      }
    },
    get active() { return active; },
    get queued() { return queue.filter((e) => !e.done).length; },
  };
}

export function cacheCapBytes(envName, defaultMb, env = process.env) {
  const mb = Number(env[envName]);
  return Math.round((Number.isFinite(mb) && mb > 0 ? mb : defaultMb) * 1024 * 1024);
}

/** Mark a cache file as recently used (LRU by mtime). Best effort. */
export async function touch(file) {
  const now = new Date();
  try { await utimes(file, now, now); } catch {}
}

/**
 * Delete least recently used entries until the directory is under `ratio` of
 * `maxBytes`. An entry is a data file plus its `<name>.meta`, removed together.
 * @returns {Promise<{before: number, after: number, removed: number}>}
 */
export async function enforceDirCap(dir, maxBytes, { ratio = 0.9 } = {}) {
  let names;
  try {
    names = await readdir(dir);
  } catch {
    return { before: 0, after: 0, removed: 0 };
  }
  const entries = new Map(); // base name → { bytes, mtime, files[] }
  let total = 0;
  for (const name of names) {
    const file = path.join(dir, name);
    let st;
    try { st = await stat(file); } catch { continue; }
    if (!st.isFile()) continue;
    const base = name.endsWith('.meta') ? name.slice(0, -5) : name;
    const e = entries.get(base) || { bytes: 0, mtime: 0, files: [] };
    e.bytes += st.size;
    if (!name.endsWith('.meta')) e.mtime = st.mtimeMs;
    else if (!e.mtime) e.mtime = st.mtimeMs;
    e.files.push(file);
    entries.set(base, e);
    total += st.size;
  }
  const before = total;
  if (total <= maxBytes) return { before, after: total, removed: 0 };

  const target = maxBytes * ratio;
  const oldestFirst = [...entries.values()].sort((a, b) => a.mtime - b.mtime);
  let removed = 0;
  for (const e of oldestFirst) {
    if (total <= target) break;
    for (const f of e.files) {
      try { await unlink(f); } catch {}
    }
    total -= e.bytes;
    removed++;
  }
  return { before, after: total, removed };
}

const lastScan = new Map(); // dir → timestamp
const running = new Set();

/** enforceDirCap at most once per `minIntervalMs` per directory, in the background. */
export function scheduleDirCap(dir, maxBytes, { minIntervalMs = 60000, log = console } = {}) {
  const now = Date.now();
  if (running.has(dir) || now - (lastScan.get(dir) || 0) < minIntervalMs) return;
  lastScan.set(dir, now);
  running.add(dir);
  enforceDirCap(dir, maxBytes)
    .then((r) => {
      if (r.removed) {
        log.warn?.(`[media-cache] ${path.basename(dir)} over cap: ${Math.round(r.before / 1048576)} MB → ${Math.round(r.after / 1048576)} MB (${r.removed} entries evicted)`);
      }
    })
    .catch(() => {})
    .finally(() => running.delete(dir));
}
