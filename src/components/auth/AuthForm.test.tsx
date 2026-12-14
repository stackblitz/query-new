// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

const signIn = vi.hoisted(() => vi.fn());
vi.mock('next-auth/react', () => ({ signIn }));

const { AuthForm } = await import('./AuthForm');

const EMAIL_LINK = { id: 'email-link', name: 'Email' };
const DEV = { id: 'credentials', name: 'Email' };
const GOOGLE = { id: 'google', name: 'Google' };

function renderForm(providers: { id: string; name: string }[], error?: string) {
  render(<AuthForm providers={providers} allowedEmailDomains={['acme.com']} displayName="Acme" error={error} />);
}

function submit(email: string) {
  fireEvent.change(screen.getByLabelText('Email'), { target: { value: email } });
  fireEvent.click(screen.getByRole('button', { name: 'Email me a sign-in link' }));
}

beforeEach(() => {
  signIn.mockReset();
  signIn.mockResolvedValue({ ok: true, status: 200, url: 'http://localhost/api/auth/verify-request', error: undefined });
});
afterEach(cleanup);

describe('AuthForm', () => {
  it('shows no email field without email-link or dev login', () => {
    renderForm([GOOGLE]);
    expect(screen.queryByLabelText('Email')).toBeNull();
    expect(screen.getByRole('button', { name: 'Continue with Google' })).toBeTruthy();
    expect(screen.getByText('Sign in with your Acme account to continue')).toBeTruthy();
  });

  it('shows the email field, not a provider button, for email-link', () => {
    renderForm([GOOGLE, EMAIL_LINK]);
    expect(screen.getByLabelText('Email')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Continue with Email' })).toBeNull();
    expect(screen.getByText('Enter your Acme email to continue')).toBeTruthy();
  });

  it('requests a link and says only that one was sent if the address can sign in', async () => {
    renderForm([EMAIL_LINK]);
    submit('bob@acme.com');
    expect(await screen.findByRole('status')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toContain('If bob@acme.com can sign in, we sent it a sign-in link');
    expect(signIn).toHaveBeenCalledWith('email-link', { email: 'bob@acme.com', redirect: false, redirectTo: '/' });
    expect(screen.queryByLabelText('Email')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Use a different email' }));
    expect(screen.getByLabelText('Email')).toBeTruthy();
  });

  it('checks the domain before asking the server', () => {
    renderForm([EMAIL_LINK]);
    submit('bob@other.com');
    expect(signIn).not.toHaveBeenCalled();
    expect(screen.getByText(/acme\.com/)).toBeTruthy();
  });

  it('explains a refused request', async () => {
    signIn.mockResolvedValue({ ok: true, status: 200, url: null, error: 'EmailLinkRateLimited' });
    renderForm([EMAIL_LINK]);
    submit('bob@acme.com');
    expect(await screen.findByText('Too many sign-in links requested. Wait a few minutes and try again.')).toBeTruthy();
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('explains a used or expired link coming back to /login', () => {
    renderForm([EMAIL_LINK], 'Verification');
    expect(screen.getByText('This sign-in link has expired or was already used. Request a new one.')).toBeTruthy();
  });

  it('keeps the dev login next to email-link outside production', async () => {
    signIn.mockResolvedValue({ ok: true, status: 200, url: '/', error: undefined });
    renderForm([EMAIL_LINK, DEV]);
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'bob@acme.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in without a link (development)' }));
    await vi.waitFor(() => expect(signIn).toHaveBeenCalledWith('credentials', { email: 'bob@acme.com', redirect: false, redirectTo: '/' }));
  });

  it('on a first-run install with no owner, points to the setup link', () => {
    render(<AuthForm providers={[]} allowedEmailDomains={[]} firstRun={{ awaitingOwner: true }} />);
    expect(screen.getByRole('status').textContent).toBe(
      'This install has no owner yet. To set it up, open the one-time setup link printed in the server log.',
    );
    expect(screen.queryByText('No sign-in method is configured.')).toBeNull();
  });

  it('on a first-run install, leaves who may sign in to the server: it admits addresses, not domains', async () => {
    signIn.mockResolvedValue({ ok: true, status: 200, url: '/', error: undefined });
    render(<AuthForm providers={[DEV]} allowedEmailDomains={[]} firstRun={{ awaitingOwner: false }} />);
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'owner@gmail.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign In' }));
    await vi.waitFor(() => expect(signIn).toHaveBeenCalledWith('credentials', { email: 'owner@gmail.com', redirect: false, redirectTo: '/' }));
  });

  it('keeps the dev-only form as it was', () => {
    renderForm([DEV]);
    expect(screen.getByRole('button', { name: 'Sign In' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Email me a sign-in link' })).toBeNull();
  });
  describe('open sign-up (multi-tenant)', () => {
    it('single-org: no "Create an account", and the domain check stays', () => {
      renderForm([EMAIL_LINK]);
      expect(screen.queryByRole('link', { name: 'Create an account' })).toBeNull();
      submit('bob@other.com');
      expect(signIn).not.toHaveBeenCalled();
    });

    it('offers "Create an account" next to sign-in and leaves who may sign in to the server', async () => {
      render(<AuthForm providers={[GOOGLE, EMAIL_LINK]} allowedEmailDomains={['acme.com']} signUp={{ mode: 'sign-in' }} />);
      expect(screen.getByRole('link', { name: 'Create an account' }).getAttribute('href')).toBe('/signup');
      expect(screen.getByText('Sign In')).toBeTruthy();
      submit('new@gmail.com');
      expect(await screen.findByRole('status')).toBeTruthy();
      expect(signIn).toHaveBeenCalledWith('email-link', { email: 'new@gmail.com', redirect: false, redirectTo: '/' });
    });

    it('the sign-up form: every method, and a way back to sign-in', () => {
      render(<AuthForm providers={[GOOGLE, EMAIL_LINK]} allowedEmailDomains={[]} signUp={{ mode: 'sign-up' }} />);
      expect(screen.getByText('Create an account')).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Continue with Google' })).toBeTruthy();
      expect(screen.getByLabelText('Email')).toBeTruthy();
      expect(screen.getByRole('link', { name: 'Sign in' }).getAttribute('href')).toBe('/login');
    });

    it('sign-up closed: no "Create an account", but an account on any domain can still ask', async () => {
      render(<AuthForm providers={[EMAIL_LINK]} allowedEmailDomains={['acme.com']} anyDomain />);
      expect(screen.queryByRole('link', { name: 'Create an account' })).toBeNull();
      submit('old@gmail.com');
      expect(await screen.findByRole('status')).toBeTruthy();
      expect(signIn).toHaveBeenCalledWith('email-link', { email: 'old@gmail.com', redirect: false, redirectTo: '/' });
    });

    it('explains a closed sign-up coming back to /login', () => {
      renderForm([EMAIL_LINK], 'SignUpClosed');
      expect(screen.getByText('There is no account for this email. Ask an organization admin to invite you.')).toBeTruthy();
    });

    it('explains a disposable address refused back on /signup', () => {
      render(<AuthForm providers={[GOOGLE, EMAIL_LINK]} allowedEmailDomains={[]} signUp={{ mode: 'sign-up' }} error="DisposableEmail" />);
      expect(screen.getByText("Accounts can't be created with a disposable email address. Use your work or personal email instead.")).toBeTruthy();
    });
  });
});
