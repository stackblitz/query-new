import { AsyncLocalStorage } from 'node:async_hooks';

// The org the current unit of work acts in, for row-level security.
// src/lib/db/rls.ts reads it when DB_RLS=enforce and sets it on each
// transaction; the policies of drizzle/0075_rls_policies.sql then hide and
// refuse every other org's rows. With DB_RLS=off (the default) nothing reads
// it: queries still filter by org themselves, as before.
//
// Three kinds of scope:
//   - an org: runWithOrg, for work whose org is known up front (a job of one
//     scheduled query, an MCP call acting with its token's org);
//   - cross-org: runCrossOrg, the named bypass for queries that span orgs on
//     purpose (the sweeps, lookups that find a row's org from the row itself);
//     the same queries carry a `// org-scope:` comment for the guard test;
//   - an open scope whose org is bound once known: runInOrgScope + bindOrg
//     (an agent run learns its org from claiming its row).
// A request's org is bound by resolveOrgId (src/lib/orgs/context.ts) to the
// request itself; see bindOrg.

type Scope =
  | { kind: 'org'; orgId: string }
  | { kind: 'cross-org'; reason: string }
  | { kind: 'open'; orgId?: string };

export type OrgSetting = { orgId: string } | { crossOrg: string } | null;

export type RlsMode = 'off' | 'enforce';

const storage = new AsyncLocalStorage<Scope>();

// A request's org, keyed by the store Next.js runs the request in. Route
// handlers have no common entry point to wrap, and resolveOrgId is often called
// from a helper after an await (requireAdmin, loadManageable...), where a scope
// of our own opened with enterWith would not reach back to the caller. Next's
// per-request store does: it is set before the handler starts.
const requestOrgs = new WeakMap<object, string>();

type StoreReader = { getStore(): unknown };
let nextWorkStorage: StoreReader | undefined;

/**
 * Next.js's per-request work store, read off the global Next registers its
 * AsyncLocalStorage under (`@next/work-async-storage@<version>`) rather than
 * imported from next/dist, so no Next.js internals are bundled or required:
 * if a Next release renames it, a request just isn't scoped (closed, under RLS).
 */
function nextRequestStore(): object | undefined {
  if (!nextWorkStorage) {
    const key = Object.getOwnPropertySymbols(globalThis).find((s) => s.description?.startsWith('@next/work-async-storage@'));
    if (!key) return undefined;
    nextWorkStorage = (globalThis as unknown as Record<symbol, StoreReader>)[key];
  }
  const store = nextWorkStorage?.getStore();
  return typeof store === 'object' && store !== null ? store : undefined;
}

export function rlsMode(env: Record<string, string | undefined> = process.env): RlsMode {
  const mode = env.DB_RLS || 'off';
  if (mode !== 'off' && mode !== 'enforce') throw new Error(`DB_RLS must be "off" or "enforce", got "${mode}"`);
  return mode;
}

// fn runs inside the scope and is awaited there: a drizzle query builder only
// executes when awaited, so returning it unawaited would run it outside.
function runIn<T>(scope: Scope, fn: () => T | PromiseLike<T>): Promise<T> {
  return storage.run(scope, async () => await fn());
}

/** Run fn with every query it makes scoped to orgId. */
export function runWithOrg<T>(orgId: string, fn: () => T | PromiseLike<T>): Promise<T> {
  return runIn({ kind: 'org', orgId }, fn);
}

/**
 * Run fn across every org: the named bypass of the RLS policies. Only for work
 * that spans orgs on purpose; `reason` says why, like the `// org-scope:`
 * comment the guard test asks for.
 */
export function runCrossOrg<T>(reason: string, fn: () => T | PromiseLike<T>): Promise<T> {
  return runIn({ kind: 'cross-org', reason }, fn);
}

/** Run fn in a scope with no org yet; bindOrg sets it once known. Queries before that see no org's rows. */
export function runInOrgScope<T>(fn: () => T | PromiseLike<T>): Promise<T> {
  return runIn({ kind: 'open' }, fn);
}

/**
 * Set the org of the open scope this runs in (runInOrgScope, or the one
 * openRequestOrgScope opened). Outside any scope of ours, in a Next.js request
 * under DB_RLS=enforce, binds the request's org instead. A no-op inside
 * runWithOrg or runCrossOrg, whose scope is fixed.
 */
export function bindOrg(orgId: string): void {
  const scope = storage.getStore();
  if (scope) {
    if (scope.kind === 'open') scope.orgId = orgId;
    return;
  }
  if (rlsMode() !== 'enforce') return;
  const request = nextRequestStore();
  if (request) requestOrgs.set(request, orgId);
}

/**
 * Outside Next.js (scripts, tests), open a scope for the rest of the caller's
 * work, for bindOrg to fill: resolveOrgId calls this before its first await, so
 * the caller's code after `await resolveOrgId(...)` inherits it. Inside a
 * request, Next's own store is used instead (bindOrg). Only under
 * DB_RLS=enforce: with RLS off nothing reads a scope, and off must leave the
 * caller untouched.
 */
export function openRequestOrgScope(): void {
  if (storage.getStore() || rlsMode() !== 'enforce' || nextRequestStore()) return;
  storage.enterWith({ kind: 'open' });
}

/** What the current transaction should be scoped to, or null when nothing set it. */
export function currentOrg(): OrgSetting {
  const scope = storage.getStore();
  if (!scope) {
    const request = rlsMode() === 'enforce' ? nextRequestStore() : undefined;
    const orgId = request && requestOrgs.get(request);
    return orgId ? { orgId } : null;
  }
  if (scope.kind === 'cross-org') return { crossOrg: scope.reason };
  return scope.orgId ? { orgId: scope.orgId } : null;
}
