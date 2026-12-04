import { aes256gcm, kdf, kem, transcriptHash, type Aead } from '@/lib/pqc';
import type { Channel } from './channel';
import { HANDSHAKE_TIMEOUT_MS } from './limits';

/**
 * Post-quantum encryption between the two browsers for every photo and video transfer, layered over
 * whichever pipe carries it. A WebRTC data channel is already encrypted by DTLS, but DTLS agrees its keys
 * with elliptic-curve Diffie-Hellman, which a quantum computer could undo later from a recording
 * of the traffic. The relay is a server that shouldn't see the bytes at all.
 *
 * The algorithms come from jessDek's shared CNSA 1.0 + 2.0 hybrid suite (@/lib/pqc, CRYPTO.md).
 *
 * Handshake, the first frame each way:
 *   requester → holder   HELLO   0x01 ‖ version ‖ KEM public key (1665 bytes), from a fresh key pair
 *   holder → requester   ACCEPT  0x02 ‖ version ‖ KEM ciphertext (1665 bytes)
 * The KEM is ML-KEM-1024 + P-384: an attacker has to break both. Both ends turn the shared secret
 * into one AES-256-GCM key with HKDF-SHA-384, and the key also depends on the whole handshake: its
 * HKDF info is `jessdek/v1/media` ‖ 0x00 ‖ SHA-384(HELLO frame ‖ ACCEPT frame), the frames in
 * full, tag and version included. A key only works for the exact exchange that produced it, so a
 * handshake altered in transit (or one whose version or tag was rewritten) ends in two different
 * keys.
 *
 * After that every frame is AES-256-GCM(type(1) ‖ payload). Nonces are implicit: a direction byte,
 * three zero bytes, then a 64-bit frame counter. Both pipes are ordered and reliable, so a dropped,
 * replayed, reordered or reflected frame fails to decrypt and the channel closes.
 *
 * Key pairs are made per channel and never stored. The handshake isn't authenticated yet (that
 * needs the device keys of CNSA_PLAN.md phase C1), so a server that actively rewrote it could sit in
 * the middle and read the transfer; anything that only watches or records (the relay, the network,
 * a future quantum computer) sees nothing but ciphertext.
 */
const HELLO = 0x01;
const ACCEPT = 0x02;
/**
 * Bumped whenever the handshake or the suite changes; a mismatch fails the handshake.
 * 1: the key came from the shared secret alone. 2: it also depends on the whole handshake.
 * 3: a zero byte ends the key-derivation label (`kdf` in @/lib/pqc).
 */
export const HANDSHAKE_VERSION = 3;
const TEXT = 0;
const BINARY = 1;
const FROM_REQUESTER = 0x01;
const FROM_HOLDER = 0x02;
/** What sealing adds to a frame: the type byte and the 16-byte GCM tag. */
export const SEAL_OVERHEAD = 1 + 16;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export type Role = 'requester' | 'holder';
type Frame = string | ArrayBuffer;

export class HandshakeError extends Error {
  constructor(readonly code: 'TIMEOUT' | 'CLOSED' | 'PROTOCOL') {
    super(code);
    this.name = 'HandshakeError';
  }
}

/**
 * The transfer's AES-256-GCM key: the KEM's shared secret, bound to the exact HELLO and ACCEPT
 * frames that were exchanged (whole, including tag and version). Anything different in either
 * frame gives a different key.
 */
export function sessionKey(shared: Uint8Array, hello: Uint8Array, accept: Uint8Array): Uint8Array {
  return kdf('media', shared, transcriptHash(hello, accept));
}

function nonce(direction: number, counter: bigint): Uint8Array {
  const iv = new Uint8Array(12);
  iv[0] = direction;
  new DataView(iv.buffer).setBigUint64(4, counter);
  return iv;
}

/** The bytes as an ArrayBuffer of their own (receivers may transfer it to a worker). */
const ownBuffer = (bytes: Uint8Array): ArrayBuffer =>
  bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
    ? (bytes.buffer as ArrayBuffer)
    : (bytes.slice().buffer as ArrayBuffer);

