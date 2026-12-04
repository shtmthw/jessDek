import type { Download } from '@/features/media/downloads';
import type { MediaItem } from '@/lib/messages';

/** What a tile should show, worked out from the item and its downloads (MEDIA_PLAN.md §8.3). */
export type Phase = 'preparing' | 'idle' | 'busy' | 'ready' | 'unavailable' | 'failed';

/**
 * Why a file can't come over right now when it's down to the device keys rather than to nobody
 * being online: every holder's device is one this browser hasn't approved ('untrusted'), or this
 * browser has no device key yet ('nodevice').
 */
export type Blocked = 'untrusted' | 'nodevice';

export interface TileView {
  phase: Phase;
  /** The picture itself (not just the blur) can be drawn. */
  imageReady: boolean;
  /** 0–1 once bytes are arriving; undefined while locating or connecting. */
  progress?: number;
  /** A video download in progress can be cancelled with ×. */
  cancellable: boolean;
  transport?: Download['transport'];
  /** Set with the 'unavailable' phase when the reason is a device (see `Blocked`). */
  blocked?: Blocked;
}

const BUSY = new Set<Download['status']>(['queued', 'locating', 'connecting', 'downloading']);

function fromDownload(d: Download | undefined): Phase {
  if (!d || d.status === 'idle') return 'idle';
  if (d.status === 'ready') return 'ready';
  if (d.status === 'unavailable') return 'unavailable';
  if (d.status === 'failed') return 'failed';
  return 'busy';
}

/** The device-key reason behind a download that is waiting, if that's what it's waiting on. */
export function blockedBy(d: Download | undefined): Blocked | undefined {
  if (d?.status !== 'unavailable') return undefined;
  if (d.error === 'UNTRUSTED_DEVICE') return 'untrusted';
  if (d.error === 'NO_DEVICE') return 'nodevice';
  return undefined;
}

export function deriveView(
  item: MediaItem,
  dl: { image?: Download; file?: Download },
  has: (digest: string) => boolean,
): TileView {
  const local = item.local;
  if (local?.preparing)
    return { phase: 'preparing', imageReady: Boolean(local.previewUrl), cancellable: false };

  if (item.kind === 'IMAGE') {
    const done = Boolean(local) || (item.digest ? has(item.digest) : false);
    const phase = done ? 'ready' : fromDownload(dl.image);
    return {
      phase,
      imageReady: phase === 'ready',
      progress: dl.image?.status === 'downloading' ? dl.image.progress : undefined,
      cancellable: false,
      transport: dl.image?.transport,
      blocked: phase === 'unavailable' ? blockedBy(dl.image) : undefined,
    };
  }

  // Video: the poster frame is the picture; the file itself is what the play button needs.
  const posterReady =
    Boolean(local?.previewUrl) ||
    (item.posterDigest ? has(item.posterDigest) : false) ||
    dl.image?.status === 'ready';
  const fileReady =
    Boolean(local) || (item.digest ? has(item.digest) : false) || dl.file?.status === 'ready';
  let phase: Phase;
  // The download that decides what the tile shows (and so why it is waiting, if it is).
  let deciding: Download | undefined;
  if (fileReady) phase = 'ready';
  else if (dl.file && dl.file.status !== 'idle') phase = fromDownload((deciding = dl.file));
  else if (!posterReady) phase = fromDownload((deciding = dl.image));
  else phase = 'idle';
  const fileBusy = dl.file ? BUSY.has(dl.file.status) : false;
  return {
    phase,
    imageReady: posterReady,
    progress: dl.file?.status === 'downloading' ? dl.file.progress : undefined,
    cancellable: fileBusy,
    transport: dl.file?.transport ?? dl.image?.transport,
    blocked: phase === 'unavailable' ? blockedBy(deciding) : undefined,
  };
}

/** The text of the pill shown over a bubble whose media can't load right now. */
export function pillText(
  phase: 'unavailable' | 'failed',
  who: { dm: boolean; mine: boolean; firstName: string },
  blocked?: Blocked,
): string {
  if (phase === 'failed') return 'Couldn’t load · Retry';
  if (blocked === 'nodevice') return 'This device is still setting up its key';
  if (blocked === 'untrusted')
    return who.mine
      ? 'Approve your other device in Settings to get this'
      : who.dm
        ? `Approve ${who.firstName}’s new device to get this`
        : 'Approve a new device to get this';
  return who.dm && !who.mine
    ? `Waiting for ${who.firstName} to come online`
    : 'Waiting for someone who has it';
}

/** What the viewer says in place of a photo or video that is waiting. */
export function viewerWaitingText(blocked: Blocked | undefined, firstName: string): string {
  if (blocked === 'untrusted')
    return `${firstName}’s device isn’t approved yet. Approve it in the chat, then try again.`;
  if (blocked === 'nodevice')
    return 'This device is still setting up its key. It will load in a moment.';
  return `${firstName} isn’t online right now. It will load when they’re back.`;
}
