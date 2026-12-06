import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { INSECURE_BODY, INSECURE_SHORT, INSECURE_TITLE } from '@/lib/insecure';
import { InsecureBanner } from './InsecureBanner';

afterEach(() => vi.unstubAllGlobals());

describe('InsecureBanner', () => {
  it('says the connection isn’t secure when the page isn’t a secure context', () => {
    vi.stubGlobal('isSecureContext', false);
    render(<InsecureBanner />);
    const banner = screen.getByRole('status', { name: 'Connection security' });
    expect(banner).toHaveTextContent(INSECURE_TITLE);
    expect(banner).toHaveTextContent(INSECURE_SHORT);
  });

  it('stays short: the full reason is for the sign-in page, not the strip', () => {
    vi.stubGlobal('isSecureContext', false);
    render(<InsecureBanner />);
    const banner = screen.getByRole('status', { name: 'Connection security' });
    expect(banner).not.toHaveTextContent(INSECURE_BODY);
    // About two lines at 13px on a 360px-wide phone.
    expect(banner.textContent!.length).toBeLessThanOrEqual(100);
  });

  it('can’t be dismissed: there is nothing to press', () => {
    vi.stubGlobal('isSecureContext', false);
    render(<InsecureBanner />);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('keeps its icon out of the reading order', () => {
    vi.stubGlobal('isSecureContext', false);
    render(<InsecureBanner />);
    expect(screen.getByRole('status').querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
  });

  it('shows nothing on a secure page', () => {
    vi.stubGlobal('isSecureContext', true);
    const { container } = render(<InsecureBanner />);
    expect(container).toBeEmptyDOMElement();
  });
});
