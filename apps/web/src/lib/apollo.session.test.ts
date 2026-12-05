import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/features/devices', () => ({
  deviceIdForConnection: async () => null,
  onConnectionAck: async () => false,
}));
vi.mock('@/features/media/peerId', () => ({ getPeerId: () => 'peer' }));

const { client, sessionEndedCheck } = await import('./apollo');
const { onSignOut } = await import('./sessionHooks');

/**
 * When the server closes the socket with 4401/4403, the page asks who it is. Only a server that
 * says "nobody" makes it wipe this browser (HARDENING.md §1); a network failure must not.
 */
describe('sessionEndedCheck', () => {
  const wiped = vi.fn();
  const off = onSignOut(wiped);
  afterEach(() => {
    vi.restoreAllMocks();
    wiped.mockClear();
  });
  afterAll(() => off());

  const signedIn = () =>
    vi.spyOn(client, 'readQuery').mockReturnValue({ me: { id: 'u1' } } as never);
  const serverSays = (me: unknown) =>
    vi.spyOn(client, 'query').mockResolvedValue({ data: { me } } as never);

  it('wipes this browser when the server says the session is gone', async () => {
    signedIn();
    const asked = serverSays(null);
    await sessionEndedCheck();
    expect(asked).toHaveBeenCalledWith(expect.objectContaining({ fetchPolicy: 'network-only' }));
    expect(wiped).toHaveBeenCalledTimes(1);
  });

  it('control: keeps everything when the server still knows us', async () => {
    signedIn();
    serverSays({ id: 'u1' });
    await sessionEndedCheck();
    expect(wiped).not.toHaveBeenCalled();
  });

  it('keeps everything when offline (the next connection asks again)', async () => {
    signedIn();
    vi.spyOn(client, 'query').mockRejectedValue(new Error('Failed to fetch'));
    await sessionEndedCheck();
    expect(wiped).not.toHaveBeenCalled();
  });

  it('does nothing when already signed out here', async () => {
    vi.spyOn(client, 'readQuery').mockReturnValue({ me: null } as never);
    const asked = serverSays(null);
    await sessionEndedCheck();
    expect(asked).not.toHaveBeenCalled();
    expect(wiped).not.toHaveBeenCalled();
  });
});
