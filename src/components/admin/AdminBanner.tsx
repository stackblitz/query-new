'use client';

import { useState, useEffect } from 'react';
import { Shield, X } from 'lucide-react';
import { clearOrgScopedStorage } from '@/components/orgs/types';
import { EXIT_FAILED_NOTICE, announceImpersonation, exitImpersonation, fetchImpersonation, IMPERSONATION_CHANNEL, stashExitWarning, takeExitWarning, unrecordedExitWarning, type SupportStatus } from '@/lib/admin-status';

type Impersonation = { email: string; support: SupportStatus | null };

// An unknown answer (undefined) keeps what the banner showed: the cookie may
// still be honoured. With nothing shown yet it becomes 'unknown',
// which renders nothing but keeps polling until a check succeeds.
function follow(state: Impersonation | null | undefined) {
  return (prev: Impersonation | null | 'unknown') => (state !== undefined ? state : (prev ?? 'unknown'));
}

const STOPPED_BY_ORG: Record<'org-suspended' | 'org-deleted', string> = {
  'org-suspended': 'the organization was suspended',
  'org-deleted': 'the organization was deleted',
};

export function AdminBanner() {
  const [impersonating, setImpersonating] = useState<Impersonation | null | 'unknown'>(null);
  // Stashed by an Exit the server couldn't record just before it
  // reloaded; shown until the admin acknowledges it.
  const [exitWarning, setExitWarning] = useState<string | null>(null);
  useEffect(() => {
    const warning = takeExitWarning();
    // Read after mount, not in render: the server has no sessionStorage to match.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (warning) setExitWarning(warning);
  }, []);
  // Set by an Exit whose request failed; cleared when Exit is tried again.
  const [exitFailed, setExitFailed] = useState(false);

  // The server's verified token is the only source of truth; nothing renders
  // until it answers. Starting impersonation reloads only its own tab, so
  // every banner, showing one or not, re-checks when another tab announces a
  // start, switch or exit.
  useEffect(() => {
    let cancelled = false;
    const sync = () => {
      fetchImpersonation().then((state) => {
        if (!cancelled) setImpersonating(follow(state));
      });
    };
    sync();
    const channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(IMPERSONATION_CHANNEL);
    channel?.addEventListener('message', sync);
    return () => {
      cancelled = true;
      channel?.close();
    };
  }, []);

  // The token expires after an hour. While impersonating, re-check on focus and
  // once a minute so a page left open stops claiming impersonation once
  // requests run as the admin again (at once when another tab exits, above). A
  // first check the server could not answer polls the same way, so the
  // banner appears once it recovers.
  // Everyone else is not polled.
  const active = impersonating !== null;
  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    const sync = () => {
      fetchImpersonation().then((state) => {
        if (!cancelled) setImpersonating(follow(state));
      });
    };
    window.addEventListener('focus', sync);
    const interval = window.setInterval(sync, 60_000);
    return () => {
      cancelled = true;
      window.removeEventListener('focus', sync);
      window.clearInterval(interval);
    };
  }, [active]);

  if (exitWarning) {
    return (
      <div role="alert" className="bg-red-600 text-white px-4 py-2 flex items-center justify-between gap-2 text-sm font-medium z-50 relative shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <Shield className="h-4 w-4 shrink-0" />
          <span>{exitWarning}</span>
        </div>
        <button
          onClick={() => setExitWarning(null)}
          className="px-2 py-1 rounded hover:bg-red-700 transition-colors shrink-0"
        >
          OK
        </button>
      </div>
    );
  }
  if (!impersonating || impersonating === 'unknown') return null;
  const { email, support } = impersonating;

  async function handleExit() {
    // A support session ends on its org's platform route, and the
    // admin goes back to the platform console.
    if (support) {
      await fetch(`/api/platform/orgs/${support.orgId}/support-session`, { method: 'DELETE' });
      clearOrgScopedStorage();
      announceImpersonation('exit');
      window.location.href = '/platform';
      return;
    }
    setExitFailed(false);
    const outcome = await exitImpersonation();
    // Announced even on a failure: a request whose answer was lost may still have
    // cleared the cookie, and other tabs only re-check the status.
    announceImpersonation('exit');
    if (!outcome.ok) setExitFailed(true);
    else {
      clearOrgScopedStorage();
      if (outcome.unrecordedUntil) stashExitWarning(unrecordedExitWarning(email, outcome.unrecordedUntil));
      window.location.reload();
    }
  }

  return (
    <div className="bg-amber-500 text-black px-4 py-2 flex items-center justify-between gap-2 text-sm font-medium z-50 relative shrink-0">
      <div className="flex items-center gap-2 min-w-0">
        <Shield className="h-4 w-4 shrink-0" />
        <span className="truncate">
          {/* The prefix alone is wider than the Exit button; on a phone the
              email is the only part that carries information. */}
          {support?.stopped?.why === 'ended-by-org' ? (
            // Ended by one of the org's owners: requests are refused until they leave.
            <>
              <span className="hidden sm:inline">Support access{support.orgName ? ` to ${support.orgName}` : ''} as {email} was ended by the organization: </span>
              <strong>{support.stopped.by}</strong>
              {support.stopped.reason && <span className="hidden sm:inline"> ({support.stopped.reason})</span>}
            </>
          ) : support?.stopped ? (
            // Stopped server-side otherwise: refused the same way until they leave.
            <>
              <span className="hidden sm:inline">Support access{support.orgName ? ` to ${support.orgName}` : ''} as {email} stopped: </span>
              <strong>
                {support.stopped.why === 'member-removed'
                  ? `${email} was removed from the organization`
                  : support.stopped.why === 'account-deleted'
                    ? `${email} deleted their account`
                    : support.stopped.why === 'account-disabled'
                      ? `${email}'s account was disabled`
                      : STOPPED_BY_ORG[support.stopped.why]}
              </strong>
            </>
          ) : support ? (
            <>
              <span className="hidden sm:inline">Support access{support.orgName ? ` to ${support.orgName}` : ''}, recorded in its audit log: acting as </span>
              <strong>{email}</strong>
              <span className="hidden sm:inline"> until {new Date(support.expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
            </>
          ) : (
            <>
              <span className="hidden sm:inline">Admin Mode: Viewing as </span>
              <strong>{email}</strong>
            </>
          )}
        </span>
      </div>
      {exitFailed && (
        <span role="alert" className="ml-auto shrink-0">
          {EXIT_FAILED_NOTICE}
        </span>
      )}
      <button
        onClick={handleExit}
        className="flex items-center gap-1 px-2 py-1 rounded hover:bg-amber-600 transition-colors shrink-0"
      >
        <X className="h-3 w-3" />
        {support?.stopped ? 'Leave' : support ? 'End' : 'Exit'}
      </button>
    </div>
  );
}
