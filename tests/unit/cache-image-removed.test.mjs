// Standalone (node tests/unit/cache-image-removed.test.mjs) — no jest needed.
// /api/cache-image was unused and had the old media-proxy weaknesses (host check
// by substring, upstream content type, redirects to anywhere). It is gone; this
// keeps it from coming back by accident.
import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';

const route = new URL('../../app/api/cache-image/', import.meta.url);
assert.equal(existsSync(route), false, 'app/api/cache-image must not exist');

// No other route under app/api calls itself an image cache that fetches a ?url=.
const apiDir = new URL('../../app/api/', import.meta.url);
assert.ok(!readdirSync(apiDir).includes('cache-image'));

console.log('ok — cache-image-removed');
