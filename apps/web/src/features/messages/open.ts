import { fromBase64 } from '@/features/devices/api';
import {
  historyKeyFor,
  onDeviceChange,
  onTrustChange,
  REMOVAL_SLACK_MS,
  removedSince,
  standingOf,
  type Standing,
} from '@/features/devices';
import { vouchedKeyFor } from '@/features/devices/vouch';
import type { Attachment } from '@/lib/gql';
import { onSignOut } from '@/lib/sessionHooks';
import { EpochError } from './epochErrors';
import { epochKey } from './epochs';
import * as opener from './opener';
import type { AttachmentDetails } from './payload';
import type { ReactionWhere, SealedReaction } from './reactionSeal';
import { checkAttachment, checkBody, checkEmoji, RulesError } from './rules';
import type { MessageWhere, SealedMessage } from './seal';

/**
 * The only way to read a stored message in the browser (CRYPTO.md §3, message encryption step 6).
 * Every screen that shows message text, a quote, a preview or a file's details goes through here,
 * and gets either the opened message or the reason it can't be shown.
 *
 * Each stored message goes through five checks, in this order, and stops at the first that fails:
 *
 * 1. **Is the sending device trusted here?** `historyKeyFor`: a device this browser trusted, even
 *    one that has been removed since, so a contact's history survives their signing out. For one
 *    of your own devices removed before this browser saw it, the founding device may hand its key
 *    down (`vouchedKeyFor`, devices/vouch.ts).
 * 2. **Is the signature right?** ML-DSA-87, over the place this browser checked, *before* anything
 *    is fetched or decrypted for it, so a forgery stops here.
 * 3. **Is there an epoch key for it?** This device's envelope for the sender's epoch, checked
 *    against the announcement their trusted device signed (epochs.ts).
 * 4. **Does it open?** Under the AAD rebuilt from the place this browser checked: the chat it asked
 *    for, the row's id, sender, device and epoch, never bytes that came with the message.
 * 5. **Is what came out valid?** The rules the server used to apply (rules.ts): decrypted content is
 *    untrusted input, because a sender can seal anything.
 *
 * **Reactions (step 8) go through the same five checks**, in the same order (`openReaction`): the
 * reactor's device is trusted, its signature is right for the place this browser asked for (the
 * chat, the message the reaction is listed under, the row's reactor, device, epoch and reaction
 * id) before any key is fetched, this device has the reactor's epoch key, it opens there, and what
 * opens is one emoji.
 *
 * Results are kept in memory per page load, so a message is checked once. What was refused for a
 * reason that can pass (a device waiting for approval, a key not here yet) is looked at again when
 * trust here changes, which is how a new device's messages appear the moment it is approved. A
 * check still running across that change is dropped and started again. A failure that isn't a
 * verdict (the network, say) is never kept: the message is tried again a little later.
 */

/** Why a message can't be shown, in words a person gets (messages.ts has them). */
export type Unreadable =
  /** Its sender's device, or the one that made its key, is waiting for this browser's approval. */
  | 'PENDING'
  /**
   * One of your own devices sent it, or made its key, and was removed before this browser saw it,
   * and your founding device hasn't handed its key down (it isn't online, or never knew it).
   */
  | 'SIGNED_OUT'
  /** The signature, or the key it should be checked against, isn't there. */
  | 'UNVERIFIED'
  /** Sent before this device could read the chat: no key for it was ever sealed to this device. */
  | 'EARLIER'
  /** It checked out but isn't a valid message. */
  | 'UNSHOWABLE';

export interface ShownFile extends AttachmentDetails {
  id: string;
  kind: 'IMAGE' | 'VIDEO';
  size: number;
  posterSize: number | null;
}

export type Shown =
  | { ok: true; text: string; sentAt: number; seq: number; files: ShownFile[] }
  | { ok: false; reason: Unreadable };

/** A reaction's answer: its emoji, or why it can't be shown (it is then left out, not shown). */
export type ShownReaction = { ok: true; emoji: string } | { ok: false; reason: Unreadable };

/** What opening needs of a reaction as the server holds it (a `Reaction`, a chat-list preview's). */
export interface OpenableReaction {
  /** The reaction id, made by the reactor's browser: new for every change of reaction. */
  id: string;
  deviceId: string;
  epoch: number;
  sealedEmoji: string;
  signature: string;
  user: { id: string };
}

type Answer = Shown | ShownReaction;

/** What opening needs of a message as the server holds it (a `Message`, a quote, a preview's). */
export interface Openable {
  id: string;
  senderDeviceId: string;
  epoch: number;
  sealedBody: string;
  signature: string;
  replyToId: string | null;
  sender: { id: string };
  attachments: Pick<Attachment, 'id' | 'kind' | 'size' | 'posterSize' | 'sealed'>[];
}

