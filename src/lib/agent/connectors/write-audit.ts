import { recordAuditEventBestEffort, recordRunAuditEvent } from '@/lib/audit';
import { withTimeout } from '@/lib/with-timeout';
import type { OnToolCall } from '../tools/mcp-tools';

// Write tools of an MCP server (Bolt's, connectors/bolt.ts; an admin's,
// connectors/mcp.ts) act with the org's credential for whoever runs, so the
// server can't tell whose run created or published something. Each call to
// one is recorded in the org's audit log: the run's user, the run, the tool
// and whether it succeeded. In a run an admin started while impersonating, the
// admin is the actor and metadata.actingAs the run's user. Never its
// arguments or result, which can hold warehouse rows or secrets.

export const WRITE_TOOL_CALL_ACTION = 'connector.write_tool_call';

// How long a write call's result waits for its row (the actor lookup and the
// INSERT together), as Exit waits for its stop row (src/lib/impersonation-exit.ts):
// a hung DB would otherwise hold the run on the tool for the pool's connect and
// query timeouts, per statement. Past it the row is still written, best-effort,
// without the run waiting.
export const WRITE_AUDIT_BUDGET_MS = 3_000;

export interface WriteCallRun {
  orgId: string;
  userId?: string;
  /** The admin who started the run while impersonating userId (runs.acting_user_id). */
  actingUserId?: string;
  runId?: string;
}

export interface WriteCallTool {
  connector: 'bolt' | 'mcp';
  /** The tool's name as the run calls it (bolt_<name>, mcp_<slug>_<name>): at most 64 characters. */
  tool: string;
  /** The MCP server's name in the org config, for the generic connector. */
  server?: string;
}

/**
 * Runs `call` and, when the tool it reached is a write tool, records the call
 * whatever came of it: an error result, or a throw after the request went out
 * (a timeout, a stop), may still have written. A call refused before reaching
 * a tool (not connected, a write tool the run may not call) records nothing.
 * One row per call, however many attempts the run's MCP session makes (it
 * retries once on a 404, which ran nothing): the last attempt's tool decides.
 * Recording never throws, and holds the result at most WRITE_AUDIT_BUDGET_MS.
 */
export async function withWriteAudit<T extends { ok: boolean }>(run: WriteCallRun, tool: WriteCallTool, call: (onCall: OnToolCall) => Promise<T>): Promise<T> {
  let write = false;
  let ok = false;
  try {
    const result = await call((target) => {
      write = !target.readOnly;
    });
    ok = result.ok;
    return result;
  } finally {
    if (write) {
      await withTimeout(recordWriteCall(run, tool, ok), WRITE_AUDIT_BUDGET_MS).catch(() => {
        console.warn(`[audit] ${WRITE_TOOL_CALL_ACTION} still pending after ${WRITE_AUDIT_BUDGET_MS}ms; the call's result goes on without waiting`);
      });
    }
  }
}

/** Best-effort, so never throws: the call it records has already gone out. */
async function recordWriteCall(run: WriteCallRun, tool: WriteCallTool, ok: boolean): Promise<void> {
  const event = {
    orgId: run.orgId,
    action: WRITE_TOOL_CALL_ACTION,
    target: tool.connector,
    metadata: { tool: tool.tool, ...(tool.server !== undefined && { server: tool.server }), runId: run.runId ?? null, ok },
  };
  // As every run tool's audit row: emails as the log names actors, an id whose email can't be read as the id.
  if (run.userId) await recordRunAuditEvent({ userId: run.userId, actingUserId: run.actingUserId }, event);
  else await recordAuditEventBestEffort({ ...event, actorEmail: 'unknown' });
}
