import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CompareDialog } from './CompareDialog';
import { approve, codeOf, entry, fake, reject } from './testkit';

vi.mock('@/features/devices', async () => await import('./testkit'));
vi.mock('@/features/media/downloads', () => ({ retryUnavailable: vi.fn() }));
vi.mock('sonner', () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
}));

const open = (onOpenChange = vi.fn()) => {
  render(
    <CompareDialog
      open
      onOpenChange={onOpenChange}
      userId="bob"
      deviceId="b2"
      name="Bob"
      addedAt={new Date(Date.now() - 3 * 60_000).toISOString()}
    />,
  );
  return onOpenChange;
};

beforeEach(() => {
  fake.reset();
  fake.set([entry({ userId: 'bob', deviceId: 'b2', state: 'pending' })]);
});

describe('CompareDialog', () => {
  it('explains where to find the other code, and when the device was added', async () => {
    open();
    const dialog = await screen.findByRole('dialog', { name: 'Compare codes' });
    expect(dialog).toHaveTextContent('Settings → Your devices');
    expect(dialog).toHaveTextContent('Added 3 min ago');
  });

  it('shows both codes: theirs and this device’s, 30 digits in six groups of five', async () => {
    open();
    const theirs = await screen.findByRole('group', { name: 'Bob’s device code' });
    const mine = await screen.findByRole('group', { name: 'Your device code' });
    expect(theirs).toHaveAttribute('data-code', codeOf('bob', 'b2'));
    expect(mine).toHaveAttribute('data-code', codeOf('me', 'mine'));
    for (const group of [theirs, mine]) {
      const digits = [...group.querySelectorAll('span')].map((s) => s.textContent);
      expect(digits).toHaveLength(6);
      for (const d of digits) expect(d).toMatch(/^\d{5}$/);
    }
    expect(theirs).not.toHaveAttribute('data-code', mine.getAttribute('data-code'));
  });

  it('shows only theirs while this browser has no key of its own', async () => {
    fake.setOwn(null);
    open();
    await screen.findByRole('group', { name: 'Bob’s device code' });
    expect(screen.queryByRole('group', { name: 'Your device code' })).toBeNull();
  });

  it('approves and closes when the codes match', async () => {
    const onOpenChange = open();
    await userEvent.click(await screen.findByRole('button', { name: /They match/ }));
    expect(approve).toHaveBeenCalledWith('bob', 'b2');
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  });

  it('rejects and closes when they don’t', async () => {
    const onOpenChange = open();
    await userEvent.click(await screen.findByRole('button', { name: 'They don’t match' }));
    expect(reject).toHaveBeenCalledWith('bob', 'b2');
    expect(approve).not.toHaveBeenCalled();
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  });

  it('stays open when the decision didn’t go through', async () => {
    approve.mockResolvedValueOnce(false);
    const onOpenChange = open();
    await userEvent.click(await screen.findByRole('button', { name: /They match/ }));
    await waitFor(() => expect(approve).toHaveBeenCalled());
    expect(onOpenChange).not.toHaveBeenCalled();
    // …and both buttons work again.
    const dialog = screen.getByRole('dialog');
    await waitFor(() =>
      expect(within(dialog).getByRole('button', { name: /They match/ })).toBeEnabled(),
    );
  });

  it('offers nothing but the two decisions while one is in flight', async () => {
    let release!: (ok: boolean) => void;
    approve.mockImplementationOnce(() => new Promise<boolean>((r) => (release = r)));
    open();
    await userEvent.click(await screen.findByRole('button', { name: /They match/ }));
    expect(screen.getByRole('button', { name: 'They don’t match' })).toBeDisabled();
    await act(async () => release(true));
  });
});
