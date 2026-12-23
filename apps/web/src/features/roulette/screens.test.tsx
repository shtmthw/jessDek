import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { ChatScreen } from './ChatScreen';
import { ReportDialog } from './ReportDialog';
import type { Live, Snapshot } from './live';
import { StartScreen } from './StartScreen';
import { QUIET_MS, WaitingScreen } from './WaitingScreen';

const LOOK = { avatar: null, color: '#6366f1' };
const you = { name: 'Sunny Otter', ...LOOK };
const them = { name: 'Bold Yak', ...LOOK };

const snapshot = (extra: Partial<Snapshot> = {}): Snapshot => ({
  phase: 'chat',
  online: 2,
  since: 0,
  chat: { matchId: 'm', seat: 'a', you, them },
  lines: [],
  typing: false,
  why: null,
  refused: null,
  notice: null,
  reportable: { matchId: 'm', them },
  report: 'none',
  ...extra,
});
const fakeLive = () =>
  ({
    start: vi.fn(),
    next: vi.fn(),
    leave: vi.fn(),
    send: vi.fn(() => 'sent'),
    typing: vi.fn(),
    sendGame: vi.fn(),
    report: vi.fn(),
  }) as unknown as Live &
    Record<'next' | 'leave' | 'send' | 'typing' | 'report', ReturnType<typeof vi.fn>>;

