import type { Seat } from '../session';
import type { FourState } from './four-in-a-row/rules';
import { GAMES } from './registry';
import { commitment, createTable, INVITE_MS, REVEAL_MS, type Table } from './table';

/**
 * Two people at a table, and one who cheats. Every attack must FAIL: the honest side never shows a
 * position the rules don't allow or a pick the other could have chosen late, and its game ends as out
 * of step. The controls play honest games to the end.
 */

const CHAT = 'match-1';
type Json = Record<string, any>;

/** Two honest tables; `log` keeps what each sent. `hold` keeps messages back until `flush`. */
function pair() {
  const wire: [Table, string][] = [];
  const log: Record<Seat, Json[]> = { a: [], b: [] };
  let held = false;
  const tables = {} as Record<Seat, Table>;
  const flush = () => {
    held = false;
    while (wire.length) {
      const [to, message] = wire.shift()!;
      to.receive(message);
    }
  };
  for (const seat of ['a', 'b'] as const)
    tables[seat] = createTable({
      chatId: CHAT,
      seat,
      games: GAMES,
      send: (message) => {
        log[seat].push(JSON.parse(message) as Json);
        wire.push([tables[seat === 'a' ? 'b' : 'a'], message]);
        if (!held) queueMicrotask(() => !held && flush());
        return true;
      },
    });
  return { ...tables, log, hold: () => (held = true), flush };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

async function playing(game: string) {
  const t = pair();
  t.a.invite(game);
  await tick();
  t.b.accept();
  await tick();
  return t;
}
const on = (t: Table) => t.snapshot().playing!;

/** An honest table at seat b, and a cheat at seat a who can send anything. */
async function cheat(gameId: string) {
  const got: Json[] = [];
  const honest = createTable({
    chatId: CHAT,
    seat: 'b',
    games: GAMES,
    send: (m) => (got.push(JSON.parse(m) as Json), true),
  });
  const id = 'ab'.repeat(16);
  const say = (m: Json) => honest.receive(JSON.stringify({ id, ...m }));
  say({ t: 'invite', game: gameId, edition: 1 });
  honest.accept();
  expect(got.at(-1)).toEqual({ t: 'accept', id });
  return { honest, got, say, id };
}
const SALT = '5a'.repeat(32);

afterEach(() => vi.useRealTimers());

describe('honest games', () => {
  it('plays four in a row to the end; the invited person begins, and it alternates on a rematch', async () => {
    const t = await playing('four-in-a-row');
    expect(on(t.a).first).toBe('b');
    expect(t.a.move(0)).toBe(false); // not yet
    for (const [who, column] of [
      ['b', 0],
      ['a', 1],
      ['b', 0],
      ['a', 1],
      ['b', 0],
      ['a', 1],
      ['b', 0],
    ] as const) {
      expect(t[who].move(column)).toBe(true);
      await tick();
      expect(on(t.a).state).toEqual(on(t.b).state);
    }
    for (const side of [on(t.a), on(t.b)]) {
      expect(side.over).toBe('done');
      expect((side.state as FourState).winner).toBe('b');
    }
    // Whoever asks for the rematch, a begins this time.
    t.b.invite('four-in-a-row');
    await tick();
    t.a.accept();
    await tick();
    expect([on(t.a).first, on(t.b).first]).toEqual(['a', 'a']);
  });

  it('plays rock paper scissors, showing no pick before both are in', async () => {
    const t = await playing('rock-paper-scissors');
    t.a.pick('rock');
    await tick();
    expect(on(t.b)).toMatchObject({ theyPicked: true, rounds: [] });
    expect(JSON.stringify(t.log.a)).not.toContain('rock"');
    expect(t.a.pick('paper')).toBe(false); // no second thoughts
    t.b.pick('scissors');
    await tick();
    for (const side of [on(t.a), on(t.b)])
      expect(side).toMatchObject({
        rounds: [{ a: 'rock', b: 'scissors' }],
        picked: null,
        theyPicked: false,
      });
    for (let i = 0; i < 2; i++) {
      t.b.pick('scissors');
      t.a.pick('rock');
      await tick();
    }
    expect(on(t.a).over).toBe('done');
    expect(on(t.b).over).toBe('done');
    expect(on(t.b).game.winner(on(t.b).rounds as never)).toBe('a');
  });

  it('plays ten rounds of this or that when both pick at the same moment every time', async () => {
    const t = await playing('this-or-that');
    for (let i = 0; i < 10; i++) {
      t.hold();
      t.a.pick('0');
      t.b.pick(i % 2 ? '0' : '1');
      t.flush();
      await tick();
    }
    expect(on(t.a).over).toBe('done');
    expect(on(t.a).rounds).toEqual(on(t.b).rounds);
    expect(on(t.a).rounds).toHaveLength(10);
  });

  it('settles two invites that crossed: seat a’s stands on both sides', async () => {
    const t = pair();
    t.hold();
    t.a.invite('four-in-a-row');
    t.b.invite('this-or-that');
    t.flush();
    expect(t.a.snapshot().invite).toMatchObject({ from: 'me', game: { id: 'four-in-a-row' } });
    expect(t.b.snapshot().invite).toMatchObject({ from: 'them', game: { id: 'four-in-a-row' } });
    t.b.accept();
    await tick();
    expect(on(t.a).game.id).toBe('four-in-a-row');
    expect(on(t.b).game.id).toBe('four-in-a-row');
  });

  it('says when an invite is declined, withdrawn or lapses', async () => {
    const t = pair();
    t.a.invite('four-in-a-row');
    await tick();
    t.b.decline();
    await tick();
    expect(t.a.snapshot()).toMatchObject({ invite: null, declined: 'no' });
    t.a.invite('four-in-a-row');
    await tick();
    t.a.quit();
    await tick();
    expect(t.b.snapshot().invite).toBeNull();

    vi.useFakeTimers();
    t.a.invite('four-in-a-row');
    await vi.advanceTimersByTimeAsync(INVITE_MS);
    expect(t.a.snapshot()).toMatchObject({ invite: null, declined: 'lapsed' });
    expect(t.b.snapshot().invite).toBeNull();
  });

  it('closes the board of someone who accepted just as the invite was withdrawn', async () => {
    const t = pair();
    t.a.invite('four-in-a-row');
    await tick();
    t.hold();
    t.b.accept();
    t.a.quit();
    t.flush();
    await tick();
    expect(t.a.snapshot().playing).toBeNull();
    expect(on(t.b).over).toBe('left');
  });

  it('ends for both when someone closes the game, even with a move on its way', async () => {
    const t = await playing('four-in-a-row');
    t.hold();
    t.b.move(3);
    t.a.quit();
    t.flush();
    await tick();
    expect(t.a.snapshot().playing).toBeNull();
    expect(on(t.b).over).toBe('left');
    // And they can play another.
    t.b.invite('this-or-that');
    await tick();
    t.a.accept();
    await tick();
    expect(on(t.b)).toMatchObject({ over: null, game: { id: 'this-or-that' } });
  });

  it('doesn’t start a game the other tab has in another edition', () => {
    const sent: Json[] = [];
    const t = createTable({
      chatId: CHAT,
      seat: 'a',
      games: GAMES,
      send: (m) => (sent.push(JSON.parse(m) as Json), true),
    });
    for (const [n, wrong] of [
      { game: 'four-in-a-row', edition: 2 },
      { game: 'poker', edition: 1 },
    ].entries()) {
      const id = String(n).repeat(32);
      t.receive(JSON.stringify({ t: 'invite', id, ...wrong }));
      expect(sent.at(-1)).toEqual({ t: 'decline', id, why: 'cant-play' });
    }
    expect(t.snapshot().invite).toBeNull();
  });
});

describe('attack: cheat in a turn game', () => {
  it('fails: a move that isn’t allowed, or out of turn', async () => {
    for (const bad of [
      [{ t: 'move', move: 9 }],
      [{ t: 'move', move: '3' }],
      [{ t: 'move' }],
      [
        { t: 'move', move: 3 },
        { t: 'move', move: 3 },
      ], // twice in a row
      [{ t: 'commit', round: 0, hash: '0'.repeat(96) }],
    ]) {
      const { honest, got, say } = await cheat('four-in-a-row');
      expect(honest.move(0)).toBe(true); // b was invited, so b begins
      bad.forEach(say);
      expect(on(honest).over).toBe('out-of-step');
      expect(got.at(-1)).toMatchObject({ t: 'quit', why: 'out-of-step' });
      expect(honest.move(1)).toBe(false);
    }
    // Before the honest side's first move.
    const { honest, say } = await cheat('four-in-a-row');
    say({ t: 'move', move: 3 });
    expect(on(honest).over).toBe('out-of-step');
    expect((on(honest).state as FourState).cells.every((c) => c === null)).toBe(true);
  });

  it('fails: moves for another game, or for one that is over', async () => {
    const { honest, say } = await cheat('four-in-a-row');
    honest.move(0);
    say({ id: 'cd'.repeat(16), t: 'move', move: 3 });
    expect((on(honest).state as FourState).next).toBe('a');
    expect(on(honest).over).toBeNull();
    honest.quit();
    say({ t: 'move', move: 3 });
    say({ t: 'invite', game: 'four-in-a-row', edition: 1 }); // the same id again
    expect(honest.snapshot()).toMatchObject({ playing: null, invite: null });
  });

  it('fails: starting a game nobody was asked about', () => {
    const honest = createTable({ chatId: CHAT, seat: 'b', games: GAMES, send: () => true });
    const id = 'ab'.repeat(16);
    honest.receive(JSON.stringify({ t: 'accept', id }));
    honest.receive(JSON.stringify({ t: 'move', id, move: 3 }));
    expect(honest.snapshot()).toMatchObject({ playing: null, invite: null });
    // Accepting your own invite on the other's behalf.
    honest.receive(JSON.stringify({ t: 'invite', id, game: 'four-in-a-row', edition: 1 }));
    honest.receive(JSON.stringify({ t: 'accept', id }));
    expect(honest.snapshot().playing).toBeNull();
  });

  it('fails: garbage', async () => {
    for (const bad of ['', 'null', '[]', '7', '{', '{"t":"move"}', '{"t":"move","id":7}']) {
      const { honest } = await cheat('four-in-a-row');
      honest.receive(bad);
      expect(on(honest).over).toBe('out-of-step');
    }
  });
});

describe('attack: cheat with secret picks', () => {
  const RPS = 'rock-paper-scissors';
  const commit = (id: string, pick: string, seat: Seat = 'a', round = 0, salt = SALT) =>
    commitment(CHAT, id, round, seat, pick, salt);

  it('control: an honest commitment and reveal from the same hand is taken', async () => {
    const { honest, got, say, id } = await cheat(RPS);
    say({ t: 'commit', round: 0, hash: commit(id, 'rock') });
    honest.pick('paper');
    expect(got.at(-1)).toMatchObject({ t: 'reveal', pick: 'paper' });
    say({ t: 'reveal', round: 0, pick: 'rock', salt: SALT });
    expect(on(honest).rounds).toEqual([{ a: 'rock', b: 'paper' }]);
  });

  it('fails: seeing the other’s pick before committing to one’s own', async () => {
    const { honest, got, say } = await cheat(RPS);
    honest.pick('paper');
    // Only the hash goes out, and it says nothing: the salt is what a guess would need.
    expect(got.filter((m) => m.t === 'reveal')).toEqual([]);
    expect(Object.keys(got.at(-1)!).sort()).toEqual(['hash', 'id', 'round', 't']);
    // Nor for a reveal without a commitment.
    say({ t: 'reveal', round: 0, pick: 'scissors', salt: SALT });
    expect(on(honest).over).toBe('out-of-step');
    expect(got.filter((m) => m.t === 'reveal')).toEqual([]);
  });

  it('fails: changing the pick after the commitment', async () => {
    for (const change of ['reveal', 'commit'] as const) {
      const { honest, say, id } = await cheat(RPS);
      say({ t: 'commit', round: 0, hash: commit(id, 'rock') });
      if (change === 'commit') say({ t: 'commit', round: 0, hash: commit(id, 'scissors') });
      else {
        honest.pick('paper');
        say({ t: 'reveal', round: 0, pick: 'scissors', salt: SALT });
      }
      expect(on(honest).over).toBe('out-of-step');
      expect(on(honest).rounds).toEqual([]);
    }
  });

  it('fails: copying the other’s commitment to force a draw', async () => {
    const { honest, got, say } = await cheat(RPS);
    honest.pick('paper');
    const copied = got.at(-1)!.hash as string;
    say({ t: 'commit', round: 0, hash: copied });
    const shown = got.at(-1)!;
    expect(shown.t).toBe('reveal');
    say({ t: 'reveal', round: 0, pick: shown.pick, salt: shown.salt });
    expect(on(honest).over).toBe('out-of-step');
    expect(on(honest).rounds).toEqual([]);
  });

  it('fails: a commitment from another round, game or chat', async () => {
    const elsewhere = (id: string) => [
      commit(id, 'rock', 'a', 1),
      commit('cd'.repeat(16), 'rock'),
      commitment('match-2', id, 0, 'a', 'rock', SALT),
    ];
    for (const n of [0, 1, 2]) {
      const { honest, say, id } = await cheat(RPS);
      say({ t: 'commit', round: 0, hash: elsewhere(id)[n] });
      honest.pick('paper');
      say({ t: 'reveal', round: 0, pick: 'rock', salt: SALT });
      expect(on(honest).over).toBe('out-of-step');
    }
  });

  it('fails: a pick that isn’t one, a malformed hash or salt, or the wrong round', async () => {
    const { honest, say, id } = await cheat(RPS);
    say({ t: 'commit', round: 0, hash: commit(id, 'well') });
    honest.pick('paper');
    say({ t: 'reveal', round: 0, pick: 'well', salt: SALT });
    expect(on(honest).over).toBe('out-of-step');
    for (const bad of [
      { t: 'commit', round: 0, hash: 'short' },
      { t: 'commit', round: 0 },
      { t: 'commit', round: 1, hash: '0'.repeat(96) },
      { t: 'commit', hash: '0'.repeat(96) },
      { t: 'reveal', round: 0, pick: 'rock', salt: 7 },
    ]) {
      const c = await cheat(RPS);
      c.honest.pick('paper');
      c.say(bad);
      expect(on(c.honest).over).toBe('out-of-step');
    }
  });

  it('fails: never showing a losing pick (10 seconds, then the game ends)', async () => {
    vi.useFakeTimers();
    const { honest, got, say, id } = await cheat(RPS);
    say({ t: 'commit', round: 0, hash: commit(id, 'rock') });
    honest.pick('paper');
    vi.advanceTimersByTime(REVEAL_MS - 1);
    expect(on(honest).over).toBeNull();
    vi.advanceTimersByTime(1);
    expect(on(honest).over).toBe('out-of-step');
    expect(got.at(-1)).toMatchObject({ t: 'quit', why: 'out-of-step' });
  });

  it('gives as long as they like to pick', async () => {
    vi.useFakeTimers();
    const { honest } = await cheat(RPS);
    honest.pick('paper');
    vi.advanceTimersByTime(REVEAL_MS * 100);
    expect(on(honest).over).toBeNull();
  });
});

it('ends the game when a message can’t be sent', () => {
  let room = true;
  const t = createTable({ chatId: CHAT, seat: 'b', games: GAMES, send: () => room });
  const id = 'ab'.repeat(16);
  t.receive(JSON.stringify({ t: 'invite', id, game: 'four-in-a-row', edition: 1 }));
  t.accept();
  room = false;
  t.move(3);
  expect(on(t).over).toBe('out-of-step');
});
