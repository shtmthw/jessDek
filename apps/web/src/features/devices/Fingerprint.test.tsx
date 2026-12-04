import { render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FingerprintCode } from './Fingerprint';
import { codeOf, entry, fake } from './testkit';

vi.mock('@/features/devices', async () => await import('./testkit'));

beforeEach(() => {
  fake.reset();
  fake.set([entry({ userId: 'bob', deviceId: 'b1' })]);
});

describe('FingerprintCode', () => {
  it('shows the code as six groups of five digits, named for screen readers', async () => {
    render(<FingerprintCode userId="bob" deviceId="b1" label="Bob’s device code" />);
    const group = await screen.findByRole('group', { name: 'Bob’s device code' });
    const code = codeOf('bob', 'b1');
    expect(group).toHaveAttribute('data-code', code);
    expect(group).toHaveTextContent(code.replaceAll(' ', ''));
    expect([...group.querySelectorAll('span')].map((s) => s.textContent)).toEqual(code.split(' '));
  });

  it('draws a placeholder (and no code) for a device it doesn’t know', async () => {
    const { container } = render(
      <FingerprintCode userId="bob" deviceId="nope" label="Unknown device code" />,
    );
    await Promise.resolve();
    expect(screen.queryByRole('group')).toBeNull();
    expect(container.querySelector('.skeleton')).not.toBeNull();
  });

  it('follows the device it is given', async () => {
    fake.add(entry({ userId: 'bob', deviceId: 'b2' }));
    const { rerender } = render(<FingerprintCode userId="bob" deviceId="b1" label="Code" />);
    expect(await screen.findByRole('group', { name: 'Code' })).toHaveAttribute(
      'data-code',
      codeOf('bob', 'b1'),
    );
    rerender(<FingerprintCode userId="bob" deviceId="b2" label="Code" />);
    await waitFor(() =>
      expect(screen.getByRole('group', { name: 'Code' })).toHaveAttribute(
        'data-code',
        codeOf('bob', 'b2'),
      ),
    );
  });
});
