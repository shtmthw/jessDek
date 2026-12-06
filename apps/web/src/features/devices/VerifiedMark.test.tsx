import { render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { isVerified, VerifiedMark } from './VerifiedMark';

const base = { state: 'trusted', keyChanged: false, verified: true } as const;

describe('isVerified', () => {
  it('is true for a trusted device whose code was compared', () => {
    expect(isVerified(base)).toBe(true);
  });

  it('is false for one that was only approved, and for a record from before verifying existed', () => {
    expect(isVerified({ ...base, verified: false })).toBe(false);
    expect(isVerified({ state: 'trusted', keyChanged: false })).toBe(false);
  });

  it('is false once it isn’t trusted, whatever an old record says', () => {
    expect(isVerified({ ...base, state: 'pending' })).toBe(false);
    expect(isVerified({ ...base, state: 'rejected' })).toBe(false);
  });

  it('is false when its key changed: that outranks everything', () => {
    expect(isVerified({ ...base, keyChanged: true })).toBe(false);
  });
});

describe('VerifiedMark', () => {
  it('says "Verified" for a verified device, and nothing for one that isn’t', () => {
    const { rerender, container } = render(<VerifiedMark device={base} />);
    expect(screen.getByText('Verified')).toBeInTheDocument();
    rerender(<VerifiedMark device={{ ...base, verified: false }} />);
    return waitFor(() => expect(container).toBeEmptyDOMElement());
  });

  it('keeps its icon out of the reading order', () => {
    render(<VerifiedMark device={base} />);
    expect(screen.getByText('Verified').querySelector('svg')).toHaveAttribute(
      'aria-hidden',
      'true',
    );
  });

  it('appears when a device becomes verified while it is on screen', async () => {
    const { rerender } = render(<VerifiedMark device={{ ...base, verified: false }} />);
    expect(screen.queryByText('Verified')).toBeNull();
    rerender(<VerifiedMark device={base} />);
    expect(await screen.findByText('Verified')).toBeInTheDocument();
  });
});
