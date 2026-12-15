import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runSignOutHooks } from '@/lib/sessionHooks';
import { DeviceNotices } from './DeviceNotices';
import { approve, codeOf, entry, fake, reject, verify } from './testkit';

vi.mock('@/features/devices', async () => await import('./testkit'));
const retry = vi.hoisted(() => vi.fn());
vi.mock('@/features/media/downloads', () => ({ retryUnavailable: retry }));
const toasts = vi.hoisted(() => {
  const toast = Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() });
  return toast;
});
vi.mock('sonner', () => ({ toast: toasts }));

const NOW = new Date('2026-12-05T10:02:00.000Z');
const bob = { id: 'bob', displayName: 'Bob Brown' };
const carol = { id: 'carol', displayName: 'Carol Chen' };
const pending = (userId: string, deviceId: string, createdAt = '2026-12-05T10:00:00.000Z') =>
  entry({ userId, deviceId, state: 'pending', createdAt });

const banner = () => screen.queryByRole('region', { name: 'New device' });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  fake.reset();
  retry.mockClear();
  toasts.mockClear();
  toasts.success.mockClear();
  toasts.error.mockClear();
});
afterEach(async () => {
  vi.useRealTimers();
  // Forgets what was put off with "Not now". In act: the screens still on show hear about it.
  await act(async () => runSignOutHooks());
});

