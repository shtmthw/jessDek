// @vitest-environment node
import { bytesToHex } from '@noble/hashes/utils.js';
import { fileHash, legacyFileHash, type DigestAlgorithm } from '@/lib/digest';
import { fetchOver, getSink, resetSink, TransferError } from './fetch';
import { HIGH_WATER } from './limits';
import { authorize, authorized, serve } from './serve';
import { secureChannel } from './secure';
import { handshakeAuths, pair } from './testChannels';

// A tiny in-memory holder store: digest → { blob, conversations }.
const held = new Map<string, { blob: Blob; conversations: string[] }>();
vi.mock('./store', () => ({
  hasAsync: async (digest: string, conversationId?: string) => {
    const h = held.get(digest);
    return Boolean(h) && (!conversationId || h!.conversations.includes(conversationId));
  },
  get: async (digest: string) => held.get(digest)?.blob,
}));

const REQUESTER = 'requester-peer';
const CONV = 'conv-1';

/** New files are hashed with SHA-384; `'SHA-256'` makes one sent before that change. */
function file(
  size: number,
  header: number[] = [0x89, 0x50, 0x4e, 0x47],
  algorithm: DigestAlgorithm = 'SHA-384',
) {
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i++) bytes[i] = (i * 31 + 7) & 0xff;
  bytes.set(header);
  const hash = algorithm === 'SHA-384' ? fileHash : legacyFileHash;
  return {
    bytes,
    blob: new Blob([bytes], { type: 'image/png' }),
    digest: bytesToHex(hash(bytes)),
  };
}

function setup(
  f: ReturnType<typeof file>,
  { requestId = 'req-1', conversations = [CONV], authConv = CONV } = {},
) {
  held.set(f.digest, { blob: f.blob, conversations });
  authorize(requestId, {
    digest: f.digest,
    conversationId: authConv,
    requesterPeerId: REQUESTER,
    requesterUserId: 'bob',
    requesterDeviceId: 'bob-device',
  });
  return { requestId, expected: { digest: f.digest, size: f.bytes.length, mime: 'image/png' } };
}

const bytesOf = async (b: Blob) => new Uint8Array(await b.arrayBuffer());
const codeOf = (p: Promise<unknown>) =>
  p.then(
    () => 'resolved',
    (e: unknown) => (e instanceof TransferError ? e.code : String(e)),
  );

beforeEach(() => {
  held.clear();
  authorized.clear();
});

