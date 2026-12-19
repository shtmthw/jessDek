import { call, DeviceError, fromBase64, toBase64 } from '@/features/devices/api';
import {
  getDevice,
  kemDecapsulate,
  kemKeyFor,
  kemKeysOf,
  historyKeyFor,
  onDeviceChange,
  onTrustChange,
  REMOVAL_SLACK_MS,
  removedSince,
  signMessage,
  standingOf,
  syncDevices,
} from '@/features/devices';
import { vouchedKeyFor } from '@/features/devices/vouch';
import {
  ADD_KEY_ENVELOPES,
  CREATE_KEY_EPOCH,
  KEY_EPOCH,
  MY_KEY_EPOCH,
  REQUEST_HISTORY,
  SEND_HISTORY,
  type HistoryOfferedEvent,
  type HistoryRequestedEvent,
  type KeyEpochData,
  type MyKeyEpochData,
} from '@/lib/gql';
import { onSignOut } from '@/lib/sessionHooks';
import { wsRequest } from '@/features/media/wsRequest';
import type { Announcement, AnnouncedRecipient, EpochPlace, Recipient } from './epochKeys';
import { EpochError } from './epochErrors';

/**
 * Epoch keys in this browser (CRYPTO.md §3): fetching, checking, opening and making them. The
 * cryptography is in epochKeys.ts, loaded (with the suite) only when a key is needed.
 *
 * - **Receiving:** `epochKey(chat, owner, epoch)` fetches that epoch and opens it, checked against
 *   this browser's own trust store. Opened keys are kept in memory for the page's life; a refusal is
 *   kept until trust changes here (an approval, say), so a pending device's messages open as soon
 *   as it's approved.
 * - **Sending:** `sendingEpoch(chat)` gives this user's current key for a chat. The latest one is
 *   used while it was sealed to exactly the devices this browser would seal to now (the chat's
 *   members as the server lists them at this moment, each one's devices this browser trusts that
 *   have KEM keys, this one included), is under a week old and has carried fewer than 1000
 *   messages; otherwise a new epoch is made (step 7). Making one runs alone across this browser's
 *   tabs (Web Locks), and the server's unique number settles a race with the user's other devices:
 *   the loser takes the winner's epoch.
 *
 * **Rotation (step 7) is that one rule, applied lazily, on the next send.** Someone leaves or is
 * removed, someone joins, a recipient's device is removed or its session ends, a device is approved,
 * rejected or changes its key here: each changes the set, so the next message goes under a new key
 * that only the devices in the new set can open. The time and count limits bound what one leaked
 * key exposes. Two of this user's devices that trust different devices make new epochs by turns
 * (each sees the other's as wrong): that costs envelopes, never a message (CRYPTO.md §3).
 */

export interface OpenedEpoch extends EpochPlace {
  key: Uint8Array;
  issuedAt: number;
  recipients: AnnouncedRecipient[];
}

const PER_CALL = 16; // envelopes per request (the server's limit: a body is at most 64 KiB)
const ATTEMPTS = 3;

/** A new epoch at least this often (the user's choice, 2026-12-16)… */
export const EPOCH_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
/** …and after this many messages under one, from all of this user's devices together. */
export const EPOCH_MAX_MESSAGES = 1000;
/**
 * An epoch stamped further ahead of this device's clock than this counts as used up, so a wrong
 * clock (or a time a device made up) can't keep one key alive past the week.
 */
const CLOCK_SLACK_MS = 24 * 60 * 60_000;

const opened = new Map<string, OpenedEpoch>();
const opening = new Map<string, Promise<OpenedEpoch>>();
const refused = new Map<string, EpochError>();
const id = (conversationId: string, ownerId: string, epoch: number) =>
  `${conversationId}\u0000${ownerId}\u0000${epoch}`;

