// next-auth re-exports this from its entry, which loads next/server; next-auth pins this @auth/core, so the symbol is the one Auth.js reads.
import { customFetch } from "@auth/core"
import Google from "next-auth/providers/google"
import MicrosoftEntraID from "next-auth/providers/microsoft-entra-id"
import type { Provider } from "next-auth/providers"
import type { CredentialsConfig } from "next-auth/providers/credentials"
import type { JWT } from "next-auth/jwt"
import { isDeploymentOidcSecretRef, MULTI_TENANT_ENTRA_TENANTS, type AuthProvider } from "@/lib/org-config/schema"
import { isAllowedSignInEmail, isEmailAddress, isPlusAddressed, normalizeEmail } from "@/lib/auth/validation"
import { emailLinkProvider, fixedAuthOrigin } from "@/lib/auth/email-link"
import { EMAIL_LINK_ID } from "@/lib/auth/email-link-constants"
import { SETUP_ID } from "@/lib/auth/setup-constants"
import { isEntraEmailVerified, type Admission } from "@/lib/auth/sign-up"
import { guardedFetch } from "@/lib/net/guarded-fetch"
import { TENANT_HOST_POLICY, type HostPolicy } from "@/lib/net/host-policy"

/**
 * Builds the Auth.js provider list. Pure: resolved sign-in methods in,
 * providers out, so the gating is unit-testable. The methods come from org
 * config's auth.providers (configLoginProviders) or, with no stored config,
 * from env (envLoginProviders); src/lib/auth/config.ts picks between them.
 *
 * - google / microsoft-entra-id / oidc: OAuth, client secret resolved up front.
 * - trusted-header: a request header carrying the user's email. Only safe
 *   behind a proxy that OVERWRITES that header on every request (ingress-nginx
 *   `auth-response-headers` does); otherwise any client can send it and sign
 *   in as anyone.
 * - dev (Auth.js id "credentials"): email-only login, no proof of identity.
 *   Never in production unless AUTH_DEV_LOGIN=true.
 * - email-link: a single-use link emailed to the address (./email-link.ts).
 *   Org config only, and only while an email sender is configured and AUTH_URL
 *   (or NEXTAUTH_URL) fixes the origin its links start at.
 * - setup: the one-time link a first-run install prints at start
 *   (./setup.ts). Only while that install has no owner; not on the login page.
 * Every method only admits emails on the allowed domains, or the exact
 * allowed addresses of a first-run install (AuthSettings.allowedEmails),
 * unless `admission` admits more (multi-tenant, src/lib/auth/sign-up.ts): then
 * dev takes any address, email-link any it admits, and the signIn callback
 * decides.
 */

type Env = Record<string, string | undefined>

export const DEV_CREDENTIALS_ID = "credentials"
export const TRUSTED_HEADER_ID = "trusted-header"
export { SETUP_ID }

/** What the login page needs to render a provider. No secrets. */
export interface EnabledProvider {
  id: string
  name: string
}

/**
 * A sign-in method with its secret resolved: what buildProviders turns into Auth.js providers.
 * `orgVouched` marks a method org config defined whose proof of the email the
 * deployment doesn't vouch for: an issuer other than its AUTH_* one, or an
 * email link, sent by whatever sender the org config names. Any admin could
 * point those at an IdP or mail server of their own, so they never sign in a
 * platform admin (refusesPlatformAdmin).
 */
export type LoginProvider =
  | { type: "google"; clientId: string; clientSecret: string }
  | { type: "microsoft-entra-id"; clientId: string; clientSecret: string; issuer: string; orgVouched?: true }
  | {
      type: "oidc"
      name: string
      issuer: string
      clientId: string
      clientSecret: string
      /** Set when org config picked the issuer: its discovery, token and userinfo requests go through it. */
      hostPolicy?: HostPolicy
      orgVouched?: true
    }
  | { type: "trusted-header"; emailHeader: string }
  | { type: "dev" }
  | { type: "email-link"; origin: string; orgVouched?: true }
  | { type: "setup" }

// Multi-tenant Entra endpoints accept any tenant, whose admins can set any
// `email` claim — including one on an allowed domain.
const MULTI_TENANT_ENTRA = new RegExp(`/(${MULTI_TENANT_ENTRA_TENANTS.join("|")})/`, "i")

