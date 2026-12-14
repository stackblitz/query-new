'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { signIn } from 'next-auth/react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { isAllowedEmailDomain, getEmailDomainError } from '@/lib/auth/validation';
import type { EnabledProvider } from '@/lib/auth/providers';
import { CREDENTIALS_SIGN_IN_FAILED, SIGN_IN_FAILED, signInErrorMessage } from '@/lib/auth/sign-in-errors';
import { EMAIL_LINK_ID, EMAIL_LINK_MAX_AGE_MINUTES } from '@/lib/auth/email-link-constants';

const DEV_CREDENTIALS_ID = 'credentials';
const TRUSTED_HEADER_ID = 'trusted-header';
// signIn() defaults the callback URL to the current page and reads `?error=`
// back out of the result URL, so a stale /login?error= would report a failure
// for a sign-in that succeeded. Pin it to '/', or to `returnTo`.
const signInOptions = (redirectTo: string) => ({ redirect: false, redirectTo }) as const;

interface AuthFormProps {
  error?: string | null;
  /** Where to go after signing in, instead of '/': already validated (src/lib/auth/return-to.ts). */
  returnTo?: string;
  providers: EnabledProvider[];
  allowedEmailDomains: string[];
  /** Company name in the copy ("Enter your <displayName> email"); unset = generic. */
  displayName?: string;
  /** Multi-tenant: accounts on any domain sign in, so no domain check here; the server decides. */
  anyDomain?: boolean;
  /**
   * Set on a first-run install (AuthSettings.source 'first-run'), which admits
   * addresses rather than domains: the server alone decides who may sign in.
   */
  firstRun?: { awaitingOwner: boolean };
  /**
   * Set while anyone may create an account (isSignUpOpen): no domain
   * check here, and a link to the other mode. 'sign-up' is /signup's form.
   */
  signUp?: { mode: 'sign-in' | 'sign-up' };
}

