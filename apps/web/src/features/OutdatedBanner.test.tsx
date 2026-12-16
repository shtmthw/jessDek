import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { markOutdated, resetOutdated } from '@/lib/outdated';
import { OutdatedBanner } from './OutdatedBanner';

beforeEach(resetOutdated);
afterEach(() => vi.unstubAllGlobals());

describe('OutdatedBanner', () => {
  it('shows nothing while this tab is up to date', () => {
    const { container } = render(<OutdatedBanner />);
    expect(container).toBeEmptyDOMElement();
  });

  it('appears as soon as the tab is marked out of date, asking for a reload', () => {
    render(<OutdatedBanner />);
    expect(screen.queryByRole('status', { name: 'Update' })).toBeNull();
    act(() => markOutdated());
    const banner = screen.getByRole('status', { name: 'Update' });
    expect(banner).toHaveTextContent('Please reload.');
    expect(banner).toHaveTextContent(
      'jessDek was updated, and messages, photos and videos won’t move until you do.',
    );
    expect(within(banner).getByRole('button', { name: 'Reload' })).toBeInTheDocument();
  });

  it('reloads the page from its button', async () => {
    const reload = vi.fn();
    vi.stubGlobal('location', { ...window.location, reload });
    markOutdated();
    render(<OutdatedBanner />);
    await userEvent.click(screen.getByRole('button', { name: 'Reload' }));
    expect(reload).toHaveBeenCalledOnce();
  });

  it('can’t be dismissed: Reload is the only thing to press', () => {
    markOutdated();
    render(<OutdatedBanner />);
    expect(screen.getAllByRole('button')).toHaveLength(1);
  });

  it('stays short, and keeps its icon out of the reading order', () => {
    markOutdated();
    render(<OutdatedBanner />);
    const banner = screen.getByRole('status', { name: 'Update' });
    // About two lines at 13px on a 360px-wide phone, as the InsecureBanner.
    expect(banner.textContent!.length).toBeLessThanOrEqual(100);
    expect(banner.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
  });
});