/** How long a new device waits for one of its own other devices to answer a history request. */
export const HISTORY_WAIT_MS = 4000;
/** History requests this device has sent and is waiting on: requestId → its promise's parts. */
interface PendingHistory {
  place: EpochPlace;
  announcement: Announcement;
  resolve: (key: Uint8Array) => void;
  reject: (err: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
}
const historyPending = new Map<string, PendingHistory>();

/**
 * What was refused may open after a change here (a device approved, this device's key ready). A
 * fetch still running across the change started under the old trust: it is dropped (`opening`), and
 * its refusal isn't kept (`generation`), so the next ask checks again under the new trust.
 */
let generation = 0;
function forgetRefusals() {
  generation++;
  refused.clear();
  opening.clear();
}
onTrustChange(forgetRefusals);
onDeviceChange(forgetRefusals);
onSignOut(() => {
  for (const e of opened.values()) e.key.fill(0);
  opened.clear();
  opening.clear();
  refused.clear();
  for (const p of historyPending.values()) clearTimeout(p.timer);
  historyPending.clear();
});

function exclusive<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  return locks ? (locks.request(name, fn) as Promise<T>) : fn();
}

function me() {
  const device = getDevice();
  if (!device) throw new DeviceError('This device has no key', 'NO_DEVICE');
  return device;
}

/**
 * Opens a fetched epoch as `expected` (the place this browser asked for, never the row's own
 * claims, except which device made it: the announcement must say the same). The maker's key comes
 * from the trust store.
 */
async function open(
  conversationId: string,
  ownerId: string,
  epoch: number,
  row: KeyEpochData,
  history: boolean,
): Promise<OpenedEpoch> {
  const device = me();
  const { openEpoch, verifyAnnouncement } = await import('./epochKeys');
  const expected = { conversationId, ownerId, epoch, creatorDeviceId: row.creatorDeviceId };
  const stored = {
    announcement: fromBase64(row.announcement),
    signature: fromBase64(row.signature),
    envelope: row.envelope ? fromBase64(row.envelope) : null,
  };
  // Not `keyFor`: the device that made an epoch may have been removed since (it signed out), and
  // what it made while trusted must stay readable. A removed device makes no new epochs: the
  // server refuses its session, and nobody seals to a device this browser no longer trusts.
  //
  // A maker this browser never saw because it was removed first (one of your own devices): your
  // founding device may hand its key down (devices/vouch.ts). Not when we are a helper or sending
  // (`history` false): only a reader asks.
  const makerKey =
    (await historyKeyFor(ownerId, row.creatorDeviceId)) ??
    (history ? await vouchedKeyFor(ownerId, row.creatorDeviceId) : null);
  if (!makerKey) {
    // Why, so the words on screen are true: only a maker waiting for approval can be approved.
    const standing = await standingOf(ownerId, row.creatorDeviceId);
    throw new EpochError(
      standing === 'pending' ? 'PENDING' : standing === 'signed-out' ? 'SIGNED_OUT' : 'UNTRUSTED',
    );
  }
  let key: Uint8Array;
  let announcement: Announcement;
  try {
    ({ key, announcement } = await openEpoch(
      expected,
      stored,
      makerKey,
      { userId: device.userId, deviceId: device.deviceId },
      kemDecapsulate,
    ));
  } catch (err) {
    // Step 11: no envelope was ever sealed to this device (a new one), so ask this account's own
    // other online devices for the key and check it against the commitment the maker signed. Not
    // when we are the helper answering such a request (`history` false): a helper must not recurse.
    if (!history || !(err instanceof EpochError) || err.code !== 'NO_ENVELOPE') throw err;
    announcement = verifyAnnouncement(expected, stored, makerKey);
    key = await requestHistoryKey(expected, announcement);
  }
  // A maker removed since: nothing it says it made after the removal is believed (its seed may be
  // in someone else's hands). What it made before stays readable.
  const gone = await removedSince(ownerId, row.creatorDeviceId);
  if (gone !== undefined && announcement.issuedAt > gone + REMOVAL_SLACK_MS) {
    key.fill(0);
    throw new EpochError('REMOVED');
  }
  const result: OpenedEpoch = {
    ...expected,
    key,
    issuedAt: announcement.issuedAt,
    recipients: announcement.recipients,
  };
  opened.set(id(conversationId, ownerId, epoch), result);
  return result;
}

