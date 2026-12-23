import { MockedProvider } from '@apollo/client/testing';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { ROULETTE_ENABLED } from '@/lib/gql';
import { AuthPage } from './AuthPage';

const page = (enabled: boolean) =>
  render(
    <MockedProvider
      mocks={[
        { request: { query: ROULETTE_ENABLED }, result: { data: { roulette: { enabled } } } },
      ]}
    >
      <MemoryRouter>
        <AuthPage />
      </MemoryRouter>
    </MockedProvider>,
  );

describe('the way into Roulette from the sign-in page', () => {
  it('is there when this server runs it', async () => {
    page(true);
    expect(await screen.findByRole('link', { name: 'Try Roulette' })).toHaveAttribute(
      'href',
      '/roulette',
    );
  });

  it('isn’t when it doesn’t, and nothing else is offered to guests', async () => {
    page(false);
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByRole('link', { name: 'Try Roulette' })).toBeNull();
    expect(screen.queryByText(/guest/i)).toBeNull();
  });
});