/** Errors that name a ref and never a value (missing secret, store key unset). */
export function isOrgSecretError(err: unknown): err is Error {
  return err instanceof Error && err.name.startsWith("OrgSecret")
}

function devCredentials(allowedDomains: readonly string[], allowedEmails: readonly string[], admission: Admission): CredentialsConfig {
  return {
    id: DEV_CREDENTIALS_ID,
    name: "Email",
    type: "credentials",
    credentials: {
      email: { label: "Email", type: "email" },
    },
    async authorize(credentials) {
      const raw = credentials?.email
      if (typeof raw !== "string" || !(admission !== "policy" ? isEmailAddress(raw) : isAllowedSignInEmail(raw, allowedDomains, allowedEmails))) {
        return null
      }
      const email = normalizeEmail(raw)
      return { id: email, email }
    },
  }
}

function trustedHeader(headerName: string, allowedDomains: readonly string[], allowedEmails: readonly string[]): CredentialsConfig {
  return {
    id: TRUSTED_HEADER_ID,
    name: "Single sign-on",
    type: "credentials",
    credentials: {},
    // User-supplied credentials are ignored: identity comes only from the
    // proxy-set header.
    async authorize(_credentials, request) {
      const email = request.headers.get(headerName)?.trim()
      // A comma means the header arrived more than once (appended, not
      // overwritten by the proxy) — refuse rather than guess which is real.
      if (!email || email.includes(",") || !isAllowedSignInEmail(email, allowedDomains, allowedEmails)) {
        return null
      }
      const normalized = normalizeEmail(email)
      return { id: normalized, email: normalized }
    },
  }
}

function setupLink(): CredentialsConfig {
  return {
    id: SETUP_ID,
    name: "Setup link",
    type: "credentials",
    credentials: {
      token: { type: "text" },
      email: { label: "Email", type: "email" },
    },
    async authorize(credentials) {
      // Imported lazily so the provider list stays free of the database.
      const { redeemSetupLink } = await import("@/lib/auth/setup")
      const result = await redeemSetupLink(credentials?.token, credentials?.email)
      return typeof result === "object" ? { id: result.email, email: result.email } : null
    },
  }
}

/** Issuer URLs compared as OIDC discovery joins them: a trailing slash doesn't matter. */
function sameIssuer(issuer: string, envIssuer: string | undefined): boolean {
  return !!envIssuer && issuer.replace(/\/+$/, "") === envIssuer.replace(/\/+$/, "")
}

function devLoginAllowed(env: Env): boolean {
  return env.NODE_ENV === "development" || env.AUTH_DEV_LOGIN === "true"
}

/** Today's env-configured sign-in methods; used when no org config is stored. */
export function envLoginProviders(env: Env): LoginProvider[] {
  const providers: LoginProvider[] = []

  if (env.AUTH_GOOGLE_ID && env.AUTH_GOOGLE_SECRET) {
    providers.push({ type: "google", clientId: env.AUTH_GOOGLE_ID, clientSecret: env.AUTH_GOOGLE_SECRET })
  }

  const entraIssuer = env.AUTH_MICROSOFT_ENTRA_ID_ISSUER
  if (env.AUTH_MICROSOFT_ENTRA_ID_ID && env.AUTH_MICROSOFT_ENTRA_ID_SECRET && entraIssuer) {
    providers.push({
      type: "microsoft-entra-id",
      clientId: env.AUTH_MICROSOFT_ENTRA_ID_ID,
      clientSecret: env.AUTH_MICROSOFT_ENTRA_ID_SECRET,
      issuer: entraIssuer,
    })
  }

  if (env.AUTH_OIDC_ISSUER && env.AUTH_OIDC_ID && env.AUTH_OIDC_SECRET) {
    providers.push({
      type: "oidc",
      name: env.AUTH_OIDC_NAME || "SSO",
      issuer: env.AUTH_OIDC_ISSUER,
      clientId: env.AUTH_OIDC_ID,
      clientSecret: env.AUTH_OIDC_SECRET,
    })
  }

  if (env.AUTH_TRUSTED_HEADER) {
    providers.push({ type: "trusted-header", emailHeader: env.AUTH_TRUSTED_HEADER })
  }

  if (devLoginAllowed(env)) providers.push({ type: "dev" })

  return providers
}