/**
 * The key of `ownerId`'s epoch `epoch` in a chat, to open what they sent under it. Rejects with an
 * `EpochError` when it can't be believed or opened here (its code says why). With `history` (the
 * default), a device that was never sealed an envelope asks its own other devices for the key
 * (step 11); a helper answering such a request passes `history: false` and never asks on.
 */
export function epochKey(
  conversationId: string,
  ownerId: string,
  epoch: number,
  { history = true }: { history?: boolean } = {},
): Promise<OpenedEpoch> {
  const key = id(conversationId, ownerId, epoch);
  const done = opened.get(key);
  if (done) return Promise.resolve(done);
  const no = refused.get(key);
  if (no) return Promise.reject(no);
  const running = opening.get(key);
  if (running) return running;
  const started = generation;
  const p: Promise<OpenedEpoch> = (async () => {
    const { keyEpoch } = await call(KEY_EPOCH, { conversationId, userId: ownerId, number: epoch });
    if (!keyEpoch) throw new EpochError('MISSING');
    return open(conversationId, ownerId, epoch, keyEpoch, history);
  })()
    .catch((err: unknown) => {
      if (err instanceof EpochError && started === generation) refused.set(key, err);
      throw err;
    })
    .finally(() => {
      if (opening.get(key) === p) opening.delete(key);
    });
  opening.set(key, p);
  return p;
}

/**
 * Every device this browser would seal to in a chat: members' trusted devices with KEM keys.
 * `mine` is the server's answer at the moment of sending (`myKeyEpoch`), never a cached list: its
 * members, and their device ids, which say whose devices to fetch again (only those that changed).
 */
async function recipientsFor(
  mine: Pick<MyKeyEpochData, 'members' | 'devices'>,
): Promise<Recipient[]> {
  const device = me();
  await syncDevices(mine.devices);
  const people = [...new Set([device.userId, ...mine.members])];
  const lists = await Promise.all(
    people.map(async (userId) =>
      (await kemKeysOf(userId, { fetch: false })).map(
        (d) => ({ userId, ...d }) satisfies Recipient,
      ),
    ),
  );
  const recipients = lists.flat();
  if (!recipients.some((r) => r.deviceId === device.deviceId))
    throw new DeviceError('This device’s KEM key isn’t published yet', 'NO_DEVICE');
  return recipients;
}

const sameRecipients = (a: AnnouncedRecipient[], b: Recipient[]) => {
  const names = (list: { userId: string; deviceId: string }[]) =>
    new Set(list.map((r) => `${r.userId}/${r.deviceId}`));
  const x = names(a);
  const y = names(b);
  return x.size === y.size && [...x].every((n) => y.has(n));
};

/** Makes epoch `number` of this user's key for a chat, and uploads it: announcement, then envelopes. */
async function create(
  conversationId: string,
  number: number,
  recipients: Recipient[],
): Promise<OpenedEpoch> {
  const device = me();
  const { makeEpoch, MAX_RECIPIENTS } = await import('./epochKeys');
  if (recipients.length > MAX_RECIPIENTS)
    throw new DeviceError(
      `This chat has ${recipients.length} devices, and a key can reach at most ${MAX_RECIPIENTS}. ` +
        'Ask people to sign out of browsers they no longer use.',
      'TOO_MANY_DEVICES',
    );
  const place: EpochPlace = {
    conversationId,
    ownerId: device.userId,
    epoch: number,
    creatorDeviceId: device.deviceId,
  };
  const issuedAt = Date.now();
  const made = await makeEpoch(place, recipients, signMessage, issuedAt);
  const { createKeyEpoch } = await call(CREATE_KEY_EPOCH, {
    conversationId,
    number,
    announcement: toBase64(made.announcement),
    signature: toBase64(made.signature),
    recipientDeviceIds: made.envelopes.map((e) => e.deviceId),
  });
  for (let i = 0; i < made.envelopes.length; i += PER_CALL)
    await call(ADD_KEY_ENVELOPES, {
      epochId: createKeyEpoch.id,
      envelopes: made.envelopes
        .slice(i, i + PER_CALL)
        .map((e) => ({ deviceId: e.deviceId, envelope: toBase64(e.envelope) })),
    });
  const result: OpenedEpoch = { ...place, key: made.key, issuedAt, recipients: made.recipients };
  opened.set(id(conversationId, device.userId, number), result);
  return result;
}

