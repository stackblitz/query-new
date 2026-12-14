import { describe, expect, it, vi } from "vitest"
import type { CredentialsConfig } from "next-auth/providers/credentials"
import { currentOrg } from "@/lib/db/org-context"
import { SIGN_IN_ORG_ID } from "@/lib/auth/sign-in-org"

const recordAuditEvent = vi.hoisted(() => vi.fn(async (_event: unknown) => {}))
vi.mock("@/lib/audit", () => ({ recordAuditEvent }))
const { recordAuthenticationEvent, auditCredentialFailures } = await import("./audit")

describe("authentication audit", () => {
  it("writes in the sign-in org scope and bounds provider data", async () => {
    let scope: unknown
    recordAuditEvent.mockImplementationOnce(async () => { scope = currentOrg() })
    await recordAuthenticationEvent("failure", "secret@attacker.example")
    expect(scope).toEqual({ orgId: SIGN_IN_ORG_ID })
    expect(recordAuditEvent).toHaveBeenLastCalledWith({
      orgId: SIGN_IN_ORG_ID, actorEmail: "system:auth", action: "sign_in.failure", metadata: { provider: "unknown" },
    })
  })

  it("distinguishes success without an email from anonymous failures", async () => {
    await recordAuthenticationEvent("success", "google", null)
    expect(recordAuditEvent).toHaveBeenLastCalledWith(expect.objectContaining({ actorEmail: "system:auth:unavailable", action: "sign_in.success" }))
  })

  it("signals delivery failure without leaking the database error or blocking authentication", async () => {
    recordAuditEvent.mockRejectedValueOnce(new Error("INSERT token=secret"))
    const log = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      await expect(recordAuthenticationEvent("success", "google")).resolves.toBeUndefined()
      expect(log).toHaveBeenCalledExactlyOnceWith("[audit] authentication_delivery_failed", JSON.stringify({
        orgId: SIGN_IN_ORG_ID, actorEmail: "system:auth:unavailable", action: "sign_in.success", metadata: { provider: "google" },
      }))
      expect(JSON.stringify(log.mock.calls)).not.toContain("secret")
    } finally { log.mockRestore() }
  })

  it("records authorize exceptions and preserves the original failure", async () => {
    const error = new Error("secret")
    const failed = vi.fn(async () => {})
    const [provider] = auditCredentialFailures([{
      id: "setup", name: "Setup", type: "credentials", credentials: {}, authorize: async () => { throw error },
    }], failed) as CredentialsConfig[]
    await expect(provider.authorize({}, new Request("http://localhost"))).rejects.toBe(error)
    expect(failed).toHaveBeenCalledExactlyOnceWith("setup")
  })
})
