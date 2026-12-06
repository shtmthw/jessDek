import { MockedProvider, type MockedResponse } from '@apollo/client/testing';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MY_DEVICES, REMOVE_DEVICE } from '@/lib/gql';
import {
  approve,
  codeOf,
  entry,
  fake,
  isStrict,
  refreshDevices,
  setStrict,
  verify,
} from './testkit';
import { YourDevices } from './YourDevices';

vi.mock('@/features/devices', async () => await import('./testkit'));
vi.mock('@/features/media/downloads', () => ({ retryUnavailable: vi.fn() }));
const toasts = vi.hoisted(() => Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }));
vi.mock('sonner', () => ({ toast: toasts }));

// Midday, so "90 minutes ago" is still today (in the small hours it would read "yesterday").
vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 11, 5, 12, 0, 0) });

const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
const device = (id: string, createdMin: number, seenMin: number) => ({
  __typename: 'Device' as const,
  id,
  userId: 'me',
  publicKey: 'AAAA',
  createdAt: ago(createdMin),
  lastSeenAt: ago(seenMin),
});

const mine = device('mine', 90, 0);
const laptop = device('d2', 20, 7);

const list = (...devices: ReturnType<typeof device>[]): MockedResponse => ({
  request: { query: MY_DEVICES },
  result: { data: { myDevices: devices } },
});

function show(mocks: MockedResponse[], onRemoveThis = vi.fn(async () => undefined)) {
  render(
    <MockedProvider mocks={mocks}>
      <YourDevices userId="me" onRemoveThis={onRemoveThis} />
    </MockedProvider>,
  );
  return onRemoveThis;
}

const row = (id: string) =>
  document.querySelector<HTMLElement>(`[data-device="${id}"]`) as HTMLElement;

beforeEach(() => {
  fake.reset();
  toasts.mockClear();
  toasts.success.mockClear();
  toasts.error.mockClear();
  fake.set([
    entry({ userId: 'me', deviceId: 'mine' }),
    entry({ userId: 'me', deviceId: 'd2', state: 'pending', createdAt: laptop.createdAt }),
  ]);
});

