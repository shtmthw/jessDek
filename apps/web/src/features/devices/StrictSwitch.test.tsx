import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { StrictSwitch } from './StrictSwitch';
import { fake, isStrict, setStrict } from './testkit';

vi.mock('@/features/devices', async () => await import('./testkit'));
const toasts = vi.hoisted(() => Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }));
vi.mock('sonner', () => ({ toast: toasts }));

const toggle = () => screen.getByRole('switch', { name: 'Approve every device myself' });

beforeEach(() => {
  fake.reset();
  toasts.error.mockClear();
});

describe('StrictSwitch', () => {
  it('is off by default, and explains what turning it on does', () => {
    render(<StrictSwitch />);
    expect(toggle()).toHaveAttribute('aria-checked', 'false');
    const hint = document.getElementById(toggle().getAttribute('aria-describedby') ?? '');
    expect(hint).toHaveTextContent(
      'People you open a chat with from now on will have all their devices wait for your approval',
    );
    expect(hint).toHaveTextContent('People you already know keep the devices you’ve approved');
  });

  it('shows what the trust store says when it opens', async () => {
    await act(() => setStrict(true));
    setStrict.mockClear();
    render(<StrictSwitch />);
    expect(toggle()).toHaveAttribute('aria-checked', 'true');
    expect(setStrict).not.toHaveBeenCalled();
  });

  it('turns strict mode on, and off again', async () => {
    render(<StrictSwitch />);
    await userEvent.click(toggle());
    expect(setStrict).toHaveBeenLastCalledWith(true);
    await waitFor(() => expect(isStrict()).toBe(true));
    expect(toggle()).toHaveAttribute('aria-checked', 'true');

    await userEvent.click(toggle());
    expect(setStrict).toHaveBeenLastCalledWith(false);
    await waitFor(() => expect(isStrict()).toBe(false));
    expect(toggle()).toHaveAttribute('aria-checked', 'false');
  });

  it('moves the moment it’s pressed, before the setting is saved', async () => {
    const save = setStrict.getMockImplementation()!;
    let release!: () => void;
    setStrict.mockImplementationOnce(async (on) => {
      await new Promise<void>((r) => (release = r));
      await save(on);
    });
    render(<StrictSwitch />);
    await userEvent.click(toggle());
    expect(toggle()).toHaveAttribute('aria-checked', 'true');
    expect(isStrict()).toBe(false); // not saved yet
    await act(async () => release());
    await waitFor(() => expect(isStrict()).toBe(true));
    expect(toggle()).toHaveAttribute('aria-checked', 'true');
  });

  it('follows a change made elsewhere (another tab) while it’s open', async () => {
    render(<StrictSwitch />);
    expect(toggle()).toHaveAttribute('aria-checked', 'false');
    await act(() => setStrict(true));
    expect(toggle()).toHaveAttribute('aria-checked', 'true');
    await act(() => setStrict(false));
    expect(toggle()).toHaveAttribute('aria-checked', 'false');
  });

  it('slides back and says so when the setting can’t be saved', async () => {
    setStrict.mockRejectedValueOnce(new Error('disk full'));
    render(<StrictSwitch />);
    await userEvent.click(toggle());
    await waitFor(() =>
      expect(toasts.error).toHaveBeenCalledWith('Couldn’t save that. Try again.'),
    );
    await waitFor(() => expect(toggle()).toHaveAttribute('aria-checked', 'false'));
    expect(isStrict()).toBe(false);
  });

  it('settles on the last press when pressed twice quickly', async () => {
    const save = setStrict.getMockImplementation()!;
    const releases: Array<() => void> = [];
    for (let i = 0; i < 2; i++)
      setStrict.mockImplementationOnce(async (on) => {
        await new Promise<void>((r) => releases.push(r));
        await save(on);
      });
    render(<StrictSwitch />);
    await userEvent.click(toggle()); // on…
    await userEvent.click(toggle()); // …and off again, while the first is still being saved
    expect(toggle()).toHaveAttribute('aria-checked', 'false');
    // The first save landing (strict mode is now really on) must not flash over the newer press.
    await act(async () => releases[0]?.());
    await waitFor(() => expect(isStrict()).toBe(true));
    expect(toggle()).toHaveAttribute('aria-checked', 'false');
    await act(async () => releases[1]?.());
    await waitFor(() => expect(isStrict()).toBe(false));
    expect(toggle()).toHaveAttribute('aria-checked', 'false');
    expect(setStrict.mock.calls.map((c) => c[0])).toEqual([true, false]);
  });
});
