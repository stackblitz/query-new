import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The repo eval case routes: admin-only, the deployment org only
 * (any other org, or no ORG_CONFIG_PACK, is a 404), the case read from the
 * pack's catalog on disk (a neutral example catalog, in a packs directory of
 * its own), and the override checked against it: a stale
 * hash is a 409, code / not editable / mirror / invalid fields a 400. The
 * store is mocked; override-store.db.test.ts covers it against Postgres.
 */

vi.mock('@/lib/db/ensure-profile', () => ({
  ensureProfile: vi.fn(async ({ email }: { email: string }) => ({ id: `p-${email}`, email })),
}));
// Whether a session has signed out (revoked_tokens) is the DB's.
vi.mock('@/lib/auth/revoked-tokens', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/revoked-tokens')>()),
  sessionSignedOut: vi.fn(async (_sid: string) => false),
}));
vi.mock('@/auth', () => ({ auth: vi.fn() }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: vi.fn(async () => currentOrg) }));
vi.mock('@/lib/admin', () => ({ isAdmin: async (email: string) => email.startsWith('admin@') }));
vi.mock('@/lib/evals/override-store', () => ({
  listEvalOverrides: vi.fn(),
  upsertEvalOverride: vi.fn(),
  discardEvalOverride: vi.fn(),
  reapplyEvalOverride: vi.fn(),
}));
vi.mock('@/lib/audit', () => ({ recordAuditEventBestEffort: vi.fn(async () => {}) }));

const DEPLOYMENT_ORG = '00000000-0000-0000-0000-000000000001';
let currentOrg = DEPLOYMENT_ORG;
const { GET: list } = await import('./route');
const { PUT: save, DELETE: discard } = await import('./[caseId]/override/route');
const { POST: reapply } = await import('./[caseId]/override/reapply/route');
const { auth } = await import('@/auth');
const store = await import('@/lib/evals/override-store');
const { recordAuditEventBestEffort } = await import('@/lib/audit');
const { exampleCatalog: catalog, exampleEntry: entry } = await import('@/lib/evals/__fixtures__/example-catalog');

// The deployment's pack, "example", with its catalog where the routes read it: <QN_PACKS_DIR>/example/evals/catalog.json.
const packsDir = mkdtempSync(path.join(os.tmpdir(), 'repo-cases-packs-'));
mkdirSync(path.join(packsDir, 'example', 'evals'), { recursive: true });
writeFileSync(path.join(packsDir, 'example', 'evals', 'catalog.json'), JSON.stringify(catalog));
afterAll(() => rmSync(packsDir, { recursive: true, force: true }));
const LIST_TABLES = entry('analytics-list-tables');
const KPI_CASE = entry('dashboard-current-arr-kpi');

function signIn(email: string | null, orgId = DEPLOYMENT_ORG) {
  currentOrg = orgId;
  vi.mocked(auth as unknown as () => Promise<unknown>).mockResolvedValue(email ? { user: { email }, authSessionId: 'sid-1' } : null);
}

const params = (caseId: string) => ({ params: Promise.resolve({ caseId }) });
const put = (caseId: string, body: unknown) =>
  save(new Request('http://localhost', { method: 'PUT', body: typeof body === 'string' ? body : JSON.stringify(body) }), params(caseId));
const del = (caseId: string) => discard(new Request('http://localhost', { method: 'DELETE' }), params(caseId));
const post = (caseId: string) => reapply(new Request('http://localhost', { method: 'POST' }), params(caseId));

const row = (over: Record<string, unknown> = {}) => ({
  id: 'o1',
  orgId: DEPLOYMENT_ORG,
  pack: 'example',
  caseId: LIST_TABLES.id,
  baseHash: LIST_TABLES.hash,
  patch: { passThreshold: 0.5 },
  disabled: false,
  createdBy: 'p-admin@acme.com',
  updatedBy: 'p-admin@acme.com',
  createdAt: new Date('2026-11-01T00:00:00Z'),
  updatedAt: new Date('2026-11-02T00:00:00Z'),
  ...over,
});

