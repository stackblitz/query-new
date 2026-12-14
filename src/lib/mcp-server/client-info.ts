import { positiveIntEnv } from './env';

/**
 * Who made this request, as far as the edge can tell us.
 *
 * Used for audit attribution: every row for one token carries the same
 * `user_id` and `token_id`, so if a token leaks, the caller's address is the
 * only field that separates the owner's traffic from an attacker's.
 *
 * ## Whether to trust either
 *
 * Only when the deployment says a proxy overwrites them on every request:
 * `TRUST_CLIENT_IP_HEADERS=true`. The self-host compose file sets it; set it in
 * any deployment behind a proxy that overwrites both. Otherwise both are whatever the caller sent, and
 * there is nothing better to fall back on: Next gives route handlers no socket
 * address, and fills `X-Forwarded-For` from the socket only when the request
 * has none, so a forged one survives. The answer is then null, as in dev, not
 * one shared key: a per-IP limit on a single bucket would let any caller use
 * up sign-in links and sign-ups for everyone.
 *
 * ## Which header to trust
 *
 * `X-Real-IP` first. ingress-nginx *sets* it, overwriting anything the client
 * sent, so a caller cannot forge it.
 *
 * `X-Forwarded-For` is the fallback, and its direction is the opposite of
 * `src/lib/request-url.ts` — do not copy the pattern from there. nginx builds
 * it with `$proxy_add_x_forwarded_for`, which *appends* the peer to whatever
 * arrived, so a caller sending `X-Forwarded-For: 1.2.3.4` produces
 * `1.2.3.4, <real client>`. The leftmost entry is attacker-controlled; the
 * rightmost is the one our own proxy wrote. Reading the left end would log
 * whatever an attacker chose — worse than logging nothing, because it would be
 * believed during an incident.
 *
 * `MCP_TRUSTED_PROXY_HOPS` says how many entries at the right end our own
 * infrastructure appended, so the value can be corrected without a deploy if a
 * hop is added (an external load balancer, or ingress-nginx configured with
 * `use-forwarded-headers: true`, which makes it trust the inbound chain rather
 * than append to it). 1 matches a single nginx in front of the app.
 */
const TRUSTED_PROXY_HOPS = positiveIntEnv('MCP_TRUSTED_PROXY_HOPS', 1);

/** Long enough for a real UA string, short enough to bound the column. */
const MAX_USER_AGENT_CHARS = 300;

export interface ClientInfo {
  ip: string | null;
  userAgent: string | null;
}

export function clientInfoFrom(request: Request): ClientInfo {
  return {
    ip: clientIpFrom((key) => request.headers.get(key)),
    userAgent: request.headers.get('user-agent')?.slice(0, MAX_USER_AGENT_CHARS) || null,
  };
}

let warnedUntrusted = false;

/** Exported for tests: the header-reading half, with no Request to build. */
export function clientIpFrom(get: (key: string) => string | null): string | null {
  const real = get('x-real-ip')?.trim();
  if (process.env.TRUST_CLIENT_IP_HEADERS !== 'true') {
    // Next never sets X-Real-IP itself, so seeing one usually means a proxy the
    // deployment forgot to declare; per-IP limits are off until it does.
    if (real && !warnedUntrusted) {
      warnedUntrusted = true;
      console.warn('[client-ip] Ignoring X-Real-IP and X-Forwarded-For: TRUST_CLIENT_IP_HEADERS is not "true", so per-IP limits are off and audit rows carry no address. Set it only behind a proxy that overwrites both (docs/SELF_HOST.md#reverse-proxy).');
    }
    return null;
  }
  if (real) return real;

  const chain = get('x-forwarded-for')
    ?.split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);

  if (!chain?.length) return null;

  // Each of our proxies appends the address it received the connection from,
  // so counting HOPS entries in from the right lands on the outermost address
  // still written by our own infrastructure. One hop (nginx alone) is the last
  // entry; two (an LB in front of nginx) is the one before it.
  const index = chain.length - TRUSTED_PROXY_HOPS;
  return chain[Math.max(0, index)] ?? null;
}
