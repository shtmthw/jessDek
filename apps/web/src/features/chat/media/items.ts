import type { Attachment } from '@/lib/gql';
import type { MediaItem } from '@/lib/messages';
import type { MediaRef } from '@/features/media/downloads';
import type { PreparedAttachment } from '@/features/media/prepare';
import type { ShownFile } from '@/features/messages/open';
import type { TrayItem } from '@/features/media/trayStore';

/**
 * A server attachment as the timeline draws it. Its name, type, size in pixels and hashes are
 * sealed with it: `file` is what opening the message found (features/messages/open.ts). Until then
 * it is drawn as a blank 4:3 tile, which the real shape replaces.
 */
export function fromAttachment(a: Attachment, file?: ShownFile): MediaItem {
  return {
    key: a.id,
    kind: a.kind,
    width: file?.width ?? 4,
    height: file?.height ?? 3,
    durationMs: file?.durationMs ?? null,
    mimeType: file?.mimeType ?? '',
    name: file?.name ?? '',
    size: a.size,
    thumbhash: file?.thumbhash ?? null,
    attachmentId: a.id,
    digest: file?.digest,
    posterDigest: file?.posterDigest ?? null,
    posterSize: a.posterSize,
    posterMime: file?.posterMime ?? null,
  };
}

/**
 * Your own pending send, drawn from the files on this device (4:3 until their real size is known).
 * `prepared` arrives a moment after the tray item was taken, so it is passed in separately.
 */
export function fromTray(item: TrayItem, prepared?: PreparedAttachment): MediaItem {
  const p = prepared ?? item.prepared;
  return {
    key: item.localId,
    kind: item.kind,
    width: p?.width ?? 4,
    height: p?.height ?? 3,
    durationMs: p?.kind === 'VIDEO' ? p.durationMs : null,
    mimeType: p?.mimeType ?? item.source.type,
    name: p?.name ?? item.source.name,
    size: p?.size ?? item.source.size,
    thumbhash: p?.thumbhash,
    digest: p?.digest,
    posterDigest: p?.kind === 'VIDEO' ? p.poster.digest : null,
    posterSize: p?.kind === 'VIDEO' ? p.poster.size : null,
    posterMime: p?.kind === 'VIDEO' ? p.poster.mime : null,
    local: { previewUrl: p?.previewUrl ?? item.previewUrl, preparing: !p },
  };
}

/** What the download manager needs, once the item has a server id. */
export function toRef(item: MediaItem): MediaRef | null {
  if (!item.attachmentId || !item.digest) return null;
  return {
    id: item.attachmentId,
    digest: item.digest,
    size: item.size,
    mimeType: item.mimeType,
    posterDigest: item.posterDigest,
    posterSize: item.posterSize,
    posterMime: item.posterMime,
  };
}

/** The hash of the picture shown for an item: the photo itself, or a video's poster frame. */
export const imageDigest = (item: MediaItem) =>
  item.kind === 'VIDEO' ? (item.posterDigest ?? undefined) : item.digest;
