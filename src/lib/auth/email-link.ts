import type { EmailConfig } from "next-auth/providers/email"
import { NextRequest } from "next/server"
import { EMAIL_LINK_ID, EMAIL_LINK_MAX_AGE_MINUTES } from "@/lib/auth/email-link-constants"
import { windowLimiter } from "@/lib/auth/rate-window"
import { isAllowedEmailDomain, isAllowedSignInEmail, isAscii, isEmailAddress, isPlusAddressed, normalizeEmail } from "@/lib/auth/validation"
import type { Admission } from "@/lib/auth/sign-up"

/**
 * Email-link sign-in: Auth.js's email provider, with the link sent by the
 * transactional email sender (src/lib/email/send.ts). Auth.js stores the
 * pending link through src/lib/auth/email-link-adapter.ts; sessions stay JWTs.
 *
 * Nobody learns from the response whether an address may sign in: every
 * request gets the same answer ("check your email"), the domain and disabled
 * checks run only when sending, and sending happens after the response.
 * Using a link goes through the signIn callback like every other method, so
 * a link can't sign in an address that isn't allowed even if one was stored.
 *
 * Auth.js builds the link from the request's URL, which follows the client's
 * Host / X-Forwarded-Host unless AUTH_URL (or NEXTAUTH_URL) pins it, so a link
 * (and the token in it) could point at a host the requester picked. Email-link
 * is only offered with one of them set (configLoginProviders), and a link that
 * doesn't start at that origin is never sent.
 */

// Per process, in memory (./rate-window.ts): the limits only dampen abuse
// (mail-bombing one inbox, spraying addresses); links reach only allowed
// inboxes, work once and expire. A shared table would cost a write per request
// and outlive nothing worth keeping.
const WINDOW_MS = 15 * 60_000
/** Link requests per address per window. */
export const EMAIL_LINK_REQUESTS_PER_EMAIL = 5
/** Link requests per client IP per window: an office behind one NAT is many people. */
export const EMAIL_LINK_REQUESTS_PER_IP = 30

const linkRequests = windowLimiter(WINDOW_MS, { perEmail: EMAIL_LINK_REQUESTS_PER_EMAIL, perIp: EMAIL_LINK_REQUESTS_PER_IP })

/**
 * The signIn callback while a link is being requested (before one exists).
 * Counts the request against its mailbox (rateLimitMailbox) and its client IP,
 * allowed address or not, so being refused here says nothing about the
 * address either. `ip` is null when there is none to trust
 * (src/lib/mcp-server/client-info.ts: no declared proxy, as in dev).
 */
export function takeEmailLinkRequest(email: string, ip: string | null, now = Date.now()): boolean {
  return linkRequests.take(rateLimitMailbox(email), ip, now)
}

const GMAIL_DOMAINS = new Set(["gmail.com", "googlemail.com"])

/**
 * One key for every spelling that lands in the same inbox, so the per-address
 * limit can't be multiplied by respelling one: "+tag" is dropped on every
 * domain, and Gmail also ignores dots and answers on googlemail.com. Only the
 * limit's key: the link still goes to the address as typed.
 */
function rateLimitMailbox(email: string): string {
  const normalized = normalizeEmail(email)
  const at = normalized.lastIndexOf("@")
  if (at < 0) return normalized
  const local = normalized.slice(0, at).split("+")[0]
  const domain = normalized.slice(at + 1)
  return GMAIL_DOMAINS.has(domain) ? `${local.replaceAll(".", "")}@gmail.com` : `${local}@${domain}`
}

type Env = Record<string, string | undefined>

/**
 * The origin every Auth.js URL starts at whatever the request's Host, or null
 * when nothing fixes it. next-auth's reqWithEnvURL rewrites each auth
 * request's origin to AUTH_URL's (NEXTAUTH_URL's when AUTH_URL is unset).
 * It hands Auth.js a NextRequest, whose url maps a loopback IP (127.x, [::1])
 * to localhost unless Next skips URL normalization
 * (__NEXT_NO_MIDDLEWARE_URL_NORMALIZE), so this origin does the same. Every
 * variable, that switch included, is read from `env`: NextRequest.url would
 * read the switch from process.env, so this takes nextUrl (always mapped).
 * next.config's skipProxyUrlNormalize is unsupported: it sets the switch as a
 * build-time define, which reaches NextRequest but not `env`, so links would
 * keep the loopback IP, miss this origin and never be sent.
 */
export function fixedAuthOrigin(env: Env): string | null {
  const url = env.AUTH_URL ?? env.NEXTAUTH_URL
  const parsed = url ? parseUrl(url) : null
  if (parsed?.protocol !== "https:" && parsed?.protocol !== "http:") return null
  if (env.__NEXT_NO_MIDDLEWARE_URL_NORMALIZE) return parsed.origin
  return new NextRequest(parsed.origin).nextUrl.origin
}

function parseUrl(url: string): URL | null {
  try {
    return new URL(url)
  } catch {
    return null
  }
}

/**
 * Sends the link to `email` when it may sign in: on an allowed domain, or
 * admitted by `admission` (src/lib/auth/sign-up.ts: any address while sign-up
 * is open, since the link is how it proves the address; with it
 * closed, an address the sign-in policy admits, a member of another org or
 * its invitee; open, not a new account on a disposable domain),
 * no "+tag"
 * in the local part, and not disabled, unless
 * removed and added again (signing in is how they come back), and only when
 * the link starts at `origin` (fixedAuthOrigin). Never throws and never logs
 * the link (it is a credential until used) or the address. Exported for tests;
 * the provider doesn't await it.
 */
