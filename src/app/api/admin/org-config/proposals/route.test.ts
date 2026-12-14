import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import { ORG_CONFIG_SCHEMA_VERSION } from '@/lib/org-config/schema';
import type { OrgConfigVersionRow } from '@/lib/org-config/store';
import type { OrgConfigProposalRow } from '@/lib/org-config/proposals-store';

/**
 * Settings → Admin → Config files: the agent's proposals. The org config
 * store's reads and conditional save are in memory, as in files/[file]'s
 * test, and so is the proposals table, with its conditional "only from
 * pending" update; saveOrgConfigFile, validation and the routes run for real.
 * The save runs the proposal's update in its transaction: a throw there rolls
 * the version back here as it does in Postgres.
 */

let orgId = SINGLE_ORG_ID;
vi.mock('@/lib/db/ensure-profile', () => ({
  ensureProfile: vi.fn(async ({ email }: { email: string }) => ({ id: 'p-1', email })),
}));
// Whether a session has signed out (revoked_tokens) is the DB's.
vi.mock('@/lib/auth/revoked-tokens', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/revoked-tokens')>()),
  sessionSignedOut: vi.fn(async (_sid: string) => false),
}));
vi.mock('@/auth', () => ({ auth: vi.fn() }));
vi.mock('@/lib/admin', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/admin')>()),
  isAdmin: async (email: string) => email === 'admin@example.com' || email === 'other-admin@example.com',
}));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: vi.fn(async () => orgId) }));
vi.mock('@/lib/db', () => ({ db: {} }));
vi.mock('@/lib/org-config/store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/org-config/store')>()),
  getLatestOrgConfigVersion: vi.fn(),
  getOrgConfigVersion: vi.fn(),
  saveOrgConfigIfLatest: vi.fn(),
}));

const ORG_YAML = 'org:\n  displayName: Acme\n  allowedEmailDomains: [example.com]\n';
const SEMANTIC_YAML = 'cubes:\n  - name: CUBE_X\n';
const KNOWLEDGE = '## Metrics\n\nRevenue is in USD.\n';
const PROPOSED = '## Metrics\n\nRevenue is in USD.\n\nARR excludes trials.\n';

const db = vi.hoisted(() => ({
  proposals: [] as OrgConfigProposalRow[],
  audits: [] as { orgId: string; actorEmail: string; action: string; target: string; metadata: Record<string, unknown> }[],
}));

vi.mock('@/lib/org-config/proposals-store', () => {
  const find = (org: string, id: string) => db.proposals.find((p) => p.orgId === org && p.id === id) ?? null;
  const mark = (org: string, id: string, status: OrgConfigProposalRow['status'], decidedBy: string) => {
    const p = find(org, id);
    if (!p || p.status !== 'pending') return false;
    Object.assign(p, { status, decidedBy, decidedAt: new Date('2026-11-13T00:00:00Z') });
    return true;
  };
  const item = (p: OrgConfigProposalRow) => {
    const { proposedContent: _content, orgId: _org, createdByUserId: _user, ...rest } = p;
    return { ...rest, createdByEmail: 'admin@example.com' };
  };
  return {
    getProposal: vi.fn(async (org: string, id: string) => (find(org, id) ? { ...find(org, id)! } : null)),
    getProposalListItem: vi.fn(async (org: string, id: string) => (find(org, id) ? item(find(org, id)!) : null)),
    listPendingProposals: vi.fn(async (org: string) => db.proposals.filter((p) => p.orgId === org && p.status === 'pending').map(item)),
    markProposalDecided: vi.fn(async (_tx: unknown, org: string, id: string, status: OrgConfigProposalRow['status'], decidedBy: string) => mark(org, id, status, decidedBy)),
    decideProposal: vi.fn(async (org: string, id: string, status: OrgConfigProposalRow['status'], audit: { actorEmail: string; action: string; target: string; metadata: Record<string, unknown> }) => {
      if (!mark(org, id, status, audit.actorEmail)) return false;
      db.audits.push({ orgId: org, ...audit });
      return true;
    }),
  };
});

const { GET: LIST } = await import('./route');
const { GET: DETAIL } = await import('./[id]/route');
const { POST: ACCEPT } = await import('./[id]/accept/route');
const { POST: REJECT } = await import('./[id]/reject/route');
const { auth } = await import('@/auth');
const store = await import('@/lib/org-config/store');

