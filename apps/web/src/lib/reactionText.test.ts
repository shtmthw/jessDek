import { describe, expect, it } from 'vitest';
import type { ReactionPreview } from './gql';
import { reactionPreviewText } from './reactionText';

/** The reacted-to message as the server holds it: sealed. Its text comes from opening it. */
const sealed = (attachments: ReactionPreview['message']['attachments'] = []) => ({
  id: 'm1',
  conversationId: 'c1',
  senderDeviceId: 'd1',
  epoch: 1,
  sealedBody: 'AAAA',
  signature: 'AAAA',
  replyToId: null,
  sender: { id: 'alice' },
  attachments,
});
const file = (kind: 'IMAGE' | 'VIDEO') => ({
  id: 'a1',
  kind,
  size: 10,
  posterSize: kind === 'VIDEO' ? 5 : null,
  sealed: 'AAAA',
});
const reaction = (over: Partial<ReactionPreview> = {}): ReactionPreview => ({
  id: 'r_1',
  deviceId: 'd2',
  epoch: 1,
  sealedEmoji: 'AAAA',
  signature: 'AAAA',
  reactedAt: '2026-11-19T10:00:00.000Z',
  user: { id: 'bob', displayName: 'Bob Carter' },
  message: sealed(),
  ...over,
});

const HEART = '❤️';

describe('reactionPreviewText', () => {
  it('names who reacted, with the emoji and a quote', () => {
    expect(reactionPreviewText(reaction(), null, 'alice', HEART, 'see you at 7')).toBe(
      'Bob reacted ❤️ to “see you at 7”',
    );
    expect(
      reactionPreviewText(
        reaction({ user: { id: 'alice', displayName: 'Alice' } }),
        null,
        'alice',
        HEART,
        'see you at 7',
      ),
    ).toBe('You reacted ❤️ to “see you at 7”');
  });

  it('collapses whitespace and cuts long messages', () => {
    const text = reactionPreviewText(
      reaction(),
      null,
      'alice',
      HEART,
      'this   is a\nvery long message that goes on and on and on',
    )!;
    expect(text).toBe('Bob reacted ❤️ to “this is a very long message that goes…”');
  });

  it('describes media without a caption', () => {
    const media = (kind: 'IMAGE' | 'VIDEO' | null) =>
      reaction({ message: sealed(kind ? [file(kind)] : []) });
    expect(reactionPreviewText(media('IMAGE'), null, 'alice', HEART)).toBe(
      'Bob reacted ❤️ to a photo',
    );
    expect(reactionPreviewText(media('VIDEO'), null, 'alice', HEART)).toBe(
      'Bob reacted ❤️ to a video',
    );
    expect(reactionPreviewText(media(null), null, 'alice', HEART)).toBe(
      'Bob reacted ❤️ to a message',
    );
  });

  it('says nothing about the text until the message is opened', () => {
    // Step 5: the server holds only the sealed body; step 6 passes the opened text in.
    expect(reactionPreviewText(reaction(), null, 'alice', HEART)).toBe(
      'Bob reacted ❤️ to a message',
    );
  });

  it('says nothing when the reaction can’t be opened here', () => {
    expect(reactionPreviewText(reaction(), null, 'alice', undefined, 'see you at 7')).toBeNull();
  });

  it('says nothing without a reaction, or once a newer message has arrived', () => {
    expect(reactionPreviewText(null, null, 'alice', HEART)).toBeNull();
    expect(
      reactionPreviewText(reaction(), { createdAt: '2026-11-19T10:00:01.000Z' }, 'alice', HEART),
    ).toBeNull();
    expect(
      reactionPreviewText(reaction(), { createdAt: '2026-11-19T09:59:59.000Z' }, 'alice', HEART),
    ).not.toBeNull();
  });
});
