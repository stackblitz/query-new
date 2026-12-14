import { DISPOSABLE_EMAIL_DOMAINS } from "@/lib/auth/disposable-email-domains"

/**
 * Disposable (throwaway) email domains, refused for new accounts in open
 * sign-up (src/lib/auth/session-access.ts allowSignUp, and
 * src/lib/auth/email-link.ts sends such an address no link). Existing
 * accounts, invitees and what the sign-in policy admits are never checked.
 *
 * The bundled list (./disposable-email-domains.ts) is never fetched at
 * runtime. SIGN_UP_BLOCKED_DOMAINS adds domains and SIGN_UP_ALLOWED_DOMAINS
 * takes them off (comma-separated, any case), read per call like SIGN_UP.
 * Server-only: the list is ~150 KB.
 */

type Env = Record<string, string | undefined>

let bundled: ReadonlySet<string> | null = null

function bundledDomains(): ReadonlySet<string> {
  bundled ??= new Set(DISPOSABLE_EMAIL_DOMAINS.split("\n").map((d) => d.trim()).filter(Boolean))
  return bundled
}

/** Lowercase ASCII (punycode) with no trailing dot: "Mailinator.COM." is mailinator.com. */
function canonicalDomain(domain: string): string {
  const d = domain.trim().toLowerCase().replace(/\.+$/, "")
  if (/^[\x21-\x7e]*$/.test(d)) return d
  try {
    return new URL(`http://${d}`).hostname
  } catch {
    return d
  }
}

function domainList(raw: string | undefined): Set<string> {
  return new Set(
    (raw ?? "")
      .split(",")
      .map((d) => canonicalDomain(d.trim().replace(/^[@.]+/, "")))
      .filter((d) => d.includes(".")),
  )
}

/**
 * Whether `email`'s domain, or a domain it is under (a.b.mailinator.com is
 * under mailinator.com), is disposable. The most specific listed domain
 * decides: SIGN_UP_ALLOWED_DOMAINS=x.mailinator.com lets that one subdomain
 * through, and SIGN_UP_BLOCKED_DOMAINS can block a subdomain of an allowed one.
 * A domain in both lists is allowed.
 */
export function isDisposableEmail(email: string, env: Env = process.env): boolean {
  const parts = email.split("@")
  if (parts.length !== 2) return false
  const labels = canonicalDomain(parts[1]).split(".")
  const allowed = domainList(env.SIGN_UP_ALLOWED_DOMAINS)
  const blocked = domainList(env.SIGN_UP_BLOCKED_DOMAINS)
  const list = bundledDomains()
  for (let i = 0; i < labels.length - 1; i++) {
    const domain = labels.slice(i).join(".")
    if (allowed.has(domain)) return false
    if (blocked.has(domain) || list.has(domain)) return true
  }
  return false
}

/** A disposable address (isDisposableEmail) that no org has invited or made a member: the invite is how it gets in. */
export async function isUninvitedDisposable(email: string, env: Env = process.env): Promise<boolean> {
  if (!isDisposableEmail(email, env)) return false
  // Imported lazily, like session-access.ts's: the check above stays pure.
  const { hasOrgOrOpenInvite } = await import("@/lib/roles/org-members")
  return !(await hasOrgOrOpenInvite(email))
}