export function AuthForm({ error: initialError, returnTo = '/', providers, allowedEmailDomains, displayName, anyDomain, firstRun, signUp }: AuthFormProps) {
  const creating = signUp?.mode === 'sign-up';
  const hasDevLogin = providers.some((p) => p.id === DEV_CREDENTIALS_ID);
  const hasTrustedHeader = providers.some((p) => p.id === TRUSTED_HEADER_ID);
  const hasEmailLink = providers.some((p) => p.id === EMAIL_LINK_ID);
  const oauthProviders = providers.filter(
    (p) => p.id !== DEV_CREDENTIALS_ID && p.id !== TRUSTED_HEADER_ID && p.id !== EMAIL_LINK_ID,
  );
  // Behind the SSO proxy the user is already identified: sign in without a
  // click. Skipped after a failure (?error=) so a rejected header cannot loop.
  const autoSignIn = hasTrustedHeader && !initialError;

  const [email, setEmail] = useState('');
  const [error, setError] = useState<string | null>(
    initialError ? signInErrorMessage(initialError) : null,
  );
  const [loading, setLoading] = useState(autoSignIn);
  // The address a sign-in link was requested for, once the request went through.
  const [linkRequestedFor, setLinkRequestedFor] = useState<string | null>(null);
  const autoSignInStarted = useRef(false);

  const onTrustedHeaderResult = (result: Awaited<ReturnType<typeof signIn>> | undefined) => {
    if (result?.error) {
      setError('Sign in failed. Your single sign-on session did not provide an allowed email.');
      setLoading(false);
    } else {
      window.location.href = returnTo;
    }
  };

  // signIn() rejects on a network error or a non-JSON / 5xx response; without
  // this the button stays on "Signing in..." forever.
  const onSignInRejected = () => {
    setError(SIGN_IN_FAILED);
    setLoading(false);
  };

  useEffect(() => {
    if (!autoSignIn || autoSignInStarted.current) return;
    autoSignInStarted.current = true;
    signIn(TRUSTED_HEADER_ID, signInOptions(returnTo)).then(onTrustedHeaderResult).catch(onSignInRejected);
    // Once per mount; returnTo is fixed for the page's life.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoSignIn]);

  const handleContinue = async () => {
    setError(null);
    setLoading(true);
    try {
      onTrustedHeaderResult(await signIn(TRUSTED_HEADER_ID, signInOptions(returnTo)));
    } catch {
      onSignInRejected();
    }
  };

  const handleOAuth = async (providerId: string) => {
    setError(null);
    setLoading(true);
    try {
      await signIn(providerId, { redirectTo: returnTo });
    } catch {
      onSignInRejected();
    }
  };

  // The domains are on this page already; whether an address on them may sign
  // in is never told: the server answers every request the same way.
  const startEmailSignIn = (): boolean => {
    setError(null);
    setLoading(true);
    if (firstRun || signUp || anyDomain || isAllowedEmailDomain(email, allowedEmailDomains)) return true;
    setError(getEmailDomainError(allowedEmailDomains));
    setLoading(false);
    return false;
  };

  const handleEmailLink = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!startEmailSignIn()) return;

    let result: Awaited<ReturnType<typeof signIn>>;
    try {
      result = await signIn(EMAIL_LINK_ID, { email, ...signInOptions(returnTo) });
    } catch {
      onSignInRejected();
      return;
    }

    setLoading(false);
    if (result?.error) setError(signInErrorMessage(result.error));
    else setLinkRequestedFor(email.trim());
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!startEmailSignIn()) return;

    let result: Awaited<ReturnType<typeof signIn>>;
    try {
      result = await signIn(DEV_CREDENTIALS_ID, {
        email,
        ...signInOptions(returnTo),
      });
    } catch {
      onSignInRejected();
      return;
    }

    if (result?.error) {
      setError(CREDENTIALS_SIGN_IN_FAILED);
      setLoading(false);
    } else {
      window.location.href = returnTo;
    }
  };

  const noProviders = providers.length === 0;

  return (
    <Card className="w-full max-w-md">
      <CardHeader>
        <CardTitle>{creating ? 'Create an account' : 'Sign In'}</CardTitle>
        <CardDescription>
          {creating
            ? 'Use your email or a sign-in provider. Next, create an organization or join one you were invited to.'
            : hasDevLogin || hasEmailLink
              ? `Enter your ${displayName ?? 'work'} email to continue`
              : `Sign in with your ${displayName ?? 'work'} account to continue`}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {error && (
          <div className="p-3 text-sm text-destructive bg-destructive/10 rounded-md">
            {error}
          </div>
        )}
        {firstRun?.awaitingOwner ? (
          <div className="p-3 text-sm text-muted-foreground" role="status">
            This install has no owner yet. To set it up, open the one-time setup link printed in the server log.
          </div>
        ) : (
          noProviders && (
            <div className="p-3 text-sm text-muted-foreground">
              No sign-in method is configured.
            </div>
          )
        )}
        {hasTrustedHeader && (
          <Button type="button" className="w-full" disabled={loading} onClick={handleContinue}>
            {loading ? 'Signing in...' : 'Continue'}
          </Button>
        )}
        {oauthProviders.map((p) => (
          <Button
            key={p.id}
            type="button"
            variant="outline"
            className="w-full"
            disabled={loading}
            onClick={() => handleOAuth(p.id)}
          >
            Continue with {p.name}
          </Button>
        ))}
        {linkRequestedFor !== null && (
          <div className="space-y-3 text-sm" role="status">
            <p>
              Check your inbox. If <span className="font-medium">{linkRequestedFor}</span> can sign in, we sent it a
              sign-in link. It works once and expires in {EMAIL_LINK_MAX_AGE_MINUTES} minutes.
            </p>
            <Button type="button" variant="outline" className="w-full" onClick={() => setLinkRequestedFor(null)}>
              Use a different email
            </Button>
          </div>
        )}
        {(hasDevLogin || hasEmailLink) && linkRequestedFor === null && (
          <form onSubmit={hasEmailLink ? handleEmailLink : handleSubmit} className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="email">Email</Label>
              <Input
                id="email"
                type="email"
                placeholder="you@example.com"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
                disabled={loading}
              />
            </div>
            <Button type="submit" className="w-full" disabled={loading}>
              {loading ? 'Signing in...' : hasEmailLink ? 'Email me a sign-in link' : creating ? 'Create account' : 'Sign In'}
            </Button>
            {/* Outside production the dev login sits next to email-link: one field, both ways in. */}
            {hasEmailLink && hasDevLogin && (
              <Button type="button" variant="outline" className="w-full" disabled={loading} onClick={handleSubmit}>
                Sign in without a link (development)
              </Button>
            )}
          </form>
        )}
        {signUp && (
          <p className="text-center text-sm text-muted-foreground">
            {creating ? 'Already have an account? ' : 'New here? '}
            <Link href={creating ? '/login' : '/signup'} className="font-medium text-foreground underline underline-offset-4">
              {creating ? 'Sign in' : 'Create an account'}
            </Link>
          </p>
        )}
      </CardContent>
    </Card>
  );
}
