import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A page that (re)loads can fetch its messages a moment before its live subscription is up, and
 * the server can store and publish a message in that gap. Nobody hears the live event, and the
 * message is missing from the list until the next fetch. So the socket coming up always fetches
 * the chat list and the open chat again — on the very first connection too, not only a reconnect
 * (apollo.ts, `on.connected`).
 */

interface SocketOptions {
  on?: { connected?: (socket: unknown, payload: unknown) => void };
}
let socketOptions: SocketOptions = {};

vi.mock('graphql-ws', () => ({
  createClient: (opts: SocketOptions) => {
    socketOptions = opts;
    return {
      on: () => () => {},
      subscribe: () => () => {},
      dispose: async () => {},
      terminate: () => {},
    };
  },
}));
vi.mock('@/features/devices', () => ({
  deviceIdForConnection: async () => null,
  onConnectionAck: async () => false,
}));
vi.mock('@/features/media/peerId', () => ({ getPeerId: () => 'peer' }));

const { client } = await import('./apollo');
const { setConnectionState } = await import('./connection');

describe('the live socket coming up', () => {
  beforeEach(() => {
    // A fresh page: nothing has connected yet, so this is the first connection.
    setConnectionState('idle');
    vi.restoreAllMocks();
  });

  it('fetches the chat list and the open chat again on the very first connection', () => {
    const refetch = vi.spyOn(client, 'refetchQueries').mockResolvedValue([]);
    setConnectionState('connecting');
    socketOptions.on!.connected!({}, { device: 'ok' });
    expect(refetch).toHaveBeenCalledWith({ include: ['Conversations', 'Messages'] });
  });
});