const ID = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG_ID = '22222222-2222-4222-8222-222222222222';

let versions: OrgConfigVersionRow[];

function version(overrides: Partial<OrgConfigVersionRow> = {}): OrgConfigVersionRow {
  return {
    id: `id-${overrides.version ?? 3}`,
    version: 3,
    orgYaml: ORG_YAML,
    semanticYaml: SEMANTIC_YAML,
    knowledgeMd: KNOWLEDGE,
    evalsYaml: '',
    orgId: SINGLE_ORG_ID,
    schemaVersion: ORG_CONFIG_SCHEMA_VERSION,
    createdAt: new Date('2026-11-01T00:00:00Z'),
    createdBy: 'admin@example.com',
    note: null,
    ...overrides,
  };
}

function proposal(overrides: Partial<OrgConfigProposalRow> = {}): OrgConfigProposalRow {
  return {
    id: ID,
    orgId: SINGLE_ORG_ID,
    file: 'knowledge.md',
    baseVersion: 3,
    proposedContent: PROPOSED,
    summary: 'Define ARR',
    rationale: 'User said ARR excludes trials',
    createdByUserId: 'u-admin',
    sessionId: 's-1',
    messageId: 'm-1',
    status: 'pending',
    decidedBy: null,
    decidedAt: null,
    createdAt: new Date('2026-11-12T00:00:00Z'),
    ...overrides,
  };
}

const latestOf = (org: string) => versions.filter((v) => v.orgId === org).at(-1) ?? null;

function signIn(email: string | null) {
  vi.mocked(auth as unknown as () => Promise<unknown>).mockResolvedValue(email ? { user: { email }, authSessionId: 'sid-1' } : null);
}

const params = (id: string) => ({ params: Promise.resolve({ id }) });
const post = (body?: unknown) => new Request('http://localhost/x', { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body) });
const accept = (id = ID, body?: unknown) => ACCEPT(post(body), params(id));
const reject = (id = ID, body?: unknown) => REJECT(post(body), params(id));

beforeEach(() => {
  orgId = SINGLE_ORG_ID;
  versions = [version()];
  db.proposals = [proposal()];
  db.audits = [];
  signIn('admin@example.com');
  vi.mocked(store.getLatestOrgConfigVersion).mockReset().mockImplementation(async (org = SINGLE_ORG_ID) => latestOf(org));
  vi.mocked(store.getOrgConfigVersion).mockReset().mockImplementation(async (org, v) => versions.find((x) => x.orgId === org && x.version === v) ?? null);
  vi.mocked(store.saveOrgConfigIfLatest).mockReset().mockImplementation(async (org, input, expected) => {
    if (latestOf(org)?.version !== expected) return null;
    const next = Math.max(...versions.map((v) => v.version)) + 1;
    const saved = version({ ...input, orgId: org, version: next, createdBy: input.actor, note: input.note ?? null });
    // One transaction: the version, its audit row, then the proposal's update; a throw keeps none.
    const before = { proposals: structuredClone(db.proposals), audits: [...db.audits] };
    db.audits.push({ orgId: org, actorEmail: input.actor, action: input.audit!.action, target: input.audit!.target ?? '', metadata: { ...input.audit!.metadata, version: next } });
    try {
      await input.inTransaction?.({} as never, next);
    } catch (err) {
      db.proposals = before.proposals;
      db.audits = before.audits;
      throw err;
    }
    versions.push(saved);
    return { id: saved.id, version: next, createdAt: saved.createdAt, createdBy: saved.createdBy, note: saved.note };
  });
});

describe('admin only', () => {
  it('returns 401 signed out and 403 for non-admins on every route, deciding nothing', async () => {
    for (const [email, status] of [[null, 401], ['user@example.com', 403]] as const) {
      signIn(email);
      expect((await LIST()).status).toBe(status);
      expect((await DETAIL(new Request('http://localhost/x'), params(ID))).status).toBe(status);
      expect((await accept()).status).toBe(status);
      expect((await reject()).status).toBe(status);
    }
    expect(db.proposals[0].status).toBe('pending');
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });
});

