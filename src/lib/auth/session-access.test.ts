import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { AUTH_TOKEN_VERSION } from "./providers"

/** A disabled profile can't sign in and loses its live session; role bootstrap runs at sign-in. */

const disabled = new Set<string>()
const isDisabled = vi.fn(async (email: string) => disabled.has(email))
// email -> the profile holding it; deleting an account clears its email.
const profiles = new Map<string, string>()
// Emails whose cached access is still the miss from before the profile existed.
const staleMiss = new Set<string>()
const getAccount = vi.fn(async (email: string, opts: { fresh?: boolean } = {}) => {
  const profileId = profiles.get(email)
  if (!profileId || (staleMiss.has(email) && !opts.fresh)) return null
  return { role: "member" as const, disabled: disabled.has(email), profileId }
})
vi.mock("@/lib/admin", () => ({
  isDisabled: (email: string) => isDisabled(email),
  getAccount: (email: string, opts?: { fresh?: boolean }) => getAccount(email, opts),
}))
// Profiles by normalised email (ensureProfile's real keying is ensure-profile's),
// and those that have signed in (recordSignIn): only they are existing accounts
// to sign-up. An invite can create a profile that never signs in.
const accounts = new Set<string>()
const signedIn = new Set<string>()
const recordSignIn = vi.fn(async (profileId: string) => {
  for (const [email, id] of profiles) if (id === profileId) signedIn.add(email.trim().toLowerCase())
})
const ensureProfile = vi.fn(async ({ email }: { email: string }) => {
  accounts.add(email.trim().toLowerCase())
  if (!profiles.has(email)) profiles.set(email, `p-${profiles.size + 1}`)
  return { id: profiles.get(email)!, email }
})
vi.mock("@/lib/db/ensure-profile", () => ({
  ensureProfile: (user: { email: string }) => ensureProfile(user),
  hasSignedIn: async (email: string) => signedIn.has(email.trim().toLowerCase()),
  recordSignIn: (profileId: string) => recordSignIn(profileId),
}))
vi.mock("@/lib/roles/bootstrap", () => ({ bootstrapRoles: vi.fn(async () => "initialised") }))
// A pending add for an email re-enables it (as acceptPendingMember does for a removed profile).
const pendingAdds = new Set<string>()
const acceptPendingMember = vi.fn(async (email: string) => {
  if (!pendingAdds.delete(email)) return null
  disabled.delete(email)
  return "member"
})
vi.mock("@/lib/roles/members", () => ({ acceptPendingMember: (email: string) => acceptPendingMember(email) }))

// Members of another org and open adds to one, by normalised email (the query is org-members.test.ts's).
const members = new Set<string>()
const invited = new Set<string>()
vi.mock("@/lib/roles/org-members", () => ({ hasOrgOrOpenInvite: async (email: string) => members.has(email) || invited.has(email) }))
// Signed-out sids (revoked_tokens; the cached read is revoked-tokens.test.ts's).
const signedOut = new Set<string>()
const sessionSignedOut = vi.fn(async (sid: string) => signedOut.has(sid))
vi.mock("@/lib/auth/revoked-tokens", () => ({ sessionSignedOut: (sid: string) => sessionSignedOut(sid) }))

const { allowSignIn, allowSignUp, nextSessionToken } = await import("./session-access")
const { signUpForTests, SIGN_UPS_PER_IP } = await import("./sign-up")
const DOMAINS = ["example.com"]
const { bootstrapRoles } = await import("@/lib/roles/bootstrap")

beforeEach(() => {
  disabled.clear()
  pendingAdds.clear()
  profiles.clear()
  staleMiss.clear()
  accounts.clear()
  signedIn.clear()
  signedOut.clear()
  sessionSignedOut.mockClear()
  recordSignIn.mockClear()
  members.clear()
  invited.clear()
  signUpForTests.reset()
  isDisabled.mockClear()
  getAccount.mockClear()
  ensureProfile.mockClear()
  acceptPendingMember.mockClear()
  vi.mocked(bootstrapRoles).mockClear()
})

