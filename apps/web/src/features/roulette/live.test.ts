import { resetOutdated } from '@/lib/outdated';
import { AWAY_MS, createLive, REPORT_FOR_MS, type Live } from './live';
import * as session from './session';

/**
 * The browser's side of Roulette against a small stand-in for the server (apps/server/src/roulette.ts:
 * the same messages, the same order), with the real encryption between the two tabs.
 */

type Json = Record<string, any>;

class FakeSocket {
  readyState = 0;
  binaryType = '';
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string | ArrayBuffer }) => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  /** What this browser told the server. */
  said: Json[] = [];
  frames: Uint8Array[] = [];
  constructor(private server: FakeServer) {}
  send(data: string | Uint8Array): void {
    if (this.readyState !== 1) throw new Error('not open');
    // Sent bytes arrive later, in order, as over a network.
    const copy = typeof data === 'string' ? data : data.slice();
    queueMicrotask(() => {
      if (typeof copy === 'string') {
        this.said.push(JSON.parse(copy) as Json);
        this.server.hears(this, JSON.parse(copy) as Json);
      } else {
        this.frames.push(copy);
        this.server.passes(this, copy);
      }
    });
  }
  close(code = 1000): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.server.gone(this);
    this.onclose?.({ code });
  }
  hear(message: Json): void {
    if (this.readyState === 1) this.onmessage?.({ data: JSON.stringify(message) });
  }
}

class FakeServer {
  line: FakeSocket[] = [];
  pairs = new Map<FakeSocket, FakeSocket>();
  matches = 0;
  takesReports = true;
  /** Turned off to test what the browser does while nobody answers. */
  matching = true;
  connect = (): FakeSocket => {
    const s = new FakeSocket(this);
    queueMicrotask(() => {
      s.readyState = 1;
      s.onopen?.();
    });
    return s;
  };
  hears(s: FakeSocket, m: Json): void {
    if (m.type === 'report')
      return s.hear({ type: 'reported', matchId: m.matchId, ok: this.takesReports });
    this.part(s);
    if (m.type === 'leave') return;
    this.line.push(s);
    s.hear({ type: 'waiting', online: this.line.length + this.pairs.size });
    if (this.matching && this.line.length >= 2) this.match(this.line.shift()!, this.line.shift()!);
  }
  match(a: FakeSocket, b: FakeSocket): void {
    this.line = this.line.filter((s) => s !== a && s !== b);
    this.pairs.set(a, b).set(b, a);
    const matchId = `match-${++this.matches}`;
    const look = (name: string) => ({ name, avatar: null, color: '#112233' });
    a.hear({
      type: 'matched',
      matchId,
      seat: 'a',
      you: look('Sunny Otter'),
      them: look('Bold Yak'),
    });
    b.hear({
      type: 'matched',
      matchId,
      seat: 'b',
      you: look('Bold Yak'),
      them: look('Sunny Otter'),
    });
  }
  passes(from: FakeSocket, frame: Uint8Array): void {
    this.pairs.get(from)?.onmessage?.({ data: frame.slice().buffer as ArrayBuffer });
  }
  part(s: FakeSocket): void {
    this.line = this.line.filter((x) => x !== s);
    const other = this.pairs.get(s);
    this.pairs.delete(s);
    if (!other) return;
    this.pairs.delete(other);
    other.hear({ type: 'ended', why: 'left' });
  }
  gone(s: FakeSocket): void {
    this.part(s);
  }
}

const LOOK = { avatar: null, color: '#abcdef' };
let server: FakeServer;
const lives: Live[] = [];

function tab(extra: Partial<Parameters<typeof createLive>[0]> = {}) {
  const sockets: FakeSocket[] = [];
  const live = createLive({
    connect: () => {
      const s = server.connect();
      sockets.push(s);
      return s as unknown as WebSocket;
    },
    admit: () => Promise.resolve(),
    loadSession: () => Promise.resolve(session),
    ...extra,
  });
  lives.push(live);
  return {
    live,
    /** The newest connection. */
    socket: () => sockets.at(-1)!,
    sockets,
    phase: () => live.snapshot().phase,
    texts: () => live.snapshot().lines.map((l) => `${l.mine ? 'me' : 'them'}: ${l.text}`),
  };
}
type Tab = ReturnType<typeof tab>;

