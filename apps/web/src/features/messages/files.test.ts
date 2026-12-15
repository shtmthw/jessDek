// @vitest-environment node
import type { Openable } from './open';

/**
 * Finding the hash of a file for a media request (files.ts). The server doesn't have it: it comes
 * from the holder's own opened copy of the message. What must hold: it is given only for the chat
 * the request is for, and a message fetched for it is checked and opened like any other.
 */

const world = vi.hoisted(() => ({
  opened: new Map<
    string,
    { conversationId: string; file: { digest: string; posterDigest: string | null } }
  >(),
  fetched: [] as string[],
  fetchFails: false,
  opens: [] as [string, string][],
  /** The chat the fetched message really opens for, whatever the caller asked. */
  openAs: null as string | null,
}));

vi.mock('./open', () => ({
  openedFile: (id: string) => world.opened.get(id),
  openStored: async (conversationId: string, m: Openable) => {
    world.opens.push([conversationId, m.id]);
    // Opening a message makes its files known, as the real one does.
    world.opened.set('att-new', {
      conversationId: world.openAs ?? conversationId,
      file: { digest: 'd'.repeat(96), posterDigest: null },
    });
  },
}));
vi.mock('@/features/devices/api', () => ({
  call: async (_doc: unknown, v: { attachmentId: string }) => {
    world.fetched.push(v.attachmentId);
    if (world.fetchFails) throw new Error('offline');
    return { messageOfAttachment: { id: 'm_9' } };
  },
}));

const { attachmentDigest } = await import('./files');

beforeEach(() => {
  world.opened.clear();
  world.fetched = [];
  world.fetchFails = false;
  world.opens = [];
  world.openAs = null;
});

describe('the hash of a file, for a media request', () => {
  it('comes from the message this browser already opened, without asking the server', async () => {
    world.opened.set('att-1', {
      conversationId: 'chat',
      file: { digest: 'a'.repeat(96), posterDigest: 'p'.repeat(96) },
    });
    expect(await attachmentDigest('chat', 'att-1', 'FILE')).toBe('a'.repeat(96));
    expect(world.fetched).toEqual([]);
  });

  it('answers a poster request with the poster’s hash, not the file’s, and nothing for a photo', async () => {
    world.opened.set('att-v', {
      conversationId: 'chat',
      file: { digest: 'a'.repeat(96), posterDigest: 'p'.repeat(96) },
    });
    world.opened.set('att-p', {
      conversationId: 'chat',
      file: { digest: 'b'.repeat(96), posterDigest: null },
    });
    expect(await attachmentDigest('chat', 'att-v', 'POSTER')).toBe('p'.repeat(96));
    expect(await attachmentDigest('chat', 'att-v', 'FILE')).toBe('a'.repeat(96));
    expect(await attachmentDigest('chat', 'att-p', 'POSTER')).toBeUndefined();
  });

  it('fails: for a file of another chat than the one the request names', async () => {
    world.opened.set('att-1', {
      conversationId: 'other-chat',
      file: { digest: 'a'.repeat(96), posterDigest: null },
    });
    expect(await attachmentDigest('chat', 'att-1', 'FILE')).toBeUndefined();
  });

  it('fetches a message it hasn’t opened, and opens it for the chat the request names', async () => {
    expect(await attachmentDigest('chat', 'att-new', 'FILE')).toBe('d'.repeat(96));
    expect(world.fetched).toEqual(['att-new']);
    expect(world.opens).toEqual([['chat', 'm_9']]);
  });

  it('fails: the server can’t be reached, or the message doesn’t open for that chat', async () => {
    world.fetchFails = true;
    expect(await attachmentDigest('chat', 'att-new', 'FILE')).toBeUndefined();
    world.fetchFails = false;
    // It opened, but as a message of another chat than the one the request names.
    world.openAs = 'chat';
    expect(await attachmentDigest('another', 'att-new', 'FILE')).toBeUndefined();
  });
});
