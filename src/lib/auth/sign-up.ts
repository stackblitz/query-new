import { windowLimiter } from "@/lib/auth/rate-window"
import { EMAIL_LINK_ID } from "@/lib/auth/email-link-constants"
import type { LoginProvider } from "@/lib/auth/providers"
import { isMultiTenant, isSignUpOpen } from "@/lib/orgs/platform"

/**
 * Open sign-up. Multi-tenant with SIGN_UP=open only (isSignUpOpen): anyone may
 * create an account with an email their sign-in method proves is theirs. The
 * email is the identity: one profile per normalised address
 * (src/lib/db/ensure-profile.ts), so every method that proves the same address
 * reaches the same account. An account alone is in no org: it sees only
 * "Create an organization" and its invitations until it joins one
 * (src/lib/orgs/context.ts NoOrgError). The deployment's org stays limited to
 * what its sign-in policy admits (src/lib/orgs/membership.ts).
 *
 * Pure apart from the in-memory rate limit, so the rules are unit-testable;
 * src/lib/auth/session-access.ts applies them in the signIn callback.
 */

type Env = Record<string, string | undefined>

/**
 * Who signing in admits beyond the sign-in policy (allowed domains and emails):
 * - "policy": nobody (single-org);
 * - "accounts": members of another org, and people one has an open
 *   invitation for (multi-tenant, sign-up closed), not every account;
 * - "anyone": open sign-up (isSignUpOpen).
 */
export type Admission = "policy" | "accounts" | "anyone"

/** The deployment's Admission, from isMultiTenant and isSignUpOpen. */
export function admission(): Admission {
  if (!isMultiTenant()) return "policy"
  return isSignUpOpen() ? "anyone" : "accounts"
}

/**
 * True or "true": some IdPs send the claim as a string. Anything else,
 * missing included, is unverified.
 */
function isTrue(claim: unknown): boolean {
  return claim === true || claim === "true"
}

/**
 * Whether Microsoft Entra ID proves the email: `email_verified`, or `xms_edov`
 * (the tenant's domain owns the address; an optional claim the app
 * registration must add), since any tenant admin can set any `email`. Signing
 * in asks the same (isSignInAllowed).
 */
export function isEntraEmailVerified(profile: Record<string, unknown> | null | undefined): boolean {
  return isTrue(profile?.email_verified) || isTrue(profile?.xms_edov)
}

function devSignUpAllowed(env: Env): boolean {
  // The dev login proves nothing: never a way to claim an address where it
  // could belong to someone else, which a production build (a preview
  // included, even with AUTH_DEV_LOGIN=true) may.
  return env.NODE_ENV !== "production"
}

/**
 * Whether the method that signed `profile` in proves the email it gives:
 * - email-link: using the link proves the inbox;
 * - google, oidc: `email_verified` must be true;
 * - microsoft-entra-id: isEntraEmailVerified;
 * - dev, outside production builds only (devSignUpAllowed);
 * - trusted-header and setup never create accounts.
 */
export function isVerifiedForSignUp(
  provider: string | undefined,
  profile: Record<string, unknown> | null | undefined,
  env: Env = process.env,
): boolean {
  switch (provider) {
    case EMAIL_LINK_ID:
      return true
    case "google":
    case "oidc":
      return isTrue(profile?.email_verified)
    case "microsoft-entra-id":
      return isEntraEmailVerified(profile)
    case "credentials":
      return devSignUpAllowed(env)
    default:
      return false
  }
}

/** The methods "Create an account" offers: the ones isVerifiedForSignUp can pass. */
export function signUpProviders(providers: readonly LoginProvider[], env: Env = process.env): LoginProvider[] {
  return providers.filter((p) => {
    switch (p.type) {
      case "google":
      case "microsoft-entra-id":
      case "oidc":
      case "email-link":
        return true
      case "dev":
        return devSignUpAllowed(env)
      default:
        return false
    }
  })
}

/** Accounts created per address per window: a retry after a failed creation. */
export const SIGN_UPS_PER_EMAIL = 3
/** Accounts created per client IP per window. */
export const SIGN_UPS_PER_IP = 10
const SIGN_UP_WINDOW_MS = 60 * 60_000

const signUps = windowLimiter(SIGN_UP_WINDOW_MS, { perEmail: SIGN_UPS_PER_EMAIL, perIp: SIGN_UPS_PER_IP })

/** Counts an account creation (same limiter as email-link requests, ./rate-window.ts); false when over a limit. */
export function takeSignUp(email: string, ip: string | null, now = Date.now()): boolean {
  return signUps.take(email, ip, now)
}

/** Test-only seam over the module's in-memory state. */
export const signUpForTests = {
  reset(): void {
    signUps.reset()
  },
}