export interface ConfigLoginProviders {
  providers: LoginProvider[]
  /** Why a configured method was left out. Name refs, never secret values. */
  warnings: string[]
}

/**
 * The sign-in methods org config's auth.providers asks for, secrets resolved
 * through `resolveSecret` (resolveSecretRef in the app). A method whose secret
 * doesn't resolve is left out with a warning rather than failing every sign-in.
 *
 * Two deploy-level interlocks, because org config is editable by any admin
 * while these two are only safe when the deployment says so:
 * - trusted-header only when AUTH_TRUSTED_HEADER names the same header, i.e.
 *   the operator vouches that a proxy overwrites it on every request;
 * - dev only in explicit development or with AUTH_DEV_LOGIN=true. In
 *   development it is always offered, so a local install can't be
 *   locked out by its own config.
 *
 * email-link is left out while `isEmailConfigured` says no sender is set up
 * (its links could never arrive), and while the deployment sets neither
 * AUTH_URL nor NEXTAUTH_URL (fixedAuthOrigin): without one Auth.js builds
 * each link from the request's Host, which the client sends, so a link and
 * its token could point at any host.
 *
 * An oidc method naming the deployment's env:AUTH_OIDC_SECRET is left out
 * unless its issuer is the deployment's AUTH_OIDC_ISSUER: the config picks the
 * issuer, and that secret is the operator's, issued by their IdP only.
 *
 * An oidc method's requests to its issuer and the endpoints it names go
 * through `hostPolicy`, the org's (hostPolicyForOrg).
 *
 * An oidc or Entra method on an issuer other than the deployment's, and every
 * email-link method, are marked `orgVouched` (LoginProvider).
 */
export async function configLoginProviders(
  specs: readonly AuthProvider[],
  env: Env,
  resolveSecret: (ref: string) => Promise<string>,
  isEmailConfigured: () => Promise<boolean> = async () => false,
  hostPolicy: HostPolicy = TENANT_HOST_POLICY,
): Promise<ConfigLoginProviders> {
  const providers: LoginProvider[] = []
  const warnings: string[] = []

  const secret = async (spec: { type: string; clientSecretRef: string }): Promise<string | null> => {
    try {
      return await resolveSecret(spec.clientSecretRef)
    } catch (err) {
      // OrgSecret* errors name the ref and never a value; anything else (a DB
      // error) is summarised rather than echoed.
      const reason = isOrgSecretError(err) ? err.message : `could not resolve "${spec.clientSecretRef}"`
      warnings.push(`${spec.type} sign-in disabled: ${reason}`)
      return null
    }
  }

  for (const spec of specs) {
    switch (spec.type) {
      case "google": {
        const clientSecret = await secret(spec)
        if (clientSecret) providers.push({ type: "google", clientId: spec.clientId, clientSecret })
        break
      }
      case "microsoft-entra-id": {
        const issuer = `https://login.microsoftonline.com/${encodeURIComponent(spec.tenantId)}/v2.0`
        if (MULTI_TENANT_ENTRA.test(issuer)) {
          warnings.push(`microsoft-entra-id sign-in disabled: tenantId "${spec.tenantId}" is multi-tenant`)
          break
        }
        const clientSecret = await secret(spec)
        if (clientSecret) {
          providers.push({
            type: "microsoft-entra-id",
            clientId: spec.clientId,
            clientSecret,
            issuer,
            ...(!sameIssuer(issuer, env.AUTH_MICROSOFT_ENTRA_ID_ISSUER) && { orgVouched: true }),
          })
        }
        break
      }
      case "oidc": {
        if (isDeploymentOidcSecretRef(spec.clientSecretRef) && !sameIssuer(spec.issuer, env.AUTH_OIDC_ISSUER)) {
          warnings.push("oidc sign-in disabled: env:AUTH_OIDC_SECRET is sent only to the deployment's AUTH_OIDC_ISSUER; store a secret:NAME for this issuer")
          break
        }
        const clientSecret = await secret(spec)
        if (clientSecret) {
          providers.push({
            type: "oidc",
            name: spec.name ?? "SSO",
            issuer: spec.issuer,
            clientId: spec.clientId,
            clientSecret,
            hostPolicy,
            ...(!sameIssuer(spec.issuer, env.AUTH_OIDC_ISSUER) && { orgVouched: true }),
          })
        }
        break
      }
      case "trusted-header":
        if (env.AUTH_TRUSTED_HEADER?.toLowerCase() !== spec.emailHeader.toLowerCase()) {
          warnings.push(
            `trusted-header sign-in disabled: the deployment must set AUTH_TRUSTED_HEADER=${spec.emailHeader} to confirm a proxy overwrites that header`,
          )
          break
        }
        providers.push({ type: "trusted-header", emailHeader: spec.emailHeader })
        break
      case "dev":
        if (devLoginAllowed(env)) providers.push({ type: "dev" })
        else warnings.push("dev sign-in disabled: requires NODE_ENV=development or AUTH_DEV_LOGIN=true")
        break
      case "email-link": {
        const origin = fixedAuthOrigin(env)
        if (!origin) {
          warnings.push(
            "email-link sign-in disabled: the deployment must set AUTH_URL to the app's public URL, so sign-in links never take their host from the request",
          )
        } else if (await isEmailConfigured()) providers.push({ type: "email-link", origin, orgVouched: true })
        else warnings.push("email-link sign-in disabled: email is not configured (an email section in the org config, or EMAIL_PROVIDER and EMAIL_FROM)")
        break
      }
    }
  }

  if (env.NODE_ENV === "development" && !providers.some((p) => p.type === "dev")) providers.push({ type: "dev" })

  return { providers, warnings }
}