describe("allowSignIn", () => {
  it("lets an enabled user in and offers them the first-owner claim", async () => {
    expect(await allowSignIn({ user: { email: "a@example.com" } }, DOMAINS)).toBe(true)
    expect(bootstrapRoles).toHaveBeenCalledWith({ signedInEmail: "a@example.com" })
  })

  it("refuses a disabled user without bootstrapping", async () => {
    disabled.add("a@example.com")
    expect(await allowSignIn({ user: { email: "a@example.com" } }, DOMAINS)).toBe(false)
    expect(bootstrapRoles).not.toHaveBeenCalled()
  })

  it("keeps the domain gate ahead of any database lookup", async () => {
    expect(await allowSignIn({ user: { email: "a@evil.com" } }, DOMAINS)).toBe(false)
    expect(isDisabled).not.toHaveBeenCalled()
    expect(acceptPendingMember).not.toHaveBeenCalled()
  })

  it("refuses a disabled user's \"+tag\" alias, which would be a fresh profile", async () => {
    disabled.add("bob@example.com")
    const profile = { email_verified: true }
    expect(await allowSignIn({ user: { email: "bob+back@example.com" }, profile, provider: "google" }, DOMAINS)).toBe(false)
    expect(await allowSignIn({ user: { email: "bob+back@example.com" }, provider: "credentials" }, DOMAINS)).toBe(false)
    expect(ensureProfile).not.toHaveBeenCalled()
    expect(bootstrapRoles).not.toHaveBeenCalled()
  })

  it("lets Microsoft sign someone in only with the proof sign-up asks for", async () => {
    const user = { email: "a@example.com" }
    expect(await allowSignIn({ user, profile: { email: "a@example.com" }, provider: "microsoft-entra-id" }, DOMAINS)).toBe(false)
    expect(isDisabled).not.toHaveBeenCalled()
    expect(await allowSignIn({ user, profile: { xms_edov: true }, provider: "microsoft-entra-id" }, DOMAINS)).toBe(true)
  })

  it("applies a pending add before the disabled check, so a removed and re-added person gets in", async () => {
    disabled.add("a@example.com")
    pendingAdds.add("a@example.com")
    expect(await allowSignIn({ user: { email: "a@example.com" } }, DOMAINS)).toBe(true)
    expect(acceptPendingMember).toHaveBeenCalledWith("a@example.com")
  })

  it("fails sign-in when applying a pending add fails", async () => {
    acceptPendingMember.mockRejectedValueOnce(new Error("db down"))
    await expect(allowSignIn({ user: { email: "a@example.com" } }, DOMAINS)).rejects.toThrow("db down")
    expect(bootstrapRoles).not.toHaveBeenCalled()
  })

  it("still signs in when bootstrap fails", async () => {
    vi.mocked(bootstrapRoles).mockRejectedValueOnce(new Error("db down"))
    vi.spyOn(console, "error").mockImplementationOnce(() => {})
    expect(await allowSignIn({ user: { email: "a@example.com" } }, DOMAINS)).toBe(true)
  })
})

