import { markOutdated } from '@/lib/outdated';
import { encodeFields, kdf, kem, messageCipher, transcriptHash, type MessageAead } from '@/lib/pqc';
import { decodePadded, encodePadded, PAD_TO } from '../messages/payload';

/**
 * One Roulette match's encryption (CRYPTO.md §5): the two browsers make a key of their own, and
 * everything they say or play is sealed under it. The server passes the frames on and can read none.
 *
 *   a → b   HELLO   0x01 ‖ version ‖ KEM public key (1665)
 *   b → a   ACCEPT  0x02 ‖ version ‖ KEM ciphertext (1665)
 *   key = kdf('roulette', shared secret, SHA-384(binding ‖ HELLO ‖ ACCEPT))
 *   a → b   the first sealed frame, `ready`: it opens only if both hold the same key
 *
 * Seat a waited longer. A sealed frame is AES-256-GCM of a padded [kind, body]. Its nonce (the
 * sender's seat and a counter) and its AAD (the match, the seat and the counter) are never sent: the
 * receiver builds both from what must come next, so a frame that was altered, replayed, reordered,
 * dropped, reflected or moved from another match doesn't open, and the match is over.
 *
 * The handshake is not signed, on purpose, so this does not stop a malicious server from sitting in
 * the middle (CRYPTO.md §4 and §5 say why and what that costs).
 */

/**
 * Bumped by any change to the frames, the payload or the key. Never reset or reused, and nothing to
 * do with the media HANDSHAKE_VERSION. The first two bytes, tag ‖ version, keep their meaning in
 * every version, so an out-of-date tab can be told to reload.
 */
export const ROULETTE_VERSION = 1;
const HELLO = 0x01;
const ACCEPT = 0x02;
/** The KEM public key and ciphertext are the same length. */
const KEM_BYTES = kem.lengths.publicKey!;
export const HANDSHAKE_BYTES = 2 + KEM_BYTES;
const TAG_BYTES = 16;
/** Six 256-byte steps: 500 characters of any text fit. */
export const MAX_PAYLOAD = 6 * PAD_TO;
/** The longest text, in UTF-16 units (`string.length`): at most 1500 bytes of UTF-8. */
export const MAX_TEXT = 500;

export type Seat = 'a' | 'b';
export type FrameKind = 'text' | 'typing' | 'game';
const KINDS = new Set<string>(['text', 'typing', 'game'] satisfies FrameKind[]);

export type FailCode =
  /** The handshake didn't lead to one shared key. */
  | 'HANDSHAKE'
  /** The other browser runs another version of Roulette: one of the two should reload. */
  | 'VERSION'
  /** A sealed frame didn't open, or held something no honest browser sends. */
  | 'FRAME';

export interface MatchHandlers {
  /** Puts a frame on the wire. Called in the order the other side must receive them. */
  send(frame: Uint8Array): void;
  /** The key is agreed: `Match.send` works from here on. */
  onOpen(): void;
  onFrame(kind: FrameKind, body: string): void;
  /** The match can't go on. Called at most once, and nothing is called after it. */
  onFail(code: FailCode): void;
}

export interface Match {
  /** Seals and sends. Ignored before the match is open and after it's over. */
  send(kind: FrameKind, body: string): void;
  /** Takes the next frame from the other side. */
  receive(frame: ArrayBuffer): void;
  /**
   * Resolves once everything sent or received so far has been dealt with. Sealing and opening take a
   * moment, so ending a match without waiting would lose a last word on its way in or out.
   */
  settled(): Promise<void>;
  /** Forgets the keys. Nothing is sent, received or called afterwards. */
  close(): void;
}

const seatByte = (seat: Seat) => (seat === 'a' ? 1 : 2);

function counterBytes(counter: bigint): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, counter);
  return out;
}

/** The sender's seat, three zero bytes, then the count of frames they have sent. */
export function frameNonce(sender: Seat, counter: bigint): Uint8Array {
  const iv = new Uint8Array(12);
  iv[0] = seatByte(sender);
  iv.set(counterBytes(counter), 4);
  return iv;
}

export const frameAad = (matchId: string, sender: Seat, counter: bigint): Uint8Array =>
  encodeFields('jessdek/v1/roulette-frame', matchId, sender, counterBytes(counter));

/** The match's AES-256-GCM key, bound to the match and to both handshake frames, whole. */
export const matchKey = (
  matchId: string,
  shared: Uint8Array,
  hello: Uint8Array,
  accept: Uint8Array,
): Uint8Array =>
  kdf(
    'roulette',
    shared,
    transcriptHash(encodeFields('jessdek/v1/roulette', matchId), hello, accept),
  );

function tagged(tag: number, body: Uint8Array): Uint8Array {
  const frame = new Uint8Array(2 + body.length);
  frame[0] = tag;
  frame[1] = ROULETTE_VERSION;
  frame.set(body, 2);
  return frame;
}

class MatchError extends Error {
  constructor(
    readonly code: FailCode,
    readonly peerVersion = 0,
  ) {
    super(code);
  }
}

