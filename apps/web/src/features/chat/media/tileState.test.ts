import type { Download } from '@/features/media/downloads';
import type { MediaItem } from '@/lib/messages';
import { blockedBy, deriveView, pillText, viewerWaitingText } from './tileState';

const photo: MediaItem = {
  key: 'a',
  kind: 'IMAGE',
  width: 10,
  height: 10,
  mimeType: 'image/webp',
  name: 'p',
  size: 5,
  digest: 'p-digest',
};
const video: MediaItem = {
  ...photo,
  kind: 'VIDEO',
  digest: 'v-digest',
  posterDigest: 'poster-digest',
};
const dl = (status: Download['status'], progress = 0): Download => ({
  key: 'k',
  attachmentId: 'a',
  part: 'FILE',
  conversationId: 'c',
  status,
  progress,
});
const none = () => false;

describe('deriveView: photos', () => {
  it('walks through the download states', () => {
    expect(deriveView(photo, {}, none)).toMatchObject({ phase: 'idle', imageReady: false });
    expect(deriveView(photo, { image: dl('locating') }, none)).toMatchObject({
      phase: 'busy',
      progress: undefined,
    });
    expect(deriveView(photo, { image: dl('downloading', 0.4) }, none)).toMatchObject({
      phase: 'busy',
      progress: 0.4,
    });
    expect(deriveView(photo, { image: dl('ready') }, none)).toMatchObject({
      phase: 'ready',
      imageReady: true,
    });
    expect(deriveView(photo, { image: dl('unavailable') }, none).phase).toBe('unavailable');
    expect(deriveView(photo, { image: dl('failed') }, none).phase).toBe('failed');
  });
  it('is ready when the file is already on this device or is your own send', () => {
    expect(deriveView(photo, {}, (s) => s === 'p-digest').phase).toBe('ready');
    expect(
      deriveView({ ...photo, local: { previewUrl: 'blob:x', preparing: false } }, {}, none).phase,
    ).toBe('ready');
  });
  it('shows your own photo while it is being prepared', () => {
    expect(
      deriveView({ ...photo, local: { previewUrl: 'blob:x', preparing: true } }, {}, none),
    ).toMatchObject({
      phase: 'preparing',
      imageReady: true,
    });
  });
});

describe('deriveView: videos', () => {
  it('shows the poster, with play available before the file is here', () => {
    expect(deriveView(video, { image: dl('ready') }, none)).toMatchObject({
      phase: 'idle',
      imageReady: true,
    });
    expect(deriveView(video, {}, (s) => s === 'poster-digest')).toMatchObject({
      phase: 'idle',
      imageReady: true,
    });
  });
  it('waits on the poster first, then the file', () => {
    expect(deriveView(video, { image: dl('unavailable') }, none)).toMatchObject({
      phase: 'unavailable',
      imageReady: false,
    });
    expect(
      deriveView(video, { image: dl('ready'), file: dl('downloading', 0.5) }, none),
    ).toMatchObject({
      phase: 'busy',
      progress: 0.5,
      cancellable: true,
    });
    expect(deriveView(video, { image: dl('ready'), file: dl('locating') }, none).cancellable).toBe(
      true,
    );
    expect(deriveView(video, { image: dl('ready'), file: dl('unavailable') }, none).phase).toBe(
      'unavailable',
    );
    expect(deriveView(video, { image: dl('ready'), file: dl('ready') }, none).phase).toBe('ready');
  });
  it('carries the transport of the file download', () => {
    expect(
      deriveView(video, { image: dl('ready'), file: { ...dl('ready'), transport: 'relay' } }, none)
        .transport,
    ).toBe('relay');
  });
});