function toAuthJs(
  p: LoginProvider,
  allowedDomains: readonly string[],
  allowedEmails: readonly string[],
  admission: Admission,
): ProviderEntry | null {
  switch (p.type) {
    case "google":
      return { id: "google", name: "Google", provider: Google({ clientId: p.clientId, clientSecret: p.clientSecret }) }
    case "microsoft-entra-id":
      // Re-checked here: the env path takes the issuer verbatim.
      if (MULTI_TENANT_ENTRA.test(p.issuer)) return null
      return {
        id: "microsoft-entra-id",
        name: "Microsoft",
        provider: MicrosoftEntraID({ clientId: p.clientId, clientSecret: p.clientSecret, issuer: p.issuer }),
      }
    case "oidc":
      return {
        id: "oidc",
        name: p.name,
        provider: {
          id: "oidc",
          name: p.name,
          type: "oidc",
          issuer: p.issuer,
          clientId: p.clientId,
          clientSecret: p.clientSecret,
          // Auth.js sends discovery, the token request and userinfo through this; it fetches no JWKS.
          ...(p.hostPolicy && { [customFetch]: guardedFetch(p.hostPolicy) }),
        },
      }
    case "trusted-header":
      return { id: TRUSTED_HEADER_ID, name: "Single sign-on", provider: trustedHeader(p.emailHeader, allowedDomains, allowedEmails) }
    case "dev":
      return { id: DEV_CREDENTIALS_ID, name: "Email", provider: devCredentials(allowedDomains, allowedEmails, admission) }
    case "email-link":
      return { id: EMAIL_LINK_ID, name: "Email", provider: emailLinkProvider(allowedDomains, p.origin, admission, allowedEmails) }
    case "setup":
      return { id: SETUP_ID, name: "Setup link", provider: setupLink() }
  }
}

interface ProviderEntry extends EnabledProvider {
  provider: Provider
}

function providerEntries(
  providers: readonly LoginProvider[],
  allowedDomains: readonly string[],
  allowedEmails: readonly string[],
  admission: Admission = "policy",
): ProviderEntry[] {
  return providers.flatMap((p) => toAuthJs(p, allowedDomains, allowedEmails, admission) ?? [])
}

export function buildProviders(
  providers: readonly LoginProvider[],
  allowedDomains: readonly string[],
  allowedEmails: readonly string[] = [],
  admission: Admission = "policy",
): Provider[] {
  return providerEntries(providers, allowedDomains, allowedEmails, admission).map((e) => e.provider)
}

/** The methods the login page offers: the setup link has its own page (/setup). */
export function getEnabledProviders(providers: readonly LoginProvider[]): EnabledProvider[] {
  return providerEntries(providers, [], [])
    .filter((e) => e.id !== SETUP_ID)
    .map(({ id, name }) => ({ id, name }))
}