beforeEach(() => {
  vi.stubEnv('QN_PACKS_DIR', packsDir);
  vi.stubEnv('ORG_CONFIG_PACK', 'example');
  signIn('admin@acme.com');
  vi.mocked(store.listEvalOverrides).mockReset().mockResolvedValue([]);
  vi.mocked(store.upsertEvalOverride).mockReset().mockImplementation(async (input) => row({ caseId: input.caseId, patch: input.patch, disabled: input.disabled, baseHash: input.baseHash }));
  vi.mocked(store.discardEvalOverride).mockReset().mockResolvedValue(null);
  vi.mocked(store.reapplyEvalOverride).mockReset();
  vi.mocked(recordAuditEventBestEffort).mockClear();
});
afterEach(() => vi.unstubAllEnvs());

const allRoutes = async () => [
  (await list()).status,
  (await put(LIST_TABLES.id, { patch: { passThreshold: 0.5 }, disabled: false, baseHash: LIST_TABLES.hash })).status,
  (await del(LIST_TABLES.id)).status,
  (await post(LIST_TABLES.id)).status,
];
const storeUntouched = () => {
  expect(store.listEvalOverrides).not.toHaveBeenCalled();
  expect(store.upsertEvalOverride).not.toHaveBeenCalled();
  expect(store.discardEvalOverride).not.toHaveBeenCalled();
  expect(store.reapplyEvalOverride).not.toHaveBeenCalled();
};

describe('access', () => {
  it('returns 401 signed out and 403 for members on every route, touching nothing', async () => {
    signIn(null);
    expect(await allRoutes()).toEqual([401, 401, 401, 401]);
    signIn('member@acme.com');
    expect(await allRoutes()).toEqual([403, 403, 403, 403]);
    storeUntouched();
  });

  it("is a 404 on every route for an admin of any org but the deployment's", async () => {
    signIn('admin@acme.com', 'org-b');
    expect(await allRoutes()).toEqual([404, 404, 404, 404]);
    storeUntouched();
  });

  it('is a 404 when the deployment declares no pack, or its pack has no catalog', async () => {
    vi.stubEnv('ORG_CONFIG_PACK', '');
    expect(await allRoutes()).toEqual([404, 404, 404, 404]);
    vi.stubEnv('ORG_CONFIG_PACK', 'no-such-pack-dir');
    expect(await allRoutes()).toEqual([404, 404, 404, 404]);
    storeUntouched();
  });
});

describe('GET /api/admin/evals/repo-cases', () => {
  it("lists the pack's catalog with each override, its state and code; a mirror shows its chat case's; gone cases' overrides apart", async () => {
    vi.mocked(store.listEvalOverrides).mockResolvedValue([
      { ...row(), updatedByEmail: 'admin@acme.com' },
      { ...row({ id: 'o2', caseId: KPI_CASE.id, baseHash: 'old', patch: { judgeRubric: 'Shows ARR.' }, disabled: true }), updatedByEmail: null },
      { ...row({ id: 'o3', caseId: 'deleted-case' }), updatedByEmail: null },
    ]);
    const res = await list();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(store.listEvalOverrides).toHaveBeenCalledWith(DEPLOYMENT_ORG, 'example');
    expect(body.pack).toBe('example');
    expect(body.cases).toHaveLength(catalog.cases.length);
    expect(body.otherSuites).toEqual(catalog.otherSuites);

    const byId = new Map(body.cases.map((c: { id: string }) => [c.id, c]));
    expect(byId.get(LIST_TABLES.id)).toMatchObject({
      ...LIST_TABLES,
      locked: {},
      override: { patch: { passThreshold: 0.5 }, disabled: false, baseHash: LIST_TABLES.hash, state: 'active', updatedByEmail: 'admin@acme.com', code: expect.stringContaining('passThreshold: 0.5,') },
    });
    expect(byId.get(`${LIST_TABLES.id}@dashboard`)).toMatchObject({ mirrorOf: LIST_TABLES.id, override: { state: 'active', patch: { passThreshold: 0.5 } } });
    expect(byId.get(KPI_CASE.id)).toMatchObject({ override: { state: 'stale', disabled: true }, locked: { expectKpis: expect.stringContaining('written as code') } });
    expect(byId.get('analytics-metrics-docs')).toMatchObject({ override: null });
    expect(body.orphaned).toEqual([{ caseId: 'deleted-case', override: expect.objectContaining({ state: 'orphaned', code: null }) }]);
  });
});