const until = (what: () => unknown, value: unknown) =>
  expect.poll(what, { interval: 5, timeout: 3000 }).toEqual(value);

async function chatting(extraA = {}, extraB = {}) {
  const a = tab(extraA);
  const b = tab(extraB);
  await a.live.start(LOOK);
  await until(a.phase, 'waiting');
  await b.live.start(LOOK);
  await until(() => [a.phase(), b.phase()], ['chat', 'chat']);
  return { a, b };
}
const hidden = (is: boolean) => {
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(is ? 'hidden' : 'visible');
  document.dispatchEvent(new Event('visibilitychange'));
};

beforeEach(() => {
  server = new FakeServer();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  lives.splice(0).forEach((l) => l.destroy());
  resetOutdated();
});

describe('waiting and chatting', () => {
  it('loads the encryption before it joins, says 18 or over, and chats', async () => {
    const order: string[] = [];
    const onMatch = vi.fn();
    const a = tab({
      admit: async () => void order.push('admit'),
      loadSession: async () => (order.push('load'), session),
      onMatch,
    });
    await a.live.start(LOOK);
    expect(order).toEqual(['load', 'admit']);
    await until(a.phase, 'waiting');
    expect(a.socket().said).toEqual([{ type: 'join', adult: true, ...LOOK }]);
    expect(a.live.snapshot().online).toBe(1);
    const b = tab();
    await b.live.start(LOOK);
    await until(() => [a.phase(), b.phase()], ['chat', 'chat']);
    expect(onMatch).toHaveBeenCalledTimes(1);
    expect(a.live.snapshot().chat).toMatchObject({ seat: 'a', them: { name: 'Bold Yak' } });

    expect(a.live.send('hi')).toBe('sent');
    b.live.typing();
    await until(() => a.live.snapshot().typing, true);
    b.live.send('hello');
    await until(a.texts, ['me: hi', 'them: hello']);
    expect(a.live.snapshot().typing).toBe(false);
    await until(b.texts, ['them: hi', 'me: hello']);
  });

  it('gets the last words through when someone says something and presses Next at once', async () => {
    const { a, b } = await chatting();
    server.matching = false;
    a.live.send('bye!');
    a.live.send('really, bye');
    void a.live.next();
    await until(b.phase, 'ended');
    expect(b.texts()).toEqual(['them: bye!', 'them: really, bye']);
    expect(b.live.snapshot().why).toBe('left');
    await until(a.phase, 'waiting');
    expect(a.live.snapshot().lines).toEqual([]);
    expect(a.live.snapshot().chat).toBeNull();
    // The other keeps the chat to read until they move on themselves.
    await b.live.next();
    expect(b.live.snapshot().lines).toEqual([]);
  });

  it('gets them through when someone presses Leave at once too', async () => {
    const { a, b } = await chatting();
    a.live.send('bye!');
    await a.live.leave();
    expect(a.live.snapshot()).toMatchObject({ phase: 'start', notice: null, lines: [] });
    await until(b.phase, 'ended');
    expect(b.texts()).toEqual(['them: bye!']);
  });

  it('never shows one chat’s words in the next', async () => {
    const { a, b } = await chatting();
    const c = tab();
    a.live.send('for b only');
    void a.live.next();
    await until(b.phase, 'ended');
    b.live.send('too late'); // ignored: the chat is over
    await c.live.start(LOOK);
    await until(() => [a.phase(), c.phase()], ['chat', 'chat']);
    expect(c.texts()).toEqual([]);
    expect(a.texts()).toEqual([]);
    c.live.send('new here');
    await until(a.texts, ['them: new here']);
    expect(b.texts()).toEqual(['them: for b only']);
  });

  it('keeps under the server’s frame limit instead of being cut off', async () => {
    const { a, b } = await chatting();
    const results = Array.from({ length: 40 }, (_, i) => a.live.send(`line ${i}`));
    const sent = results.filter((r) => r === 'sent').length;
    expect(sent).toBe(28); // with HELLO and `ready`: 30
    expect(results.at(-1)).toBe('too-fast');
    expect(a.texts()).toHaveLength(sent); // what wasn't sent isn't shown as sent
    await until(() => b.texts().length, sent);
    const frames = a.socket().frames.length;
    a.live.typing();
    await new Promise((r) => setTimeout(r, 30));
    expect(a.socket().frames).toHaveLength(frames);
  });

  it('makes game messages wait for room, in order, rather than lose one', async () => {
    const got: string[] = [];
    const { a } = await chatting({}, { onGame: (body: string) => void got.push(body) });
    for (let i = 0; i < 40; i++) a.live.send(`line ${i}`); // no room left for text
    const moves = Array.from({ length: 12 }, (_, i) => `move ${i}`);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    for (const m of moves) expect(a.live.sendGame(m)).toBe(true);
    const frames = () => a.socket().frames.length;
    vi.useRealTimers();
    await until(frames, 38); // under the server's 40, with what games may use on top
    expect(a.live.send('still too fast')).toBe('too-fast');
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 11_000);
    expect(a.live.sendGame('last')).toBe(true);
    await until(() => got, [...moves, 'last']);
  });

  it('sends one typing frame for a burst of keystrokes', async () => {
    const { b } = await chatting();
    const before = b.socket().frames.length;
    for (let i = 0; i < 10; i++) b.live.typing();
    await until(() => b.socket().frames.length, before + 1);
  });
});