/**
 * Email to store on the JWT, normalised. Applied on every jwt callback, not
 * just sign-in: OAuth IdPs return the email in whatever case they hold, and
 * tokens issued before normalisation must converge on the same profile.
 */
export function tokenEmail(
  token: { email?: string | null },
  user?: { email?: string | null } | null,
): string | undefined {
  const email = user?.email || token.email
  return email ? normalizeEmail(email) : undefined
}

/**
 * Version stamped on every JWT at sign-in. Bump to invalidate every session
 * issued before it. 2: end of the email-only credentials login,
 * whose sessions would otherwise keep refreshing (signIn never re-runs).
 * 3: every session carries the sid it signed in with, which
 * sign-out records. A cookie from before sids had none, so signing it out
 * recorded nothing, and each copy that refreshed since took a sid of its own,
 * which signing out the original doesn't name.
 */
export const AUTH_TOKEN_VERSION = 3

/**
 * The jwt callback. Returns null (no session) for a token minted before
 * AUTH_TOKEN_VERSION or whose email may no longer sign in (isAllowedSignInEmail);
 * that is re-checked on every refresh, not only at sign-in. With `multiTenant`
 * any account keeps its session: the token was only
 * minted through the signIn gate, and which org it may act in is decided per
 * request (src/lib/orgs/context.ts), the domain policy included. Only /api/auth/*
 * responses delete the cookie: server-side auth() drops the deletion, and
 * src/proxy.ts treats the cookie's presence as signed in, so a stale cookie
 * survives until the client's /api/auth/session fetch clears it.
 */
export function nextToken(
  token: JWT,
  user: { email?: string | null } | null | undefined,
  allowedDomains: readonly string[],
  allowedEmails: readonly string[] = [],
  multiTenant = false,
): JWT | null {
  const next: JWT = { ...token }
  if (user) {
    next.authVersion = AUTH_TOKEN_VERSION
  } else if (token.authVersion !== AUTH_TOKEN_VERSION) {
    return null
  }
  const email = tokenEmail(token, user)
  if (!email || !(multiTenant || isAllowedSignInEmail(email, allowedDomains, allowedEmails))) return null
  next.email = email
  return next
}

/**
 * signIn gate for every provider: the email must be allowed (isAllowedSignInEmail),
 * have no "+tag" (isPlusAddressed) and, when the IdP profile carries
 * `email_verified`, be verified. Microsoft Entra ID must prove it as for
 * sign-up (isEntraEmailVerified), `provider` being the Auth.js provider id.
 */
export function isSignInAllowed(
  {
    user,
    profile,
    provider,
  }: {
    user?: { email?: string | null } | null
    profile?: Record<string, unknown> | null
    provider?: string
  },
  allowedDomains: readonly string[],
  allowedEmails: readonly string[] = [],
): boolean {
  const email = user?.email
  if (!email || isPlusAddressed(email) || !isAllowedSignInEmail(email, allowedDomains, allowedEmails)) return false
  if (provider === "microsoft-entra-id") return isEntraEmailVerified(profile)
  const verified = profile?.email_verified
  if (verified !== undefined && verified !== true && verified !== "true") return false
  return true
}

/**
 * Whether signing in with `providerId` (an Auth.js provider id) must refuse
 * `email` because it is a platform admin's (`platformAdmins`, the normalized
 * PLATFORM_ADMIN_EMAILS): only a method the deployment vouches for signs one
 * in, never an orgVouched one, nor one missing from `providers`. Multi-tenant,
 * the deployment org's methods sign in every account, so an admin of that org
 * could otherwise add an IdP of their own and sign in as a platform admin.
 */
export function refusesPlatformAdmin(
  providers: readonly LoginProvider[],
  providerId: string | undefined,
  email: string | null | undefined,
  platformAdmins: ReadonlySet<string>,
): boolean {
  if (!email || !platformAdmins.has(normalizeEmail(email))) return false
  const used = providers.find((p) => (p.type === "dev" ? DEV_CREDENTIALS_ID : p.type) === providerId)
  return !used || ("orgVouched" in used && used.orgVouched === true)
}