describe('PUT /api/admin/evals/repo-cases/[caseId]/override', () => {
  it("saves the validated patch on the case's current hash as the admin, and audits it", async () => {
    const res = await put(LIST_TABLES.id, { patch: { prompt: ' List every table. ', passThreshold: 0.8 }, disabled: false, baseHash: LIST_TABLES.hash });
    expect(res.status).toBe(200);
    expect(store.upsertEvalOverride).toHaveBeenCalledWith({
      orgId: DEPLOYMENT_ORG,
      pack: 'example',
      caseId: LIST_TABLES.id,
      patch: { prompt: 'List every table.', passThreshold: 0.8 },
      disabled: false,
      baseHash: LIST_TABLES.hash,
      actorId: 'p-admin@acme.com',
    });
    expect((await res.json()).override).toMatchObject({ state: 'active', patch: { prompt: 'List every table.', passThreshold: 0.8 } });
    expect(recordAuditEventBestEffort).toHaveBeenCalledWith({
      orgId: DEPLOYMENT_ORG,
      actorEmail: 'admin@acme.com',
      action: 'eval_override.save',
      target: LIST_TABLES.id,
      metadata: { pack: 'example', baseHash: LIST_TABLES.hash, fields: ['prompt', 'passThreshold'], disabled: false },
    });
  });

  it('turns a case off with no edits', async () => {
    const res = await put(LIST_TABLES.id, { patch: {}, disabled: true, baseHash: LIST_TABLES.hash });
    expect(res.status).toBe(200);
    expect((await res.json()).override.state).toBe('off');
  });

  it("is a 409 when the repo changed the case since the editor loaded it, with the current hash", async () => {
    const res = await put(LIST_TABLES.id, { patch: { passThreshold: 0.8 }, disabled: false, baseHash: 'aaaaaaaaaaaaaaaa' });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'The repo changed this case since you opened it; reload.', hash: LIST_TABLES.hash });
    expect(store.upsertEvalOverride).not.toHaveBeenCalled();
  });

  it('refuses fields the repo writes as code, cases that are not editable and mirrors, saying why', async () => {
    const cases: [string, unknown, string][] = [
      [KPI_CASE.id, { expectKpis: [] }, 'expectKpis is written as code in packs/example/evals/cases/dashboard.eval.ts; edit it in the repo.'],
      ['scoping-partial-coverage', { passThreshold: 0.5 }, "scoping-partial-coverage can't be edited here: prompt comes from EVAL_SCOPING_PARTIAL_PROMPT at run time."],
      [`${LIST_TABLES.id}@dashboard`, { passThreshold: 0.5 }, `${LIST_TABLES.id}@dashboard is the dashboard mirror of ${LIST_TABLES.id}: edit ${LIST_TABLES.id}, whose override applies to its mirrors too.`],
    ];
    for (const [id, patch, error] of cases) {
      const res = await put(id, { patch, disabled: false, baseHash: entry(id).hash });
      expect(res.status, id).toBe(400);
      expect(await res.json()).toEqual({ error });
    }
    expect(store.upsertEvalOverride).not.toHaveBeenCalled();
  });

  it('takes a percent-encoded mirror id', async () => {
    const res = await put(encodeURIComponent(`${LIST_TABLES.id}@dashboard`), { patch: {}, disabled: true, baseHash: entry(`${LIST_TABLES.id}@dashboard`).hash });
    expect(await res.json()).toMatchObject({ error: expect.stringContaining('is the dashboard mirror of') });
  });

  it('returns field issues, and refuses a bad body, an empty override and an unknown case', async () => {
    let res = await put(LIST_TABLES.id, { patch: { expectedFacts: ['/a(/'] }, disabled: false, baseHash: LIST_TABLES.hash });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid override', issues: [{ path: 'expectedFacts.0', message: expect.stringMatching(/^Invalid regex/) }] });

    res = await put(LIST_TABLES.id, '{');
    expect([res.status, (await res.json()).error]).toEqual([400, 'Body must be JSON']);
    res = await put(LIST_TABLES.id, { patch: {}, disabled: false, baseHash: LIST_TABLES.hash, extra: 1 });
    expect([res.status, (await res.json()).error]).toEqual([400, 'Invalid request body']);
    // Every save says whether the case is on, so an edit can't turn an off case back on by leaving it out.
    res = await put(LIST_TABLES.id, { patch: { weight: 2 }, baseHash: LIST_TABLES.hash });
    expect([res.status, (await res.json()).issues]).toEqual([400, [{ path: 'disabled', message: expect.any(String) }]]);
    res = await put(LIST_TABLES.id, { patch: {}, disabled: false, baseHash: LIST_TABLES.hash });
    expect([res.status, (await res.json()).error]).toEqual([400, 'Nothing to save: no edited fields and the case is on. Discard the override instead.']);
    res = await put('no-such-case', { patch: { weight: 2 }, disabled: false, baseHash: LIST_TABLES.hash });
    expect([res.status, (await res.json()).error]).toEqual([404, 'No case no-such-case in the example pack']);
    expect(store.upsertEvalOverride).not.toHaveBeenCalled();
  });
});