/** In-memory storage: newer Node versions ship a global localStorage that shadows jsdom's. */
beforeEach(() => {
  const kept = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => kept.get(k) ?? null,
    setItem: (k: string, v: string) => void kept.set(k, v),
    removeItem: (k: string) => void kept.delete(k),
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('the start screen', () => {
  const start = (props: Partial<Parameters<typeof StartScreen>[0]> = {}) => {
    const onStart = vi.fn();
    const view = render(
      <StartScreen notice={null} look={LOOK} online={0} onStart={onStart} {...props} />,
    );
    return { onStart, ...view };
  };

  it('starts only once they say they’re 18 or over, and remembers it', () => {
    const { onStart, unmount } = start();
    const button = screen.getByRole<HTMLButtonElement>('button', { name: 'Start' });
    expect(button.disabled).toBe(true);
    fireEvent.click(screen.getByRole('checkbox', { name: /18 or over/ }));
    fireEvent.click(button);
    expect(onStart).toHaveBeenCalledTimes(1);
    unmount();
    start();
    expect(screen.getByRole<HTMLInputElement>('checkbox').checked).toBe(true);
    // Unticking is remembered too.
    fireEvent.click(screen.getByRole('checkbox'));
    expect(localStorage.getItem('roulette:adult')).toBeNull();
  });

  it('gives the real number of people, also when that is nobody', () => {
    const { rerender } = start();
    expect(screen.getByText('Nobody is here right now.')).toBeTruthy();
    rerender(<StartScreen notice={null} look={LOOK} online={1} onStart={() => undefined} />);
    expect(screen.getByText('1 person is here right now.')).toBeTruthy();
  });

  it('offers a guest another avatar, and nobody else', () => {
    const onRoll = vi.fn();
    const { unmount } = start({ onRoll });
    fireEvent.click(screen.getByRole('button', { name: 'Another avatar' }));
    expect(onRoll).toHaveBeenCalled();
    unmount();
    start();
    expect(screen.queryByRole('button', { name: 'Another avatar' })).toBeNull();
  });

  it('asks for a reload instead of a start when this tab is out of date', () => {
    start({ notice: 'outdated' });
    expect(screen.queryByRole('button', { name: 'Start' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Reload' })).toBeTruthy();
  });
});

describe('the waiting screen', () => {
  const wait = (member: boolean, online = 1) =>
    render(
      <MemoryRouter>
        <WaitingScreen
          state={snapshot({ phase: 'waiting', since: Date.now(), online, chat: null })}
          look={LOOK}
          member={member}
          onStop={() => undefined}
        />
      </MemoryRouter>,
    );

  it('says one when one person is waiting, and that it’s quiet after 30 seconds', () => {
    vi.useFakeTimers();
    wait(false);
    expect(screen.getByText('1 person here right now: you')).toBeTruthy();
    expect(screen.queryByText(/Quiet right now/)).toBeNull();
    act(() => vi.advanceTimersByTime(QUIET_MS));
    expect(screen.getByText(/Quiet right now.*we’ll chime/)).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Discover' })).toBeNull(); // a guest has none
  });

  it('points a member to Discover, and promises no chime with sounds off', () => {
    localStorage.setItem('sounds', 'off');
    vi.useFakeTimers();
    wait(true, 3);
    expect(screen.getByText('3 people here right now')).toBeTruthy();
    act(() => vi.advanceTimersByTime(QUIET_MS));
    expect(screen.getByRole('link', { name: 'Discover' })).toBeTruthy();
    expect(screen.queryByText(/chime/)).toBeNull();
  });
});

describe('the chat', () => {
  const line = (id: number, mine: boolean, text: string) => ({ id, mine, text, at: 0 });
  const box = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Message' });

  it('shows a stranger’s links and markup as plain text', () => {
    const text = 'https://evil.example <img src=x onerror=alert(1)>';
    const { container } = render(
      <ChatScreen
        onReport={() => undefined}
        live={fakeLive()}
        state={snapshot({ lines: [line(1, false, text)] })}
      />,
    );
    expect(screen.getByRole('log').textContent).toContain(text);
    expect(container.querySelectorAll('a, img')).toHaveLength(0);
  });

  it('sends on Enter, and keeps in the box what couldn’t be sent', () => {
    const live = fakeLive();
    render(<ChatScreen onReport={() => undefined} live={live} state={snapshot()} />);
    fireEvent.change(box(), { target: { value: '  hi  ' } });
    expect(live.typing).toHaveBeenCalled();
    fireEvent.keyDown(box(), { key: 'Enter' });
    expect(live.send).toHaveBeenCalledWith('hi');
    expect(box().value).toBe('');

    live.send.mockReturnValue('too-fast');
    fireEvent.change(box(), { target: { value: 'again' } });
    fireEvent.keyDown(box(), { key: 'Enter' });
    expect(box().value).toBe('again');
    expect(screen.getByText(/That’s a lot at once/)).toBeTruthy();
    fireEvent.change(box(), { target: { value: '   ' } });
    fireEvent.keyDown(box(), { key: 'Enter' });
    expect(live.send).toHaveBeenCalledTimes(2);
  });

  it('leaves on the second Esc, not on one, nor on two far apart', () => {
    vi.useFakeTimers();
    const live = fakeLive();
    render(<ChatScreen onReport={() => undefined} live={live} state={snapshot()} />);
    const esc = () => fireEvent.keyDown(box(), { key: 'Escape' });
    esc();
    expect(screen.getByText('Press Esc again to leave')).toBeTruthy();
    act(() => vi.advanceTimersByTime(5000));
    esc();
    expect(live.leave).not.toHaveBeenCalled();
    esc();
    expect(live.leave).toHaveBeenCalledTimes(1);
  });

  it('keeps the messages readable after they left, with Next and Leave', () => {
    const live = fakeLive();
    const lines = [line(1, false, 'bye now')];
    render(
      <ChatScreen
        onReport={() => undefined}
        live={live}
        state={snapshot({ phase: 'ended', why: 'left', lines })}
      />,
    );
    expect(screen.getByText('They left')).toBeTruthy();
    expect(screen.getByRole('log').textContent).toContain('bye now');
    expect(screen.queryByRole('textbox', { name: 'Message' })).toBeNull();
    // Someone typing as the other left mustn't skip on with their next Enter.
    expect(document.activeElement).toBe(document.body);
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(live.next).toHaveBeenCalled();
  });

  it('says so when a match never became a chat', () => {
    render(
      <ChatScreen
        onReport={() => undefined}
        live={fakeLive()}
        state={snapshot({ phase: 'ended', why: 'dropped', chat: null })}
      />,
    );
    expect(screen.getByText('It took too long to connect to someone')).toBeTruthy();
  });
});

describe('the report sheet', () => {
  const lines = Array.from({ length: 3 }, (_, i) => ({
    id: i,
    mine: i === 1,
    text: `line ${i}`,
    at: 0,
  }));
  const sheet = (props: Partial<Parameters<typeof ReportDialog>[0]> = {}) => {
    const live = fakeLive();
    const onOpenChange = vi.fn();
    render(
      <ReportDialog
        open
        onOpenChange={onOpenChange}
        live={live}
        name="Bold Yak"
        lines={lines}
        chatting
        {...props}
      />,
    );
    return { live, onOpenChange };
  };
  const submit = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Send report' });

  it('needs a reason, shows exactly what will be sent and to whom, and sends it', () => {
    const { live, onOpenChange } = sheet();
    expect(submit().disabled).toBe(true);
    expect(screen.getByText('Send the last 3 messages')).toBeTruthy();
    expect(screen.getByText(/whoever runs this site/)).toBeTruthy();
    expect(screen.getByRole('list', { name: 'Messages that will be sent' }).textContent).toBe(
      'Them: line 0You: line 1Them: line 2',
    );
    fireEvent.click(screen.getByRole('radio', { name: 'Threats or harassment' }));
    fireEvent.click(submit());
    expect(live.report).toHaveBeenCalledWith('threats', true);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('sends none of the messages when they say so', () => {
    const { live } = sheet();
    fireEvent.click(screen.getByRole('switch', { name: 'Send the last 3 messages' }));
    expect(screen.queryByRole('list')).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: 'Spam or scam' }));
    fireEvent.click(submit());
    expect(live.report).toHaveBeenCalledWith('spam', false);
  });

  it('can report a chat in which nothing was said', () => {
    const { live } = sheet({ lines: [] });
    expect(screen.queryByRole('switch')).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: 'Something else' }));
    fireEvent.click(submit());
    expect(live.report).toHaveBeenCalledWith('other', false);
  });
});

it('keeps Report in reach after the chat has ended, until it is sent', () => {
  const onReport = vi.fn();
  const ended = snapshot({ phase: 'ended', why: 'left' });
  const { rerender } = render(<ChatScreen live={fakeLive()} state={ended} onReport={onReport} />);
  fireEvent.click(screen.getByRole('button', { name: 'Report' }));
  expect(onReport).toHaveBeenCalled();
  rerender(
    <ChatScreen live={fakeLive()} state={{ ...ended, report: 'sent' }} onReport={onReport} />,
  );
  expect(screen.queryByRole('button', { name: 'Report' })).toBeNull();
});
