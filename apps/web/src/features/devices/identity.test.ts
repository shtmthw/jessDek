// @vitest-environment node
import 'fake-indexeddb/auto';
import { sign } from '@/lib/pqc';
import { readIdentity, resetDeviceDb } from './db';
import {
  deviceIdForConnection,
  forgetDevice,
  getDevice,
  onConnectionAck,
  retireDevice,
  signMedia,
  startDevice,
} from './identity';

/** A fake /graphql that registers and removes devices. */
function fakeServer() {
  const registered: { id: string; publicKey: string }[] = [];
  const removed: string[] = [];
  const fetch = vi.fn(async (_url: string, init: { body: string }) => {
    const { query, variables } = JSON.parse(init.body) as {
      query: string;
      variables: Record<string, string>;
    };
    if (query.includes('registerDevice')) {
      const device = { id: `dev-${registered.length + 1}`, publicKey: variables.publicKey! };
      registered.push(device);
      const data = {
        registerDevice: { ...device, userId: 'alice', createdAt: '', lastSeenAt: '' },
      };
      return new Response(JSON.stringify({ data }));
    }
    if (query.includes('removeDevice')) {
      removed.push(variables.id!);
      return new Response(JSON.stringify({ data: { removeDevice: true } }));
    }
    return new Response(JSON.stringify({ errors: [{ message: 'unexpected' }] }));
  });
  vi.stubGlobal('fetch', fetch);
  return { registered, removed, fetch };
}

beforeEach(async () => {
  await forgetDevice();
  await resetDeviceDb();
});
afterEach(() => vi.unstubAllGlobals());

describe('this browser’s device key', () => {
  it('is made once, registered, and only its seed and public key are stored', async () => {
    const server = fakeServer();
    const identity = (await startDevice('alice'))!;
    expect(identity.deviceId).toBe('dev-1');
    expect(identity.publicKey).toHaveLength(2592);
    expect(Buffer.from(identity.publicKey).toString('base64')).toBe(
      server.registered[0]!.publicKey,
    );
    const stored = (await readIdentity('alice'))!;
    expect(Object.keys(stored).sort()).toEqual(['deviceId', 'publicKey', 'seed', 'userId']);
    expect(stored.seed).toHaveLength(32);
    expect(sign.keygen(stored.seed).publicKey).toEqual(identity.publicKey);

    // A new page load reuses it.
    await forgetDevice().then(() => undefined);
    await import('./db').then((db) => db.writeIdentity(stored));
    expect((await startDevice('alice'))!.deviceId).toBe('dev-1');
    expect(server.registered).toHaveLength(1);
    expect(await deviceIdForConnection()).toBe('dev-1');
  });

  it('signs handshakes that its public key verifies, in the media context only', async () => {
    fakeServer();
    const identity = (await startDevice('alice'))!;
    const message = new TextEncoder().encode('a handshake');
    const signature = await signMedia(message);
    expect(sign.verify('media', signature, message, identity.publicKey)).toBe(true);
    expect(sign.verify('message', signature, message, identity.publicKey)).toBe(false);
  });

  it('sign-out removes it on the server, then here', async () => {
    const server = fakeServer();
    await startDevice('alice');
    await retireDevice();
    expect(server.removed).toEqual(['dev-1']);
    expect(getDevice()).toBeNull();
    expect(await readIdentity('alice')).toBeUndefined();
    expect(await deviceIdForConnection()).toBeUndefined();
  });

  it('makes a new key when the server says this one is unknown (removed elsewhere)', async () => {
    const server = fakeServer();
    await startDevice('alice');
    expect(await onConnectionAck({ device: 'ok' })).toBe(false);
    expect(await onConnectionAck({ device: 'unknown' })).toBe(true);
    expect(getDevice()!.deviceId).toBe('dev-2');
    expect((await readIdentity('alice'))!.deviceId).toBe('dev-2');
    expect(server.registered[0]!.publicKey).not.toBe(server.registered[1]!.publicKey);
    // A server that keeps refusing can't make the socket reconnect in a loop.
    expect(await onConnectionAck({ device: 'none' })).toBe(false);
  });

  it('without a working server, there is no device (and no crash)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ errors: [{ message: 'nope' }] }))),
    );
    expect(await startDevice('alice')).toBeNull();
    expect(await deviceIdForConnection()).toBeUndefined();
    await expect(signMedia(new Uint8Array(1))).rejects.toThrow();
  });
});
