// core/security/internalHost.js
//
// Is a Host header one of ours (the box talking to itself, a health check),
// so middleware.js may skip the security checks for it?
//
// Only literals count: `localhost`, or an IP address in a private / loopback /
// link-local range, parsed as an address — never a regex over the text. The old
// check (`/^10\./.test(host)`) also matched names like `10.example.com` or
// `127.example.com`, which a wildcard DNS record sends to the server.
//
// No node: imports — middleware runs in the Edge runtime.

const OCTET = '(25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)';
const IPV4 = new RegExp(`^${OCTET}\\.${OCTET}\\.${OCTET}\\.${OCTET}$`);

/**
 * Host header → bare hostname, lowercased, without port or IPv6 brackets.
 * Anything that is not exactly `name[:port]` or `[v6][:port]` comes back as is,
 * so it can never parse as an address.
 */
export function hostnameOf(hostHeader) {
  const h = String(hostHeader || '').trim().toLowerCase();
  if (!h) return '';
  const v6 = /^\[([0-9a-f:.]+)\](?::\d{1,5})?$/.exec(h);
  if (v6) return v6[1];
  const named = /^([^:\[\]]+)(?::\d{1,5})?$/.exec(h);
  return named ? named[1] : h;
}

function ipv4Octets(name) {
  const m = IPV4.exec(name);
  return m ? m.slice(1, 5).map(Number) : null;
}

function isPrivateIPv4(o) {
  return (
    o[0] === 10 ||                                  // 10.0.0.0/8
    o[0] === 127 ||                                 // loopback
    (o[0] === 172 && o[1] >= 16 && o[1] <= 31) ||   // 172.16.0.0/12
    (o[0] === 192 && o[1] === 168) ||               // 192.168.0.0/16
    (o[0] === 169 && o[1] === 254)                  // link-local
  );
}

function mappedIPv4(name) {
  const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(name);
  return m ? ipv4Octets(m[1]) : null;
}

/** true only for `localhost` or a private/loopback/link-local IP literal. */
export function isInternalHost(hostHeader) {
  const name = hostnameOf(hostHeader);
  if (name === 'localhost' || name === 'localhost.localdomain') return true;
  const v4 = ipv4Octets(name) || mappedIPv4(name);
  if (v4) return isPrivateIPv4(v4);
  if (name === '::1') return true;
  return /^fe[89ab][0-9a-f]:/.test(name); // fe80::/10
}

/** true only for `localhost` or a loopback IP literal (127.0.0.0/8, ::1). */
export function isLoopbackHost(hostHeader) {
  const name = hostnameOf(hostHeader);
  if (name === 'localhost' || name === 'localhost.localdomain' || name === '::1') return true;
  const v4 = ipv4Octets(name) || mappedIPv4(name);
  return Boolean(v4 && v4[0] === 127);
}