describe('DeviceNotices', () => {
  it('says nothing about people whose devices are all approved', () => {
    fake.set([entry({ userId: 'bob', deviceId: 'b1' })]);
    render(<DeviceNotices people={[bob]} />);
    expect(banner()).toBeNull();
    expect(screen.queryByRole('region', { name: 'Device warning' })).toBeNull();
  });

  it('says nothing for a person this browser hasn’t looked at yet', () => {
    render(<DeviceNotices people={[bob]} />);
    expect(banner()).toBeNull();
  });

  it('asks you to approve a new device, and says what is held back', () => {
    fake.set([pending('bob', 'b2')]);
    render(<DeviceNotices people={[bob]} />);
    const region = banner()!;
    expect(region).toHaveTextContent('Bob has a new device · added 2 min ago');
    expect(region).toHaveTextContent(
      'Messages, photos and videos won’t go to it until you approve.',
    );
    for (const name of ['Compare code', 'Not now', 'Approve'])
      expect(within(region).getByRole('button', { name })).toBeEnabled();
    expect(within(region).getByRole('button', { name: /^More for/ })).toBeInTheDocument();
  });

  it('approves the device, retries what was waiting on it, and the banner goes', async () => {
    fake.set([pending('bob', 'b2')]);
    render(<DeviceNotices people={[bob]} />);
    await userEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(approve).toHaveBeenCalledWith('bob', 'b2');
    expect(verify).not.toHaveBeenCalled(); // approving isn't comparing
    expect(retry).toHaveBeenCalledTimes(1);
    expect(toasts.success).toHaveBeenCalledWith(
      'Approved Bob’s new device',
      expect.objectContaining({ description: expect.stringContaining('go to and from it') }),
    );
    await waitFor(() => expect(banner()).toBeNull());
  });

  it('tells you when it couldn’t approve (and keeps the banner)', async () => {
    fake.set([pending('bob', 'b2')]);
    approve.mockResolvedValueOnce(false);
    render(<DeviceNotices people={[bob]} />);
    await userEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(toasts.error).toHaveBeenCalledWith('Couldn’t approve that device', expect.anything());
    expect(retry).not.toHaveBeenCalled();
    expect(banner()).toBeInTheDocument();
  });

  it('"Not now" puts it off without deciding anything, for every chat until reload', async () => {
    fake.set([pending('bob', 'b2')]);
    const first = render(<DeviceNotices people={[bob]} />);
    await userEvent.click(screen.getByRole('button', { name: 'Not now' }));
    await waitFor(() => expect(banner()).toBeNull());
    expect(approve).not.toHaveBeenCalled();
    expect(reject).not.toHaveBeenCalled();
    expect(fake.devices[0]!.state).toBe('pending');
    // Another chat with Bob (a new mount) doesn't bring it back.
    first.unmount();
    render(<DeviceNotices people={[bob]} />);
    expect(banner()).toBeNull();
  });

  it('rejects from the menu', async () => {
    fake.set([pending('bob', 'b2')]);
    render(<DeviceNotices people={[bob]} />);
    await userEvent.click(screen.getByRole('button', { name: /^More for/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Reject this device' }));
    expect(reject).toHaveBeenCalledWith('bob', 'b2');
    expect(fake.devices[0]!.state).toBe('rejected');
    await waitFor(() => expect(banner()).toBeNull());
  });

  it('counts more devices waiting, and shows the oldest first', () => {
    fake.set([
      pending('bob', 'b3', '2026-12-05T10:01:00.000Z'),
      pending('bob', 'b2', '2026-12-05T09:50:00.000Z'),
    ]);
    render(<DeviceNotices people={[bob]} />);
    expect(banner()).toHaveTextContent('added 12 min ago');
    expect(banner()).toHaveTextContent('1 more waiting after this.');
  });

  it('shows the next one after the first is dealt with', async () => {
    fake.set([
      pending('bob', 'b2', '2026-12-05T09:50:00.000Z'),
      pending('carol', 'c2', '2026-12-05T09:58:00.000Z'),
    ]);
    render(<DeviceNotices people={[bob, carol]} />);
    expect(banner()).toHaveTextContent('Bob has a new device');
    await userEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(banner()).toHaveTextContent('Carol has a new device'));
    expect(banner()).toHaveTextContent('added 4 min ago');
  });

  it('shows a device that appears while the chat is open', async () => {
    fake.set([entry({ userId: 'bob', deviceId: 'b1' })]);
    render(<DeviceNotices people={[bob]} />);
    expect(banner()).toBeNull();
    act(() => fake.add(pending('bob', 'b2')));
    expect(await screen.findByRole('region', { name: 'New device' })).toBeInTheDocument();
  });

  it('only looks at the people it is given', () => {
    fake.set([pending('carol', 'c2')]);
    render(<DeviceNotices people={[bob]} />);
    expect(banner()).toBeNull();
  });

  describe('Compare code', () => {
    it('shows their device’s code and yours, to check with them', async () => {
      fake.set([pending('bob', 'b2')]);
      render(<DeviceNotices people={[bob]} />);
      await userEvent.click(screen.getByRole('button', { name: 'Compare code' }));
      const dialog = await screen.findByRole('dialog', { name: 'Compare codes' });
      const theirs = await within(dialog).findByRole('group', { name: 'Bob’s device code' });
      expect(theirs).toHaveAttribute('data-code', codeOf('bob', 'b2'));
      const code = codeOf('bob', 'b2');
      expect(code.split(' ')).toHaveLength(6);
      expect(code).toMatch(/^(\d{5} ){5}\d{5}$/);
      const mine = await within(dialog).findByRole('group', { name: 'Your device code' });
      expect(mine).toHaveAttribute('data-code', codeOf('me', 'mine'));
    });

    it('verifies from "They match": approved, and marked as compared', async () => {
      fake.set([pending('bob', 'b2')]);
      render(<DeviceNotices people={[bob]} />);
      await userEvent.click(screen.getByRole('button', { name: 'Compare code' }));
      const dialog = await screen.findByRole('dialog', { name: 'Compare codes' });
      await userEvent.click(within(dialog).getByRole('button', { name: /They match/ }));
      expect(verify).toHaveBeenCalledWith('bob', 'b2');
      expect(approve).not.toHaveBeenCalled();
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(fake.devices.find((d) => d.deviceId === 'b2')).toMatchObject({
        state: 'trusted',
        verified: true,
      });
    });

    it('rejects from "They don’t match"', async () => {
      fake.set([pending('bob', 'b2')]);
      render(<DeviceNotices people={[bob]} />);
      await userEvent.click(screen.getByRole('button', { name: 'Compare code' }));
      const dialog = await screen.findByRole('dialog', { name: 'Compare codes' });
      await userEvent.click(within(dialog).getByRole('button', { name: 'They don’t match' }));
      expect(reject).toHaveBeenCalledWith('bob', 'b2');
      expect(approve).not.toHaveBeenCalled();
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    });

    it('can be closed without deciding', async () => {
      fake.set([pending('bob', 'b2')]);
      render(<DeviceNotices people={[bob]} />);
      await userEvent.click(screen.getByRole('button', { name: 'Compare code' }));
      await userEvent.click(await screen.findByRole('button', { name: 'Close' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(approve).not.toHaveBeenCalled();
      expect(reject).not.toHaveBeenCalled();
      expect(banner()).toBeInTheDocument();
    });
  });

  describe('a device whose key changed', () => {
    const changed = () =>
      entry({ userId: 'bob', deviceId: 'b2', state: 'trusted', keyChanged: true });

    it('shows a warning, with nothing to approve', () => {
      fake.set([changed()]);
      render(<DeviceNotices people={[bob]} />);
      const warning = screen.getByRole('region', { name: 'Device warning' });
      expect(warning).toHaveTextContent('A device of Bob’s changed its key');
      expect(warning).toHaveTextContent('never go to or from it');
      expect(within(warning).queryByRole('button')).toBeNull();
      expect(banner()).toBeNull();
    });

    it('is not a pending device: no approval is offered even if it was pending before', () => {
      fake.set([{ ...changed(), state: 'pending' }]);
      render(<DeviceNotices people={[bob]} />);
      expect(screen.getByRole('region', { name: 'Device warning' })).toBeInTheDocument();
      expect(banner()).toBeNull();
      expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
    });

    it('can’t be put off with "Not now" (there is no such button)', () => {
      fake.set([changed()]);
      render(<DeviceNotices people={[bob]} />);
      expect(screen.queryByRole('button', { name: 'Not now' })).toBeNull();
    });

    it('shows next to a new device’s banner', () => {
      fake.set([changed(), pending('bob', 'b3')]);
      render(<DeviceNotices people={[bob]} />);
      expect(screen.getByRole('region', { name: 'Device warning' })).toBeInTheDocument();
      expect(banner()).toBeInTheDocument();
    });

    it('goes away once the server stops listing the device', async () => {
      fake.set([changed()]);
      render(<DeviceNotices people={[bob]} />);
      act(() => fake.patch('bob', 'b2', { removed: true }));
      await waitFor(() =>
        expect(screen.queryByRole('region', { name: 'Device warning' })).toBeNull(),
      );
    });
  });
});