/**
 * Whether this user's latest epoch may carry the next message: sealed to exactly the devices this
 * browser would seal to now, younger than a week by its signed time, fewer than 1000 messages
 * under it, and newer than one the server refused (`after`).
 */
function stillCurrent(
  epoch: OpenedEpoch,
  recipients: Recipient[],
  sent: number,
  after: number,
  now = Date.now(),
): boolean {
  return (
    sameRecipients(epoch.recipients, recipients) &&
    now - epoch.issuedAt < EPOCH_MAX_AGE_MS &&
    epoch.issuedAt - now < CLOCK_SLACK_MS &&
    sent < EPOCH_MAX_MESSAGES &&
    epoch.epoch > after
  );
}

/**
 * This user's key for a chat, to send under: the latest epoch while it is still current (above),
 * otherwise a new one, sealed to the devices of whoever is in the chat now. `after`: the number of
 * an epoch the server refused as no longer the latest, so a newer one is needed.
 */
export function sendingEpoch(
  conversationId: string,
  { after = 0 }: { after?: number } = {},
): Promise<OpenedEpoch> {
  const device = me();
  return exclusive(`jessdek-epoch:${device.userId}:${conversationId}`, async () => {
    for (let attempt = 0; ; attempt++) {
      const mine = (await call(MY_KEY_EPOCH, { conversationId })).myKeyEpoch;
      const { latest } = mine;
      const current = latest
        ? await (opened.get(id(conversationId, device.userId, latest.number)) ??
            open(conversationId, device.userId, latest.number, latest, false).catch(() => null))
        : null;
      const recipients = await recipientsFor(mine);
      if (current && stillCurrent(current, recipients, mine.sent, after)) return current;
      try {
        return await create(conversationId, mine.next, recipients);
      } catch (err) {
        // Another of this user's devices took the number: look again (and maybe use theirs).
        if (err instanceof DeviceError && err.code === 'CONFLICT' && attempt + 1 < ATTEMPTS)
          continue;
        throw err;
      }
    }
  });
}

// ---- History on a new device (CRYPTO.md §3, message encryption step 11) ----
//
// A device you sign in on wasn't sealed the older epochs, so it reads nothing of the past. One of
// your own other online devices re-wraps the epoch key for it and signs the envelope; the server
// only passes the request and the answer. See `apps/server/src/services/history.ts`.

/**
 * Asks this account's own other online devices for `place`'s key and waits for an answer that
 * checks out. `announcement` is the genuine, already-verified announcement, so an answer is only
 * accepted if its key matches the commitment the maker signed. Rejects with `NO_ENVELOPE` when
 * none answers in time (or none holds it), so the message reads as "sent before this device" — the
 * behaviour with a single browser and a sign-out, where there is no other device to help.
 */
function requestHistoryKey(place: EpochPlace, announcement: Announcement): Promise<Uint8Array> {
  return wsRequest(REQUEST_HISTORY, {
    conversationId: place.conversationId,
    ownerId: place.ownerId,
    epoch: place.epoch,
  }).then(
    ({ requestHistory: requestId }) =>
      new Promise<Uint8Array>((resolve, reject) => {
        const timer = setTimeout(() => {
          historyPending.delete(requestId);
          reject(new EpochError('NO_ENVELOPE'));
        }, HISTORY_WAIT_MS);
        historyPending.set(requestId, { place, announcement, resolve, reject, timer });
      }),
    // No live connection, or the request was refused: the message reads as "sent before this
    // device" (and is tried again after a trust change or a reload), never an error on screen.
    () => Promise.reject(new EpochError('NO_ENVELOPE')),
  );
}

