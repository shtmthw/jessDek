import { act, fireEvent, render, screen } from '@testing-library/react';
import { useSyncExternalStore } from 'react';
import type { Seat } from '../session';
import { GamePanel } from './GamePanel';
import { InviteCard } from './InviteCard';
import { ENTRIES, GAMES } from './registry';
import { createTable, type Table } from './table';
import { questionsFor } from './this-or-that/rules';

/** Messages on their way, delivered in order by `arrive`: like a network, never inside `send`. */
let wire: (() => void)[] = [];
const arrive = () =>
  act(() => {
    while (wire.length) wire.shift()!();
  });

/** Two real tables wired together; the screens show seat a's (or b's), and the test plays the other. */
function pair() {
  wire = [];
  const tables = {} as Record<Seat, Table>;
  for (const seat of ['a', 'b'] as const)
    tables[seat] = createTable({
      chatId: 'm',
      seat,
      games: GAMES,
      send: (m) => (wire.push(() => tables[seat === 'a' ? 'b' : 'a'].receive(m)), true),
    });
  return tables;
}

function Screen({ table, seat }: { table: Table; seat: Seat }) {
  const view = useSyncExternalStore(table.subscribe, table.snapshot);
  return (
    <>
      {view.playing ? (
        <GamePanel table={table} playing={view.playing} seat={seat} them="Bold Yak" canInvite />
      ) : null}
      <InviteCard table={table} view={view} />
    </>
  );
}
const press = (name: string | RegExp) => {
  fireEvent.click(screen.getByRole('button', { name }));
  arrive();
};
/** The other person does something. */
const they = (what: () => void) => {
  act(what);
  arrive();
};
const status = () => screen.getAllByRole('status').map((s) => s.textContent);

describe('invites in the chat', () => {
  it('offers Play and Not now, and starts the game on both sides', () => {
    const { a, b } = pair();
    render(<Screen table={b} seat="b" />);
    they(() => a.invite('four-in-a-row'));
    expect(screen.getByText('They want to play')).toBeTruthy();
    press('Play');
    expect(a.snapshot().playing).not.toBeNull();
    expect(status()).toEqual(['Your turn']); // the invited person begins
  });

  it('says when they’d rather not', () => {
    const { a, b } = pair();
    render(<Screen table={a} seat="a" />);
    they(() => a.invite('four-in-a-row'));
    expect(screen.getByText('Waiting for their answer…')).toBeTruthy();
    they(() => b.decline());
    expect(screen.getByText('They’d rather not play right now')).toBeTruthy();
  });

  it('has a name, a line and a board for every game', () => {
    for (const e of ENTRIES) expect([e.name, e.about, typeof e.Board].every(Boolean)).toBe(true);
  });
});

function playing(game: string, seat: Seat = 'a') {
  const tables = pair();
  const other = tables[seat === 'a' ? 'b' : 'a'];
  other.invite(game);
  arrive();
  tables[seat].accept();
  arrive();
  render(<Screen table={tables[seat]} seat={seat} />);
  return { me: tables[seat], other };
}

describe('Four in a row', () => {
  it('takes your move only on your turn, and says who has which piece', () => {
    const { other } = playing('four-in-a-row');
    press(/^Column 3/);
    expect(status()).toEqual(['Their turn']);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: /^Column 4/ }).disabled).toBe(
      true,
    );
    they(() => void other.move(2));
    expect(
      screen.getByRole('button', { name: 'Column 3: from the bottom you, them' }),
    ).toBeTruthy();
    expect(status()).toEqual(['Your turn']);
  });

  it('says who won, and offers another', () => {
    const { other } = playing('four-in-a-row');
    for (const mine of [1, 2, 3]) {
      press(new RegExp(`^Column ${mine}:`));
      they(() => void other.move(mine - 1));
    }
    press(/^Column 4/);
    expect(status()).toEqual(['You won!']);
    press('Play again');
    expect(other.snapshot().invite).toMatchObject({ from: 'them' });
  });
});

describe('Rock paper scissors', () => {
  it.each(['a', 'b'] as const)('gives the round to the right person (seat %s)', (seat) => {
    const { other } = playing('rock-paper-scissors', seat);
    press('Rock');
    expect(status()).toContain('Waiting for their pick…');
    expect(screen.getByRole('button', { name: 'Rock' }).getAttribute('aria-pressed')).toBe('true');
    they(() => void other.pick('scissors'));
    expect(screen.getByLabelText('Score').textContent).toBe('You 1 – 0 Bold Yak');
    expect(status().join()).toContain('Rock beats scissors: your point');
    they(() => void other.pick('rock'));
    expect(status()).toContain('They’ve picked. Your turn');
    press('Scissors');
    expect(status().join()).toContain('Rock beats scissors: their point');
    they(() => void other.pick('paper'));
    press('Paper');
    expect(status().join()).toContain('You both picked paper');
    expect(screen.getByLabelText('Score').textContent).toBe('You 1 – 1 Bold Yak');
  });
});

describe('This or that', () => {
  it('asks ten questions, says what each picked, and counts what they share', () => {
    const { me, other } = playing('this-or-that');
    const questions = questionsFor(me.snapshot().playing!.id);
    questions.forEach(([left, right], i) => {
      press(left);
      they(() => void other.pick(i < 4 ? '0' : '1'));
      expect(status()).toContain(
        i < 4 ? `You both said ${left}` : `You said ${left}, they said ${right}`,
      );
    });
    expect(screen.getByText('4 of 10 in common with Bold Yak')).toBeTruthy();
  });
});

it('folds away without ending the game, and closes it for both', () => {
  const { me, other } = playing('rock-paper-scissors');
  press('Fold the board away');
  expect(me.snapshot().playing!.over).toBeNull();
  press('Show the board');
  press('Close the game');
  expect(me.snapshot().playing).toBeNull();
  expect(other.snapshot().playing!.over).toBe('left');
});
