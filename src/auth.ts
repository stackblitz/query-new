import NextAuth, { type NextAuthConfig } from "next-auth"
import { auditCredentialFailures, recordAuthenticationEvent } from "@/lib/auth/audit"
import { getAuthSettings } from "@/lib/auth/config"
import { SIGN_IN_ORG_ID } from "@/lib/auth/sign-in-org"
import { takeEmailLinkRequest } from "@/lib/auth/email-link"
import { emailLinkAdapter } from "@/lib/auth/email-link-adapter"
import { EMAIL_LINK_RATE_LIMITED } from "@/lib/auth/email-link-constants"
import { buildProviders, isSignInAllowed, nextToken, refusesPlatformAdmin, SETUP_ID } from "@/lib/auth/providers"
import { recordSignOut, SESSION_MAX_AGE_SECONDS, sessionSignedOut, SignOutTimeoutError, withSessionId } from "@/lib/auth/revoked-tokens"
import { allowSignIn, allowSignUp, nextSessionToken } from "@/lib/auth/session-access"
import { admission } from "@/lib/auth/sign-up"
import { normalizeEmail } from "@/lib/auth/validation"
import { clientIpFrom } from "@/lib/mcp-server/client-info"

type JwtCallback = NonNullable<NonNullable<NextAuthConfig["callbacks"]>["jwt"]>

