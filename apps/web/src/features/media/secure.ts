import { markOutdated } from '@/lib/outdated';
import { aes256gcm, encodeFields, kdf, kem, sign, transcriptHash, type Aead } from '@/lib/pqc';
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
 * Handshake, the first frame each way (version 4):
 *   requester → holder   HELLO   0x01 ‖ version ‖ KEM public key (1665) ‖ signature (4627)
 *   holder → requester   ACCEPT  0x02 ‖ version ‖ KEM ciphertext (1665) ‖ signature (4627)
 * The KEM is ML-KEM-1024 + P-384, from a fresh key pair per channel: an attacker has to break both.
 * Each side signs with its device key (ML-DSA-87, CNSA_PLAN.md phase C1):
 *   binding = fields("jessdek media handshake v4", request id, requester user, requester device,
 *                    holder user, holder device)                      (`encodeFields`)
 *   HELLO signs   fields("hello", binding, tag ‖ version ‖ public key)
 *   ACCEPT signs  fields("accept", binding, the whole HELLO frame, tag ‖ version ‖ ciphertext)
 * and each checks the other's signature against the key it trusts for that device (the trust store
 * in features/devices). A device that isn't trusted there gets nothing: the holder refuses its HELLO
 * and the requester never sends one to it (UNTRUSTED_DEVICE). So a server that runs a handshake of
 * its own with each side can't sign either, and the man-in-the-middle fails (SIGNATURE).
 *
 * The first two bytes of a handshake frame, tag ‖ version, must keep this meaning in every future
 * version, whatever follows them: that is how two versions tell each other apart. A holder that
 * gets a HELLO from another version, from a device it trusts, answers with a version notice,
 * ACCEPT ‖ its version (2 bytes, nothing else), and both sides fail with VERSION. The side with
 * the lower version shows "Please reload" (@/lib/outdated). Nothing from another version is ever
 * accepted. The notice is unsigned, so a relay could forge one, but all it can do is ask for a
 * reload, and dropping frames would stop the transfer just the same.
 *
 * Both ends turn the shared secret into one AES-256-GCM key with HKDF-SHA-384, bound to everything
 * above: the info is `jessdek/v1/media` ‖ 0x00 ‖ SHA-384(binding ‖ HELLO ‖ ACCEPT), the frames in
 * full, signatures included. A key only works for the exact exchange that produced it.
 *
 * After that every frame is AES-256-GCM(type(1) ‖ payload). Nonces are implicit: a direction byte,
 * three zero bytes, then a 64-bit frame counter. Both pipes are ordered and reliable, so a dropped,
 * replayed, reordered or reflected frame fails to decrypt and the channel closes.
 *
 * KEM key pairs are made per channel and never stored.
 */
const HELLO = 0x01;
const ACCEPT = 0x02;
/**
 * Bumped whenever the handshake or the suite changes; a mismatch fails the handshake (VERSION,
 * after a version notice), and the side with the lower number is asked to reload.
 * 1: the key came from the shared secret alone. 2: it also depends on the whole handshake.
 * 3: a zero byte ends the key-derivation label (`kdf` in @/lib/pqc).
 * 4: both sides sign with their device keys, and the key also depends on who is talking.
 * Never reset or reuse a number: each one names one protocol forever (CNSA_PLAN.md §1).
 */
export const HANDSHAKE_VERSION = 4;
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

export type HandshakeErrorCode =
  | 'TIMEOUT'
  | 'CLOSED'
  | 'PROTOCOL'
  /** The other device speaks another handshake version (`peerVersion`): one tab is out of date. */
  | 'VERSION'
  /** The other device isn't trusted here (new and not approved, rejected, removed, or its key changed). */
  | 'UNTRUSTED_DEVICE'
  /** The other side's signature didn't check out against its device key. */
  | 'SIGNATURE';

export class HandshakeError extends Error {
  constructor(
    readonly code: HandshakeErrorCode,
    /** VERSION only: the handshake version the other side speaks. */
    readonly peerVersion?: number,
  ) {
    super(code);
    this.name = 'HandshakeError';
  }
}

/** One end of a transfer: whose device. */
export interface Party {
  userId: string;
  deviceId: string;
}

/** Who a handshake is between, and this device's part in proving it. */
export interface HandshakeAuth {
  requestId: string;
  requester: Party;
  holder: Party;
  /** Signs with this device's ML-DSA-87 key, in the 'media' context. */
  sign(message: Uint8Array): Uint8Array | Promise<Uint8Array>;
  /** The other device's public key if this device trusts it; null refuses the handshake. */
  peerKey(): Promise<Uint8Array | null>;
}

/** What both signatures and the key are bound to: the request and both devices. */
export const handshakeBinding = ({
  requestId,
  requester,
  holder,
}: Pick<HandshakeAuth, 'requestId' | 'requester' | 'holder'>): Uint8Array =>
  encodeFields(
    'jessdek media handshake v4',
    requestId,
    requester.userId,
    requester.deviceId,
    holder.userId,
    holder.deviceId,
  );

/** What the requester signs: the binding and its HELLO up to the signature. */
export const helloSigned = (binding: Uint8Array, helloUnsigned: Uint8Array) =>
  encodeFields('hello', binding, helloUnsigned);

/** What the holder signs: the binding, the whole HELLO, and its ACCEPT up to the signature. */
export const acceptSigned = (binding: Uint8Array, hello: Uint8Array, acceptUnsigned: Uint8Array) =>
  encodeFields('accept', binding, hello, acceptUnsigned);