function tagged(tag: number, body: Uint8Array): Uint8Array {
  const frame = new Uint8Array(2 + body.length);
  frame[0] = tag;
  frame[1] = HANDSHAKE_VERSION;
  frame.set(body, 2);
  return frame;
}

function untag(frame: Frame, tag: number, length: number): Uint8Array {
  if (typeof frame === 'string' || frame.byteLength !== 2 + length)
    throw new HandshakeError('PROTOCOL');
  const bytes = new Uint8Array(frame);
  if (bytes[0] !== tag || bytes[1] !== HANDSHAKE_VERSION) throw new HandshakeError('PROTOCOL');
  return bytes.subarray(2);
}

/**
 * Takes over the raw channel's events straight away, so no frame slips past while the handshake
 * runs: frames wait in a queue until the handshake or the sealed channel reads them.
 */
function takeOver(raw: Channel) {
  const queue: Frame[] = [];
  let waiter: ((frame: Frame | null) => void) | null = null;
  let consumer: ((frame: Frame) => void) | null = null;
  let onClose: (() => void) | null = null;
  let closed = false;
  raw.onmessage = (frame) => {
    if (consumer) return consumer(frame);
    const w = waiter;
    waiter = null;
    if (w) w(frame);
    else queue.push(frame);
  };
  raw.onclose = () => {
    if (closed) return;
    closed = true;
    const w = waiter;
    waiter = null;
    w?.(null);
    onClose?.();
  };
  return {
    /** The next frame, during the handshake. */
    next(ms: number): Promise<Frame> {
      const queued = queue.shift();
      if (queued !== undefined) return Promise.resolve(queued);
      if (closed) return Promise.reject(new HandshakeError('CLOSED'));
      return new Promise<Frame>((resolve, reject) => {
        const timer = setTimeout(() => {
          waiter = null;
          reject(new HandshakeError('TIMEOUT'));
        }, ms);
        waiter = (frame) => {
          clearTimeout(timer);
          if (frame === null) reject(new HandshakeError('CLOSED'));
          else resolve(frame);
        };
      });
    },
    /** After the handshake: every later frame, queued ones first, goes to `fn`. */
    forward(fn: (frame: Frame) => void, closeFn: () => void) {
      consumer = fn;
      onClose = closeFn;
      for (let f = queue.shift(); f !== undefined; f = queue.shift()) fn(f);
      if (closed) closeFn();
    },
  };
}
type Inbox = ReturnType<typeof takeOver>;

/**
 * Runs the handshake over `raw` and returns a channel that seals everything sent through it. On
 * any failure it closes `raw` and rejects with a HandshakeError.
 */
export async function secureChannel(raw: Channel, role: Role): Promise<Channel> {
  const inbox = takeOver(raw);
  try {
    let shared: Uint8Array;
    // Both ends hold the same two frames, whole, once the handshake is over.
    let hello: Uint8Array;
    let accept: Uint8Array;
    if (role === 'requester') {
      const { publicKey, secretKey } = kem.keygen();
      hello = tagged(HELLO, publicKey);
      raw.send(hello.buffer as ArrayBuffer);
      const reply = await inbox.next(HANDSHAKE_TIMEOUT_MS);
      shared = kem.decapsulate(untag(reply, ACCEPT, kem.lengths.cipherText!), secretKey);
      accept = new Uint8Array(reply as ArrayBuffer);
      secretKey.fill(0);
    } else {
      const received = await inbox.next(HANDSHAKE_TIMEOUT_MS);
      const { cipherText, sharedSecret } = kem.encapsulate(
        untag(received, HELLO, kem.lengths.publicKey!),
      );
      shared = sharedSecret;
      hello = new Uint8Array(received as ArrayBuffer);
      accept = tagged(ACCEPT, cipherText);
      raw.send(accept.buffer as ArrayBuffer);
    }
    const key = sessionKey(shared, hello, accept);
    shared.fill(0);
    const aead = await aes256gcm(key);
    key.fill(0);
    return sealed(raw, inbox, aead, role);
  } catch (err) {
    inbox.forward(
      () => undefined,
      () => undefined,
    );
    try {
      raw.close();
    } catch {
      /* already closed */
    }
    throw err instanceof HandshakeError ? err : new HandshakeError('PROTOCOL');
  }
}