describe('when a match doesn’t work out', () => {
  it('goes back to waiting when the server says so, and forgets the match', async () => {
    const a = tab();
    server.matching = false;
    await a.live.start(LOOK);
    await until(a.phase, 'waiting');
    const look = { name: 'x', avatar: null, color: '#112233' };
    a.socket().hear({ type: 'matched', matchId: 'm', seat: 'a', you: look, them: look });
    expect(a.phase()).toBe('connecting');
    a.socket().hear({ type: 'waiting', online: 3 });
    expect(a.live.snapshot()).toMatchObject({ phase: 'waiting', online: 3, chat: null });
    // A late answer to the old match is nobody's.
    a.socket().onmessage!({ data: new ArrayBuffer(1667) });
    await new Promise((r) => setTimeout(r, 20));
    expect(a.phase()).toBe('waiting');
  });

  it('moves on by itself when the handshake is broken', async () => {
    const a = tab();
    server.matching = false;
    await a.live.start(LOOK);
    await until(a.phase, 'waiting');
    const look = { name: 'x', avatar: null, color: '#112233' };
    a.socket().hear({ type: 'matched', matchId: 'm', seat: 'b', you: look, them: look });
    a.socket().onmessage!({ data: new ArrayBuffer(1667) });
    await until(() => a.socket().said.at(-1), { type: 'next' });
    await until(a.phase, 'waiting');
  });

  it('stops, rather than meeting everyone in vain, when this tab is the one out of date', async () => {
    const a = tab();
    server.matching = false;
    await a.live.start(LOOK);
    await until(a.phase, 'waiting');
    const look = { name: 'x', avatar: null, color: '#112233' };
    const match = { type: 'matched', matchId: 'm', seat: 'a', you: look, them: look };
    // Someone older: they reload, this tab meets someone else.
    a.socket().hear(match);
    a.socket().onmessage!({ data: new Uint8Array([2, 0]).buffer });
    await until(() => a.socket().said.at(-1), { type: 'next' });
    await until(a.phase, 'waiting');
    // Someone newer.
    a.socket().hear({ ...match, matchId: 'n' });
    a.socket().onmessage!({ data: new Uint8Array([2, session.ROULETTE_VERSION + 1]).buffer });
    await until(() => a.live.snapshot().notice, 'outdated');
    expect(a.phase()).toBe('start');
    expect(a.socket().said.at(-1)).toEqual({ type: 'leave' });
  });

  it('ends the chat when a frame doesn’t open, keeping what was said', async () => {
    const { a, b } = await chatting();
    b.live.send('fine');
    await until(a.texts, ['them: fine']);
    a.socket().onmessage!({ data: new ArrayBuffer(272) });
    await until(a.phase, 'ended');
    expect(a.live.snapshot().why).toBe('broken');
    expect(a.texts()).toEqual(['them: fine']);
    await until(b.phase, 'ended');
  });

  it('says why when it is refused, and can start again on the same connection', async () => {
    const a = tab();
    await a.live.start(LOOK);
    await until(a.phase, 'waiting');
    const until_ = new Date(Date.now() + 1000).toISOString();
    a.socket().hear({ type: 'refused', code: 'slow_down', until: until_ });
    expect(a.live.snapshot()).toMatchObject({
      phase: 'refused',
      refused: { code: 'slow_down', until: Date.parse(until_) },
    });
    await a.live.start(LOOK);
    await until(a.phase, 'waiting');
    expect(a.sockets).toHaveLength(1);
  });
});

