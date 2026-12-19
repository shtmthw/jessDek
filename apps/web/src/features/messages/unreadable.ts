import type { Unreadable } from './open';

/** What a bubble or a preview says in place of a message this browser can't show. */
export const unreadableText = (reason: Unreadable, name: string): string =>
  reason === 'PENDING'
    ? `Approve ${name}’s new device to read this`
    : reason === 'SIGNED_OUT'
      ? 'Sent from a device that’s no longer signed in'
      : reason === 'EARLIER'
        ? 'Sent before this device was set up'
        : reason === 'UNSHOWABLE'
          ? 'Couldn’t be shown'
          : 'Couldn’t be verified';