describe('YourDevices', () => {
  it('lists your devices with this one first, marked, when each was added and last seen', async () => {
    show([list(laptop, mine)]);
    await screen.findByRole('list', { name: 'Your devices' });
    const items = screen.getAllByRole('listitem');
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent('This device');
    expect(items[0]).toHaveTextContent('You’re here');
    expect(items[0]).toHaveTextContent('Added 1 hr ago · Active now');
    expect(items[1]).toHaveTextContent('Another device');
    expect(items[1]).toHaveTextContent('Added 20 min ago · Last seen 7 min ago');
  });

  it('shows this device’s own code, for others to compare', async () => {
    show([list(mine, laptop)]);
    const code = await screen.findByRole('group', { name: 'This device’s code' });
    expect(code).toHaveAttribute('data-code', codeOf('me', 'mine'));
    expect(row('mine')).toHaveTextContent('Contacts compare this with what they see for you.');
  });

  it('keeps another device’s code behind "Show code"', async () => {
    show([list(mine, laptop)]);
    await screen.findByRole('list', { name: 'Your devices' });
    expect(screen.queryByRole('group', { name: 'Code of another device' })).toBeNull();
    const toggle = within(row('d2')).getByRole('button', { name: 'Show code' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(toggle);
    expect(await screen.findByRole('group', { name: 'Code of another device' })).toHaveAttribute(
      'data-code',
      codeOf('me', 'd2'),
    );
    await userEvent.click(within(row('d2')).getByRole('button', { name: 'Hide code' }));
    expect(screen.queryByRole('group', { name: 'Code of another device' })).toBeNull();
  });

  it('says whether another device is approved, and lets you approve it', async () => {
    show([list(mine, laptop)]);
    await screen.findByRole('list', { name: 'Your devices' });
    expect(row('d2')).toHaveTextContent('Not approved yet');
    expect(row('mine')).not.toHaveTextContent('Not approved yet');
    await userEvent.click(within(row('d2')).getByRole('button', { name: 'Approve' }));
    expect(approve).toHaveBeenCalledWith('me', 'd2');
    await waitFor(() => expect(row('d2')).toHaveTextContent('Approved'));
    expect(within(row('d2')).queryByRole('button', { name: 'Approve' })).toBeNull();
  });

  describe('Verified mark', () => {
    it('is beside another device whose code was compared', async () => {
      fake.patch('me', 'd2', { state: 'trusted', verified: true });
      show([list(mine, laptop)]);
      await screen.findByRole('list', { name: 'Your devices' });
      expect(row('d2')).toHaveTextContent('Approved');
      expect(within(row('d2')).getByText('Verified')).toBeInTheDocument();
    });

    it('is not on a device that was only approved, or on this one', async () => {
      fake.patch('me', 'd2', { state: 'trusted' });
      show([list(mine, laptop)]);
      await screen.findByRole('list', { name: 'Your devices' });
      expect(row('d2')).toHaveTextContent('Approved');
      expect(screen.queryByText('Verified')).toBeNull();
      // Approving here is approving, not comparing.
      expect(verify).not.toHaveBeenCalled();
    });

    it('is not on this device even if its record says verified', async () => {
      fake.patch('me', 'mine', { verified: true });
      show([list(mine, laptop)]);
      await screen.findByRole('list', { name: 'Your devices' });
      expect(row('mine')).toHaveTextContent('You’re here');
      expect(within(row('mine')).queryByText('Verified')).toBeNull();
    });

    it('appears while open when a waiting device is verified', async () => {
      show([list(mine, laptop)]);
      await screen.findByRole('list', { name: 'Your devices' });
      expect(within(row('d2')).queryByText('Verified')).toBeNull();
      await act(async () => void (await verify('me', 'd2')));
      expect(await within(row('d2')).findByText('Verified')).toBeInTheDocument();
      await waitFor(() => expect(row('d2')).toHaveTextContent('Approved'));
    });
  });

  it('offers no approval for a device whose key changed', async () => {
    fake.patch('me', 'd2', { keyChanged: true });
    show([list(mine, laptop)]);
    await screen.findByRole('list', { name: 'Your devices' });
    expect(row('d2')).toHaveTextContent('Key changed · blocked');
    expect(within(row('d2')).queryByRole('button', { name: 'Approve' })).toBeNull();
  });

  it('looks at your own devices again when it opens, so a new sign-in shows up', async () => {
    show([list(mine)]);
    await screen.findByRole('list', { name: 'Your devices' });
    expect(refreshDevices).toHaveBeenCalledWith('me', { force: true });
  });

  it('fetches the list again when a device signs in or is removed while it is open', async () => {
    show([
      list(mine, laptop),
      list(mine, laptop, device('d3', 0, 0)),
      list(mine, device('d3', 0, 0)),
    ]);
    await screen.findByRole('list', { name: 'Your devices' });
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
    // Another browser signs in: the live event reaches the trust store first.
    fake.add(entry({ userId: 'me', deviceId: 'd3', state: 'pending' }));
    await waitFor(() => expect(screen.getAllByRole('listitem')).toHaveLength(3));
    // …and one is removed from somewhere else.
    fake.patch('me', 'd2', { removed: true });
    await waitFor(() => expect(screen.getAllByRole('listitem')).toHaveLength(2));
    expect(row('d2')).toBeNull();
  });

  describe('Approve every device myself', () => {
    const strictSwitch = () => screen.getByRole('switch', { name: 'Approve every device myself' });

    it('sits under the list, off by default, with what it does said plainly', async () => {
      show([list(mine, laptop)]);
      await screen.findByRole('list', { name: 'Your devices' });
      expect(strictSwitch()).toHaveAttribute('aria-checked', 'false');
      const hint = document.getElementById(strictSwitch().getAttribute('aria-describedby') ?? '');
      expect(hint).toHaveTextContent(
        'People you open a chat with from now on will have all their devices wait for your approval',
      );
      const listEl = screen.getByRole('list', { name: 'Your devices' });
      expect(
        listEl.compareDocumentPosition(strictSwitch()) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    });

    it('is not a device: the list still counts only devices', async () => {
      show([list(mine, laptop)]);
      await screen.findByRole('list', { name: 'Your devices' });
      expect(screen.getAllByRole('listitem')).toHaveLength(2);
    });

    it('is there while the list is still loading, and when it can’t load', async () => {
      show([{ request: { query: MY_DEVICES }, error: new Error('offline') }]);
      expect(strictSwitch()).toBeInTheDocument();
      expect(await screen.findByText(/Couldn’t load your devices/)).toBeInTheDocument();
      expect(strictSwitch()).toBeInTheDocument();
    });

    it('turns strict mode on and off through the trust store', async () => {
      show([list(mine, laptop)]);
      await screen.findByRole('list', { name: 'Your devices' });
      await userEvent.click(strictSwitch());
      expect(setStrict).toHaveBeenLastCalledWith(true);
      await waitFor(() => expect(isStrict()).toBe(true));
      expect(strictSwitch()).toHaveAttribute('aria-checked', 'true');
      await userEvent.click(strictSwitch());
      expect(setStrict).toHaveBeenLastCalledWith(false);
      await waitFor(() => expect(isStrict()).toBe(false));
      expect(strictSwitch()).toHaveAttribute('aria-checked', 'false');
    });

    it('reads what is already on, and follows another tab', async () => {
      await act(() => setStrict(true));
      setStrict.mockClear();
      show([list(mine, laptop)]);
      await screen.findByRole('list', { name: 'Your devices' });
      expect(strictSwitch()).toHaveAttribute('aria-checked', 'true');
      await act(() => setStrict(false));
      expect(strictSwitch()).toHaveAttribute('aria-checked', 'false');
    });

    it('changes nothing about the devices already listed', async () => {
      show([list(mine, laptop)]);
      await screen.findByRole('list', { name: 'Your devices' });
      await userEvent.click(strictSwitch());
      await waitFor(() => expect(isStrict()).toBe(true));
      expect(row('d2')).toHaveTextContent('Not approved yet');
      expect(fake.devices.map((d) => d.state)).toEqual(['trusted', 'pending']);
    });
  });

  describe('Remove', () => {
    it('asks first, and "Keep" changes nothing', async () => {
      show([list(mine, laptop)]);
      await screen.findByRole('list', { name: 'Your devices' });
      await userEvent.click(
        within(row('d2')).getByRole('button', { name: 'Remove this other device' }),
      );
      expect(row('d2')).toHaveTextContent('Its browser is signed out');
      await userEvent.click(within(row('d2')).getByRole('button', { name: 'Keep' }));
      await waitFor(() =>
        expect(within(row('d2')).queryByRole('button', { name: 'Remove device' })).toBeNull(),
      );
      expect(screen.getAllByRole('listitem')).toHaveLength(2);
    });

    it('removes another device, and the list updates', async () => {
      const removed = vi.fn(() => ({ data: { removeDevice: true } }));
      show([
        list(mine, laptop),
        { request: { query: REMOVE_DEVICE, variables: { id: 'd2' } }, result: removed },
        list(mine),
      ]);
      await screen.findByRole('list', { name: 'Your devices' });
      await userEvent.click(
        within(row('d2')).getByRole('button', { name: 'Remove this other device' }),
      );
      await userEvent.click(within(row('d2')).getByRole('button', { name: 'Remove device' }));
      await waitFor(() => expect(removed).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(screen.getAllByRole('listitem')).toHaveLength(1));
      expect(toasts.success).toHaveBeenCalledWith('Device removed', expect.anything());
    });

    it('says so when the server refuses', async () => {
      show([
        list(mine, laptop),
        {
          request: { query: REMOVE_DEVICE, variables: { id: 'd2' } },
          error: new Error('network'),
        },
      ]);
      await screen.findByRole('list', { name: 'Your devices' });
      await userEvent.click(
        within(row('d2')).getByRole('button', { name: 'Remove this other device' }),
      );
      await userEvent.click(within(row('d2')).getByRole('button', { name: 'Remove device' }));
      await waitFor(() =>
        expect(toasts.error).toHaveBeenCalledWith('Couldn’t remove that device. Try again.'),
      );
      expect(screen.getAllByRole('listitem')).toHaveLength(2);
    });

    it('removing this device is signing out', async () => {
      const removeThis = vi.fn(async () => undefined);
      const removed = vi.fn(() => ({ data: { removeDevice: true } }));
      show(
        [
          list(mine, laptop),
          { request: { query: REMOVE_DEVICE, variables: { id: 'mine' } }, result: removed },
        ],
        removeThis,
      );
      await screen.findByRole('list', { name: 'Your devices' });
      await userEvent.click(
        within(row('mine')).getByRole('button', { name: 'Remove this device' }),
      );
      expect(row('mine')).toHaveTextContent('signs you out here');
      await userEvent.click(
        within(row('mine')).getByRole('button', { name: /Remove and sign out/ }),
      );
      await waitFor(() => expect(removeThis).toHaveBeenCalledTimes(1));
      // The sign-out removes the key itself; the mutation isn't sent a second time.
      expect(removed).not.toHaveBeenCalled();
    });
  });

  it('shows a placeholder while loading, and a message if it can’t load', async () => {
    const { rerender } = render(
      <MockedProvider mocks={[{ request: { query: MY_DEVICES }, error: new Error('offline') }]}>
        <YourDevices userId="me" onRemoveThis={async () => undefined} />
      </MockedProvider>,
    );
    expect(document.querySelector('[aria-busy]')).not.toBeNull();
    expect(await screen.findByText(/Couldn’t load your devices/)).toBeInTheDocument();
    rerender(<div />);
  });

  it('says so while this browser has no key and the server lists none', async () => {
    fake.setOwn(null);
    show([list()]);
    expect(await screen.findByText('This device is still setting up its key.')).toBeInTheDocument();
  });
});
