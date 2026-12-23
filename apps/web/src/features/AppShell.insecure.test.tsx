import { act, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setConnectionState } from '@/lib/connection';
import { INSECURE_TITLE } from '@/lib/insecure';
import { markOutdated, resetOutdated } from '@/lib/outdated';
import { AppShell } from './AppShell';

// The shell's own layout is what's under test: everything it hosts is stubbed out.
vi.mock('@apollo/client', async (original) => ({
  ...(await original<typeof import('@apollo/client')>()),
  useQuery: () => ({ data: undefined }),
}));
vi.mock('./chat/ChatView', () => ({ ChatView: () => null }));
vi.mock('./conversations/ConversationList', () => ({
  ConversationList: () => null,
  sortConversations: (list: unknown[]) => list,
}));
vi.mock('./conversations/NewChatDialog', () => ({ NewChatDialog: () => null }));
vi.mock('./requests/InvitePage', () => ({ InvitePage: () => null }));
vi.mock('./requests/RequestsPage', () => ({ RequestsPage: () => null }));
vi.mock('./discover/DeckProvider', () => ({
  DeckProvider: ({ children }: { children: never }) => children,
}));
vi.mock('./card/CardRoute', () => ({ matchCardPath: () => null, usePendingChat: () => undefined }));
vi.mock('./card/lazy', () => ({
  AvatarStudio: () => null,
  CardStudio: () => null,
  DeckCardPage: () => null,
  DeckFanPage: () => null,
  DiscoverFront: () => null,
  RoulettePage: () => null,
  SettingsPage: () => null,
  SignedInCardPage: () => null,
  prefetchScreens: () => undefined,
}));
vi.mock('./session/ViewerProvider', () => ({
  useViewer: () => ({
    id: 'me',
    username: 'me',
    displayName: 'Me',
    avatarColor: '#6366f1',
    avatar: null,
    welcomed: true,
  }),
}));

const show = () =>
  render(
    <MemoryRouter>
      <AppShell />
    </MemoryRouter>,
  );

beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }));
afterEach(() => {
  act(() => void setConnectionState('idle'));
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('AppShell on a page that isn’t secure', () => {
  it('keeps a banner on screen for the whole session, above the app, with nothing to dismiss it', () => {
    vi.stubGlobal('isSecureContext', false);
    show();
    const banner = screen.getByRole('status', { name: 'Connection security' });
    expect(banner).toHaveTextContent(INSECURE_TITLE);
    expect(within(banner).queryByRole('button')).toBeNull();
    // A strip in the layout, ahead of the app area, so it covers nothing.
    const app = screen.getByRole('main').parentElement!;
    expect(banner.compareDocumentPosition(app) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(app.contains(banner)).toBe(false);
  });

  it('leaves the connection pill free of it: the pill floats over the app area, below the strip', () => {
    vi.stubGlobal('isSecureContext', false);
    show();
    act(() => void setConnectionState('closed'));
    act(() => void vi.advanceTimersByTime(1600));
    const pill = screen.getByText('Reconnecting…').closest('[role="status"]') as HTMLElement;
    const app = screen.getByRole('main').parentElement!;
    expect(app.contains(pill)).toBe(true);
    expect(pill).toHaveClass('absolute');
    expect(pill).not.toHaveClass('fixed');
    // Both are on screen at once, as separate regions.
    expect(screen.getByRole('status', { name: 'Connection security' })).toBeInTheDocument();
  });

  it('shows no banner on a secure page', () => {
    vi.stubGlobal('isSecureContext', true);
    show();
    expect(screen.queryByRole('status', { name: 'Connection security' })).toBeNull();
    expect(screen.queryByText(INSECURE_TITLE)).toBeNull();
    expect(screen.getByRole('main')).toBeInTheDocument();
  });
});

describe('AppShell in a tab left open across an update', () => {
  beforeEach(resetOutdated);
  afterAll(resetOutdated);

  it('shows “Please reload” as soon as a handshake finds this tab out of date', () => {
    vi.stubGlobal('isSecureContext', true);
    show();
    expect(screen.queryByRole('status', { name: 'Update' })).toBeNull();
    act(() => markOutdated());
    const banner = screen.getByRole('status', { name: 'Update' });
    expect(banner).toHaveTextContent('Please reload.');
    expect(within(banner).getByRole('button', { name: 'Reload' })).toBeInTheDocument();
    // A strip in the layout, ahead of the app area, like the connection one.
    const app = screen.getByRole('main').parentElement!;
    expect(banner.compareDocumentPosition(app) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(app.contains(banner)).toBe(false);
  });

  it('stacks under the connection-security strip when both show', () => {
    vi.stubGlobal('isSecureContext', false);
    markOutdated();
    show();
    const insecure = screen.getByRole('status', { name: 'Connection security' });
    const outdated = screen.getByRole('status', { name: 'Update' });
    expect(insecure.nextElementSibling).toBe(outdated);
  });
});
