import { fromBase64 } from '@/features/devices/api';
import { historyKeyFor, isPending, onDeviceChange, onTrustChange } from '@/features/devices';
import type { Attachment } from '@/lib/gql';
import { onSignOut } from '@/lib/sessionHooks';
import { EpochError } from './epochErrors';
import { epochKey } from './epochs';
import * as opener from './opener';
import type { AttachmentDetails } from './payload';
import { checkAttachment, checkBody, RulesError } from './rules';
import type { MessageWhere, SealedMessage } from './seal';

/**
 * The only way to read a stored message in the browser (CRYPTO.md §3, message encryption step 6).
 * Every screen that shows message text, a quote, a preview or a file's details goes through here,
 * and gets either the opened message or the reason it can't be shown.
 *
 * Each stored message goes through five checks, in this order, and stops at the first that fails:
 *
 * 1. **Is the sending device trusted here?** `historyKeyFor`: a device this browser trusted, even
 *    one that has been removed since, so a contact's history survives their signing out.
 * 2. **Is the signature right?** ML-DSA-87, over the place this browser checked, *before* anything
 *    is fetched or decrypted for it, so a forgery stops here.
 * 3. **Is there an epoch key for it?** This device's envelope for the sender's epoch, checked
 *    against the announcement their trusted device signed (epochs.ts).
 * 4. **Does it open?** Under the AAD rebuilt from the place this browser checked: the chat it asked
 *    for, the row's id, sender, device and epoch, never bytes that came with the message.
 * 5. **Is what came out valid?** The rules the server used to apply (rules.ts): decrypted content is
 *    untrusted input, because a sender can seal anything.
 *
 * Results are kept in memory per page load, so a message is checked once. What was refused for a
 * reason that can pass (a device waiting for approval, a key not here yet) is looked at again when
 * trust here changes, which is how a new device's messages appear the moment it is approved.
 */

/** Why a message can't be shown, in words a person gets (messages.ts has them). */
export type Unreadable =
  /** Its sender's device is waiting for this browser's approval. */
  | 'PENDING'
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
  shown: Shown;
}

const entries = new Map<string, Entry>();
const running = new Map<string, Promise<Shown>>();
const listeners = new Map<string, Set<() => void>>();
/** Attachment id → its details, for what only has the attachment's id (a media request). */
const files = new Map<string, { conversationId: string; file: ShownFile }>();

const keyOf = (conversationId: string, id: string) => `${conversationId}\u0000${id}`;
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

function notify(key: string) {
  listeners.get(key)?.forEach((fn) => fn());
}

/** Whether a refusal can pass later, without the message changing. */
const maySettle = (s: Shown) => !s.ok && s.reason !== 'UNSHOWABLE';

function forgetRefusals() {
  for (const [key, e] of [...entries]) {
    if (!maySettle(e.shown)) continue;
    entries.delete(key);
    notify(key);
  }
}
onTrustChange(forgetRefusals);
onDeviceChange(forgetRefusals);
onSignOut(() => {
  entries.clear();
  running.clear();
  files.clear();
  for (const set of listeners.values()) set.forEach((fn) => fn());
});

const refused = (reason: Unreadable): Shown => ({ ok: false, reason });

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
  const senderKey = await historyKeyFor(senderId, m.senderDeviceId);
  if (!senderKey)
    return refused((await isPending(senderId, m.senderDeviceId)) ? 'PENDING' : 'UNVERIFIED');
  try {
    await opener.verify(where, stored, senderKey);
  } catch {
    return refused('UNVERIFIED');
  }

  // 3: the epoch key.
  let key: Uint8Array;
  try {
    key = (await epochKey(conversationId, senderId, m.epoch)).key;
  } catch (err) {
    if (err instanceof EpochError) {
      if (err.code === 'NO_ENVELOPE') return refused('EARLIER');
      if (err.code === 'UNTRUSTED') return refused('PENDING');
    }
    return refused('UNVERIFIED');
  }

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
    return { ok: true, text: body.text, sentAt: body.sentAt, seq: body.seq, files: list };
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
  return e && e.from === fingerprint(m) ? e.shown : undefined;
}

/**
 * Checks and opens a stored message (once: later calls get the kept answer). `conversationId` is
 * the chat the caller asked for, which goes into the AAD; it is never read from the message.
 * Never rejects: what can't be shown is `{ ok: false, reason }`.
 */
export function openStored(conversationId: string, m: Openable): Promise<Shown> {
  const known = peek(conversationId, m);
  if (known) return Promise.resolve(known);
  const key = keyOf(conversationId, m.id);
  const going = running.get(key);
  if (going) return going;
  const p: Promise<Shown> = check(conversationId, m)
    .catch(() => refused('UNVERIFIED'))
    .then((shown) => {
      // Not if it was started for another row, or the page's user signed out meanwhile.
      if (running.get(key) === p) settle(conversationId, m, shown);
      return shown;
    })
    .finally(() => {
      if (running.get(key) === p) running.delete(key);
    });
  running.set(key, p);
  return p;
}

/** A message this browser sealed itself needs no checking: remember what it said. */
export function remember(
  conversationId: string,
  m: Openable,
  shown: Extract<Shown, { ok: true }>,
): void {
  settle(conversationId, m, shown);
}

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
