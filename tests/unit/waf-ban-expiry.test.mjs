// node --import ./tests/unit/support/alias-loader.mjs tests/unit/waf-ban-expiry.test.mjs
//
// A ban from the security middleware used to last until the process restarted:
// SecurityBanTracker also put the IP in the threat detector's blocklist, a Set
// with no expiry, and once the ban's hour was over every request from that IP
// was again a "critical threat" (blocked_ip) that re-banned it. And warnings
// never decayed while one more arrived within the hour, so a shared IP (a
// school, an office) collected its way to that permanent ban.
// Now the threat detector's block expires with the ban, and warnings only add
// up within SECURITY_BAN_WINDOW_MS (10 minutes).
import assert from 'node:assert/strict';

let now = Date.parse('2026-12-14T03:00:00Z');
const realNow = Date.now;
Date.now = () => now;
const minutes = (m) => { now += m * 60 * 1000; };

const { NextRequest } = await import('next/server');
const { securityMiddleware, banTracker } = await import('../../core/security/securityMiddleware.js');
const { default: threatDetector } = await import('../../core/security/threatDetection.js');

const IP = '198.51.97.201';
const req = (ip, path = '/') => new NextRequest(`https://a.example.org${path}`, {
  headers: { host: 'a.example.org', 'user-agent': 'Mozilla/5.0', 'cf-connecting-ip': ip },
});

// 1. Ten warnings → banned; the threat detector blocks it too, for the ban's duration.
for (let i = 0; i < 10; i++) banTracker.record(IP, 'test');
assert.equal(banTracker.isBanned(IP), true, 'banned after the threshold');
assert.equal(threatDetector.isBlockedIP(IP), true, 'threat detector blocks it');
assert.equal((await securityMiddleware(req(IP))).status, 403, 'requests refused while banned');

// 2. After the ban duration (1 h) it is over everywhere, and stays over.
minutes(61);
assert.equal(banTracker.isBanned(IP), false);
assert.equal(threatDetector.isBlockedIP(IP), false, 'the threat detector block expired with the ban');
for (let i = 0; i < 20; i++) {
  const res = await securityMiddleware(req(IP));
  assert.equal(res, null, `request ${i} after the ban goes through`);
}
assert.equal(banTracker.isBanned(IP), false, 'and does not re-ban itself');

// 3. Warnings decay: 9 now and 9 more after the window are not 10 in a row.
const SHARED = '198.51.97.202';
for (let i = 0; i < 9; i++) banTracker.record(SHARED, 'test');
minutes(11);
for (let i = 0; i < 9; i++) banTracker.record(SHARED, 'test');
assert.equal(banTracker.isBanned(SHARED), false, 'warnings outside the window do not add up');
banTracker.record(SHARED, 'test');
assert.equal(banTracker.isBanned(SHARED), true, '10 within the window still ban');

// 4. A manual block with no duration stays (as before); one with a duration expires.
threatDetector.blockIP('198.51.97.203');
threatDetector.blockIP('198.51.97.204', 5 * 60 * 1000);
minutes(6);
assert.equal(threatDetector.isBlockedIP('198.51.97.203'), true, 'manual, no duration: until unblocked');
assert.equal(threatDetector.isBlockedIP('198.51.97.204'), false, 'with a duration: expires');
assert.deepEqual(threatDetector.getBlocklist().filter((ip) => ip.startsWith('198.51.97.20')).sort(), ['198.51.97.202', '198.51.97.203']);
threatDetector.blockIP('10.0.0.9', 1000);
assert.equal(threatDetector.isBlockedIP('10.0.0.9'), false, 'private IPs are never blocked');

Date.now = realNow;
console.log('ok — waf-ban-expiry');