describe('when the connection goes', () => {
  it('keeps the chat readable, and Next connects again', async () => {
    const { a, b } = await chatting();
    b.live.send('still here?');
    await until(a.texts, ['them: still here?']);
    a.socket().close(1006);
    await until(a.phase, 'ended');
    expect(a.live.snapshot().why).toBe('lost');
    expect(a.texts()).toEqual(['them: still here?']);
    await until(b.phase, 'ended');
    await a.live.next();
    await until(a.phase, 'waiting');
    expect(a.sockets).toHaveLength(2);
    expect(a.socket().said).toEqual([{ type: 'join', adult: true, ...LOOK }]);
  });

  it('says why the wait stopped', async () => {
    for (const [code, notice] of [
      [1006, 'lost'],
      [4403, 'signed-out'],
      [4409, 'elsewhere'],
    ] as const) {
      const a = tab();
      await a.live.start(LOOK);
      await until(a.phase, 'waiting');
      a.socket().close(code);
      await until(a.phase, 'start');
      expect(a.live.snapshot().notice).toBe(notice);
    }
  });

  it('comes back to the start screen when it can’t connect or get a pass', async () => {
    const refused = tab({ admit: () => Promise.reject(new Error('no pass')) });
    await refused.live.start(LOOK);
    expect(refused.live.snapshot()).toMatchObject({ phase: 'start', notice: 'lost' });
    const down = tab({
      connect: () => {
        const s = new FakeSocket(server);
        queueMicrotask(() => s.close(1006));
        return s as unknown as WebSocket;
      },
    });
    await down.live.start(LOOK);
    await until(
      () => down.live.snapshot(),
      expect.objectContaining({ phase: 'start', notice: 'lost' }),
    );
  });

  it('doesn’t join when Stop came while it was still connecting', async () => {
    const a = tab();
    const started = a.live.start(LOOK);
    await a.live.leave();
    await started;
    await new Promise((r) => setTimeout(r, 20));
    expect(a.phase()).toBe('start');
    expect(a.sockets.flatMap((s) => s.said).filter((m) => m.type === 'join')).toEqual([]);
  });
});

describe('a tab in the background', () => {
  it('stops waiting after a minute, and says so', async () => {
    const a = tab();
    await a.live.start(LOOK);
    await until(a.phase, 'waiting');
    vi.useFakeTimers();
    hidden(true);
    vi.advanceTimersByTime(AWAY_MS - 1);
    expect(a.phase()).toBe('waiting');
    vi.advanceTimersByTime(1);
    expect(a.live.snapshot()).toMatchObject({ phase: 'start', notice: 'away' });
    vi.useRealTimers();
    await until(() => a.socket().said.at(-1), { type: 'leave' });
  });

  it('keeps waiting when they come back in time, and keeps a chat whatever happens', async () => {
    const a = tab();
    await a.live.start(LOOK);
    await until(a.phase, 'waiting');
    vi.useFakeTimers();
    hidden(true);
    vi.advanceTimersByTime(AWAY_MS - 1);
    hidden(false);
    vi.advanceTimersByTime(AWAY_MS * 2);
    expect(a.phase()).toBe('waiting');
    vi.useRealTimers();
    const b = tab();
    await b.live.start(LOOK);
    await until(() => [a.phase(), b.phase()], ['chat', 'chat']);
    vi.useFakeTimers();
    hidden(true);
    vi.advanceTimersByTime(AWAY_MS * 2);
    expect(a.phase()).toBe('chat');
  });
});