// Lazy config: built per request from the current org config (cached in
// getAuthSettings), so a change to sign-in settings applies without a restart.
export const { handlers, auth, signIn, signOut } = NextAuth(async (req) => {
  const settings = await getAuthSettings(SIGN_IN_ORG_ID)
  const { providers, allowedEmailDomains } = settings
  // Multi-tenant, accounts outside the sign-in policy exist (and, with sign-up
  // open, anyone may create one: src/lib/auth/sign-up.ts); the policy below
  // then only decides who is in the deployment's org.
  const admits = admission()
  const multiTenant = admits !== "policy"
  const clientIp = () => (req ? clientIpFrom((name) => req.headers.get(name)) : null)
  // The setup link makes its user owner inside authorize, after the settings
  // above were read. Admit the address authorize returned rather than
  // re-reading them: authorize only returns one it has just made owner, and a
  // failed re-read then would leave an owner and no link to sign in with.
  const admitted = (account: { provider?: string } | null | undefined, user: { email?: string | null } | null | undefined) =>
    account?.provider === SETUP_ID && user?.email
      ? { allowedEmailDomains: [], allowedEmails: [normalizeEmail(user.email)] }
      : { allowedEmailDomains, allowedEmails: settings.allowedEmails }
  let failureRecorded = false
  let refused = false
  const failed = async (provider?: string) => {
    if (failureRecorded) return
    failureRecorded = true
    await recordAuthenticationEvent("failure", provider)
  }
  const sessionToken: JwtCallback = async ({ token: current, user, account }) => {
    // Every path below spreads it, so the sid is kept. A token
    // without one is ended, since sign-out could record nothing.
    const token = withSessionId(current, Boolean(user))
    if (!token) return null
    const { allowedEmailDomains: domains, allowedEmails } = admitted(account, user)
    const next = await nextSessionToken(token, user, domains, allowedEmails, multiTenant)
    if (next || settings.source !== "first-run") return next
    // A session signed out in another browser ends here too: the owner
    // re-read below must not revive it when getFirstRunOwners fails.
    if (!user && typeof token.sid === "string" && (await sessionSignedOut(token.sid).catch(() => false))) return null
    // A first-run install admits its owners, and these settings can
    // predate a setup link making one (another replica's cache, or the
    // last good settings served through a DB blip). Re-read the owners
    // before ending a session refused only for its address; if they
    // can't be read, keep it, as nextSessionToken does, since a null (or
    // a throw) deletes the cookie.
    const email = token.email ?? user?.email
    const ifOwner = email ? nextToken(token, user, [], [email]) : null
    if (!ifOwner) return null
    let owners: string[]
    try {
      const { getFirstRunOwners } = await import("@/lib/auth/setup")
      owners = await getFirstRunOwners()
    } catch (err) {
      console.error("[auth] Owner re-read failed:", err)
      return ifOwner
    }
    return nextSessionToken(token, user, [], owners)
  }
  return {
    providers: auditCredentialFailures(buildProviders(providers, allowedEmailDomains, settings.allowedEmails, admits), failed),
    logger: {
      error() {
        // Auth.js has no failure event. Its error hook also covers invalid or
        // expired email links and OAuth failures before the admission callback.
        // Session reads/sign-outs are not sign-in attempts. Never log causes.
        const path = req ? new URL(req.url).pathname : ""
        if (/\/api\/auth\/(callback|signin)\//.test(path)) {
          void failed(path.split("/").at(-1))
        }
        console.error("[auth] Authentication error")
      },
    },
    // Email-link sign-in stores its pending links through an adapter; sessions
    // stay JWTs either way. Without it, no adapter, exactly as before.
    ...(providers.some((p) => p.type === "email-link") && { adapter: emailLinkAdapter }),
    pages: {
      signIn: "/login",
      error: "/login",
    },
    callbacks: {
      async signIn({ user, account, profile, email }) {
        // A link is being requested, not used: only the rate limit applies
        // here, so the answer is the same whether the address may sign in or
        // not. The link is only sent if it may (src/lib/auth/email-link.ts),
        // and using it passes the full check below.
        if (email?.verificationRequest) {
          if (takeEmailLinkRequest(user.email ?? "", clientIp())) return true
          await failed(account?.provider)
          return `/login?error=${EMAIL_LINK_RATE_LIMITED}`
        }
        try {
          const { allowedEmailDomains: domains, allowedEmails } = admitted(account, user)
          const provider = account?.provider
          // Imported here: it loads signedInSession, which imports this module.
          const { platformAdminEmails } = await import("@/lib/platform/admins")
          const result = refusesPlatformAdmin(providers, provider, user.email, platformAdminEmails())
            ? false
            : multiTenant && provider !== SETUP_ID && !isSignInAllowed({ user, profile, provider }, domains, allowedEmails)
              ? await allowSignUp({ user, profile, provider }, clientIp(), admits === "anyone")
              : await allowSignIn({ user, profile, provider }, domains, allowedEmails)
          if (result !== true) await failed(account?.provider)
          return result
        } catch (error) {
          await failed(account?.provider)
          throw error
        }
      },
      async jwt(params) {
        const next = await sessionToken(params)
        // Auth.js still fires events.signIn for a sign-in refused here (the
        // cookie is deleted): it is a failure, not a success.
        if (params.user && !next) {
          refused = true
          await failed(params.account?.provider)
        }
        return next
      },
      session({ session, token }) {
        if (token.sub) {
          session.user.id = token.sub
        }
        if (token.email) {
          session.user.email = token.email as string
        }
        // For getAuthenticatedUser's streams. Also in /api/auth/session's
        // JSON: an opaque id, which grants nothing without the cookie.
        if (typeof token.sid === "string") Object.assign(session, { authSessionId: token.sid })
        return session
      },
    },
    events: {
      async signIn({ user, account }) {
        if (refused) return
        await recordAuthenticationEvent("success", account?.provider, user.email)
      },
      // Only this browser's cookie is deleted: the session's streams in other
      // tabs end at their next recheck once this is recorded.
      // Signing out must always work, so a write that failed even when retried
      // only gets logged: copies of the cookie then work on other replicas
      // until it expires. A timeout isn't that: the write in flight
      // may still commit. DB errors log only their name; the timeout's
      // message carries no data.
      async signOut(message) {
        if (!("token" in message)) return
        try {
          await recordSignOut(message.token)
        } catch (err) {
          if (err instanceof SignOutTimeoutError) {
            console.error("[auth] Sign-out may be lost: its write may still commit; if not, copies of its cookie stay signed in on other replicas until it expires:", err.message)
          } else {
            console.error("[auth] Sign-out lost, both writes failed: copies of its cookie stay signed in on other replicas until it expires:", err instanceof Error ? err.name : "unknown")
          }
        }
        // Left on, the cookie would resume the impersonation at the next
        // sign-in within its hour. Imported here: it loads
        // @/lib/db/helpers, which imports this module.
        const email = message.token?.email
        if (!email) return
        try {
          const { stopImpersonation } = await import("@/lib/impersonation-exit")
          await stopImpersonation(email, null)
        } catch (err) {
          console.error("[auth] Ending the impersonation on sign-out failed:", err instanceof Error ? err.name : "unknown")
        }
        // The same for a platform support session.
        try {
          const { leaveSupportSession } = await import("@/lib/platform/support-session")
          await leaveSupportSession(email)
        } catch (err) {
          console.error("[auth] Ending the support session on sign-out failed:", err instanceof Error ? err.name : "unknown")
        }
      },
    },
    session: {
      strategy: "jwt",
      maxAge: SESSION_MAX_AGE_SECONDS,
    },
  }
})
