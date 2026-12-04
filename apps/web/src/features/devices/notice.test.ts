import { describe, expect, it } from 'vitest';
import { ownDeviceNotice } from './notice';

describe('ownDeviceNotice', () => {
  it('tells you about a new device on your own account', () => {
    expect(ownDeviceNotice({ id: 'd2', userId: 'me' }, 'me', 'd1')).toEqual({
      title: 'New device on your account',
      description: expect.stringContaining('remove it in Settings'),
      action: 'Review',
    });
  });

  it('says what is held back until you approve it', () => {
    expect(ownDeviceNotice({ id: 'd2', userId: 'me' }, 'me', 'd1')?.description).toContain(
      'until you approve it',
    );
  });

  it('stays quiet about other people’s devices', () => {
    expect(ownDeviceNotice({ id: 'b2', userId: 'bob' }, 'me', 'd1')).toBeNull();
  });

  it('stays quiet about this browser’s own key being made', () => {
    expect(ownDeviceNotice({ id: 'd1', userId: 'me' }, 'me', 'd1')).toBeNull();
  });

  it('still tells you while this browser has no key of its own to compare', () => {
    expect(ownDeviceNotice({ id: 'd2', userId: 'me' }, 'me', null)).not.toBeNull();
    expect(ownDeviceNotice({ id: 'd2', userId: 'me' }, 'me', undefined)).not.toBeNull();
  });
});