describe('reporting', () => {
  const reportsOf = (t: Tab) => t.sockets.flatMap((s) => s.said).filter((m) => m.type === 'report');

  it('sends the last 20 messages, ends the chat, and is heard', async () => {
    const { a, b } = await chatting();
    for (let i = 0; i < 12; i++) {
      a.live.send(`a${i}`);
      b.live.send(`b${i}`);
    }
    await until(() => a.texts().length, 24);
    await a.live.report('threats', true);
    expect(a.live.snapshot()).toMatchObject({ phase: 'ended', why: 'reported' });
    await until(() => a.live.snapshot().report, 'sent');
    const [report] = reportsOf(a);
    expect(report).toMatchObject({ matchId: 'match-1', reason: 'threats' });
    expect(report!.lines).toHaveLength(20);
    expect(Object.keys((report!.lines as Json[])[0]!).sort()).toEqual(['mine', 'text']);
    // Once is enough.
    await a.live.report('threats', true);
    expect(reportsOf(a)).toHaveLength(1);
  });

  it('stops offering it when the server no longer knows the chat', async () => {
    const { a } = await chatting();
    server.takesReports = false;
    await a.live.report('spam', false);
    await until(() => a.live.snapshot().reportable, null);
    expect(a.live.snapshot().report).toBe('none');
  });

  it('opens one connection when Report and Start are pressed at the same moment', async () => {
    const { a } = await chatting();
    a.socket().close(1006);
    await until(a.phase, 'ended');
    void a.live.report('spam', false);
    void a.live.next();
    await until(() => a.live.snapshot().report, 'sent');
    await until(a.phase, 'waiting');
    expect(a.sockets).toHaveLength(2);
  });

  it('sends no words when they untick it', async () => {
    const { a } = await chatting();
    a.live.send('private');
    await a.live.report('spam', false);
    expect(reportsOf(a)[0]).toEqual({
      type: 'report',
      matchId: 'match-1',
      reason: 'spam',
      lines: null,
    });
  });

  it('still works after Next, and after the connection broke, but not after 10 minutes', async () => {
    const { a, b } = await chatting();
    server.matching = false;
    b.live.send('something awful');
    await until(a.texts, ['them: something awful']);
    await a.live.next();
    await until(a.phase, 'waiting');
    expect(a.live.snapshot().lines).toEqual([]);
    expect(a.live.snapshot().reportable).toMatchObject({ matchId: 'match-1' });
    a.socket().close(1006);
    await until(a.phase, 'start');
    await a.live.report('threats', true);
    expect(reportsOf(a)[0]!.lines).toEqual([{ mine: false, text: 'something awful' }]);
    // Reporting from the start screen connects, and joins nothing.
    expect(a.socket().said.map((m) => m.type)).toEqual(['report']);
    expect(a.phase()).toBe('start');

    server.matching = true;
    const later = await chatting();
    vi.useFakeTimers();
    void later.a.live.next();
    await vi.advanceTimersByTimeAsync(REPORT_FOR_MS);
    expect(later.a.live.snapshot().reportable).toBeNull();
  });
});

it('leaves nothing behind when the page goes', async () => {
  const { a, b } = await chatting();
  a.live.send('gone');
  await until(b.texts, ['them: gone']);
  a.live.destroy();
  expect(a.live.snapshot()).toMatchObject({
    phase: 'start',
    lines: [],
    chat: null,
    reportable: null,
  });
  expect(a.socket().readyState).toBe(3);
  await until(b.phase, 'ended');
});