export async function deliverSignInLink(
  email: string,
  url: string,
  allowedDomains: readonly string[],
  origin: string,
  admission: Admission = "policy",
  allowedEmails: readonly string[] = [],
): Promise<void> {
  try {
    if (parseUrl(url)?.origin !== origin) {
      console.error("[auth] sign-in link not sent: it does not start at the fixed auth origin (AUTH_URL/NEXTAUTH_URL)")
      return
    }
    if (!(admission === "policy" ? isAllowedEmailDomain(email, allowedDomains) : isEmailAddress(email))) return
    if (isPlusAddressed(email)) return
    // Sign-up closed: no link to an address signing in would refuse (allowSignUp).
    if (admission === "accounts" && !isAllowedSignInEmail(email, allowedDomains, allowedEmails) && !(await hasOrgOrInvite(email))) return
    // Sign-up open: none to a disposable address signing in would refuse either.
    if (admission === "anyone" && !isAllowedSignInEmail(email, allowedDomains, allowedEmails) && (await isDisposableSignUp(email))) return
    // Imported lazily so the provider list (src/lib/auth/providers.ts) stays
    // free of the database and the email sender.
    const { isDisabled } = await import("@/lib/admin")
    if (await isDisabled(email)) {
      const { canReturnViaPendingAdd } = await import("@/lib/roles/members")
      if (!(await canReturnViaPendingAdd(email))) return
    }
    const [{ sendEmail }, { signInLinkEmail }, { SINGLE_ORG_ID }] = await Promise.all([
      import("@/lib/email/send"),
      import("@/lib/email/templates"),
      import("@/lib/db/schema"),
    ])
    // The sign-in org: until the org is resolved before sign-in.
    await sendEmail(SINGLE_ORG_ID, email, signInLinkEmail({ url, expiresInMinutes: EMAIL_LINK_MAX_AGE_MINUTES }))
  } catch (err) {
    // sendEmail has logged its own failures, credentials redacted.
    console.error(`[auth] sign-in link not sent: ${err instanceof Error ? err.name : "unknown error"}`)
  }
}

async function hasOrgOrInvite(email: string): Promise<boolean> {
  // Lazily, like the rest of deliverSignInLink's database reads.
  const { hasOrgOrOpenInvite } = await import("@/lib/roles/org-members")
  return hasOrgOrOpenInvite(email)
}

async function isDisposableSignUp(email: string): Promise<boolean> {
  const [{ isUninvitedDisposable }, { hasSignedIn }] = await Promise.all([
    import("@/lib/auth/disposable-email"),
    import("@/lib/db/ensure-profile"),
  ])
  return (await isUninvitedDisposable(email)) && !(await hasSignedIn(email))
}

/** The longest address a link is sent to: RFC 5321's limit on a forward path. */
const EMAIL_LINK_MAX_EMAIL_LENGTH = 254

// Stands in for a longer address, so the rate-limit key and the stored row
// stay small. The space in the local part fails every domain check, so
// nothing is ever sent to it, and the response is the same as for any address.
const OVERLONG_EMAIL = "address too long@invalid"
// Stands in, the same way, for an address that is not printable ASCII after
// NFKC, so a link only ever goes to a plain ASCII address.
const NON_ASCII_EMAIL = "address not ascii@invalid"

/**
 * Replaces Auth.js's default, which keeps the part before a second "@" (the
 * domain gate needs the whole address), so it must also do the default's NFKC
 * (GHSA-7rqj-j65f-68wh): "＠" becomes "@", and the gate then refuses the extra
 * one. NFKC stays here, not in normalizeEmail: the link goes to the folded
 * address, so folding can't hand one person's profile to another, whereas for
 * an IdP-asserted address it would merge "ａlice@" into "alice@".
 */
function normalizeIdentifier(identifier: unknown): string {
  if (typeof identifier !== "string" || !identifier.trim()) throw new Error("Missing email")
  const email = normalizeEmail(identifier.normalize("NFKC"))
  if (email.length > EMAIL_LINK_MAX_EMAIL_LENGTH) return OVERLONG_EMAIL
  return isAscii(email) ? email : NON_ASCII_EMAIL
}

// Deliveries still in flight: the provider doesn't wait for them, tests can.
const deliveries = new Set<Promise<void>>()

/** Test-only seam over the module's in-memory state. */
export const emailLinkForTests = {
  /** Forgets every counted request and every delivery still in flight. */
  reset(): void {
    linkRequests.reset()
    deliveries.clear()
  },
  /** Resolves once every link delivery started since the last reset has finished. */
  async deliveriesSettled(): Promise<void> {
    await Promise.all(deliveries)
  },
}

/** `origin`: the fixed origin links must start at (fixedAuthOrigin). `admission`, `allowedEmails`: deliverSignInLink. */
export function emailLinkProvider(
  allowedDomains: readonly string[],
  origin: string,
  admission: Admission = "policy",
  allowedEmails: readonly string[] = [],
): EmailConfig {
  return {
    id: EMAIL_LINK_ID,
    type: "email",
    name: "Email",
    maxAge: EMAIL_LINK_MAX_AGE_MINUTES * 60,
    normalizeIdentifier,
    sendVerificationRequest({ identifier, url }) {
      // Not awaited: the response must not wait on (or reveal) whether a link went out.
      const delivery = deliverSignInLink(identifier, url, allowedDomains, origin, admission, allowedEmails)
      deliveries.add(delivery)
      void delivery.finally(() => deliveries.delete(delivery))
    },
  }
}