describe('transfer protocol', () => {
  it('moves a whole file and verifies it', async () => {
    const f = file(300 * 1024 + 123);
    const { requestId, expected } = setup(f);
    const { holder, requester } = pair();
    const served = serve(holder, REQUESTER, requestId);
    const progress: number[] = [];
    const blob = await fetchOver(requester, { requestId, expected }, getSink(f.digest), (n) =>
      progress.push(n),
    );
    expect(await bytesOf(blob)).toEqual(f.bytes);
    expect(blob.type).toBe('image/png');
    expect(progress.at(-1)).toBe(f.bytes.length);
    await served;
    expect(JSON.parse(requester.sent.at(-1) as string)).toEqual({ t: 'ok' });
  });

  it('resumes from where a dropped transfer stopped', async () => {
    const f = file(640 * 1024);
    const { requestId, expected } = setup(f);
    const target = getSink(f.digest);

    const first = pair({ dropAfter: Math.floor(f.bytes.length * 0.4) });
    void serve(first.holder, REQUESTER, requestId);
    expect(await codeOf(fetchOver(first.requester, { requestId, expected }, target))).toBe(
      'CLOSED',
    );
    const partial = target.received;
    expect(partial).toBeGreaterThan(0);
    expect(partial).toBeLessThan(f.bytes.length);

    const second = pair();
    void serve(second.holder, REQUESTER, requestId);
    const blob = await fetchOver(second.requester, { requestId, expected }, getSink(f.digest));
    expect(JSON.parse(second.requester.sent[0] as string)).toEqual({
      t: 'get',
      requestId,
      offset: partial,
    });
    expect(await bytesOf(blob)).toEqual(f.bytes);
  });

  it('rejects bytes whose hash doesn’t match', async () => {
    const f = file(100 * 1024);
    const { requestId, expected } = setup(f);
    const { holder, requester } = pair();
    void serve(holder, REQUESTER, requestId);
    const bad = { ...expected, digest: '0'.repeat(96) };
    expect(
      await codeOf(fetchOver(requester, { requestId, expected: bad }, getSink('bad-hash'))),
    ).toBe('HASH');
  });

  describe('file hashes', () => {
    const lengths = { 'SHA-384': 96, 'SHA-256': 64 } as const;

    it.each(['SHA-384', 'SHA-256'] as const)(
      'verifies a file hashed with %s',
      async (algorithm) => {
        const f = file(200 * 1024 + 5, undefined, algorithm);
        expect(f.digest).toHaveLength(lengths[algorithm]);
        const { requestId, expected } = setup(f);
        const { holder, requester } = pair();
        const served = serve(holder, REQUESTER, requestId);
        const blob = await fetchOver(requester, { requestId, expected }, getSink(f.digest));
        expect(await bytesOf(blob)).toEqual(f.bytes);
        await served;
      },
    );

    it.each(['SHA-384', 'SHA-256'] as const)('fails a %s mismatch as HASH', async (algorithm) => {
      const f = file(100 * 1024, undefined, algorithm);
      const { requestId, expected } = setup(f);
      const { holder, requester } = pair();
      void serve(holder, REQUESTER, requestId);
      // Right length for the algorithm, wrong value.
      const bad = { ...expected, digest: '0'.repeat(lengths[algorithm]) };
      expect(
        await codeOf(
          fetchOver(requester, { requestId, expected: bad }, getSink(`bad-${algorithm}`)),
        ),
      ).toBe('HASH');
    });

    it('checks each file with the algorithm its digest belongs to, not the other one', async () => {
      // The same bytes, but the digest names SHA-384 while it really is a SHA-256 value padded out.
      const f = file(50 * 1024, undefined, 'SHA-256');
      const { requestId, expected } = setup(f);
      const { holder, requester } = pair();
      void serve(holder, REQUESTER, requestId);
      const padded = { ...expected, digest: f.digest + '0'.repeat(32) };
      expect(
        await codeOf(fetchOver(requester, { requestId, expected: padded }, getSink('padded'))),
      ).toBe('HASH');
    });

    it('fails a digest of an unknown length as HASH, before asking for anything', async () => {
      const f = file(10 * 1024);
      const { requestId, expected } = setup(f);
      const { requester } = pair();
      const odd = { ...expected, digest: f.digest.slice(0, 63) };
      expect(await codeOf(fetchOver(requester, { requestId, expected: odd }, getSink('odd')))).toBe(
        'HASH',
      );
      expect(requester.sent).toEqual([]);
    });
  });

  it('rejects a size that doesn’t match the metadata', async () => {
    const f = file(100 * 1024);
    const { requestId, expected } = setup(f);
    const { holder, requester } = pair();
    void serve(holder, REQUESTER, requestId);
    const bad = { ...expected, size: expected.size + 1 };
    expect(
      await codeOf(fetchOver(requester, { requestId, expected: bad }, getSink('bad-size'))),
    ).toBe('SIZE');
  });

  it('rejects a file whose bytes aren’t the declared type', async () => {
    const f = file(10 * 1024, [0x3c, 0x68, 0x74, 0x6d]); // "<htm"
    const { requestId, expected } = setup(f);
    const { holder, requester } = pair();
    void serve(holder, REQUESTER, requestId);
    expect(await codeOf(fetchOver(requester, { requestId, expected }, getSink(f.digest)))).toBe(
      'TYPE',
    );
    resetSink(f.digest);
  });

  it('serves only the requester the server named', async () => {
    const f = file(10 * 1024);
    const { requestId, expected } = setup(f);
    const { holder, requester } = pair();
    void serve(holder, 'someone-else', requestId);
    expect(await codeOf(fetchOver(requester, { requestId, expected }, getSink('wrong-peer')))).toBe(
      'UNAUTHORIZED',
    );
    expect(holder.sent.some((d) => typeof d !== 'string')).toBe(false);
  });

  it('serves only the request its channel was opened (and signed) for', async () => {
    const f = file(10 * 1024);
    const { expected } = setup(f, { requestId: 'req-2' });
    setup(f, { requestId: 'req-1' });
    const { holder, requester } = pair();
    void serve(holder, REQUESTER, 'req-1');
    const other = fetchOver(requester, { requestId: 'req-2', expected }, getSink('other-req'));
    expect(await codeOf(other)).toBe('UNAUTHORIZED');
    expect(holder.sent.some((d) => typeof d !== 'string')).toBe(false);
  });

  it('never serves a file into a conversation it wasn’t received in (S6)', async () => {
    const f = file(10 * 1024);
    // The device holds the file for conv-1, but the request (a fake attachment) is in conv-2.
    const { requestId, expected } = setup(f, { conversations: [CONV], authConv: 'conv-2' });
    const { holder, requester } = pair();
    void serve(holder, REQUESTER, requestId);
    expect(await codeOf(fetchOver(requester, { requestId, expected }, getSink('other-conv')))).toBe(
      'NOT_FOUND',
    );
    expect(holder.sent.some((d) => typeof d !== 'string')).toBe(false);
  });

  it('never buffers past the high-water mark', async () => {
    const f = file(6 * 1024 * 1024 + 5);
    const { requestId, expected } = setup(f);
    const { holder, requester } = pair();
    void serve(holder, REQUESTER, requestId);
    const blob = await fetchOver(requester, { requestId, expected }, getSink(f.digest));
    expect(blob.size).toBe(f.bytes.length);
    expect(holder.maxBuffered).toBeGreaterThan(1024 * 1024);
    expect(holder.maxBuffered).toBeLessThanOrEqual(HIGH_WATER + holder.maxMessageSize);
  }, 30_000);
});