describe("allowSignUp (open sign-up)", () => {
  const google = (email: string, verified: unknown = true) => ({ user: { email }, profile: { email, email_verified: verified }, provider: "google" })

  it("creates one account for a verified email, joining no org and claiming nothing", async () => {
    expect(await allowSignUp(google("New@Gmail.com"), "203.0.113.7", true)).toBe(true)
    expect(ensureProfile).toHaveBeenCalledWith({ email: "new@gmail.com" })
    expect(accounts).toEqual(new Set(["new@gmail.com"]))
    expect(acceptPendingMember).not.toHaveBeenCalled()
    expect(bootstrapRoles).not.toHaveBeenCalled()
  })

  it("refuses an email its provider doesn't report verified, creating nothing", async () => {
    for (const verified of [false, null, "false"]) {
      expect(await allowSignUp(google("new@gmail.com", verified), null, true)).toBe("/signup?error=SignUpUnverified")
    }
    expect(await allowSignUp({ user: { email: "new@gmail.com" }, profile: { email: "new@gmail.com" }, provider: "google" }, null, true)).toBe(
      "/signup?error=SignUpUnverified",
    )
    expect(await allowSignUp({ user: { email: "new@gmail.com" }, profile: {}, provider: "microsoft-entra-id" }, null, true)).toBe(
      "/signup?error=SignUpUnverified",
    )
    expect(await allowSignUp({ user: { email: "new@gmail.com" }, provider: "trusted-header" }, null, true)).toBe("/signup?error=SignUpUnverified")
    expect(ensureProfile).not.toHaveBeenCalled()
    expect(isDisabled).not.toHaveBeenCalled()
  })

  it("refuses a \"+tag\" address with every method, creating nothing", async () => {
    for (const params of [google("bob+x@gmail.com"), { user: { email: "bob+x@gmail.com" }, provider: "email-link" }]) {
      expect(await allowSignUp(params, null, true)).toBe(false)
      expect(await allowSignUp(params, null, false)).toBe(false)
    }
    expect(ensureProfile).not.toHaveBeenCalled()
    expect(await allowSignUp(google("bob@gmail.com"), null, true)).toBe(true)
  })

  it("lands a second method with the same email in the same account", async () => {
    expect(await allowSignUp(google("bob@gmail.com"), null, true)).toBe(true)
    // Its sign-in completes (nextSessionToken records it).
    signedIn.add("bob@gmail.com")
    expect(await allowSignUp({ user: { email: "Bob@Gmail.com " }, provider: "email-link" }, null, true)).toBe(true)
    expect(await allowSignUp({ user: { email: "bob@gmail.com" }, profile: { xms_edov: true }, provider: "microsoft-entra-id" }, null, true)).toBe(true)
    expect(ensureProfile).toHaveBeenCalledTimes(1)
    expect(accounts).toEqual(new Set(["bob@gmail.com"]))
  })

  it("signs in an account in no org: only closed sign-up asks for an org or invite", async () => {
    accounts.add("outsider@gmail.com")
    signedIn.add("outsider@gmail.com")
    expect(await allowSignUp(google("outsider@gmail.com"), null, true)).toBe(true)
    expect(ensureProfile).not.toHaveBeenCalled()
  })

  it("refuses a disabled account", async () => {
    disabled.add("bob@gmail.com")
    expect(await allowSignUp(google("bob@gmail.com"), null, true)).toBe(false)
    expect(ensureProfile).not.toHaveBeenCalled()
  })

  it("rate-limits new accounts per client IP, not signing in to existing ones", async () => {
    for (let i = 0; i < SIGN_UPS_PER_IP; i++) expect(await allowSignUp(google(`u${i}@gmail.com`), "192.0.2.1", true)).toBe(true)
    expect(await allowSignUp(google("one-more@gmail.com"), "192.0.2.1", true)).toBe("/signup?error=SignUpRateLimited")
    expect(accounts.has("one-more@gmail.com")).toBe(false)
    // An account that has signed in signs in whatever the count.
    await nextSessionToken({}, { email: "u0@gmail.com" }, [], [], true)
    expect(await allowSignUp(google("u0@gmail.com"), "192.0.2.1", true)).toBe(true)
  })

  it("counts a profile that never signed in, e.g. one an invite created, as a new account", async () => {
    for (let i = 0; i < SIGN_UPS_PER_IP; i++) accounts.add(`u${i}@gmail.com`)
    accounts.add("one-more@gmail.com")
    for (let i = 0; i < SIGN_UPS_PER_IP; i++) expect(await allowSignUp(google(`u${i}@gmail.com`), "192.0.2.1", true)).toBe(true)
    expect(await allowSignUp(google("one-more@gmail.com"), "192.0.2.1", true)).toBe("/signup?error=SignUpRateLimited")
  })
})

