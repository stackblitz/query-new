import type { SupportStop } from '@/lib/platform/support';

/** A platform admin's support session in another org, as the server verified it. */
export interface SupportStatus {
  orgId: string;
  orgName: string | null;
  expiresAt: string;
  /** Set once it stopped server-side: its requests are refused until the admin leaves. */
  stopped?: SupportStop;
}

function parseStopped(value: unknown): SupportStop | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { why, by, reason } = value as { why?: unknown; by?: unknown; reason?: unknown };
  if (why === 'ended-by-org') return typeof by === 'string' ? { why, by, reason: typeof reason === 'string' ? reason : null } : undefined;
  return why === 'org-suspended' || why === 'org-deleted' || why === 'member-removed' || why === 'account-deleted' || why === 'account-disabled' ? { why } : undefined;
}

/**
 * The impersonation target the server actually verified, with the support
 * session it runs under if any, or null. The banner trusts only GET
 * /api/admin/status (signed httpOnly token), never a client cookie, so any
 * other answer means "not impersonating". undefined when the server could not
 * tell (a 5xx, or no response): the cookie may still be honoured, so the
 * caller keeps what it showed.
 */
export async function fetchImpersonation(fetchImpl: typeof fetch = fetch): Promise<{ email: string; support: SupportStatus | null } | null | undefined> {
  let res: Response;
  try {
    res = await fetchImpl('/api/admin/status', { cache: 'no-store' });
  } catch {
    return undefined;
  }
  if (res.status >= 500) return undefined;
  try {
    if (!res.ok) return null;
    const data = (await res.json()) as { impersonating?: unknown; support?: Partial<SupportStatus> | null } | null;
    const target = data?.impersonating;
    if (typeof target !== 'string' || !target) return null;
    const support = data?.support;
    const stopped = parseStopped(support?.stopped);
    return {
      email: target,
      support:
        support && typeof support.orgId === 'string' && typeof support.expiresAt === 'string'
          ? {
              orgId: support.orgId,
              orgName: typeof support.orgName === 'string' ? support.orgName : null,
              expiresAt: support.expiresAt,
              ...(stopped && { stopped }),
            }
          : null,
    };
  } catch {
    return null;
  }
}

/**
 * What Exit's request came to. Not ok: a non-2xx answer (a 401/403 from
 * requireAdmin, a 5xx) or no answer at all, so the cookie may still be set
 * and reloading would just show the impersonation again. Ok: the
 * server cleared the cookie, with unrecordedUntil set if it couldn't record
 * the stop.
 */
export type ExitOutcome = { ok: false } | { ok: true; unrecordedUntil: Date | null };

/** What both Exit buttons say when the request failed. */
export const EXIT_FAILED_NOTICE = 'Exit failed, try again';

/**
 * Exit (DELETE /api/admin/impersonate). unrecordedUntil is when the token
 * expires if the server couldn't record the stop: live views open in
 * other tabs and copies of the cookie are honoured elsewhere until then, so the
 * admin is told before the page reloads. Never throws.
 */
export async function exitImpersonation(fetchImpl: typeof fetch = fetch): Promise<ExitOutcome> {
  let res: Response;
  try {
    res = await fetchImpl('/api/admin/impersonate', { method: 'DELETE' });
  } catch {
    return { ok: false };
  }
  // A redirect (src/proxy.ts sends a request with no session to /login) means
  // the route never answered, whatever the page it lands on returns.
  if (!res.ok || res.redirected) return { ok: false };
  try {
    const until = ((await res.json()) as { stopUnrecordedUntil?: unknown } | null)?.stopUnrecordedUntil;
    return { ok: true, unrecordedUntil: typeof until === 'string' && !Number.isNaN(Date.parse(until)) ? new Date(until) : null };
  } catch {
    // A 2xx that wasn't redirected came from the route, which cleared the cookie by then.
    return { ok: true, unrecordedUntil: null };
  }
}

/**
 * An impersonation's cookie is the browser's, but a start, switch or exit
 * reloads only the tab it was made in: the others' banners re-check when it is
 * announced here. The
 * name predates starts being announced; it is kept so tabs still running an
 * older build hear them too.
 */
export const IMPERSONATION_CHANNEL = 'qn-impersonation-exit';

/** Tells the browser's other tabs that impersonation started, switched target or ended. */
export function announceImpersonation(change: 'start' | 'exit') {
  if (typeof BroadcastChannel === 'undefined') return;
  const channel = new BroadcastChannel(IMPERSONATION_CHANNEL);
  channel.postMessage(change);
  channel.close();
}

// Exit reloads at once so no queued prompt restored before it can send as the
// admin; the warning crosses that reload here and AdminBanner shows it.
const EXIT_WARNING_KEY = 'qn-unrecorded-exit-warning';

/** Keeps an Exit warning for AdminBanner to show after the reload. */
export function stashExitWarning(warning: string): void {
  try {
    sessionStorage.setItem(EXIT_WARNING_KEY, warning);
  } catch {
    // Blocked storage: the reload still matters more than the warning.
  }
}

/** Returns and forgets the warning stashed before the reload, if any. */
export function takeExitWarning(): string | null {
  try {
    const warning = sessionStorage.getItem(EXIT_WARNING_KEY);
    sessionStorage.removeItem(EXIT_WARNING_KEY);
    return warning;
  } catch {
    return null;
  }
}

/** What Exit tells the admin when exitImpersonation returned `until`. */
export function unrecordedExitWarning(email: string, until: Date): string {
  const time = until.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return `Exit couldn't be recorded: tabs still open and any copy of this session may keep viewing as ${email} until ${time}. Close your other tabs.`;
}
