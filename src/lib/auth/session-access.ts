import type { JWT } from "next-auth/jwt"
import { getAccount, isDisabled } from "@/lib/admin"
import { ensureProfile, recordSignIn } from "@/lib/db/ensure-profile"
import { isSignInAllowed, nextToken } from "@/lib/auth/providers"
import { sessionSignedOut } from "@/lib/auth/revoked-tokens"
import { SIGN_UP_CLOSED, SIGN_UP_DISPOSABLE_EMAIL, SIGN_UP_RATE_LIMITED, SIGN_UP_UNVERIFIED } from "@/lib/auth/sign-in-errors"
import { isUninvitedDisposable } from "@/lib/auth/disposable-email"
import { isVerifiedForSignUp, takeSignUp } from "@/lib/auth/sign-up"
import { isPlusAddressed, normalizeEmail } from "@/lib/auth/validation"
import { bootstrapRoles } from "@/lib/roles/bootstrap"
import { acceptPendingMember } from "@/lib/roles/members"

// The database half of the Auth.js callbacks (src/auth.ts); providers.ts keeps
// the pure half. A disabled profile can't sign in, and its live session ends
// at the next auth(). So does a deleted one's, on every device:
// deletion clears the profile's email, so the session carries the profile id
// it signed in as, and ends once its email no longer belongs to that profile.
// Otherwise its next request's ensureProfile({ email }) would quietly create a
// new, empty account without a sign-in.

/**
 * signIn callback: the domain/verified gate, then a pre-added role applies,
 * then not disabled; offers the first-owner claim. The pre-add goes before the
 * disabled check because it is how a removed person comes back. If applying it
 * fails, sign-in fails and the add stays pending for the next try.
 */
export async function allowSignIn(
  params: {
    user?: { email?: string | null } | null
    profile?: Record<string, unknown> | null
    provider?: string
  },
  allowedDomains: readonly string[],
  allowedEmails: readonly string[] = [],
): Promise<boolean> {
  const email = params.user?.email
  if (!isSignInAllowed(params, allowedDomains, allowedEmails) || !email) return false
  await acceptPendingMember(email)
  if (await isDisabled(email)) return false
  try {
    await bootstrapRoles({ signedInEmail: email })
  } catch (err) {
    // Not fatal: getAuthenticatedUser offers the claim again.
    console.error("[roles] Bootstrap at sign-in failed:", err)
  }
  return true
}

/**
 * signIn callback for an email the sign-in policy doesn't admit, multi-tenant
 * only (src/lib/auth/sign-up.ts): the method must prove the address, the
 * account must not be disabled, and a new account counts against the sign-up
 * rate limit before it is created. A "+tag" address is refused, as by
 * isSignInAllowed. It joins no org: not the deployment's
 * (allowSignIn's pre-adds and owner claim are skipped), and its invitations
 * wait for it to answer them. Unless sign-up is `open` (isSignUpOpen), only a
 * member of another org, or an address one has invited, gets in; a profile
 * row alone doesn't count (hasOrgOrOpenInvite). Open, a new account
 * on a disposable domain is refused unless another org has invited it
 * (isUninvitedDisposable). Only an account that has signed in is
 * exempt from that and the rate limit: an invite's profile alone is not
 * (hasSignedIn). A string is
 * where Auth.js redirects instead: the Create an account page while sign-up is
 * open, the sign-in page otherwise.
 */
export async function allowSignUp(
  params: {
    user?: { email?: string | null } | null
    profile?: Record<string, unknown> | null
    provider?: string
  },
  ip: string | null,
  open: boolean,
): Promise<boolean | string> {
  const page = open ? "/signup" : "/login"
  const raw = params.user?.email
  if (!raw || !isVerifiedForSignUp(params.provider, params.profile)) return `${page}?error=${SIGN_UP_UNVERIFIED}`
  if (isPlusAddressed(raw)) return false
  const email = normalizeEmail(raw)
  if (await isDisabled(email)) return false
  // Imported lazily so this module doesn't open a pool for the pure callbacks' tests.
  if (!open) {
    const { hasOrgOrOpenInvite } = await import("@/lib/roles/org-members")
    if (!(await hasOrgOrOpenInvite(email))) return `${page}?error=${SIGN_UP_CLOSED}`
  }
  const { ensureProfile, hasSignedIn } = await import("@/lib/db/ensure-profile")
  if (await hasSignedIn(email)) return true
  if (open && (await isUninvitedDisposable(email))) return `${page}?error=${SIGN_UP_DISPOSABLE_EMAIL}`
  if (!takeSignUp(email, ip)) return `${page}?error=${SIGN_UP_RATE_LIMITED}`
  await ensureProfile({ email })
  return true
}

/**
 * jwt callback: nextToken (`multiTenant`: any account), then null (signed out)
 * once the profile is disabled or deleted, or its session signed out in another
 * browser, which leaves copies of its cookie valid. Stamps `profileId` at sign-in, and
 * the sign-in on the profile (recordSignIn); a
 * token from before stamping takes its email's current profile. Runs on every
 * auth(), so the session ends within the access cache's lifetime. Fails open: a
 * database blip must not sign everyone out (a null here deletes the session
 * cookie).
 */
export async function nextSessionToken(
  token: JWT,
  user: { email?: string | null } | null | undefined,
  allowedDomains: readonly string[],
  allowedEmails: readonly string[] = [],
  multiTenant = false,
): Promise<JWT | null> {
  const next = nextToken(token, user, allowedDomains, allowedEmails, multiTenant)
  if (!next?.email) return next
  // Its own try, ahead of the disabled/deleted checks: a sign-out read that
  // throws (cache miss + DB down) must still let them run, so a cached
  // disabled:true keeps refusing through a blip. Fails open: a null here
  // deletes the cookie.
  try {
    if (!user && typeof next.sid === "string" && (await sessionSignedOut(next.sid))) return null
  } catch (err) {
    console.error("[auth] Sign-out check failed:", err instanceof Error ? err.name : "unknown")
  }
  try {
    if (user) {
      const { id } = await ensureProfile({ email: next.email })
      next.profileId = id
      // Not fatal, and must not skip the disabled check below: the next sign-in records it.
      await recordSignIn(id).catch((err) => console.error("[auth] Recording the sign-in failed:", err))
    }
    let account = await getAccount(next.email)
    // The cache can still hold the miss from before sign-in created the profile.
    if (typeof next.profileId === "string" && account?.profileId !== next.profileId) {
      account = await getAccount(next.email, { fresh: true })
      if (account?.profileId !== next.profileId) return null
    }
    if (account?.disabled) return null
    if (account && next.profileId === undefined) next.profileId = account.profileId
  } catch (err) {
    // The name only: a DB error's message can quote query params (the email).
    console.error("[auth] Disabled check failed:", err instanceof Error ? err.name : "unknown")
  }
  return next
}