describe('pillText', () => {
  it('names the sender in a DM, and nobody in a group or for your own messages', () => {
    expect(pillText('unavailable', { dm: true, mine: false, firstName: 'Alice' })).toBe(
      'Waiting for Alice to come online',
    );
    expect(pillText('unavailable', { dm: false, mine: false, firstName: 'Alice' })).toBe(
      'Waiting for someone who has it',
    );
    expect(pillText('unavailable', { dm: true, mine: true, firstName: 'Bob' })).toBe(
      'Waiting for someone who has it',
    );
    expect(pillText('failed', { dm: true, mine: false, firstName: 'Alice' })).toBe(
      'Couldn’t load · Retry',
    );
  });
});

describe('waiting on a device key', () => {
  const waiting = (error?: string): Download => ({ ...dl('unavailable'), error });

  it('knows which errors are about devices', () => {
    expect(blockedBy(waiting('UNTRUSTED_DEVICE'))).toBe('untrusted');
    expect(blockedBy(waiting('NO_DEVICE'))).toBe('nodevice');
    expect(blockedBy(waiting())).toBeUndefined();
    expect(blockedBy(waiting('SOMETHING_ELSE'))).toBeUndefined();
    expect(blockedBy(undefined)).toBeUndefined();
    // Only a download that is waiting is blocked: a retry in flight is just busy.
    expect(blockedBy({ ...dl('locating'), error: 'UNTRUSTED_DEVICE' })).toBeUndefined();
  });

  it('puts the reason on a waiting photo, and only then', () => {
    expect(deriveView(photo, { image: waiting('UNTRUSTED_DEVICE') }, none)).toMatchObject({
      phase: 'unavailable',
      blocked: 'untrusted',
    });
    expect(deriveView(photo, { image: waiting('NO_DEVICE') }, none).blocked).toBe('nodevice');
    expect(deriveView(photo, { image: waiting() }, none).blocked).toBeUndefined();
    expect(deriveView(photo, { image: dl('ready') }, none).blocked).toBeUndefined();
    // Once the file is on this device, an old error means nothing.
    expect(
      deriveView(photo, { image: waiting('UNTRUSTED_DEVICE') }, (s) => s === 'p-digest').blocked,
    ).toBeUndefined();
  });

  it('puts the reason of the download that decides on a video', () => {
    // The poster is what is missing.
    expect(deriveView(video, { image: waiting('UNTRUSTED_DEVICE') }, none)).toMatchObject({
      phase: 'unavailable',
      blocked: 'untrusted',
    });
    // The poster is here; the file itself is what's waiting.
    expect(
      deriveView(video, { image: dl('ready'), file: waiting('UNTRUSTED_DEVICE') }, none).blocked,
    ).toBe('untrusted');
    // A stale poster error doesn't leak onto a tile that is only waiting for its file to be asked.
    expect(deriveView(video, { image: dl('ready') }, none).blocked).toBeUndefined();
  });

  it('says why, in words', () => {
    const dm = { dm: true, mine: false, firstName: 'Alice' };
    expect(pillText('unavailable', dm, 'untrusted')).toBe('Approve Alice’s new device to get this');
    expect(pillText('unavailable', { ...dm, dm: false }, 'untrusted')).toBe(
      'Approve a new device to get this',
    );
    expect(pillText('unavailable', { ...dm, mine: true }, 'untrusted')).toBe(
      'Approve your other device in Settings to get this',
    );
    expect(pillText('unavailable', dm, 'nodevice')).toBe('This device is still setting up its key');
    // No reason: the old wording.
    expect(pillText('unavailable', dm)).toBe('Waiting for Alice to come online');
    // A failure is a failure, whatever else is true.
    expect(pillText('failed', dm, 'untrusted')).toBe('Couldn’t load · Retry');
  });

  it('says why in the viewer too', () => {
    expect(viewerWaitingText('untrusted', 'Alice')).toBe(
      'Alice’s device isn’t approved yet. Approve it in the chat, then try again.',
    );
    expect(viewerWaitingText('nodevice', 'Alice')).toContain('setting up its key');
    expect(viewerWaitingText(undefined, 'Alice')).toBe(
      'Alice isn’t online right now. It will load when they’re back.',
    );
  });
});
