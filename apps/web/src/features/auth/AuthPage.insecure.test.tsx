import { MockedProvider } from '@apollo/client/testing';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { INSECURE_BODY, INSECURE_TITLE } from '@/lib/insecure';
import { AuthPage } from './AuthPage';

afterEach(() => vi.unstubAllGlobals());

const show = () =>
  render(
    <MockedProvider>
      <MemoryRouter>
        <AuthPage />
      </MemoryRouter>
    </MockedProvider>,
  );

describe('AuthPage on a page that isn’t secure', () => {
  it('warns above the form, as an alert, before the password is typed', () => {
    vi.stubGlobal('isSecureContext', false);
    show();
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent(INSECURE_TITLE);
    expect(alert).toHaveTextContent(INSECURE_BODY);
    // Above the form: the warning comes first in the document.
    const form = document.querySelector('form')!;
    expect(alert.compareDocumentPosition(form) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('keeps warning on the sign-up form too', async () => {
    vi.stubGlobal('isSecureContext', false);
    show();
    await userEvent.click(screen.getByRole('tab', { name: 'Sign up' }));
    expect(screen.getByRole('alert')).toHaveTextContent(INSECURE_TITLE);
    expect(screen.getByLabelText('Email')).toBeInTheDocument();
  });

  it('shows no warning on a secure page', () => {
    vi.stubGlobal('isSecureContext', true);
    show();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText(INSECURE_TITLE)).toBeNull();
    // The form itself is untouched.
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeInTheDocument();
  });
});