interface Entry {
  /** What it was made from: a different row under the same id is checked again. */
  from: string;
  shown: Answer;
}

const entries = new Map<string, Entry>();
const running = new Map<string, Promise<Answer>>();
/** Failures in a row that weren't verdicts, per key: how long to wait before the next try. */
const retries = new Map<string, number>();
const timers = new Set<ReturnType<typeof setTimeout>>();

/** Not a verdict on the message: something on the way failed (the network, say). Tried again. */
class Passing extends Error {}
const listeners = new Map<string, Set<() => void>>();
/** Attachment id → its details, for what only has the attachment's id (a media request). */
const files = new Map<string, { conversationId: string; file: ShownFile }>();

const keyOf = (conversationId: string, id: string) => `${conversationId}\u0000${id}`;
/** A reaction's place in the same maps: its message and its id (`r_…` never equals an `m_…`). */
const reactionKeyOf = (conversationId: string, messageId: string, reactionId: string) =>
  keyOf(conversationId, `${messageId}\u0000${reactionId}`);
/** Everything a result was made from: a row that differs in any of it is checked again. */
const fingerprint = (m: Openable) =>
  [
    m.sender.id,
    m.senderDeviceId,
    m.epoch,
    m.replyToId ?? '',
    m.signature,
    m.sealedBody,
    ...m.attachments.map((a) => `${a.id}.${a.kind}.${a.size}.${a.posterSize ?? ''}.${a.sealed}`),
  ].join('|');

/** Everything a reaction's result was made from, the message it is listed under included. */
const reactionFingerprint = (messageId: string, r: OpenableReaction) =>
  [messageId, r.user.id, r.deviceId, r.epoch, r.signature, r.sealedEmoji].join('|');

function notify(key: string) {
  listeners.get(key)?.forEach((fn) => fn());
}

/** Whether a refusal can pass later, without the message changing. */
const maySettle = (s: Answer) => !s.ok && s.reason !== 'UNSHOWABLE';

function forgetRefusals() {
  for (const [key, e] of [...entries]) {
    if (!maySettle(e.shown)) continue;
    entries.delete(key);
    notify(key);
  }
  // A check that started under the old trust could still save an old refusal: drop it, and let
  // whoever is showing that message start a new one.
  for (const key of [...running.keys()]) {
    running.delete(key);
    notify(key);
  }
}
onTrustChange(forgetRefusals);
onDeviceChange(forgetRefusals);
onSignOut(() => {
  entries.clear();
  running.clear();
  retries.clear();
  timers.forEach(clearTimeout);
  timers.clear();
  files.clear();
  for (const set of listeners.values()) set.forEach((fn) => fn());
});

const refused = (reason: Unreadable): { ok: false; reason: Unreadable } => ({ ok: false, reason });

/** Why there's no key, in the words a person gets. Only `pending` can be fixed by approving. */
const reasonOf = (standing: Standing): Unreadable =>
  standing === 'pending' ? 'PENDING' : standing === 'signed-out' ? 'SIGNED_OUT' : 'UNVERIFIED';

/** Check 1: the trust store's key for a device, or why there is none. */
async function trustedKey(userId: string, deviceId: string): Promise<Uint8Array | Unreadable> {
  const key = (await historyKeyFor(userId, deviceId)) ?? (await vouchedKeyFor(userId, deviceId));
  if (key) return key;
  return reasonOf(await standingOf(userId, deviceId));
}

/** Check 3: this device's copy of `owner`'s epoch key for the chat, or why there is none. */
async function epochKeyOf(
  conversationId: string,
  ownerId: string,
  epoch: number,
): Promise<Uint8Array | Unreadable> {
  try {
    return (await epochKey(conversationId, ownerId, epoch)).key;
  } catch (err) {
    if (err instanceof EpochError) {
      if (err.code === 'NO_ENVELOPE') return 'EARLIER';
      // Only a maker that waits for approval here can be approved: an unknown, refused or
      // changed one can't, so it never asks for that.
      if (err.code === 'PENDING') return 'PENDING';
      if (err.code === 'SIGNED_OUT') return 'SIGNED_OUT';
      return 'UNVERIFIED';
    }
    throw new Passing(); // the key couldn't be fetched: not a verdict on the message
  }
}

/**
 * Whether a removed device signed this for a time well after this browser learned of the removal:
 * then it isn't believed (its seed may be in someone else's hands). `signedAt` is the signed time.
 */
async function signedAfterRemoval(userId: string, deviceId: string, signedAt: number) {
  const gone = await removedSince(userId, deviceId);
  return gone !== undefined && signedAt > gone + REMOVAL_SLACK_MS;
}

