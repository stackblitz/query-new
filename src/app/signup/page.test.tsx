import { isValidElement, type ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthSettings } from '@/lib/auth/config';

// /signup and /login's "Create an account": multi-tenant with
// SIGN_UP=open only, and only the methods that can prove an address.
// Single-org installs are unchanged.

vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('NEXT_NOT_FOUND');
  },
  redirect: (to: string) => {
    throw new Error(`NEXT_REDIRECT ${to}`);
  },
}));
let settings: AuthSettings;
vi.mock('@/lib/auth/config', () => ({ getAuthSettings: async () => settings }));

const { default: SignUpPage } = await import('./page');
const { default: LoginPage } = await import('../login/page');
const { AuthForm } = await import('@/components/auth/AuthForm');

const params = { searchParams: Promise.resolve({}) };

/** The AuthForm a page renders, with its props, wherever the layout wrappers put it. */
function formOf(page: ReactElement<{ children?: unknown }>) {
  const find = (node: unknown): ReactElement | undefined => {
    if (Array.isArray(node)) return node.map(find).find(Boolean);
    if (!isValidElement<{ children?: unknown }>(node)) return undefined;
    return node.type === AuthForm ? node : find(node.props.children);
  };
  const form = find(page);
  if (!form) throw new Error('no AuthForm');
  return form.props as Parameters<typeof AuthForm>[0];
}

beforeEach(() => {
  settings = {
    source: 'org-config',
    allowedEmailDomains: ['acme.com'],
    allowedEmails: [],
    displayName: 'Acme',
    providers: [
      { type: 'google', clientId: 'g', clientSecret: 's' },
      { type: 'trusted-header', emailHeader: 'x-email' },
      { type: 'email-link', origin: 'https://app.example' },
    ],
    warnings: [],
  };
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('single-org install', () => {
  it('has no /signup page', async () => {
    await expect(SignUpPage(params)).rejects.toThrow('NEXT_NOT_FOUND');
  });

  it("keeps /login as it was: no sign-up link, the company's name and domains", async () => {
    const form = formOf(await LoginPage(params));
    expect(form.signUp).toBeUndefined();
    expect(form.displayName).toBe('Acme');
    expect(form.allowedEmailDomains).toEqual(['acme.com']);
    expect(form.anyDomain).toBe(false);
  });

  it('ignores SIGN_UP=open', async () => {
    vi.stubEnv('SIGN_UP', 'open');
    await expect(SignUpPage(params)).rejects.toThrow('NEXT_NOT_FOUND');
    expect(formOf(await LoginPage(params)).signUp).toBeUndefined();
  });
});

describe('multi-tenant, sign-up closed (no SIGN_UP=open)', () => {
  beforeEach(() => {
    vi.stubEnv('MULTI_TENANT', 'true');
  });

  it('offers no "Create an account" on /login, but takes any domain and drops the company name', async () => {
    for (const value of ['', 'closed', 'true']) {
      vi.stubEnv('SIGN_UP', value);
      const form = formOf(await LoginPage(params));
      expect(form.signUp).toBeUndefined();
      expect(form.anyDomain).toBe(true);
      expect(form.displayName).toBeUndefined();
    }
  });

  it('sends /signup to /login', async () => {
    await expect(SignUpPage(params)).rejects.toThrow('NEXT_REDIRECT /login');
  });
});

describe('multi-tenant, SIGN_UP=open', () => {
  beforeEach(() => {
    vi.stubEnv('MULTI_TENANT', 'true');
    vi.stubEnv('SIGN_UP', 'open');
  });

  it('offers "Create an account" on /login, without the company name', async () => {
    const form = formOf(await LoginPage(params));
    expect(form.signUp).toEqual({ mode: 'sign-in' });
    expect(form.displayName).toBeUndefined();
  });

  it("/signup shows a refused sign-up's error (allowSignUp redirects there)", async () => {
    const form = formOf(await SignUpPage({ searchParams: Promise.resolve({ error: 'SignUpUnverified' }) }));
    expect(form.error).toBe('SignUpUnverified');
    expect(formOf(await SignUpPage({ searchParams: Promise.resolve({ error: 'DisposableEmail' }) })).error).toBe('DisposableEmail');
  });

  it('/signup offers only the methods that prove an address', async () => {
    const form = formOf(await SignUpPage(params));
    expect(form.signUp).toEqual({ mode: 'sign-up' });
    expect(form.providers.map((p) => p.id)).toEqual(['google', 'email-link']);
  });

  it('has no /signup, and no link to it, when no method can prove an address', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    settings = { ...settings, providers: [{ type: 'trusted-header', emailHeader: 'x-email' }] };
    await expect(SignUpPage(params)).rejects.toThrow('NEXT_NOT_FOUND');
    expect(formOf(await LoginPage(params)).signUp).toBeUndefined();
  });
});