describe('transfer protocol over the post-quantum layer', () => {
  async function sealedPair(opts?: { dropAfter?: number }) {
    const raw = pair(opts);
    const auths = handshakeAuths({ requestId: 'req-1' });
    const [holder, requester] = await Promise.all([
      secureChannel(raw.holder, 'holder', auths.holder),
      secureChannel(raw.requester, 'requester', auths.requester),
    ]);
    return { raw, holder, requester };
  }

  it('moves and verifies a whole file, and the pipe never sees its bytes', async () => {
    const f = file(300 * 1024 + 123);
    const { requestId, expected } = setup(f);
    const { raw, holder, requester } = await sealedPair();
    const served = serve(holder, REQUESTER, requestId);
    const blob = await fetchOver(requester, { requestId, expected }, getSink(f.digest));
    expect(await bytesOf(blob)).toEqual(f.bytes);
    await served;
    const sample = Buffer.from(f.bytes.subarray(1000, 1032));
    for (const frame of [...raw.holder.sent, ...raw.requester.sent]) {
      expect(typeof frame).not.toBe('string');
      expect(Buffer.from(frame as ArrayBuffer).includes(sample)).toBe(false);
    }
  });

  it('resumes a dropped transfer over a fresh handshake', async () => {
    const f = file(640 * 1024);
    const { requestId, expected } = setup(f);
    const target = getSink(f.digest);
    const first = await sealedPair({ dropAfter: Math.floor(f.bytes.length * 0.4) });
    void serve(first.holder, REQUESTER, requestId);
    expect(await codeOf(fetchOver(first.requester, { requestId, expected }, target))).toBe(
      'CLOSED',
    );
    expect(target.received).toBeGreaterThan(0);
    expect(target.received).toBeLessThan(f.bytes.length);

    const second = await sealedPair();
    void serve(second.holder, REQUESTER, requestId);
    const blob = await fetchOver(second.requester, { requestId, expected }, getSink(f.digest));
    expect(await bytesOf(blob)).toEqual(f.bytes);
  });

  it('still never buffers past the high-water mark', async () => {
    const f = file(6 * 1024 * 1024 + 5);
    const { requestId, expected } = setup(f);
    // A metered pipe: the holder gets 64 KiB every 10 ms, so it must stop at the high-water
    // mark and wait. Without this, a fast CI event loop could drain the raw pipe quickly enough
    // that it never built up, though the sealed channel was at the mark (a flaky lower bound).
    const raw = pair({ metered: true });
    const stop = setInterval(() => raw.take(64 * 1024), 10);
    try {
      const auths = handshakeAuths({ requestId: 'req-1' });
      const [holder, requester] = await Promise.all([
        secureChannel(raw.holder, 'holder', auths.holder),
        secureChannel(raw.requester, 'requester', auths.requester),
      ]);
      void serve(holder, REQUESTER, requestId);
      const blob = await fetchOver(requester, { requestId, expected }, getSink(f.digest));
      expect(blob.size).toBe(f.bytes.length);
      expect(raw.holder.maxBuffered).toBeGreaterThan(1024 * 1024);
      expect(raw.holder.maxBuffered).toBeLessThanOrEqual(HIGH_WATER + raw.holder.maxMessageSize);
    } finally {
      clearInterval(stop);
    }
  }, 30_000);
});
