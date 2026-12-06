import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DeviceCodesDialog, DeviceCodesButton, stateOf } from './DeviceCodes';
import { approve, codeOf, entry, fake, reject, verify } from './testkit';

vi.mock('@/features/devices', async () => await import('./testkit'));
vi.mock('@/features/media/downloads', () => ({ retryUnavailable: vi.fn() }));
vi.mock('sonner', () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
}));

const NOW = Date.now();
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();

beforeEach(() => fake.reset());

describe('stateOf', () => {
  it('words each standing, and a changed key trumps the rest', () => {
    expect(stateOf({ state: 'trusted', keyChanged: false })).toEqual({
      text: 'Approved',
      tone: 'good',
    });
    expect(stateOf({ state: 'pending', keyChanged: false })).toEqual({
      text: 'Not approved yet',
      tone: 'wait',
    });
    expect(stateOf({ state: 'rejected', keyChanged: false })).toEqual({
      text: 'Rejected',
      tone: 'bad',
    });
    expect(stateOf({ state: 'trusted', keyChanged: true }).text).toBe('Key changed · blocked');
    expect(stateOf({ state: 'pending', keyChanged: true }).tone).toBe('bad');
  });
});

describe('DeviceCodesDialog', () => {
  const show = () =>
    render(<DeviceCodesDialog open onOpenChange={() => undefined} userId="bob" name="Bob" />);

  it('lists each device with its code and standing, oldest first', async () => {
    fake.set([
      entry({ userId: 'bob', deviceId: 'b2', state: 'pending', createdAt: ago(2) }),
      entry({ userId: 'bob', deviceId: 'b1', createdAt: ago(30) }),
    ]);
    show();
    const dialog = await screen.findByRole('dialog', { name: 'Bob’s device codes' });
    expect(dialog).toHaveTextContent('Settings → Your devices');
    const items = within(dialog).getAllByRole('listitem');
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent('Added 30 min ago');
    expect(items[0]).toHaveTextContent('Approved');
    expect(items[1]).toHaveTextContent('Added 2 min ago');
    expect(items[1]).toHaveTextContent('Not approved yet');
    await waitFor(() => {
      const groups = within(dialog).getAllByRole('group');
      expect(groups.map((g) => g.getAttribute('data-code'))).toEqual([
        codeOf('bob', 'b1'),
        codeOf('bob', 'b2'),
      ]);
    });
  });

  it('offers nothing to do about an approved device', async () => {
    fake.set([entry({ userId: 'bob', deviceId: 'b1' })]);
    show();
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).queryByRole('button', { name: /Approve|Reject/ })).toBeNull();
  });

  it('approves a waiting device, and its standing updates in place', async () => {
    fake.set([entry({ userId: 'bob', deviceId: 'b2', state: 'pending' })]);
    show();
    await userEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    expect(approve).toHaveBeenCalledWith('bob', 'b2');
    await waitFor(() => expect(screen.getByRole('dialog')).toHaveTextContent('Approved'));
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
  });

  it('rejects a waiting device, and then lets you change your mind', async () => {
    fake.set([entry({ userId: 'bob', deviceId: 'b2', state: 'pending' })]);
    show();
    await userEvent.click(await screen.findByRole('button', { name: 'Reject' }));
    expect(reject).toHaveBeenCalledWith('bob', 'b2');
    const again = await screen.findByRole('button', { name: 'Approve after all' });
    expect(screen.getByRole('dialog')).toHaveTextContent('Rejected');
    expect(screen.queryByRole('button', { name: 'Reject' })).toBeNull();
    await userEvent.click(again);
    expect(approve).toHaveBeenCalledWith('bob', 'b2');
    await waitFor(() => expect(screen.getByRole('dialog')).toHaveTextContent('Approved'));
  });

  it('shows a changed key as blocked, with no way to approve it', async () => {
    fake.set([entry({ userId: 'bob', deviceId: 'b2', state: 'pending', keyChanged: true })]);
    show();
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Key changed · blocked');
    expect(dialog).toHaveTextContent('different key than the one you first saw');
    expect(within(dialog).queryByRole('button', { name: /Approve|Reject/ })).toBeNull();
  });

  describe('Verified mark', () => {
    const mark = (within_: HTMLElement) => within(within_).queryByText('Verified');

    it('is beside the devices whose code was compared, and only those', async () => {
      fake.set([
        entry({ userId: 'bob', deviceId: 'b1', createdAt: ago(30), verified: true }),
        entry({ userId: 'bob', deviceId: 'b2', createdAt: ago(20) }), // approved, never compared
        entry({ userId: 'bob', deviceId: 'b3', createdAt: ago(10), state: 'pending' }),
      ]);
      show();
      const dialog = await screen.findByRole('dialog');
      const [first, second, third] = within(dialog).getAllByRole('listitem');
      expect(first).toHaveTextContent('Approved');
      expect(mark(first!)).toBeInTheDocument();
      expect(mark(second!)).toBeNull();
      expect(mark(third!)).toBeNull();
    });

    it('is not shown for a verified device whose key changed, or that was rejected', async () => {
      fake.set([
        entry({
          userId: 'bob',
          deviceId: 'b1',
          createdAt: ago(30),
          verified: true,
          keyChanged: true,
        }),
        entry({
          userId: 'bob',
          deviceId: 'b2',
          createdAt: ago(20),
          verified: true,
          state: 'rejected',
        }),
      ]);
      show();
      const dialog = await screen.findByRole('dialog');
      expect(within(dialog).queryByText('Verified')).toBeNull();
      expect(dialog).toHaveTextContent('Key changed · blocked');
    });

    it('sits beside the standing, not instead of it', async () => {
      fake.set([entry({ userId: 'bob', deviceId: 'b1', verified: true })]);
      show();
      const item = within(await screen.findByRole('dialog')).getByRole('listitem');
      expect(item).toHaveTextContent('Approved');
      expect(item).toHaveTextContent('Verified');
    });

    it('appears when a waiting device is verified from elsewhere (the chat’s Compare code)', async () => {
      fake.set([entry({ userId: 'bob', deviceId: 'b2', state: 'pending' })]);
      show();
      const dialog = await screen.findByRole('dialog');
      expect(within(dialog).queryByText('Verified')).toBeNull();
      await act(async () => void (await verify('bob', 'b2')));
      expect(await within(dialog).findByText('Verified')).toBeInTheDocument();
      expect(dialog).toHaveTextContent('Approved');
    });

    it('is not earned by the Approve button on this screen', async () => {
      fake.set([entry({ userId: 'bob', deviceId: 'b2', state: 'pending' })]);
      show();
      await userEvent.click(await screen.findByRole('button', { name: 'Approve' }));
      await waitFor(() => expect(screen.getByRole('dialog')).toHaveTextContent('Approved'));
      expect(verify).not.toHaveBeenCalled();
      expect(screen.queryByText('Verified')).toBeNull();
    });

    it('goes when the device is rejected after all', async () => {
      fake.set([entry({ userId: 'bob', deviceId: 'b1', verified: true })]);
      show();
      const dialog = await screen.findByRole('dialog');
      expect(within(dialog).getByText('Verified')).toBeInTheDocument();
      await act(async () => void (await reject('bob', 'b1')));
      await waitFor(() => expect(within(dialog).queryByText('Verified')).toBeNull());
      expect(dialog).toHaveTextContent('Rejected');
    });
  });

  it('leaves out devices that were removed', async () => {
    fake.set([
      entry({ userId: 'bob', deviceId: 'b1' }),
      entry({ userId: 'bob', deviceId: 'b0', removed: true }),
    ]);
    show();
    expect(await screen.findAllByRole('listitem')).toHaveLength(1);
  });

  it('says so when there is nothing to show yet', async () => {
    show();
    expect(await screen.findByRole('dialog')).toHaveTextContent('No devices to show yet');
  });
});