describe('GET /api/admin/org-config/proposals', () => {
  it('lists the org\'s pending proposals only', async () => {
    db.proposals.push(proposal({ id: 'decided', status: 'rejected' }), proposal({ id: 'theirs', orgId: OTHER_ORG_ID }));
    const res = await LIST();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.pending).toBe(1);
    expect(body.proposals).toEqual([expect.objectContaining({ id: ID, file: 'knowledge.md', summary: 'Define ARR', createdByEmail: 'admin@example.com', sessionId: 's-1', messageId: 'm-1' })]);
    expect(body.proposals[0]).not.toHaveProperty('proposedContent');
  });
});

describe('GET /api/admin/org-config/proposals/[id]', () => {
  it('returns the proposal with the file at its base version and now', async () => {
    versions.push(version({ version: 5, knowledgeMd: 'Theirs.\n' }));
    const body = await (await DETAIL(new Request('http://localhost/x'), params(ID))).json();
    expect(body).toMatchObject({ proposal: { id: ID, proposedContent: PROPOSED, baseVersion: 3 }, base: KNOWLEDGE, latest: { version: 5, content: 'Theirs.\n' } });
  });

  it('404s for another org\'s proposal and a malformed id', async () => {
    db.proposals = [proposal({ orgId: OTHER_ORG_ID })];
    expect((await DETAIL(new Request('http://localhost/x'), params(ID))).status).toBe(404);
    expect((await DETAIL(new Request('http://localhost/x'), params('not-a-uuid'))).status).toBe(404);
  });
});

