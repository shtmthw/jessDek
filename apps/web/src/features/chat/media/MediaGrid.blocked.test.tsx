import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Download } from '@/features/media/downloads';
import type { MediaItem } from '@/lib/messages';
import { MediaGrid } from './MediaGrid';

/**
 * Tiles whose photo can't come over because of a device key say why (CNSA_PLAN.md §5), instead of
 * looking stuck: what the download manager reports is turned into words on the tile and its pill.
 */
const downloads = vi.hoisted(() => ({ current: [] as Array<Download | undefined> }));
vi.mock('@/features/media/downloads', () => ({
  useDownloads: () => downloads.current,
  ensure: vi.fn(),
  cancel: vi.fn(),
  PRIORITY: { viewer: 100, onScreen: 50, prefetch: 10 },
}));

const photo: MediaItem = {
  key: 'a1',
  kind: 'IMAGE',
  width: 40,
  height: 30,
  mimeType: 'image/webp',
  name: 'p.webp',
  size: 1000,
  attachmentId: 'a1',
  digest: 'd'.repeat(96),
};
const video: MediaItem = {
  ...photo,
  key: 'v1',
  kind: 'VIDEO',
  attachmentId: 'v1',
  digest: 'e'.repeat(96),
  posterDigest: 'f'.repeat(96),
  posterSize: 100,
  posterMime: 'image/webp',
  durationMs: 2000,
};
const waiting = (error?: string, part: 'FILE' | 'POSTER' = 'FILE'): Download => ({
  key: 'k',
  attachmentId: 'a1',
  part,
  conversationId: 'c1',
  status: 'unavailable',
  progress: 0,
  error,
});

const draw = (items: MediaItem[], who = { dm: true, mine: false, firstName: 'Alice' }) =>
  render(
    <MediaGrid
      items={items}
      conversationId="c1"
      who={who}
      senderName="Alice"
      onOpen={() => undefined}
    />,
  );

beforeEach(() => {
  downloads.current = [];
});

describe('MediaGrid: why a tile is waiting', () => {
  it('says to approve the sender’s new device', () => {
    downloads.current = [waiting('UNTRUSTED_DEVICE')];
    draw([photo]);
    expect(
      screen.getByRole('button', { name: 'Approve Alice’s new device to get this' }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'photo, approve alice’s new device to get this' }),
    ).toHaveAttribute('data-phase', 'unavailable');
  });

  it('doesn’t name anyone in a group', () => {
    downloads.current = [waiting('UNTRUSTED_DEVICE')];
    draw([photo], { dm: false, mine: false, firstName: 'Alice' });
    expect(
      screen.getByRole('button', { name: 'Approve a new device to get this' }),
    ).toBeInTheDocument();
  });

  it('sends you to Settings for your own other device', () => {
    downloads.current = [waiting('UNTRUSTED_DEVICE')];
    draw([photo], { dm: true, mine: true, firstName: 'Alice' });
    expect(
      screen.getByRole('button', { name: 'Approve your other device in Settings to get this' }),
    ).toBeInTheDocument();
  });

  it('says this device is still setting up its key', () => {
    downloads.current = [waiting('NO_DEVICE')];
    draw([photo]);
    expect(
      screen.getByRole('button', { name: 'This device is still setting up its key' }),
    ).toBeInTheDocument();
    expect(screen.queryByText(/come online/)).toBeNull();
  });

  it('keeps the old words when nothing about devices is wrong', () => {
    downloads.current = [waiting()];
    draw([photo]);
    expect(
      screen.getByRole('button', { name: 'Waiting for Alice to come online' }),
    ).toBeInTheDocument();
  });

  it('explains a video whose poster is held back', () => {
    // keys are [poster, file] for a video
    downloads.current = [waiting('UNTRUSTED_DEVICE', 'POSTER'), undefined];
    draw([video]);
    expect(
      screen.getByRole('button', { name: 'Approve Alice’s new device to get this' }),
    ).toBeInTheDocument();
  });

  it('puts one pill on an album, with the reason of the first stuck tile', () => {
    downloads.current = [waiting('UNTRUSTED_DEVICE'), waiting('UNTRUSTED_DEVICE')];
    draw([photo, { ...photo, key: 'a2', attachmentId: 'a2', digest: 'c'.repeat(96) }]);
    expect(screen.getAllByText('Approve Alice’s new device to get this')).toHaveLength(1);
  });
});
