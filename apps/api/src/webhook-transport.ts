/**
 * How a webhook leaves the server. The address was chosen by a customer, so this is where the
 * server could be turned against its own network (SSRF). The rules:
 *
 *   - https only, and the certificate must verify;
 *   - the host name is resolved here, every address it resolves to must be a public one, and the
 *     connection goes to an address that was checked (the name is not resolved a second time);
 *   - redirects are not followed: a 3xx is a failed delivery;
 *   - one attempt has a time limit that covers everything (looking the name up, connecting, sending,
 *     the answer's status line and headers); the answer's body is never read;
 *   - the promise always settles: an answer, or an Error whose message is a short code.
 *
 * Node only (node:https, node:dns, node:net). Nothing in the browser demo imports this file.
 */
import { lookup as dnsLookup } from 'node:dns';
import { request as httpRequest, type ClientRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';
import type { WebhookTransport } from './webhooks.js';

const blocked = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8], // "this network"
  ['10.0.0.0', 8], // private
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local, cloud metadata (169.254.169.254)
  ['172.16.0.0', 12], // private
  ['192.0.0.0', 24], // protocol assignments
  ['192.0.2.0', 24], // documentation
  ['192.88.99.0', 24], // 6to4 relay
  ['192.168.0.0', 16], // private
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // documentation
  ['203.0.113.0', 24], // documentation
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, broadcast
] as const)
  blocked.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [
  ['::', 127], // unspecified and loopback (::, ::1)
  ['64:ff9b::', 96], // NAT64: reaches IPv4 addresses
  ['64:ff9b:1::', 48], // local NAT64
  ['100::', 64], // discard
  ['2001::', 23], // protocol assignments (Teredo, …)
  ['2001:db8::', 32], // documentation
  ['2002::', 16], // 6to4: reaches IPv4 addresses
  ['fc00::', 7], // unique local
  ['fe80::', 10], // link-local
  ['fec0::', 10], // site-local (old)
  ['ff00::', 8], // multicast
] as const)
  blocked.addSubnet(net, bits, 'ipv6');

/** Whether an IP address is on the public internet (not private, loopback, link-local, reserved …). */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !blocked.check(address, 'ipv4');
  if (family !== 6) return false;
  // An IPv4 address written as IPv6 (::ffff:a.b.c.d) is judged as the IPv4 address it is.
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address) ?? /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(address);
  if (mapped) {
    const v4 = mapped[2] === undefined ? mapped[1]! : [parseInt(mapped[1]!, 16) >> 8, parseInt(mapped[1]!, 16) & 255, parseInt(mapped[2], 16) >> 8, parseInt(mapped[2], 16) & 255].join('.');
    return isPublicAddress(v4);
  }
  return !blocked.check(address, 'ipv6');
}

type Address = { address: string; family: number };
type Resolve = (hostname: string) => Promise<Address[]>;
const systemResolve: Resolve = (hostname) => new Promise((ok, no) => dnsLookup(hostname, { all: true, verbatim: true }, (e, list) => (e ? no(e) : ok(list))));

/**
 * `allowLocal` (development and tests only) also sends to http:// addresses and to private ones.
 * `resolve` replaces the system resolver in tests.
 */
export function createWebhookTransport(opts: { allowLocal?: boolean; resolve?: Resolve } = {}): WebhookTransport {
  const resolve = opts.resolve ?? systemResolve;
  return ({ url, headers, body, timeoutMs }) =>
    new Promise((resolvePromise, rejectPromise) => {
      // Settle once, whatever happens first; `stop` then ends whatever is still going on.
      let settled = false;
      let stop = () => {};
      const settle = (act: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        act();
        stop();
      };
      const ok = (status: number) => settle(() => resolvePromise({ status }));
      const fail = (code: string) => settle(() => rejectPromise(new Error(code)));
      // The limit starts now, before the name is looked up, and ends the attempt by itself: it does
      // not rely on the request reporting an error.
      const deadline = setTimeout(() => fail('timeout'), timeoutMs);

      let u: URL;
      try {
        u = new URL(url);
      } catch {
        return fail('bad_address');
      }
      if (u.protocol !== 'https:' && !(opts.allowLocal && u.protocol === 'http:')) return fail('not_https');
      const host = u.hostname.replace(/^\[|\]$/g, '');

      void (async () => {
        let addresses: Address[];
        try {
          addresses = isIP(host) ? [{ address: host, family: isIP(host) }] : await resolve(host);
        } catch {
          return fail('dns_error');
        }
        if (settled) return; // the name took too long: nothing is sent
        if (!addresses.length) return fail('dns_error');
        // Every address the name resolves to must be public: a name that answers with one public
        // and one private address is refused whole.
        if (!opts.allowLocal && addresses.some((a) => !isPublicAddress(a.address))) return fail('blocked_address');

        let req: ClientRequest;
        try {
          req = (u.protocol === 'https:' ? httpsRequest : httpRequest)(
          {
            method: 'POST',
            protocol: u.protocol,
            hostname: host, // the name, for the Host header and for checking the certificate
            port: u.port || (u.protocol === 'https:' ? 443 : 80),
            path: `${u.pathname}${u.search}`,
            headers: { ...headers, 'content-length': String(Buffer.byteLength(body)) },
            agent: false, // no connection reuse: every attempt goes to an address checked just now
            // The connection goes to the addresses checked above, whatever the name resolves to
            // later: the name is not looked up a second time.
            // It answers on the next tick, as the system lookup does: answered at once, a connection
            // refused on the spot (no IPv6 on this machine, say) would raise its error before the
            // request listens for it, and that would stop the whole server.
            lookup: (_name: string, o: unknown, cb: unknown) => {
              const done = (typeof o === 'function' ? o : cb) as (e: Error | null, a: string | Address[], f?: number) => void;
              const all = typeof o === 'object' && o !== null && (o as { all?: boolean }).all;
              process.nextTick(() => (all ? done(null, addresses) : done(null, addresses[0]!.address, addresses[0]!.family)));
            },
          },
          // The status is the whole answer: the body is not waited for and not read.
          (res) => ok(res.statusCode ?? 0),
        );
        } catch {
          return fail('bad_request'); // the request could not even be built
        }
        stop = () => req.destroy();
        if (settled) return stop();
        req.on('error', (e: NodeJS.ErrnoException) => fail(typeof e.code === 'string' && /^[A-Z0-9_]{1,40}$/.test(e.code) ? e.code.toLowerCase() : 'network_error'));
        // A receiver that switches protocols (101) or opens a tunnel gives no ordinary answer.
        req.on('upgrade', (_res, socket) => {
          socket.destroy();
          fail('http_101');
        });
        req.on('connect', (_res, socket) => {
          socket.destroy();
          fail('no_response');
        });
        // The last net: the request ended and nothing above answered.
        req.on('close', () => fail('no_response'));
        req.end(body);
      })();
    });
}
