import type { IncomingMessage } from 'node:http';
import { describe, expect, it } from 'vitest';
import { addressReader, networkOf } from '../src/address.js';

const request = (socketAddress: string, forwardedFor?: string) =>
  ({
    socket: { remoteAddress: socketAddress },
    headers: forwardedFor ? { 'x-forwarded-for': forwardedFor } : {},
  }) as unknown as IncomingMessage;

describe('the client’s address behind a proxy', () => {
  const read = addressReader(['loopback', 'linklocal', 'uniquelocal']); // the default TRUST_PROXY

  it('is what the trusted proxy saw, not the proxy', () => {
    expect(read(request('127.0.0.1', '203.0.113.9'))).toBe('203.0.113.9');
    expect(read(request('127.0.0.1', '203.0.113.9, 10.0.0.2'))).toBe('203.0.113.9');
    expect(read(request('127.0.0.1'))).toBe('127.0.0.1');
  });

  it('fails: picking an address by writing the header yourself', () => {
    // Through the proxy, which appends the address it saw: the client's own claim sits left of it.
    expect(read(request('127.0.0.1', '1.2.3.4, 203.0.113.9'))).toBe('203.0.113.9');
    expect(read(request('127.0.0.1', '127.0.0.1, 1.2.3.4, 203.0.113.9'))).toBe('203.0.113.9');
    // Straight to the server, from an address nobody trusts.
    expect(read(request('203.0.113.9', '1.2.3.4'))).toBe('203.0.113.9');
  });

  it('follows the other forms of TRUST_PROXY', () => {
    expect(addressReader(false)(request('127.0.0.1', '1.2.3.4'))).toBe('127.0.0.1');
    expect(addressReader(true)(request('127.0.0.1', '1.2.3.4, 5.6.7.8'))).toBe('1.2.3.4');
    const oneHop = addressReader((_address, hop) => hop < 1);
    expect(oneHop(request('127.0.0.1', '1.2.3.4, 5.6.7.8'))).toBe('5.6.7.8');
  });
});

describe('the network an address stands for', () => {
  it('is an IPv4 address itself, however it is written', () => {
    expect(networkOf('203.0.113.9')).toBe('203.0.113.9');
    expect(networkOf('::ffff:203.0.113.9')).toBe('203.0.113.9');
    expect(networkOf('::ffff:cb00:7109')).toBe('203.0.113.9');
    expect(networkOf('::ffff:203.0.113.10')).not.toBe(networkOf('::ffff:203.0.113.9'));
  });

  it('is the first 64 bits of an IPv6 address', () => {
    expect(networkOf('2001:db8:1:2:3:4:5:6')).toBe('2001:db8:1:2::/64');
    expect(networkOf('2001:db8:1:2::1')).toBe('2001:db8:1:2::/64');
    expect(networkOf('2001:DB8:1:2:ffff::')).toBe('2001:db8:1:2::/64');
    expect(networkOf('2001:db8:1:3::1')).toBe('2001:db8:1:3::/64');
    expect(networkOf('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(networkOf('::1')).toBe('0:0:0:0::/64');
    expect(networkOf('fe80::1%eth0')).toBe('fe80:0:0:0::/64');
  });

  it('is kept as it is when it isn’t an address', () => {
    expect(networkOf('')).toBe('');
    expect(networkOf('unknown')).toBe('unknown');
  });
});
