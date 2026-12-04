import { mediaAuth, ownParty } from '@/features/devices';
import { OPEN_RELAY } from '@/lib/gql';
import { secure, type Channel } from './channel';
import { CHUNK_BYTES } from './limits';
import { getPeerId } from './peerId';
import type { Party } from './secure';
import { authorizationFor, serve } from './serve';
import { wsRequest } from './wsRequest';

/**
 * The fallback when a direct connection can't be made (or "Hide my IP address" is on): both tabs
 * connect to /media-relay and the server pipes frames between them in memory.
 *
 * A relay frame is type(1) ‖ payload. What travels inside is sealed by the post-quantum
 * layer (secure.ts), on HTTPS and plain HTTP alike: the two browsers agree the key between
 * themselves, so the server never has it and only ever sees the handshake's public values and
 * ciphertext.
 */
const TEXT = 0;
const BINARY = 1;
const POLL_MS = 50;
const CONNECT_TIMEOUT_MS = 10_000;

const sockets = new Set<WebSocket>();
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function connect(relayId: string): Promise<WebSocket> {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const url = `${proto}://${location.host}/media-relay?relay=${encodeURIComponent(relayId)}&peer=${encodeURIComponent(getPeerId())}`;
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    sockets.add(ws);
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error('RELAY_TIMEOUT'));
    }, CONNECT_TIMEOUT_MS);
    ws.onopen = () => {
      clearTimeout(timer);
      resolve(ws);
    };
    ws.onerror = () => {
      clearTimeout(timer);
      reject(new Error('RELAY_FAILED'));
    };
    ws.addEventListener('close', () => sockets.delete(ws));
  });
}

/**
 * Wraps a relay socket as a Channel. Messages that arrive before a handler is set are queued, as
 * on a data channel.
 */
export function relayChannel(ws: WebSocket): Channel {
  let closed = false;
  let poll: ReturnType<typeof setInterval> | null = null;
  const early: (string | ArrayBuffer)[] = [];
  let handler: Channel['onmessage'] = null;

  const channel: Channel = {
    send(data) {
      if (closed || ws.readyState !== WebSocket.OPEN) throw new Error('closed');
      const body = typeof data === 'string' ? encoder.encode(data) : new Uint8Array(data);
      const frame = new Uint8Array(1 + body.length);
      frame[0] = typeof data === 'string' ? TEXT : BINARY;
      frame.set(body, 1);
      ws.send(frame);
      watchBuffer();
    },
    get bufferedAmount() {
      return ws.bufferedAmount;
    },
    bufferedAmountLowThreshold: 0,
    onbufferedamountlow: null,
    onmessage: null,
    onclose: null,
    maxMessageSize: CHUNK_BYTES,
    close() {
      // Frames already sent still go out before the close, as on a data channel.
      if (!closed) ws.close(1000);
    },
  };
  Object.defineProperty(channel, 'onmessage', {
    get: () => handler,
    set: (fn: Channel['onmessage']) => {
      handler = fn;
      while (fn && handler === fn && early.length) fn(early.shift()!);
    },
  });

  /** WebSockets have no bufferedamountlow event: poll while above the threshold. */
  function watchBuffer() {
    if (poll || channel.bufferedAmount <= channel.bufferedAmountLowThreshold) return;
    poll = setInterval(() => {
      if (channel.bufferedAmount > channel.bufferedAmountLowThreshold) return;
      clearInterval(poll!);
      poll = null;
      channel.onbufferedamountlow?.();
    }, POLL_MS);
  }

  function fail() {
    if (closed) return;
    closed = true;
    if (poll) clearInterval(poll);
    try {
      ws.close(1000);
    } catch {
      /* already closed */
    }
    channel.onclose?.();
  }

  ws.onmessage = (e: MessageEvent<ArrayBuffer | string>) => {
    if (closed) return;
    if (typeof e.data === 'string') return fail(); // the protocol is binary frames only
    const frame = new Uint8Array(e.data);
    if (frame.length < 1 || (frame[0] !== TEXT && frame[0] !== BINARY)) return fail();
    const body = frame.subarray(1);
    const data = frame[0] === TEXT ? decoder.decode(body) : body.slice().buffer;
    if (handler) handler(data);
    else early.push(data);
  };
  ws.addEventListener('close', fail);
  return channel;
}

/** Requester: ask the server for a relay to this holder, connect, and seal the channel. */
export async function openRelayChannel(
  requestId: string,
  holderPeerId: string,
  holder: Party,
): Promise<Channel> {
  const self = ownParty();
  if (!self) throw new Error('NO_DEVICE');
  const auth = mediaAuth(requestId, self, holder, 'requester');
  const { openRelay: relayId } = await wsRequest(OPEN_RELAY, { requestId, holderPeerId });
  return secure(relayChannel(await connect(relayId)), 'requester', auth);
}

/** Holder: the server says a requester we answered HAVE to wants the file through the relay. */
export async function onRelay(
  event: { requestId: string; fromPeerId: string },
  payload: { relayId?: unknown },
): Promise<void> {
  if (typeof payload.relayId !== 'string') return;
  const auth = authorizationFor(event.requestId, event.fromPeerId);
  const self = ownParty();
  if (!auth || !self) return;
  const requester = { userId: auth.requesterUserId, deviceId: auth.requesterDeviceId };
  try {
    const ws = await connect(payload.relayId);
    const channel = await secure(
      relayChannel(ws),
      'holder',
      mediaAuth(event.requestId, requester, self, 'holder'),
    );
    await serve(channel, event.fromPeerId, event.requestId);
  } catch {
    /* the requester will try someone else */
  }
}

export function closeAll(): void {
  for (const ws of sockets) ws.close(1000);
  sockets.clear();
}