describe('DELETE /api/admin/evals/repo-cases/[caseId]/override', () => {
  it("discards the org's override, a gone case's too, and audits it", async () => {
    vi.mocked(store.discardEvalOverride).mockResolvedValue(row({ caseId: 'deleted-case' }));
    const res = await del('deleted-case');
    expect([res.status, await res.json()]).toEqual([200, { discarded: true }]);
    expect(store.discardEvalOverride).toHaveBeenCalledWith(DEPLOYMENT_ORG, 'example', 'deleted-case');
    expect(recordAuditEventBestEffort).toHaveBeenCalledWith(
      expect.objectContaining({ orgId: DEPLOYMENT_ORG, action: 'eval_override.discard', target: 'deleted-case', metadata: { pack: 'example', baseHash: LIST_TABLES.hash, fields: ['passThreshold'], disabled: false } }),
    );
  });

  it('is a 404 with no override, unaudited', async () => {
    expect((await del(LIST_TABLES.id)).status).toBe(404);
    expect(recordAuditEventBestEffort).not.toHaveBeenCalled();
  });
});

describe('POST /api/admin/evals/repo-cases/[caseId]/override/reapply', () => {
  it("moves the override to the case's current hash, and audits from and to", async () => {
    vi.mocked(store.reapplyEvalOverride).mockResolvedValue({ ok: true, row: row(), previousHash: 'old' });
    const res = await post(LIST_TABLES.id);
    expect(res.status).toBe(200);
    expect((await res.json()).override).toMatchObject({ state: 'active', baseHash: LIST_TABLES.hash });
    expect(store.reapplyEvalOverride).toHaveBeenCalledWith({ orgId: DEPLOYMENT_ORG, pack: 'example', entry: LIST_TABLES, actorId: 'p-admin@acme.com' });
    expect(recordAuditEventBestEffort).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'eval_override.reapply', target: LIST_TABLES.id, metadata: { pack: 'example', fromHash: 'old', toHash: LIST_TABLES.hash } }),
    );
  });

  it("passes the store's refusals through: 400 with why, 409 on a concurrent change, 404 with none; a gone case is a 404", async () => {
    vi.mocked(store.reapplyEvalOverride).mockResolvedValueOnce({ ok: false, reason: 'invalid', error: 'expectKpis is written as code in x.eval.ts; edit it in the repo.' });
    let res = await post(KPI_CASE.id);
    expect([res.status, await res.json()]).toEqual([400, { error: 'expectKpis is written as code in x.eval.ts; edit it in the repo.' }]);
    vi.mocked(store.reapplyEvalOverride).mockResolvedValueOnce({ ok: false, reason: 'conflict' });
    res = await post(KPI_CASE.id);
    expect(res.status).toBe(409);
    vi.mocked(store.reapplyEvalOverride).mockResolvedValueOnce({ ok: false, reason: 'not_found' });
    res = await post(KPI_CASE.id);
    expect(res.status).toBe(404);
    vi.mocked(store.reapplyEvalOverride).mockClear();
    res = await post('deleted-case');
    expect([res.status, (await res.json()).error]).toEqual([404, 'No case deleted-case in the example pack']);
    expect(store.reapplyEvalOverride).not.toHaveBeenCalled();
    expect(recordAuditEventBestEffort).not.toHaveBeenCalled();
  });
});