async function check(conversationId: string, m: Openable): Promise<Shown> {
  const senderId = m.sender.id;
  const where: MessageWhere = {
    conversationId,
    messageId: m.id,
    senderId,
    deviceId: m.senderDeviceId,
    epoch: m.epoch,
  };
  let stored: SealedMessage;
  try {
    stored = {
      replyToId: m.replyToId,
      sealedBody: fromBase64(m.sealedBody),
      attachments: m.attachments.map((a) => ({
        kind: a.kind,
        size: a.size,
        posterSize: a.posterSize,
        sealed: fromBase64(a.sealed),
      })),
      signature: fromBase64(m.signature),
    };
  } catch {
    return refused('UNVERIFIED');
  }

  // 1 and 2: a trusted sending device, and its signature.
  const senderKey = await trustedKey(senderId, m.senderDeviceId);
  if (typeof senderKey === 'string') return refused(senderKey);
  try {
    await opener.verify(where, stored, senderKey);
  } catch {
    return refused('UNVERIFIED');
  }

  // 3: the epoch key.
  const key = await epochKeyOf(conversationId, senderId, m.epoch);
  if (typeof key === 'string') return refused(key);

  // 4: it opens.
  let opened;
  try {
    opened = await opener.open(where, stored, key);
  } catch (err) {
    return refused(
      err instanceof opener.OpenRefused && err.code === 'MALFORMED' ? 'UNSHOWABLE' : 'UNVERIFIED',
    );
  }

  // 5: what came out is valid.
  try {
    const body = checkBody(opened.body);
    const list = opened.attachments.map((a, i) => {
      const { kind, size, posterSize, ...details } = a;
      return {
        id: m.attachments[i]!.id,
        kind,
        size,
        posterSize,
        ...checkAttachment(kind, details),
      } satisfies ShownFile;
    });
    if (!body.text && list.length === 0) return refused('UNSHOWABLE');
    if (await signedAfterRemoval(senderId, m.senderDeviceId, body.sentAt))
      return refused('UNVERIFIED');
    return { ok: true, text: body.text, sentAt: body.sentAt, seq: body.seq, files: list };
  } catch (err) {
    if (err instanceof RulesError) return refused('UNSHOWABLE');
    throw err;
  }
}

/** The same five checks for a reaction to `messageId` (see the top of this file). */
async function checkReaction(
  conversationId: string,
  messageId: string,
  r: OpenableReaction,
): Promise<ShownReaction> {
  const where: ReactionWhere = {
    conversationId,
    messageId,
    reactionId: r.id,
    reactorId: r.user.id,
    deviceId: r.deviceId,
    epoch: r.epoch,
  };
  let stored: SealedReaction;
  try {
    stored = { sealedEmoji: fromBase64(r.sealedEmoji), signature: fromBase64(r.signature) };
  } catch {
    return refused('UNVERIFIED');
  }

  // 1 and 2: a trusted reacting device, and its signature, before any key is fetched.
  const reactorKey = await trustedKey(r.user.id, r.deviceId);
  if (typeof reactorKey === 'string') return refused(reactorKey);
  try {
    await opener.verifyReaction(where, stored, reactorKey);
  } catch {
    return refused('UNVERIFIED');
  }

  // 3: the reactor's epoch key.
  const key = await epochKeyOf(conversationId, r.user.id, r.epoch);
  if (typeof key === 'string') return refused(key);

  // 4: it opens.
  let emoji: string;
  try {
    emoji = await opener.openReaction(where, stored, key);
  } catch (err) {
    return refused(
      err instanceof opener.OpenRefused && err.code === 'MALFORMED' ? 'UNSHOWABLE' : 'UNVERIFIED',
    );
  }

  // 5: what came out is one emoji.
  try {
    return { ok: true, emoji: checkEmoji(emoji) };
  } catch (err) {
    if (err instanceof RulesError) return refused('UNSHOWABLE');
    throw err;
  }
}

function settle(conversationId: string, m: Openable, shown: Shown) {
  const key = keyOf(conversationId, m.id);
  entries.set(key, { from: fingerprint(m), shown });
  if (shown.ok) for (const file of shown.files) files.set(file.id, { conversationId, file });
  notify(key);
}

/** What is known of a message already, without starting anything: undefined while it is unchecked. */
export function peek(conversationId: string, m: Openable): Shown | undefined {
  const e = entries.get(keyOf(conversationId, m.id));
  return e && e.from === fingerprint(m) ? (e.shown as Shown) : undefined;
}

