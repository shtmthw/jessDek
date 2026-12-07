// @vitest-environment node
import 'fake-indexeddb/auto';
import { checkKemKey, kem, sign } from '@/lib/pqc';
import { readIdentity, resetDeviceDb, writeIdentity } from './db';
import {
  deviceIdForConnection,
  forgetDevice,
  getDevice,
  onConnectionAck,
  retireDevice,
  signMedia,
  startDevice,
} from './identity';

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');

/** A fake /graphql that registers and removes devices, and takes KEM keys published later. */
function fakeServer({ publishFails = false } = {}) {
  const registered: {
    id: string;
    publicKey: string;
    kemPublicKey?: string;
    kemSignature?: string;
  }[] = [];
  const removed: string[] = [];
  const published: { id: string; kemPublicKey: string; kemSignature: string }[] = [];
  const fetch = vi.fn(async (_url: string, init: { body: string }) => {
    const { query, variables } = JSON.parse(init.body) as {
      query: string;
      variables: Record<string, string>;
    };
    if (query.includes('publishKemKey')) {
      if (publishFails) return new Response(JSON.stringify({ errors: [{ message: 'offline' }] }));
      published.push({
        id: variables.id!,
        kemPublicKey: variables.kemPublicKey!,
        kemSignature: variables.kemSignature!,
      });
      const data = { publishKemKey: { id: variables.id, userId: 'alice' } };
      return new Response(JSON.stringify({ data }));
    }
    if (query.includes('registerDevice')) {
      const device = {
        id: `dev-${registered.length + 1}`,
        publicKey: variables.publicKey!,
        kemPublicKey: variables.kemPublicKey,
        kemSignature: variables.kemSignature,
      };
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
  return { registered, removed, published, fetch };
}

/** A device stored before KEM keys: its signing key only, registered as dev-1. */
async function storeOldDevice() {
  const seed = new Uint8Array(32).fill(5);
  const old = { userId: 'alice', deviceId: 'dev-1', seed, publicKey: sign.keygen(seed).publicKey };
  await writeIdentity(old);
  return old;
}

beforeEach(async () => {
  await forgetDevice();
  await resetDeviceDb();
});
afterEach(() => vi.unstubAllGlobals());

describe('this browser’s device key', () => {
  it('is made once, registered, and only its seeds, public keys and signature are stored', async () => {
    const server = fakeServer();
    const identity = (await startDevice('alice'))!;
    expect(identity.deviceId).toBe('dev-1');
    expect(identity.publicKey).toHaveLength(2592);
    expect(b64(identity.publicKey)).toBe(server.registered[0]!.publicKey);
    const stored = (await readIdentity('alice'))!;
    expect(Object.keys(stored).sort()).toEqual([
      'deviceId',
      'kemPublicKey',
      'kemPublished',
      'kemSeed',
      'kemSignature',
      'publicKey',
      'seed',
      'userId',
    ]);
    expect(stored.seed).toHaveLength(32);
    expect(sign.keygen(stored.seed).publicKey).toEqual(identity.publicKey);
    expect(server.published).toEqual([]); // registered together, nothing to publish after

    // A new page load reuses it.
    await forgetDevice().then(() => undefined);
    await import('./db').then((db) => db.writeIdentity(stored));
    expect((await startDevice('alice'))!.deviceId).toBe('dev-1');
    expect(server.registered).toHaveLength(1);
    expect(await deviceIdForConnection()).toBe('dev-1');
  });

  it('has its own KEM key, signed by its signing key, registered with it', async () => {
    const server = fakeServer();
    const identity = (await startDevice('alice'))!;
    const stored = (await readIdentity('alice'))!;
    expect(stored.kemSeed).toHaveLength(32);
    expect(stored.kemSeed).not.toEqual(stored.seed); // its own seed, not the signing key's
    expect(kem.keygen(stored.kemSeed!).publicKey).toEqual(stored.kemPublicKey);
    expect(stored.kemPublicKey).toHaveLength(1665);
    expect(stored.kemPublished).toBe(true);
    expect(
      checkKemKey('alice', identity.publicKey, stored.kemPublicKey!, stored.kemSignature!),
    ).toBe(true);
    // Signed for this user: under anyone else's name it doesn't check out.
    expect(checkKemKey('bob', identity.publicKey, stored.kemPublicKey!, stored.kemSignature!)).toBe(
      false,
    );
    expect(server.registered[0]).toMatchObject({
      kemPublicKey: b64(stored.kemPublicKey!),
      kemSignature: b64(stored.kemSignature!),
    });
    // A message encrypted to the published key opens with the stored seed.
    const { cipherText, sharedSecret } = kem.encapsulate(stored.kemPublicKey!);
    expect(kem.decapsulate(cipherText, stored.kemSeed!)).toEqual(sharedSecret);
  });

  it('a device from before KEM keys makes one on its next load, publishes it, and keeps it', async () => {
    const server = fakeServer();
    const old = await storeOldDevice();
    const identity = (await startDevice('alice'))!;
    expect(identity.deviceId).toBe('dev-1');
    expect(server.registered).toEqual([]); // same device, same signing key
    const stored = (await readIdentity('alice'))!;
    expect(stored.seed).toEqual(old.seed);
    expect(stored.kemPublished).toBe(true);
    expect(checkKemKey('alice', old.publicKey, stored.kemPublicKey!, stored.kemSignature!)).toBe(
      true,
    );
    expect(server.published).toEqual([
      {
        id: 'dev-1',
        kemPublicKey: b64(stored.kemPublicKey!),
        kemSignature: b64(stored.kemSignature!),
      },
    ]);
    expect(getDevice()!.kemPublicKey).toEqual(stored.kemPublicKey);
    // The next load has nothing to do.
    await forgetDevice();
    await writeIdentity(stored);
    await startDevice('alice');
    expect(server.published).toHaveLength(1);
    expect((await readIdentity('alice'))!.kemPublicKey).toEqual(stored.kemPublicKey);
  });

  it('a publish that fails keeps the KEM key and tries the same one again next load', async () => {
    fakeServer({ publishFails: true });
    await storeOldDevice();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const identity = (await startDevice('alice'))!;
    warn.mockRestore();
    expect(identity.deviceId).toBe('dev-1'); // the device still works for photos and videos
    const unpublished = (await readIdentity('alice'))!;
    expect(unpublished.kemPublished).toBe(false);
    expect(unpublished.kemPublicKey).toHaveLength(1665);

    const server = fakeServer();
    await forgetDevice();
    await writeIdentity(unpublished);
    await startDevice('alice');
    expect(server.published.map((p) => p.kemPublicKey)).toEqual([b64(unpublished.kemPublicKey!)]);
    const stored = (await readIdentity('alice'))!;
    expect(stored.kemPublished).toBe(true);
    expect(stored.kemSeed).toEqual(unpublished.kemSeed);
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