describe('DeviceCodesButton', () => {
  it('is not there for a person this browser knows nothing about', () => {
    const { container } = render(<DeviceCodesButton userId="bob" name="Bob Brown" />);
    expect(container).toBeEmptyDOMElement();
  });

  it('is not there without an id', () => {
    fake.set([entry({ userId: 'bob', deviceId: 'b1' })]);
    const { container } = render(<DeviceCodesButton userId={undefined} name="Bob Brown" />);
    expect(container).toBeEmptyDOMElement();
  });

  it('tells screen readers when a device is waiting for approval', () => {
    fake.set([
      entry({ userId: 'bob', deviceId: 'b1' }),
      entry({ userId: 'bob', deviceId: 'b2', state: 'pending' }),
    ]);
    render(<DeviceCodesButton userId="bob" name="Bob Brown" />);
    expect(
      screen.getByRole('button', { name: /^Device codes\s*,\s*1 waiting for approval$/ }),
    ).toBeInTheDocument();
  });

  it('adds no waiting note when every device is approved', () => {
    fake.set([entry({ userId: 'bob', deviceId: 'b1' })]);
    render(<DeviceCodesButton userId="bob" name="Bob Brown" />);
    expect(screen.getByRole('button', { name: 'Device codes' })).toBeInTheDocument();
  });

  it('doesn’t count a device whose key changed as waiting (it can’t be approved)', () => {
    fake.set([entry({ userId: 'bob', deviceId: 'b1', state: 'pending', keyChanged: true })]);
    render(<DeviceCodesButton userId="bob" name="Bob Brown" />);
    expect(screen.getByRole('button', { name: 'Device codes' })).toBeInTheDocument();
  });

  it('opens their codes, under their first name', async () => {
    fake.set([entry({ userId: 'bob', deviceId: 'b1' })]);
    render(<DeviceCodesButton userId="bob" name="Bob Brown" />);
    await userEvent.click(screen.getByRole('button', { name: /Device codes/ }));
    expect(await screen.findByRole('dialog', { name: 'Bob’s device codes' })).toBeInTheDocument();
  });

  it('appears once a device is learned, and goes if they have none left', async () => {
    const { container } = render(<DeviceCodesButton userId="bob" name="Bob Brown" />);
    expect(container).toBeEmptyDOMElement();
    fake.add(entry({ userId: 'bob', deviceId: 'b1' }));
    expect(await screen.findByRole('button', { name: /Device codes/ })).toBeInTheDocument();
    fake.patch('bob', 'b1', { removed: true });
    await waitFor(() => expect(screen.queryByRole('button', { name: /Device codes/ })).toBeNull());
  });
});