/**
 * A `HistoryOffered` event: one of our own other devices answered a request of ours. Opens the
 * envelope against that device's key (one of this account's own trusted devices, from the trust
 * store), checks the key against the announcement's commitment, and resolves the waiting request.
 * A bad answer is ignored: another device may still answer.
 */
export async function onHistoryOffered(event: HistoryOfferedEvent): Promise<void> {
  const pending = historyPending.get(event.requestId);
  if (!pending) return;
  const { place, announcement } = pending;
  if (
    event.conversationId !== place.conversationId ||
    event.ownerId !== place.ownerId ||
    event.epoch !== place.epoch
  )
    return;
  const device = getDevice();
  if (!device || event.fromUserId !== device.userId) return;
  const { openHistoryEnvelope, matchesCommitment } = await import('./epochKeys');
  let key: Uint8Array;
  try {
    key = await openHistoryEnvelope(
      place,
      event.fromDeviceId,
      { userId: device.userId, deviceId: device.deviceId },
      fromBase64(event.envelope),
      fromBase64(event.signature),
      await historyKeyFor(device.userId, event.fromDeviceId),
      kemDecapsulate,
    );
  } catch {
    return;
  }
  if (!matchesCommitment(key, place, announcement)) {
    key.fill(0);
    return;
  }
  clearTimeout(pending.timer);
  historyPending.delete(event.requestId);
  pending.resolve(key);
}

/**
 * A `HistoryRequested` event: one of our own other devices asks us for an epoch key it wasn't
 * sealed (history on a new device). We answer only if it's one of our own trusted devices (with a
 * KEM key we checked) and we hold the key ourselves. We re-wrap it, sign the envelope, and send it.
 */
export async function onHistoryRequested(event: HistoryRequestedEvent): Promise<void> {
  const device = getDevice();
  if (!device || event.fromUserId !== device.userId) return;
  const requesterKem = await kemKeyFor(device.userId, event.fromDeviceId);
  if (!requesterKem) return; // not one of our own trusted devices (yet)
  const held = await heldEpochKey(event.conversationId, event.ownerId, event.epoch);
  if (!held) return; // we can't open it either: nothing to share
  const { sealHistoryEnvelope } = await import('./epochKeys');
  const { envelope, signature } = await sealHistoryEnvelope(
    {
      conversationId: held.conversationId,
      ownerId: held.ownerId,
      epoch: held.epoch,
      creatorDeviceId: held.creatorDeviceId,
    },
    device.deviceId,
    { userId: device.userId, deviceId: event.fromDeviceId, kemPublicKey: requesterKem },
    held.key,
    signMessage,
  );
  await wsRequest(SEND_HISTORY, {
    input: {
      requestId: event.requestId,
      toPeerId: event.fromPeerId,
      envelope: toBase64(envelope),
      signature: toBase64(signature),
    },
  }).catch(() => undefined);
}

/**
 * This device's copy of `place`'s key, if it has one and can open it — without asking anyone (a
 * helper must not start its own history request). Opens and caches it when not already open.
 */
async function heldEpochKey(
  conversationId: string,
  ownerId: string,
  epoch: number,
): Promise<OpenedEpoch | null> {
  const cached = opened.get(id(conversationId, ownerId, epoch));
  if (cached) return cached;
  try {
    const { keyEpoch } = await call(KEY_EPOCH, { conversationId, userId: ownerId, number: epoch });
    if (!keyEpoch) return null;
    return await open(conversationId, ownerId, epoch, keyEpoch, false);
  } catch {
    return null;
  }
}