describe("allowSignUp, open, disposable domain", () => {
  const methods = (email: string) => [
    { user: { email }, profile: { email, email_verified: true }, provider: "google" },
    { user: { email }, profile: { email, email_verified: "true" }, provider: "oidc" },
    { user: { email }, profile: { email, xms_edov: true }, provider: "microsoft-entra-id" },
    { user: { email }, provider: "email-link" },
    { user: { email }, provider: "credentials" },
  ]

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it("refuses a new account with every method, naming the reason, creating nothing and counting no sign-up", async () => {
    for (const params of methods("New@Mailinator.com")) {
      expect(await allowSignUp(params, "192.0.2.1", true)).toBe("/signup?error=DisposableEmail")
    }
    expect(await allowSignUp(methods("a@x.mailinator.com")[0], "192.0.2.1", true)).toBe("/signup?error=DisposableEmail")
    expect(ensureProfile).not.toHaveBeenCalled()
    for (let i = 0; i < SIGN_UPS_PER_IP; i++) expect(await allowSignUp(methods(`u${i}@gmail.com`)[0], "192.0.2.1", true)).toBe(true)
  })

  it("signs in an existing account on the domain, with every method", async () => {
    accounts.add("old@mailinator.com")
    signedIn.add("old@mailinator.com")
    for (const params of methods("old@mailinator.com")) expect(await allowSignUp(params, null, true)).toBe(true)
    expect(ensureProfile).not.toHaveBeenCalled()
  })

  it("refuses a profile on the domain that never signed in, e.g. one a chat invite created", async () => {
    accounts.add("typed@mailinator.com")
    for (const params of methods("typed@mailinator.com")) {
      expect(await allowSignUp(params, "192.0.2.1", true)).toBe("/signup?error=DisposableEmail")
    }
    expect(ensureProfile).not.toHaveBeenCalled()
  })

  it("creates the account of an address another org invited, and signs in a member of one", async () => {
    invited.add("carol@mailinator.com")
    members.add("dave@mailinator.com")
    for (const params of methods("carol@mailinator.com")) {
      expect(await allowSignUp(params, null, true)).toBe(true)
      // Its sign-in completes (nextSessionToken records it).
      signedIn.add("carol@mailinator.com")
    }
    expect(await allowSignUp(methods("dave@mailinator.com")[0], null, true)).toBe(true)
    expect(accounts).toEqual(new Set(["carol@mailinator.com", "dave@mailinator.com"]))
  })

  it("follows SIGN_UP_BLOCKED_DOMAINS and SIGN_UP_ALLOWED_DOMAINS", async () => {
    vi.stubEnv("SIGN_UP_BLOCKED_DOMAINS", "burner.example")
    vi.stubEnv("SIGN_UP_ALLOWED_DOMAINS", "mailinator.com")
    expect(await allowSignUp(methods("a@burner.example")[0], null, true)).toBe("/signup?error=DisposableEmail")
    expect(await allowSignUp(methods("a@mailinator.com")[0], null, true)).toBe(true)
  })

  it("leaves closed sign-up as it was: an invitee gets in, anyone else is refused as closed", async () => {
    invited.add("carol@mailinator.com")
    expect(await allowSignUp(methods("carol@mailinator.com")[0], null, false)).toBe(true)
    expect(await allowSignUp(methods("new@mailinator.com")[0], null, false)).toBe("/login?error=SignUpClosed")
  })

  it("checks verification and the disabled flag first", async () => {
    expect(await allowSignUp({ user: { email: "a@mailinator.com" }, profile: {}, provider: "google" }, null, true)).toBe("/signup?error=SignUpUnverified")
    disabled.add("b@mailinator.com")
    expect(await allowSignUp(methods("b@mailinator.com")[0], null, true)).toBe(false)
  })
})

