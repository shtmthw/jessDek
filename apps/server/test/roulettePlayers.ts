import { WebSocket } from 'ws';
import { expect } from 'vitest';
import { signGuest } from '../src/services/guests.js';

/** Browsers on /roulette-live, for the tests that play Roulette over real sockets. */

export type Message = Record<string, any> & { type: string };

/** One browser on /roulette-live. */
export interface Player {
  ws: WebSocket;
  /** Every JSON message, in order. */
  got: Message[];
  /** Every frame passed on from the other person. */
  frames: Buffer[];
  closed: Promise<number>;
  say(message: unknown): void;
  /** Waits for a message of this type that no earlier call returned. */
  hears(type: string, ms?: number): Promise<Message>;
}

export const guestCookie = async (id?: string) => `rt_guest=${await signGuest(id)}`;

export const HELLO = Buffer.alloc(1667, 1);
export const ACCEPT = Buffer.alloc(1667, 2);
export const READY = Buffer.alloc(272, 3);

/** `port` is asked for on every connection: the server isn't up yet when a test file loads. */
export function players(port: () => number) {
  /** Every socket opened, for the test to close. */
  const open: WebSocket[] = [];

  function connect(cookie: string, headers: Record<string, string> = {}) {
    return new Promise<Player | { status: number }>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port()}/roulette-live`, {
        headers: { cookie, ...headers },
      });
      open.push(ws);
      const got: Message[] = [];
      const frames: Buffer[] = [];
      const heard = new Set<Message>();
      const closed = new Promise<number>((done) => ws.on('close', (code) => done(code)));
      ws.on('message', (data, isBinary) => {
        if (isBinary) frames.push(data as Buffer);
        else got.push(JSON.parse(String(data)) as Message);
      });
      ws.on('unexpected-response', (_req, res) => resolve({ status: res.statusCode! }));
      ws.on('error', () => undefined);
      ws.on('open', () =>
        resolve({
          ws,
          got,
          frames,
          closed,
          say: (message) => ws.send(JSON.stringify(message)),
          hears: async (type, ms = 3000) => {
            const next = () => got.find((m) => m.type === type && !heard.has(m));
            await expect.poll(next, { timeout: ms, interval: 5 }).toBeDefined();
            const message = next()!;
            heard.add(message);
            return message;
          },
        }),
      );
    });
  }

  async function join(cookie: string, headers: Record<string, string> = {}): Promise<Player> {
    const p = await connect(cookie, headers);
    if ('status' in p) throw new Error(`refused: ${p.status}`);
    p.say({ type: 'join', adult: true, avatar: '{"hair":"bob"}', color: '#112233' });
    return p;
  }

  /** Two players matched; `a` waited longer. */
  async function matched(cookieA?: string, cookieB?: string) {
    const a = await join(cookieA ?? (await guestCookie()));
    await a.hears('waiting');
    const b = await join(cookieB ?? (await guestCookie()));
    return { a, b, ma: await a.hears('matched'), mb: await b.hears('matched') };
  }

  /** …and their handshake passed, so the chat is on. */
  async function chatting(cookieA?: string, cookieB?: string) {
    const m = await matched(cookieA, cookieB);
    await handshake(m.a, m.b);
    return m;
  }
  async function handshake(a: Player, b: Player) {
    const [fa, fb] = [a.frames.length, b.frames.length];
    a.ws.send(HELLO);
    await expect.poll(() => b.frames.length).toBe(fb + 1);
    b.ws.send(ACCEPT);
    await expect.poll(() => a.frames.length).toBe(fa + 1);
    a.ws.send(READY);
    await expect.poll(() => b.frames.length).toBe(fb + 2);
  }

  return { open, connect, join, matched, chatting, handshake };
}
