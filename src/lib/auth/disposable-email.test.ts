import { beforeEach, describe, expect, it, vi } from "vitest"

// Open sign-up's disposable-domain refusal: the bundled list, the
// registrable domain and its subdomains, and the operator's env overrides.

const members = new Set<string>()
const invited = new Set<string>()
vi.mock("@/lib/roles/org-members", () => ({ hasOrgOrOpenInvite: async (email: string) => members.has(email) || invited.has(email) }))

const { isDisposableEmail, isUninvitedDisposable } = await import("./disposable-email")
const { DISPOSABLE_EMAIL_DOMAINS } = await import("./disposable-email-domains")
const { isConsumerEmailDomain } = await import("./consumer-email-domains")

const NONE = {}

beforeEach(() => {
  members.clear()
  invited.clear()
})

describe("the bundled list", () => {
  const domains = DISPOSABLE_EMAIL_DOMAINS.split("\n").filter(Boolean)

  it("is a few thousand lowercase domains, one per line", () => {
    expect(domains.length).toBeGreaterThan(5000)
    for (const d of domains) expect(d).toMatch(/^[a-z0-9-]+(\.[a-z0-9-]+)+$/)
  })

  it("holds no consumer email domain a real person signs up with", () => {
    expect(domains.filter((d) => isConsumerEmailDomain(d))).toEqual([])
  })
})

describe("isDisposableEmail", () => {
  it.each(["a@mailinator.com", "a@guerrillamail.com", "a@10minutemail.com", "a@yopmail.com"])("flags %s", (email) =>
    expect(isDisposableEmail(email, NONE)).toBe(true),
  )

  it("flags a subdomain of a listed domain, at any depth", () => {
    expect(isDisposableEmail("a@x.mailinator.com", NONE)).toBe(true)
    expect(isDisposableEmail("a@x.y.mailinator.com", NONE)).toBe(true)
  })

  it("ignores case and a trailing dot", () => {
    expect(isDisposableEmail("A@MailInator.COM", NONE)).toBe(true)
    expect(isDisposableEmail("a@mailinator.com.", NONE)).toBe(true)
  })

  it.each(["a@gmail.com", "a@outlook.com", "a@acme.com", "a@mymailinator-review.com", "a@mailinator.com.acme.com", "a@com"])("leaves %s alone", (email) =>
    expect(isDisposableEmail(email, NONE)).toBe(false),
  )

  it("matches a non-ASCII domain and its punycode either way round", () => {
    expect(isDisposableEmail("a@BÜCHER.example", { SIGN_UP_BLOCKED_DOMAINS: "bücher.example" })).toBe(true)
    expect(isDisposableEmail("a@bücher.example", { SIGN_UP_BLOCKED_DOMAINS: "xn--bcher-kva.example" })).toBe(true)
    expect(isDisposableEmail("a@xn--bcher-kva.example", { SIGN_UP_BLOCKED_DOMAINS: "Bücher.example" })).toBe(true)
    expect(isDisposableEmail("a@bucher.example", { SIGN_UP_BLOCKED_DOMAINS: "bücher.example" })).toBe(false)
  })

  it("leaves a malformed address to the other checks", () => {
    expect(isDisposableEmail("mailinator.com", NONE)).toBe(false)
    expect(isDisposableEmail("a@b@mailinator.com", NONE)).toBe(false)
  })

  it("adds SIGN_UP_BLOCKED_DOMAINS, comma-separated in any case, with their subdomains", () => {
    const env = { SIGN_UP_BLOCKED_DOMAINS: " Throwaway.example , @burner.test,,not-a-domain" }
    expect(isDisposableEmail("a@throwaway.example", env)).toBe(true)
    expect(isDisposableEmail("a@x.throwaway.example", env)).toBe(true)
    expect(isDisposableEmail("a@burner.test", env)).toBe(true)
    expect(isDisposableEmail("a@acme.com", env)).toBe(false)
  })

  it("takes SIGN_UP_ALLOWED_DOMAINS off the list, with their subdomains", () => {
    const env = { SIGN_UP_ALLOWED_DOMAINS: "mailinator.com" }
    expect(isDisposableEmail("a@mailinator.com", env)).toBe(false)
    expect(isDisposableEmail("a@x.mailinator.com", env)).toBe(false)
    expect(isDisposableEmail("a@yopmail.com", env)).toBe(true)
  })

  it("lets the most specific listed domain decide; a domain in both lists is allowed", () => {
    expect(isDisposableEmail("a@team.mailinator.com", { SIGN_UP_ALLOWED_DOMAINS: "team.mailinator.com" })).toBe(false)
    expect(isDisposableEmail("a@other.mailinator.com", { SIGN_UP_ALLOWED_DOMAINS: "team.mailinator.com" })).toBe(true)
    const env = { SIGN_UP_ALLOWED_DOMAINS: "acme.com", SIGN_UP_BLOCKED_DOMAINS: "temp.acme.com" }
    expect(isDisposableEmail("a@temp.acme.com", env)).toBe(true)
    expect(isDisposableEmail("a@acme.com", env)).toBe(false)
    expect(isDisposableEmail("a@both.example", { SIGN_UP_ALLOWED_DOMAINS: "both.example", SIGN_UP_BLOCKED_DOMAINS: "both.example" })).toBe(false)
  })

  it("reads process.env per call", () => {
    vi.stubEnv("SIGN_UP_BLOCKED_DOMAINS", "later.example")
    expect(isDisposableEmail("a@later.example")).toBe(true)
    vi.unstubAllEnvs()
    expect(isDisposableEmail("a@later.example")).toBe(false)
  })
})

describe("isUninvitedDisposable", () => {
  it("is a disposable address no org has invited or made a member", async () => {
    invited.add("carol@mailinator.com")
    members.add("dave@mailinator.com")
    expect(await isUninvitedDisposable("new@mailinator.com", NONE)).toBe(true)
    expect(await isUninvitedDisposable("carol@mailinator.com", NONE)).toBe(false)
    expect(await isUninvitedDisposable("dave@mailinator.com", NONE)).toBe(false)
    expect(await isUninvitedDisposable("new@gmail.com", NONE)).toBe(false)
  })
})