/**
 * Checks and opens a stored message (once: later calls get the kept answer). `conversationId` is
 * the chat the caller asked for, which goes into the AAD; it is never read from the message.
 * Never rejects: what can't be shown is `{ ok: false, reason }`.
 */
export function openStored(conversationId: string, m: Openable): Promise<Shown> {
  const known = peek(conversationId, m);
  if (known) return Promise.resolve(known);
  return run(
    keyOf(conversationId, m.id),
    () => check(conversationId, m),
    (shown) => settle(conversationId, m, shown),
  );
}

/**
 * Runs one check for `key` (or joins the one running) and keeps its verdict with `keep`. A check
 * that throws gave no verdict (the network, say): the caller gets `UNVERIFIED` for now, nothing is
 * kept, and whoever shows it is told to ask again later (2 s, doubling, at most a minute apart).
 */
function run<A extends Answer>(key: string, work: () => Promise<A>, keep: (a: A) => void) {
  const going = running.get(key);
  if (going) return going as Promise<A>;
  const p: Promise<A> = work()
    .then(
      (shown) => {
        // Not if it was dropped (a trust change, another row, a sign-out) while it ran.
        if (running.get(key) !== p) return shown;
        retries.delete(key);
        keep(shown);
        return shown;
      },
      () => {
        if (running.get(key) === p) retryLater(key);
        return refused('UNVERIFIED') as A;
      },
    )
    .finally(() => {
      if (running.get(key) === p) running.delete(key);
    });
  running.set(key, p);
  return p;
}

function retryLater(key: string) {
  const n = (retries.get(key) ?? 0) + 1;
  retries.set(key, n);
  const timer = setTimeout(
    () => {
      timers.delete(timer);
      notify(key);
    },
    Math.min(60_000, 2000 * 2 ** (n - 1)),
  );
  timers.add(timer);
}

/** A message this browser sealed itself needs no checking: remember what it said. */
export function remember(
  conversationId: string,
  m: Openable,
  shown: Extract<Shown, { ok: true }>,
): void {
  settle(conversationId, m, shown);
}

/** What is known of a reaction already, without starting anything: undefined while unchecked. */
export function peekReaction(
  conversationId: string,
  messageId: string,
  r: OpenableReaction,
): ShownReaction | undefined {
  const e = entries.get(reactionKeyOf(conversationId, messageId, r.id));
  return e && e.from === reactionFingerprint(messageId, r) ? (e.shown as ShownReaction) : undefined;
}

function settleReaction(
  conversationId: string,
  messageId: string,
  r: OpenableReaction,
  shown: ShownReaction,
) {
  const key = reactionKeyOf(conversationId, messageId, r.id);
  entries.set(key, { from: reactionFingerprint(messageId, r), shown });
  notify(key);
}

/**
 * Checks and opens a reaction to `messageId` (once). `conversationId` and `messageId` are what the
 * caller asked for (the chat on screen, the message the reaction is listed under), and go into the
 * AAD and the signed bytes; neither is ever read from the reaction. Never rejects.
 */
export function openReaction(
  conversationId: string,
  messageId: string,
  r: OpenableReaction,
): Promise<ShownReaction> {
  const known = peekReaction(conversationId, messageId, r);
  if (known) return Promise.resolve(known);
  return run(
    reactionKeyOf(conversationId, messageId, r.id),
    () => checkReaction(conversationId, messageId, r),
    (shown) => settleReaction(conversationId, messageId, r, shown),
  );
}

/** A reaction this browser sealed itself needs no checking: remember its emoji. */
export function rememberReaction(
  conversationId: string,
  messageId: string,
  r: OpenableReaction,
  emoji: string,
): void {
  settleReaction(conversationId, messageId, r, { ok: true, emoji });
}

/** Calls `fn` whenever the answer for this reaction may have changed. Returns the way to stop. */
export const subscribeReaction = (
  conversationId: string,
  messageId: string,
  reactionId: string,
  fn: () => void,
): (() => void) => subscribe(conversationId, `${messageId}\u0000${reactionId}`, fn);

/** Calls `fn` whenever the answer for this message may have changed. Returns the way to stop. */
export function subscribe(conversationId: string, id: string, fn: () => void): () => void {
  const key = keyOf(conversationId, id);
  let set = listeners.get(key);
  if (!set) listeners.set(key, (set = new Set()));
  set.add(fn);
  return () => {
    set.delete(fn);
    if (set.size === 0) listeners.delete(key);
  };
}

/** The details of a file this browser has opened, by its attachment id (for a media request). */
export const openedFile = (attachmentId: string) => files.get(attachmentId);

/** Starts loading the suite and the worker (after sign-in), so the first chat doesn't wait. */
export const preload = opener.preload;