/** The KEM value in a handshake frame. The version is checked first: another's may be any length. */
function untag(frame: Uint8Array, tag: number): Uint8Array {
  if (frame.length < 2 || frame[0] !== tag) throw new MatchError('HANDSHAKE');
  if (frame[1] !== ROULETTE_VERSION) throw new MatchError('VERSION', frame[1]);
  if (frame.length !== HANDSHAKE_BYTES) throw new MatchError('HANDSHAKE');
  return frame.subarray(2);
}

/** Text as one browser may send it and the other will show it. */
export const isText = (body: string): boolean =>
  body.length > 0 && body.length <= MAX_TEXT && body.trim() !== '';

/** Starts one match's encryption; seat a's HELLO goes out at once. */
export function openMatch(matchId: string, seat: Seat, handlers: MatchHandlers): Match {
  const other: Seat = seat === 'a' ? 'b' : 'a';
  let over = false;
  let open = false;
  let aead: MessageAead | null = null;
  let sent = 0n;
  let received = 0n;
  let hello: Uint8Array | null = null;
  let secretKey: Uint8Array | null = null;
  // Both chains run one step at a time, in order, and never reject: a failure ends the match.
  let sending: Promise<void> = Promise.resolve();
  let receiving: Promise<void> = Promise.resolve();

  function forget(): void {
    over = true;
    aead = null;
    secretKey?.fill(0);
    secretKey = null;
  }

  function fail(err: unknown): void {
    if (over) return;
    forget();
    const code = err instanceof MatchError ? err.code : open ? 'FRAME' : 'HANDSHAKE';
    // The other side is newer, so this is the tab that has to reload.
    if (err instanceof MatchError && err.code === 'VERSION' && err.peerVersion > ROULETTE_VERSION)
      markOutdated();
    handlers.onFail(code);
  }

  const inOrder = (chain: Promise<void>, step: () => void | Promise<void>) =>
    chain.then(async () => {
      if (over) return;
      try {
        await step();
      } catch (err) {
        fail(err);
      }
    });

  function seal(kind: FrameKind | 'ready', body: string): void {
    const cipher = aead!;
    const plain = encodePadded([kind, body]);
    if (plain.length > MAX_PAYLOAD) throw new RangeError('Too long for one frame');
    const counter = sent++;
    sending = inOrder(sending, async () => {
      const frame = await cipher.seal(
        frameNonce(seat, counter),
        plain,
        frameAad(matchId, seat, counter),
      );
      if (!over) handlers.send(frame);
    });
  }

  async function agree(shared: Uint8Array, first: Uint8Array, second: Uint8Array): Promise<void> {
    const key = matchKey(matchId, shared, first, second);
    shared.fill(0);
    aead = await messageCipher(key);
    key.fill(0);
  }

  /** Seat b's half: answers a HELLO. */
  async function answer(frame: Uint8Array): Promise<void> {
    let publicKey: Uint8Array;
    try {
      publicKey = untag(frame, HELLO);
    } catch (err) {
      // Another version is told which one this side speaks, and nothing more.
      if (err instanceof MatchError && err.code === 'VERSION')
        handlers.send(tagged(ACCEPT, new Uint8Array(0)));
      throw err;
    }
    const { cipherText, sharedSecret } = kem.encapsulate(publicKey);
    const accept = tagged(ACCEPT, cipherText);
    hello = frame;
    await agree(sharedSecret, frame, accept);
    if (!over) handlers.send(accept);
  }

  /** Seat a's half: takes the ACCEPT, and shows b the key works. */
  async function finish(frame: Uint8Array): Promise<void> {
    const shared = kem.decapsulate(untag(frame, ACCEPT), secretKey!);
    secretKey!.fill(0);
    secretKey = null;
    await agree(shared, hello!, frame);
    if (over) return;
    seal('ready', '');
    open = true;
    handlers.onOpen();
  }

  async function unseal(frame: Uint8Array): Promise<void> {
    const steps = (frame.length - TAG_BYTES) / PAD_TO;
    if (!Number.isInteger(steps) || steps < 1 || steps * PAD_TO > MAX_PAYLOAD)
      throw new MatchError(open ? 'FRAME' : 'HANDSHAKE');
    const counter = received++;
    const plain = await aead!.open(
      frameNonce(other, counter),
      frame,
      frameAad(matchId, other, counter),
    );
    if (over) return;
    const [kind, body] = decodePadded(plain, 2) as [string, string];
    // Seat a proves the key first, once, and says nothing else until it has.
    if (!open) {
      if (kind !== 'ready' || body !== '') throw new MatchError('HANDSHAKE');
      open = true;
      return handlers.onOpen();
    }
    if (!KINDS.has(kind) || (kind === 'text' && !isText(body))) throw new MatchError('FRAME');
    handlers.onFrame(kind as FrameKind, body);
  }

  if (seat === 'a') {
    const pair = kem.keygen();
    secretKey = pair.secretKey;
    hello = tagged(HELLO, pair.publicKey);
    handlers.send(hello);
  }

  return {
    send(kind, body) {
      if (over || !open) return;
      if (kind === 'text' && !isText(body)) throw new RangeError('Not a message');
      seal(kind, body);
    },
    receive(data) {
      const frame = new Uint8Array(data);
      receiving = inOrder(receiving, () =>
        aead ? unseal(frame) : seat === 'a' ? finish(frame) : answer(frame),
      );
    },
    settled: async () => void (await Promise.all([sending, receiving])),
    close: forget,
  };
}