describe("allowSignUp, sign-up closed", () => {
  const google = (email: string, verified: unknown = true) => ({ user: { email }, profile: { email, email_verified: verified }, provider: "google" })
  const methods = (email: string) => [
    google(email),
    { user: { email }, profile: { email, email_verified: "true" }, provider: "oidc" },
    { user: { email }, profile: { email, xms_edov: true }, provider: "microsoft-entra-id" },
    { user: { email }, provider: "email-link" },
    { user: { email }, provider: "credentials" },
  ]

  it("refuses a new address with every method, creating nothing, and sends it back to sign-in", async () => {
    for (const params of methods("new@gmail.com")) {
      expect(await allowSignUp(params, null, false)).toBe("/login?error=SignUpClosed")
    }
    expect(ensureProfile).not.toHaveBeenCalled()
  })

  it("signs in a member of another org with every method", async () => {
    accounts.add("bob@gmail.com")
    signedIn.add("bob@gmail.com")
    members.add("bob@gmail.com")
    for (const params of methods("Bob@Gmail.com")) expect(await allowSignUp(params, null, false)).toBe(true)
    expect(ensureProfile).not.toHaveBeenCalled()
  })

  it("refuses an account in no org and with no open invite, e.g. one a chat invite created", async () => {
    accounts.add("outsider@gmail.com")
    for (const params of methods("outsider@gmail.com")) {
      expect(await allowSignUp(params, null, false)).toBe("/login?error=SignUpClosed")
    }
    expect(ensureProfile).not.toHaveBeenCalled()
  })

  it("signs in an invitee who has signed in before without counting a sign-up", async () => {
    accounts.add("carol@gmail.com")
    signedIn.add("carol@gmail.com")
    invited.add("carol@gmail.com")
    for (let i = 0; i <= SIGN_UPS_PER_IP; i++) expect(await allowSignUp(google("carol@gmail.com"), "192.0.2.1", false)).toBe(true)
    expect(ensureProfile).not.toHaveBeenCalled()
  })

  it("creates the account of an address another org invited, so it can accept", async () => {
    invited.add("carol@gmail.com")
    expect(await allowSignUp(google("Carol@Gmail.com"), null, false)).toBe(true)
    expect(accounts).toEqual(new Set(["carol@gmail.com"]))
    expect(acceptPendingMember).not.toHaveBeenCalled()
  })

  it("still refuses an unverified or disabled address, on the sign-in page", async () => {
    invited.add("carol@gmail.com")
    expect(await allowSignUp(google("carol@gmail.com", false), null, false)).toBe("/login?error=SignUpUnverified")
    disabled.add("carol@gmail.com")
    expect(await allowSignUp(google("carol@gmail.com"), null, false)).toBe(false)
    expect(ensureProfile).not.toHaveBeenCalled()
  })

  it("rate-limits an invitee's new account like any other", async () => {
    for (let i = 0; i < SIGN_UPS_PER_IP; i++) {
      invited.add(`u${i}@gmail.com`)
      expect(await allowSignUp(google(`u${i}@gmail.com`), "192.0.2.1", false)).toBe(true)
    }
    invited.add("one-more@gmail.com")
    expect(await allowSignUp(google("one-more@gmail.com"), "192.0.2.1", false)).toBe("/login?error=SignUpRateLimited")
  })
})

