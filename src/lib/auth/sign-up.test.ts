import { afterEach, describe, expect, it, vi } from "vitest"
import type { LoginProvider } from "./providers"
import { admission, isVerifiedForSignUp, signUpForTests, signUpProviders, SIGN_UPS_PER_EMAIL, SIGN_UPS_PER_IP, takeSignUp } from "./sign-up"

// Open sign-up's rules: which methods prove an address, which the
// "Create an account" page offers, and the account-creation rate limit.

const PROD = { NODE_ENV: "production", AUTH_DEV_LOGIN: "true" }
const DEV = { NODE_ENV: "development" }

afterEach(() => {
  signUpForTests.reset()
})

describe("admission", () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it("is the policy single-org, accounts multi-tenant, and anyone only with SIGN_UP=open", () => {
    vi.stubEnv("SIGN_UP", "open")
    vi.stubEnv("MULTI_TENANT", "")
    expect(admission()).toBe("policy")
    vi.stubEnv("MULTI_TENANT", "true")
    expect(admission()).toBe("anyone")
    vi.stubEnv("SIGN_UP", "")
    expect(admission()).toBe("accounts")
  })
})

describe("isVerifiedForSignUp", () => {
  it("trusts an email-link: using it proves the inbox", () => {
    expect(isVerifiedForSignUp("email-link", undefined, PROD)).toBe(true)
  })

  it("needs Google and OIDC to report email_verified", () => {
    for (const provider of ["google", "oidc"]) {
      expect(isVerifiedForSignUp(provider, { email_verified: true }, PROD)).toBe(true)
      expect(isVerifiedForSignUp(provider, { email_verified: "true" }, PROD)).toBe(true)
      expect(isVerifiedForSignUp(provider, { email_verified: false }, PROD)).toBe(false)
      expect(isVerifiedForSignUp(provider, { email_verified: "false" }, PROD)).toBe(false)
      // Missing is unverified, unlike the domain-gated sign-in (isSignInAllowed).
      expect(isVerifiedForSignUp(provider, {}, PROD)).toBe(false)
      expect(isVerifiedForSignUp(provider, null, PROD)).toBe(false)
    }
  })

  it("needs Microsoft to report email_verified or xms_edov, since a tenant admin sets any email", () => {
    expect(isVerifiedForSignUp("microsoft-entra-id", { email: "a@gmail.com" }, PROD)).toBe(false)
    expect(isVerifiedForSignUp("microsoft-entra-id", { xms_edov: true }, PROD)).toBe(true)
    expect(isVerifiedForSignUp("microsoft-entra-id", { xms_edov: false }, PROD)).toBe(false)
    expect(isVerifiedForSignUp("microsoft-entra-id", { email_verified: true }, PROD)).toBe(true)
  })

  it("never lets the dev login create an account in a production build, AUTH_DEV_LOGIN or not", () => {
    expect(isVerifiedForSignUp("credentials", undefined, PROD)).toBe(false)
    expect(isVerifiedForSignUp("credentials", undefined, DEV)).toBe(true)
  })

  it("never creates an account through trusted-header, the setup link or an unknown method", () => {
    for (const provider of ["trusted-header", "setup", "github", undefined]) {
      expect(isVerifiedForSignUp(provider, { email_verified: true }, DEV)).toBe(false)
    }
  })
})

describe("signUpProviders", () => {
  const all: LoginProvider[] = [
    { type: "google", clientId: "g", clientSecret: "s" },
    { type: "microsoft-entra-id", clientId: "m", clientSecret: "s", issuer: "https://login.microsoftonline.com/t/v2.0" },
    { type: "oidc", name: "Okta", issuer: "https://okta.example", clientId: "o", clientSecret: "s" },
    { type: "email-link", origin: "https://app.example" },
    { type: "trusted-header", emailHeader: "x-email" },
    { type: "setup" },
    { type: "dev" },
  ]

  it("offers every method that can prove an address", () => {
    expect(signUpProviders(all, DEV).map((p) => p.type)).toEqual(["google", "microsoft-entra-id", "oidc", "email-link", "dev"])
  })

  it("leaves the dev login out of a production build", () => {
    expect(signUpProviders(all, PROD).map((p) => p.type)).toEqual(["google", "microsoft-entra-id", "oidc", "email-link"])
  })
})

describe("takeSignUp", () => {
  it("limits account creations per address", () => {
    for (let i = 0; i < SIGN_UPS_PER_EMAIL; i++) expect(takeSignUp("a@gmail.com", `198.51.100.${i}`, 0)).toBe(true)
    expect(takeSignUp("a@gmail.com", "198.51.100.99", 0)).toBe(false)
    expect(takeSignUp("b@gmail.com", "198.51.100.99", 0)).toBe(true)
  })

  it("limits account creations per client IP, within the hour", () => {
    for (let i = 0; i < SIGN_UPS_PER_IP; i++) expect(takeSignUp(`u${i}@gmail.com`, "192.0.2.1", 0)).toBe(true)
    expect(takeSignUp("next@gmail.com", "192.0.2.1", 0)).toBe(false)
    expect(takeSignUp("next@gmail.com", "192.0.2.2", 0)).toBe(true)
    expect(takeSignUp("later@gmail.com", "192.0.2.1", 60 * 60_000)).toBe(true)
  })
})
