import { hostGuard as defaultHostGuard, type HostGuard, type HostPolicy } from './host-policy';
import { pinnedFetch } from './pinned-fetch';

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/**
 * fetch for a URL an org admin chose: the URL's host must pass
 * `policy` (src/lib/net/host-policy.ts) before every request, and a redirect
 * is refused rather than followed to a host nothing checked. A host `exempt`
 * names (a vendor's own) skips the address check only: its redirects are
 * refused too, since one could point anywhere (a tenant's Supabase Edge
 * Function answers under *.supabase.co).
 *
 * A checked host's request goes through pinnedFetch with the guard's lookup,
 * so it connects only to addresses that passed `policy`: global fetch would
 * resolve the name again, and an answer that changed in between (DNS
 * rebinding with a zero TTL) would reach an internal address. An
 * exempt host's goes through global fetch.
 */
export function guardedFetch(
  policy: HostPolicy,
  options: { guard?: HostGuard; fetch?: FetchLike; exempt?: (host: string) => boolean } = {},
): FetchLike {
  const guard = options.guard ?? defaultHostGuard;
  let pinned: FetchLike | undefined;
  return async (input, init) => {
    const host = new URL(input instanceof Request ? input.url : String(input)).hostname;
    const exempt = options.exempt?.(host.toLowerCase()) ?? false;
    if (!exempt) await guard.check(host, policy);
    // Late-bound, so a test's stubbed global fetch applies.
    const send = options.fetch ?? (exempt ? fetch : (pinned ??= pinnedFetch(guard.lookup(policy))));
    return send(input, { ...init, redirect: 'error' });
  };
}
