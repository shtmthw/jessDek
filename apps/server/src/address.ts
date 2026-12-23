import type { IncomingMessage } from 'node:http';
import { isIPv4, isIPv6 } from 'node:net';
import proxyAddr from '@fastify/proxy-addr';
import { config } from './config.js';

/**
 * Who is connecting. Fastify works this out for HTTP requests (`req.ip`), but a WebSocket upgrade
 * never becomes a Fastify request, and the socket's own address is the reverse proxy's for
 * everyone behind one. This reads X-Forwarded-For the same way, under the same TRUST_PROXY rule:
 * from the right, past the hops it names, to the first address nobody trusted vouches for. What a
 * client writes in the header itself sits further left and is never reached.
 */
export function addressReader(trust: typeof config.trustProxy) {
  const trusted =
    typeof trust === 'function'
      ? trust
      : trust === true
        ? () => true
        : proxyAddr.compile(trust || []);
  return (req: IncomingMessage): string => {
    const own = req.socket.remoteAddress ?? '';
    return trust === false || own === '' ? own : (proxyAddr(req, trusted) ?? own);
  };
}

/** The client's address behind any trusted proxy: `req.ip`, for code that has no Fastify request. */
export const clientAddress = addressReader(config.trustProxy);

/** An IPv6 address's eight groups as numbers. */
function groups(address: string): number[] {
  // The URL parser writes every spelling one way (an IPv4 tail as hex, zeros as one "::").
  const plain = new URL(`http://[${address.split('%')[0]}]`).hostname.slice(1, -1);
  const [head, tail] = plain.split('::') as [string, string | undefined];
  const parse = (s: string) => (s ? s.split(':').map((g) => parseInt(g, 16)) : []);
  const left = parse(head);
  const right = tail === undefined ? [] : parse(tail);
  return [...left, ...new Array<number>(8 - left.length - right.length).fill(0), ...right];
}

/**
 * The network an address stands for, for limits and bans: an IPv4 address itself, or an IPv6
 * address's first 64 bits, because one home usually has that whole range and can use a new address
 * for every request. IPv4 written as IPv6 (`::ffff:1.2.3.4`, what a dual-stack socket reports) is
 * the IPv4 address, or everyone on IPv4 would share one key.
 */
export function networkOf(address: string): string {
  if (isIPv4(address)) return address;
  if (!isIPv6(address)) return address;
  const g = groups(address);
  if (g.slice(0, 5).every((n) => n === 0) && g[5] === 0xffff)
    return [g[6]! >> 8, g[6]! & 255, g[7]! >> 8, g[7]! & 255].join('.');
  return `${g
    .slice(0, 4)
    .map((n) => n.toString(16))
    .join(':')}::/64`;
}