/** The channel after the handshake: seals and opens frames in order, one key for both ways. */
function sealed(raw: Channel, inbox: Inbox, aead: Aead, role: Role): Channel {
  const out = role === 'requester' ? FROM_REQUESTER : FROM_HOLDER;
  const into = role === 'requester' ? FROM_HOLDER : FROM_REQUESTER;
  let sentFrames = 0n;
  let receivedFrames = 0n;
  /** Bytes handed to send() that are still being encrypted. */
  let pendingBytes = 0;
  // Both chains always resolve: a failure closes the channel instead.
  let sending: Promise<void> = Promise.resolve();
  let receiving: Promise<void> = Promise.resolve();
  let closing = false;
  let closed = false;
  const early: Frame[] = [];
  let handler: Channel['onmessage'] = null;

  const channel: Channel = {
    send(data) {
      if (closing || closed) throw new Error('closed');
      const body = typeof data === 'string' ? encoder.encode(data) : new Uint8Array(data);
      const plain = new Uint8Array(1 + body.length);
      plain[0] = typeof data === 'string' ? TEXT : BINARY;
      plain.set(body, 1);
      const iv = nonce(out, sentFrames++);
      pendingBytes += plain.length;
      sending = sending.then(async () => {
        if (closed) return;
        try {
          const frame = await aead.seal(iv, plain);
          pendingBytes -= plain.length;
          if (closed) return;
          raw.send(ownBuffer(frame));
        } catch {
          return fail();
        }
        lowWater();
      });
    },
    get bufferedAmount() {
      return raw.bufferedAmount + pendingBytes;
    },
    get bufferedAmountLowThreshold() {
      return raw.bufferedAmountLowThreshold;
    },
    set bufferedAmountLowThreshold(v: number) {
      raw.bufferedAmountLowThreshold = v;
    },
    onbufferedamountlow: null,
    onmessage: null,
    onclose: null,
    maxMessageSize: raw.maxMessageSize - SEAL_OVERHEAD,
    close() {
      if (closing || closed) return;
      closing = true;
      // Let queued frames go out first, like a data channel does.
      void sending.then(() => {
        try {
          raw.close();
        } catch {
          fail();
        }
      });
    },
  };
  Object.defineProperty(channel, 'onmessage', {
    get: () => handler,
    set: (fn: Channel['onmessage']) => {
      handler = fn;
      while (fn && handler === fn && early.length) fn(early.shift()!);
    },
  });

  const deliver = (frame: Frame) => {
    if (handler) handler(frame);
    else early.push(frame);
  };

  /** Wakes a waiting sender once the raw pipe and the encryption queue are both low. */
  function lowWater() {
    if (channel.bufferedAmount <= channel.bufferedAmountLowThreshold)
      channel.onbufferedamountlow?.();
  }
  raw.onbufferedamountlow = lowWater;

  function fail() {
    if (closed) return;
    closed = true;
    try {
      raw.close();
    } catch {
      /* already closed */
    }
    channel.onclose?.();
  }

  inbox.forward(
    (frame) => {
      if (closed) return;
      if (typeof frame === 'string') return fail(); // sealed frames are always binary
      const iv = nonce(into, receivedFrames++);
      const bytes = new Uint8Array(frame);
      receiving = receiving.then(async () => {
        if (closed) return;
        let plain: Uint8Array;
        try {
          plain = await aead.open(iv, bytes);
        } catch {
          return fail(); // altered, replayed, reordered, reflected or dropped
        }
        if (closed) return;
        const body = plain.subarray(1);
        if (plain[0] === TEXT) deliver(decoder.decode(body));
        else if (plain[0] === BINARY) deliver(ownBuffer(body));
        else fail();
      });
    },
    // Deliver what was already decrypted before reporting the close.
    () => void receiving.then(fail),
  );
  return channel;
}