describe("nextSessionToken", () => {
  const token = { email: "a@example.com", authVersion: AUTH_TOKEN_VERSION, profileId: "p-1" }
  beforeEach(() => {
    profiles.set("a@example.com", "p-1")
  })

  it("keeps an account outside the domains only multi-tenant", async () => {
    const outside = { email: "new@gmail.com", authVersion: AUTH_TOKEN_VERSION }
    // It signed up, so it has a profile; disabling is a property of that profile.
    profiles.set("new@gmail.com", "p-9")
    expect(await nextSessionToken(outside, undefined, DOMAINS)).toBeNull()
    expect(await nextSessionToken(outside, undefined, DOMAINS, [], true)).toMatchObject({ email: "new@gmail.com" })
    disabled.add("new@gmail.com")
    expect(await nextSessionToken(outside, undefined, DOMAINS, [], true)).toBeNull()
  })

  it("keeps an enabled user's session", async () => {
    expect(await nextSessionToken(token, undefined, DOMAINS)).toMatchObject({ email: "a@example.com", profileId: "p-1" })
  })

  it("ends a disabled user's session", async () => {
    disabled.add("a@example.com")
    expect(await nextSessionToken(token, undefined, DOMAINS)).toBeNull()
  })

  it("stamps the profile at sign-in, creating it for a first sign-in", async () => {
    profiles.clear()
    expect(await nextSessionToken({}, { email: "a@example.com" }, DOMAINS)).toMatchObject({ email: "a@example.com", profileId: "p-1" })
    expect(ensureProfile).toHaveBeenCalledWith({ email: "a@example.com" })
  })

  it("records the sign-in on the profile, and not on a refresh", async () => {
    await nextSessionToken({}, { email: "a@example.com" }, DOMAINS)
    expect(recordSignIn).toHaveBeenCalledExactlyOnceWith("p-1")
    expect(signedIn).toEqual(new Set(["a@example.com"]))
    await nextSessionToken(token, undefined, DOMAINS)
    expect(recordSignIn).toHaveBeenCalledOnce()
  })

  it("still ends a disabled user's session when recording the sign-in fails", async () => {
    recordSignIn.mockRejectedValueOnce(new Error("db down"))
    vi.spyOn(console, "error").mockImplementationOnce(() => {})
    disabled.add("a@example.com")
    expect(await nextSessionToken({}, { email: "a@example.com" }, DOMAINS)).toBeNull()
  })

  it("ends a deleted account's session on every device, rather than letting a request recreate the profile", async () => {
    profiles.delete("a@example.com")
    expect(await nextSessionToken(token, undefined, DOMAINS)).toBeNull()
    expect(ensureProfile).not.toHaveBeenCalled()
  })

  it("ends it too once the email has signed in again as a new account", async () => {
    profiles.set("a@example.com", "p-2")
    expect(await nextSessionToken(token, undefined, DOMAINS)).toBeNull()
  })

  it("re-reads past a cached miss from before sign-in created the profile", async () => {
    staleMiss.add("a@example.com")
    expect(await nextSessionToken(token, undefined, DOMAINS)).toMatchObject({ profileId: "p-1" })
    expect(getAccount).toHaveBeenLastCalledWith("a@example.com", { fresh: true })
  })

  it("stamps a token from before stamping with its email's profile, keeping the session", async () => {
    const { profileId: _, ...unstamped } = token
    expect(await nextSessionToken(unstamped, undefined, DOMAINS)).toMatchObject({ email: "a@example.com", profileId: "p-1" })
  })

  it("keeps a token from before stamping whose email has no profile, as before", async () => {
    profiles.clear()
    const { profileId: _, ...unstamped } = token
    const next = await nextSessionToken(unstamped, undefined, DOMAINS)
    expect(next).toMatchObject({ email: "a@example.com" })
    expect(next).not.toHaveProperty("profileId")
  })

  it("fails open when the lookup throws", async () => {
    getAccount.mockRejectedValueOnce(new Error("db down"))
    vi.spyOn(console, "error").mockImplementationOnce(() => {})
    expect(await nextSessionToken(token, undefined, DOMAINS)).toMatchObject({ email: "a@example.com" })
  })

  it("ends a session signed out in another browser, so a copy of its cookie stops working", async () => {
    signedOut.add("sid-out")
    expect(await nextSessionToken({ ...token, sid: "sid-out" }, undefined, DOMAINS)).toBeNull()
    expect(sessionSignedOut).toHaveBeenLastCalledWith("sid-out")
    expect(await nextSessionToken({ ...token, sid: "sid-other-device" }, undefined, DOMAINS)).toMatchObject({ sid: "sid-other-device" })
  })

  it("does not ask about a sign-in's fresh sid, or a token from before sids", async () => {
    expect(await nextSessionToken({ sid: "sid-new" }, { email: "a@example.com" }, DOMAINS)).toMatchObject({ sid: "sid-new" })
    expect(await nextSessionToken(token, undefined, DOMAINS)).toMatchObject({ email: "a@example.com" })
    expect(sessionSignedOut).not.toHaveBeenCalled()
  })

  it("fails open when the sign-out check throws, as for the disabled check", async () => {
    sessionSignedOut.mockRejectedValueOnce(new Error("db down"))
    vi.spyOn(console, "error").mockImplementationOnce(() => {})
    expect(await nextSessionToken({ ...token, sid: "sid-1" }, undefined, DOMAINS)).toMatchObject({ sid: "sid-1" })
  })

  it("still ends a disabled account's session when the sign-out check throws", async () => {
    sessionSignedOut.mockRejectedValueOnce(new Error("db down"))
    vi.spyOn(console, "error").mockImplementationOnce(() => {})
    disabled.add("a@example.com")
    expect(await nextSessionToken({ ...token, sid: "sid-1" }, undefined, DOMAINS)).toBeNull()
  })

  it("does not look up a token nextToken already rejected", async () => {
    expect(await nextSessionToken({ email: "a@example.com" }, undefined, DOMAINS)).toBeNull()
    expect(getAccount).not.toHaveBeenCalled()
  })
})