/**
 * The transfer's AES-256-GCM key: the KEM's shared secret, bound to who is talking about which
 * request (`binding`) and to the exact HELLO and ACCEPT frames that were exchanged (whole,
 * signatures included). Anything different gives a different key.
 */
export function sessionKey(
  shared: Uint8Array,
  hello: Uint8Array,
  accept: Uint8Array,
  binding: Uint8Array,
): Uint8Array {
  return kdf('media', shared, transcriptHash(binding, hello, accept));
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

/** The KEM public key and ciphertext are the same length (1665 bytes) for MLKEM1024-P384. */
const KEM_BYTES = kem.lengths.publicKey!;
const SIGNATURE_BYTES = sign.lengths.signature;
/** Every handshake frame: tag, version, KEM value, signature. */
export const HANDSHAKE_FRAME_BYTES = 2 + KEM_BYTES + SIGNATURE_BYTES;

/**
 * A handshake frame, split: the part that was signed, the KEM value, and the signature. The tag and
 * version come first: another version's frame may be another length, and fails with VERSION.
 */
function untag(frame: Frame, tag: number) {
  if (typeof frame === 'string' || frame.byteLength < 2) throw new HandshakeError('PROTOCOL');
  const bytes = new Uint8Array(frame);
  if (bytes[0] !== tag) throw new HandshakeError('PROTOCOL');
  if (bytes[1] !== HANDSHAKE_VERSION) throw new HandshakeError('VERSION', bytes[1]);
  if (bytes.length !== HANDSHAKE_FRAME_BYTES) throw new HandshakeError('PROTOCOL');
  return {
    whole: bytes,
    unsigned: bytes.subarray(0, 2 + KEM_BYTES),
    value: bytes.subarray(2, 2 + KEM_BYTES),
    signature: bytes.subarray(2 + KEM_BYTES),
  };
}

const withSignature = (unsigned: Uint8Array, signature: Uint8Array) => {
  if (signature.length !== SIGNATURE_BYTES) throw new HandshakeError('SIGNATURE');
  const frame = new Uint8Array(unsigned.length + signature.length);
  frame.set(unsigned);
  frame.set(signature, unsigned.length);
  return frame;
};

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
export async function secureChannel(
  raw: Channel,
  role: Role,
  auth: HandshakeAuth,
): Promise<Channel> {
  const inbox = takeOver(raw);
  try {
    const binding = handshakeBinding(auth);
    let shared: Uint8Array;
    // Both ends hold the same two frames, whole, once the handshake is over.
    let hello: Uint8Array;
    let accept: Uint8Array;
    if (role === 'requester') {
      // Nothing goes to a device this one doesn't trust, not even a HELLO.
      const holderKey = await auth.peerKey();
      if (!holderKey) throw new HandshakeError('UNTRUSTED_DEVICE');
      const { publicKey, secretKey } = kem.keygen();
      const unsigned = tagged(HELLO, publicKey);
      hello = withSignature(unsigned, await auth.sign(helloSigned(binding, unsigned)));
      raw.send(hello.buffer as ArrayBuffer);
      const reply = untag(await inbox.next(HANDSHAKE_TIMEOUT_MS), ACCEPT);
      if (
        !sign.verify(
          'media',
          reply.signature,
          acceptSigned(binding, hello, reply.unsigned),
          holderKey,
        )
      )
        throw new HandshakeError('SIGNATURE');
      shared = kem.decapsulate(reply.value, secretKey);
      accept = reply.whole;
      secretKey.fill(0);
    } else {
      let received: ReturnType<typeof untag>;
      try {
        received = untag(await inbox.next(HANDSHAKE_TIMEOUT_MS), HELLO);
      } catch (err) {
        // A HELLO from another version. A device this one trusts is told which version this side
        // speaks, and nothing more: the version notice, ACCEPT ‖ version. Others get nothing.
        if (err instanceof HandshakeError && err.code === 'VERSION') {
          if (!(await auth.peerKey())) throw new HandshakeError('UNTRUSTED_DEVICE');
          try {
            raw.send(tagged(ACCEPT, new Uint8Array(0)).buffer as ArrayBuffer);
          } catch {
            /* already closed: it fails with VERSION all the same */
          }
        }
        throw err;
      }
      const requesterKey = await auth.peerKey();
      if (!requesterKey) throw new HandshakeError('UNTRUSTED_DEVICE');
      if (
        !sign.verify(
          'media',
          received.signature,
          helloSigned(binding, received.unsigned),
          requesterKey,
        )
      )
        throw new HandshakeError('SIGNATURE');
      const { cipherText, sharedSecret } = kem.encapsulate(received.value);
      shared = sharedSecret;
      hello = received.whole;
      const unsigned = tagged(ACCEPT, cipherText);
      accept = withSignature(unsigned, await auth.sign(acceptSigned(binding, hello, unsigned)));
      raw.send(accept.buffer as ArrayBuffer);
    }
    const key = sessionKey(shared, hello, accept, binding);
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
    // The other side is newer: this tab is the one out of date, and only a reload fixes that.
    if (
      err instanceof HandshakeError &&
      err.code === 'VERSION' &&
      (err.peerVersion ?? 0) > HANDSHAKE_VERSION
    )
      markOutdated();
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