describe('POST /api/admin/org-config/proposals/[id]/accept', () => {
  it('saves the proposed file as the next version through save-file, marks it accepted, audits it in the save', async () => {
    const res = await accept();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'accepted', version: 4, rebasedFrom: null });
    expect(versions.at(-1)).toMatchObject({ version: 4, knowledgeMd: PROPOSED, orgYaml: ORG_YAML, semanticYaml: SEMANTIC_YAML, createdBy: 'admin@example.com', note: 'Accepted the agent\'s proposal: Define ARR' });
    expect(vi.mocked(store.saveOrgConfigIfLatest).mock.calls[0][2]).toBe(3);
    expect(db.proposals[0]).toMatchObject({ status: 'accepted', decidedBy: 'admin@example.com' });
    expect(db.audits).toEqual([
      {
        orgId: SINGLE_ORG_ID,
        actorEmail: 'admin@example.com',
        action: 'org_config.proposal_accept',
        target: 'knowledge.md',
        metadata: expect.objectContaining({ proposalId: ID, baseVersion: 3, expectedVersion: 3, rebasedFrom: null, version: 4 }),
      },
    ]);
  });

  it('auto-rebases when only another file changed since the base', async () => {
    versions.push(version({ version: 5, semanticYaml: 'cubes:\n  - name: CUBE_Z\n' }));
    const res = await accept();
    expect(await res.json()).toEqual({ status: 'accepted', version: 6, rebasedFrom: 3 });
    expect(versions.at(-1)).toMatchObject({ knowledgeMd: PROPOSED, semanticYaml: 'cubes:\n  - name: CUBE_Z\n' });
  });

  it('is a 409 conflict, saving nothing, when the file itself changed since the base; accepting over the reviewed version then saves', async () => {
    versions.push(version({ version: 5, knowledgeMd: 'Theirs.\n', createdBy: 'other@example.com' }));
    const res = await accept();
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ reason: 'conflict', version: 5, createdBy: 'other@example.com', theirs: 'Theirs.\n', base: KNOWLEDGE });
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
    expect(versions.map((v) => v.version)).toEqual([3, 5]);
    expect(db.proposals[0].status).toBe('pending');
    expect(db.audits).toEqual([]);

    const over = await accept(ID, { expectedVersion: 5 });
    expect(await over.json()).toMatchObject({ status: 'accepted', version: 6 });
    expect(versions.at(-1)).toMatchObject({ knowledgeMd: PROPOSED });
  });

  it('marks it superseded, saving nothing, when the latest version already reads as proposed', async () => {
    versions = [version({ knowledgeMd: PROPOSED })];
    const res = await accept();
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ reason: 'already-applied', version: 3 });
    expect(db.proposals[0].status).toBe('superseded');
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
    // Its own action: not a reject, which is an admin's decision against it.
    expect(db.audits).toEqual([
      { orgId: SINGLE_ORG_ID, actorEmail: 'admin@example.com', action: 'org_config.proposal_supersede', target: 'knowledge.md', metadata: { proposalId: ID, reason: 'already-applied', version: 3 } },
    ]);
  });

  it('accepts once: a second accept is a 409 and saves nothing more', async () => {
    expect((await accept()).status).toBe(200);
    signIn('other-admin@example.com');
    const again = await accept();
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ reason: 'not-pending', status: 'accepted' });
    expect(versions.map((v) => v.version)).toEqual([3, 4]);
  });

  it('rolls the save back when a reject lands between its checks and its transaction', async () => {
    vi.mocked(store.getLatestOrgConfigVersion).mockImplementationOnce(async () => {
      db.proposals[0].status = 'rejected';
      return latestOf(SINGLE_ORG_ID);
    });
    const res = await accept();
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ reason: 'not-pending', status: 'rejected' });
    expect(versions.map((v) => v.version)).toEqual([3]);
    expect(db.audits).toEqual([]);
  });

  it('says a racing accept of the same proposal decided it, not that the file conflicts', async () => {
    // Another admin's accept saved version 4 and marked it, after this one read it as pending.
    vi.mocked(store.getLatestOrgConfigVersion).mockImplementationOnce(async () => {
      versions.push(version({ version: 4, knowledgeMd: PROPOSED }));
      db.proposals[0].status = 'accepted';
      return latestOf(SINGLE_ORG_ID);
    });
    const res = await accept();
    expect(await res.json()).toMatchObject({ reason: 'not-pending', status: 'accepted' });
  });

  it('404s for another org\'s proposal, saving nothing', async () => {
    db.proposals = [proposal({ orgId: OTHER_ORG_ID })];
    expect((await accept()).status).toBe(404);
    orgId = OTHER_ORG_ID;
    db.proposals = [proposal()];
    expect((await accept()).status).toBe(404);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it('returns 400 when the proposal no longer validates against the latest other files', async () => {
    db.proposals = [proposal({ file: 'semantic.yaml', proposedContent: 'cubes:\n  - name: CUBE_X\n    bogus: 1\n' })];
    const res = await accept();
    expect(res.status).toBe(400);
    expect((await res.json()).issues).toEqual([expect.objectContaining({ file: 'semantic.yaml', path: 'cubes[0].bogus' })]);
    expect(db.proposals[0].status).toBe('pending');
  });

  it('400s a malformed body', async () => {
    expect((await accept(ID, { expectedVersion: 0 })).status).toBe(400);
    expect((await accept(ID, { content: 'mine' })).status).toBe(400);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });
});

describe('POST /api/admin/org-config/proposals/[id]/reject', () => {
  it('rejects with a note in the audit row, saving no config', async () => {
    const res = await reject(ID, { note: '  Not org-wide  ' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'rejected' });
    expect(db.proposals[0]).toMatchObject({ status: 'rejected', decidedBy: 'admin@example.com' });
    expect(db.audits).toEqual([
      { orgId: SINGLE_ORG_ID, actorEmail: 'admin@example.com', action: 'org_config.proposal_reject', target: 'knowledge.md', metadata: { proposalId: ID, superseded: false, note: 'Not org-wide' } },
    ]);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it('marks it superseded', async () => {
    expect(await (await reject(ID, { superseded: true })).json()).toEqual({ status: 'superseded' });
    expect(db.proposals[0].status).toBe('superseded');
  });

  it('decides once: reject after accept, and accept after reject, are 409s', async () => {
    await accept();
    expect(await (await reject()).json()).toMatchObject({ reason: 'not-pending', status: 'accepted' });
    db.proposals = [proposal({ id: ID })];
    await reject();
    const late = await accept();
    expect(late.status).toBe(409);
    expect(await late.json()).toMatchObject({ reason: 'not-pending', status: 'rejected' });
  });

  it('404s for another org\'s proposal', async () => {
    db.proposals = [proposal({ orgId: OTHER_ORG_ID })];
    expect((await reject()).status).toBe(404);
    expect(db.proposals[0].status).toBe('pending');
  });
});
