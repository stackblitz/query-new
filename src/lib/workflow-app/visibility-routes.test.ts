import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { parseOrgConfigFiles } from '@/lib/org-config/loader';

/**
 * Workflow visibility through the routes, with the real getWorkflowRole: who
 * may open an app (every read path), what Explore lists, what a new app gets,
 * and that only the owner changes it. The DB is mocked as a chain whose every
 * select resolves to the next queued row set; where() arguments and writes
 * are recorded. The role matrix itself is in visibility.test.ts.
 */

const selectResults: unknown[][] = [];
const wheres: unknown[] = [];
const writes: { op: 'update' | 'insert' | 'delete'; table: unknown; values?: unknown }[] = [];
let currentUser = { id: 'owner', email: 'owner@example.com' };

function chain(result: () => unknown, record?: (values: unknown) => void): unknown {
  const proxy: unknown = new Proxy(() => {}, {
    get(_t, prop) {
      if (prop === 'then') {
        return (resolve: (v: unknown) => void, reject: (e: unknown) => void) => {
          try {
            resolve(result());
          } catch (e) {
            reject(e);
          }
        };
      }
      return (...args: unknown[]) => {
        if (prop === 'set' || prop === 'values') record?.(args[0]);
        if (prop === 'where') wheres.push(args[0]);
        return proxy;
      };
    },
  });
  return proxy;
}

const mockDb = {
  select: () => chain(() => selectResults.shift() ?? []),
  update: (table: unknown) => {
    const w: (typeof writes)[number] = { op: 'update', table };
    writes.push(w);
    return chain(() => [{}], (values) => (w.values = values));
  },
  insert: (table: unknown) => {
    const w: (typeof writes)[number] = { op: 'insert', table };
    writes.push(w);
    return chain(() => [{ id: 'w-new' }], (values) => (w.values = values));
  },
  delete: (table: unknown) => {
    writes.push({ op: 'delete', table });
    return chain(() => []);
  },
};

vi.mock('@/lib/db', () => ({ db: mockDb }));
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: vi.fn(async () => currentUser) }));
vi.mock('@/lib/auth/config', () => ({ getAllowedEmailDomains: async () => ['example.com'] }));
const getOrgSection = vi.fn();
vi.mock('@/lib/org-config/current', () => ({ getOrgSection }));
const resolveWarehouse = vi.fn(async () => null);
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', () => ({ resolveWarehouse }));
// Who an invite reaches is tested in members/route.test.ts; here only who may send one.
vi.mock('@/lib/orgs/invitee', () => ({
  resolveInvitee: async () => ({ id: 'invitee' }),
  withLiveInvitee: async (_id: string, grant: (tx: unknown) => Promise<unknown>) => grant(mockDb),
}));

const { workflows, workflowBookmarks, workflowMembers, auditEvents, SINGLE_ORG_ID } = await import('@/lib/db/schema');
const listRoute = await import('@/app/api/workflows/route');
const workflowRoute = await import('@/app/api/workflows/[id]/route');
const appRoute = await import('@/app/api/workflows/[id]/app/route');
const appQueryRoute = await import('@/app/api/workflows/[id]/app/query/route');
const thumbnailRoute = await import('@/app/api/workflows/[id]/thumbnail/route');
const sessionsRoute = await import('@/app/api/workflows/[id]/sessions/route');
const bookmarkRoute = await import('@/app/api/workflows/[id]/bookmark/route');
const membersRoute = await import('@/app/api/workflows/[id]/members/route');
const memberRoute = await import('@/app/api/workflows/[id]/members/[userId]/route');
const { executeCreateWorkflow, executeUpdateWorkflow } = await import('@/lib/agent/tools/workflow-builder');

const OWNER = { id: 'owner', email: 'owner@example.com' };
const EDITOR = { id: 'editor', email: 'editor@example.com' };
const OTHER = { id: 'other', email: 'other@example.com' };

const packOrg = parseOrgConfigFiles({
  orgYaml: readFileSync(fileURLToPath(new URL('../org-config/__fixtures__/packs/example/org.yaml', import.meta.url)), 'utf8'),
}).org.org;

/** getWorkflowRole's row: the app's visibility, the caller's membership, the caller's email. */
const roleRow = (visibility: string, role: string | null = null, email = currentUser.email) => [
  { id: 'w1', visibility, role, email },
];

function req(url: string, method = 'GET', body?: unknown) {
  return new NextRequest(`http://localhost${url}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
const params = { params: Promise.resolve({ id: 'w1' }) };

const render = (where: unknown) => new PgDialect().sqlToQuery(where as SQL);

beforeEach(() => {
  selectResults.length = 0;
  wheres.length = 0;
  writes.length = 0;
  currentUser = OWNER;
  getOrgSection.mockReset();
  resolveWarehouse.mockClear();
});

describe('every workflow read path refuses a private app to a non-member', () => {
  it('GET /api/workflows/[id]', async () => {
    currentUser = OTHER;
    selectResults.push([{ id: 'w1' }], roleRow('private'));
    expect((await workflowRoute.GET(req('/api/workflows/w1'), params)).status).toBe(403);
  });

  it('GET /api/workflows/[id]/app', async () => {
    currentUser = OTHER;
    selectResults.push(roleRow('private'));
    expect((await appRoute.GET(req('/api/workflows/w1/app'), params)).status).toBe(404);
  });

  it('POST /api/workflows/[id]/app/query, before any warehouse work', async () => {
    currentUser = OTHER;
    selectResults.push(roleRow('private'));
    const res = await appQueryRoute.POST(req('/api/workflows/w1/app/query', 'POST', { name: 'q' }), params);
    expect(res.status).toBe(404);
    expect(selectResults).toEqual([]);
    expect(resolveWarehouse).not.toHaveBeenCalled();
  });

  it('GET /api/workflows/[id]/thumbnail', async () => {
    currentUser = OTHER;
    selectResults.push(roleRow('private'));
    expect((await thumbnailRoute.GET(req('/api/workflows/w1/thumbnail'), params)).status).toBe(404);
  });

  it('GET and POST /api/workflows/[id]/sessions', async () => {
    currentUser = OTHER;
    selectResults.push([{ id: 'w1' }], roleRow('private'));
    expect((await sessionsRoute.GET(req('/api/workflows/w1/sessions'), params)).status).toBe(403);
    selectResults.push([{ name: 'App' }], roleRow('private'));
    expect((await sessionsRoute.POST(req('/api/workflows/w1/sessions', 'POST'), params)).status).toBe(403);
    expect(writes).toEqual([]);
  });
});

describe('link and org apps open for anyone signed in from the org', () => {
  it.each(['link', 'org'])('%s: GET /api/workflows/[id] as a viewer', async (visibility) => {
    currentUser = OTHER;
    selectResults.push([{ id: 'w1', visibility, appFiles: {} }], roleRow(visibility), []);
    const res = await workflowRoute.GET(req('/api/workflows/w1'), params);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.workflow).toMatchObject({ role: 'viewer', visibility });
    expect(body.workflow).not.toHaveProperty('is_public');
  });

  it.each(['link', 'org'])('%s: the app query route gets past the access check', async (visibility) => {
    currentUser = OTHER;
    selectResults.push(roleRow(visibility), [{ appQueries: { q: { sql: 'SELECT 1' } } }]);
    const res = await appQueryRoute.POST(req('/api/workflows/w1/app/query', 'POST', { name: 'q' }), params);
    // No connection in the test: reaching it means access was granted.
    expect(res.status).toBe(503);
    expect(resolveWarehouse).toHaveBeenCalled();
  });

  it('but not for someone outside the org domains', async () => {
    currentUser = { id: 'x', email: 'x@elsewhere.com' };
    selectResults.push(roleRow('org'));
    expect((await appRoute.GET(req('/api/workflows/w1/app'), params)).status).toBe(404);
  });

  it('a private app still opens for its owner and editors', async () => {
    selectResults.push(roleRow('private', 'owner'), [{ appFiles: {}, appQueries: {}, updatedAt: null }]);
    expect((await appRoute.GET(req('/api/workflows/w1/app'), params)).status).toBe(200);
    currentUser = EDITOR;
    selectResults.push(roleRow('private', 'editor'), [{ appFiles: {}, appQueries: {}, updatedAt: null }]);
    const res = await appRoute.GET(req('/api/workflows/w1/app'), params);
    expect(res.status).toBe(200);
    expect((await res.json()).canEdit).toBe(true);
  });
});

describe('GET /api/workflows (Explore)', () => {
  it("lists only other people's 'org' apps", async () => {
    currentUser = OTHER;
    selectResults.push([], [], [{ id: 'w1', userId: 'owner', visibility: 'org', updatedAt: null, createdAt: null }], []);
    const res = await listRoute.GET();
    expect(res.status).toBe(200);
    expect((await res.json()).public).toEqual([expect.objectContaining({ id: 'w1', visibility: 'org', role: 'viewer' })]);
    // own, shared, then Explore
    const explore = render(wheres[2]);
    expect(explore.sql).toContain('"workflows"."visibility" = $1');
    expect(explore.params[0]).toBe('org');
    expect(explore.sql).toContain('"workflows"."org_id" = $2');
    expect(explore.params[1]).toBe(SINGLE_ORG_ID);
    expect(explore.sql).not.toContain('is_public');
  });
});

describe('bookmarks', () => {
  it.each(['link', 'org'])('%s: a viewer bookmarks an app they can open', async (visibility) => {
    currentUser = OTHER;
    selectResults.push(roleRow(visibility));
    const res = await bookmarkRoute.POST(req('/api/workflows/w1/bookmark', 'POST'), params);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ bookmarked: true });
    expect(writes).toEqual([{ op: 'insert', table: workflowBookmarks, values: { userId: 'other', workflowId: 'w1' } }]);
  });

  it('refuses a private app to a non-member, or anyone outside the org domains, writing nothing', async () => {
    currentUser = OTHER;
    selectResults.push(roleRow('private'));
    expect((await bookmarkRoute.POST(req('/api/workflows/w1/bookmark', 'POST'), params)).status).toBe(404);
    currentUser = { id: 'x', email: 'x@elsewhere.com' };
    selectResults.push(roleRow('org'));
    expect((await bookmarkRoute.POST(req('/api/workflows/w1/bookmark', 'POST'), params)).status).toBe(404);
    expect(writes).toEqual([]);
  });

  it('DELETE removes only the caller’s own row', async () => {
    currentUser = OTHER;
    const res = await bookmarkRoute.DELETE(req('/api/workflows/w1/bookmark', 'DELETE'), params);
    expect(await res.json()).toEqual({ bookmarked: false });
    expect(writes).toEqual([{ op: 'delete', table: workflowBookmarks }]);
    const where = render(wheres[0]);
    expect(where.sql).toMatch(/"workflow_bookmarks"."user_id" = \$1 and "app"."workflow_bookmarks"."workflow_id" = \$2/);
    expect(where.params).toEqual(['other', 'w1']);
  });

  it('GET /api/workflows lists the bookmarks the caller can still open, others’ only, and marks them', async () => {
    currentUser = OTHER;
    const row = (id: string, visibility: string) => ({ id, userId: 'owner', visibility, updatedAt: null, createdAt: null });
    selectResults.push(
      [], // own
      [], // shared
      [row('w1', 'org')], // Explore
      [
        { workflow: row('w1', 'org'), memberRole: null },
        // Made private since: kept, not listed.
        { workflow: row('w2', 'private'), memberRole: null },
        { workflow: row('w3', 'link'), memberRole: null },
        // Private, but they were invited to edit it.
        { workflow: row('w4', 'private'), memberRole: 'editor' },
      ],
      [{ id: 'owner', email: 'owner@example.com' }],
    );
    const body = await (await listRoute.GET()).json();
    expect(body.bookmarked.map((w: { id: string; role: string }) => [w.id, w.role])).toEqual([['w1', 'viewer'], ['w3', 'viewer'], ['w4', 'editor']]);
    expect(body.bookmarked[0]).toMatchObject({ is_bookmarked: true, author_email: 'owner@example.com' });
    expect(body.public[0]).toMatchObject({ id: 'w1', is_bookmarked: true });
    const bookmarks = render(wheres[3]);
    expect(bookmarks.sql).toContain('"workflow_bookmarks"."user_id" = $1');
    expect(bookmarks.sql).toContain('"workflows"."org_id" = $2');
    expect(bookmarks.sql).toContain('"workflows"."user_id" != $3');
    expect(bookmarks.params).toEqual(['other', SINGLE_ORG_ID, 'other']);
  });

  it('GET /api/workflows/[id] says whether the caller bookmarked it', async () => {
    currentUser = OTHER;
    selectResults.push([{ id: 'w1', visibility: 'org', appFiles: {} }], roleRow('org'), [], [{ workflowId: 'w1' }]);
    expect((await (await workflowRoute.GET(req('/api/workflows/w1'), params)).json()).workflow.is_bookmarked).toBe(true);
    selectResults.push([{ id: 'w1', visibility: 'org', appFiles: {} }], roleRow('org'), [], []);
    expect((await (await workflowRoute.GET(req('/api/workflows/w1'), params)).json()).workflow.is_bookmarked).toBe(false);
  });
});

describe('POST /api/workflows', () => {
  const body = { name: 'A', system_prompt: 'p', allowed_tools: [] };
  const inserted = () => writes.find((w) => w.table === workflows)?.values as { visibility?: string; isPublic?: boolean };

  it("creates a private app while no org config is saved", async () => {
    getOrgSection.mockResolvedValue(undefined);
    expect((await listRoute.POST(req('/api/workflows', 'POST', body))).status).toBe(201);
    expect(inserted().visibility).toBe('private');
    expect(inserted()).not.toHaveProperty('isPublic');
  });

  it("creates a 'link' app under a pack that sets it (Example Co)", async () => {
    getOrgSection.mockResolvedValue(packOrg);
    await listRoute.POST(req('/api/workflows', 'POST', body));
    expect(inserted().visibility).toBe('link');
  });

  it('takes an explicit visibility', async () => {
    getOrgSection.mockResolvedValue(undefined);
    await listRoute.POST(req('/api/workflows', 'POST', { ...body, visibility: 'org' }));
    expect(inserted().visibility).toBe('org');
  });

  it('rejects an invalid visibility without writing', async () => {
    const res = await listRoute.POST(req('/api/workflows', 'POST', { ...body, visibility: 'public' }));
    expect(res.status).toBe(400);
    expect(writes).toEqual([]);
  });
});

describe('PATCH /api/workflows/[id] visibility', () => {
  const update = () => writes.find((w) => w.op === 'update' && w.table === workflows)?.values as Record<string, unknown>;

  it.each(['private', 'link', 'org'])('the owner sets %s', async (visibility) => {
    selectResults.push([{ id: 'w1' }], roleRow('link', 'owner'));
    const res = await workflowRoute.PATCH(req('/api/workflows/w1', 'PATCH', { visibility }), params);
    expect(res.status).toBe(200);
    expect(update().visibility).toBe(visibility);
  });

  it('refuses an editor, writing nothing', async () => {
    currentUser = EDITOR;
    selectResults.push([{ id: 'w1' }], roleRow('private', 'editor'));
    const res = await workflowRoute.PATCH(req('/api/workflows/w1', 'PATCH', { name: 'B', visibility: 'org' }), params);
    expect(res.status).toBe(403);
    expect(writes).toEqual([]);
  });

  it('refuses a viewer', async () => {
    currentUser = OTHER;
    selectResults.push([{ id: 'w1' }], roleRow('org'));
    expect((await workflowRoute.PATCH(req('/api/workflows/w1', 'PATCH', { visibility: 'private' }), params)).status).toBe(403);
    expect(writes).toEqual([]);
  });

  it('rejects an invalid value', async () => {
    selectResults.push([{ id: 'w1' }], roleRow('link', 'owner'));
    expect((await workflowRoute.PATCH(req('/api/workflows/w1', 'PATCH', { visibility: 'everyone' }), params)).status).toBe(400);
    expect(writes).toEqual([]);
  });

  // Opening the app while acting as someone would outlive the impersonation.
  it.each(['link', 'org'])('refuses the owner %s while acting as another user, writing nothing', async (visibility) => {
    const actingOwner = { ...OWNER, isImpersonating: true };
    currentUser = actingOwner;
    selectResults.push([{ id: 'w1' }], roleRow('private', 'owner'));
    const res = await workflowRoute.PATCH(req('/api/workflows/w1', 'PATCH', { visibility }), params);
    expect([res.status, await res.json()]).toEqual([403, { error: 'Apps cannot be shared while acting as another user' }]);
    expect(writes).toEqual([]);
  });

  it('still lets an acting-as owner make it private', async () => {
    const actingOwner = { ...OWNER, isImpersonating: true };
    currentUser = actingOwner;
    selectResults.push([{ id: 'w1' }], roleRow('org', 'owner'));
    expect((await workflowRoute.PATCH(req('/api/workflows/w1', 'PATCH', { visibility: 'private' }), params)).status).toBe(200);
    expect(update().visibility).toBe('private');
  });

  it('no longer takes is_public', async () => {
    selectResults.push([{ id: 'w1' }], roleRow('link', 'editor'));
    await workflowRoute.PATCH(req('/api/workflows/w1', 'PATCH', { is_public: true }), params);
    expect(update()).not.toHaveProperty('isPublic');
    expect(update()).not.toHaveProperty('visibility');
  });
});

// The same rule as PATCH (getWorkflowRole), not membership alone; owner-only stays owner-only.
describe('DELETE and the member routes refuse exactly what PATCH refuses', () => {
  const OUTSIDER = { id: 'x', email: 'x@elsewhere.com' };
  const ownerOnly = [
    {
      route: 'DELETE /api/workflows/[id]',
      call: () => workflowRoute.DELETE(req('/api/workflows/w1', 'DELETE'), params),
      ok: 200,
      write: ['delete', workflows],
    },
    {
      route: 'POST /api/workflows/[id]/members',
      call: () => membersRoute.POST(req('/api/workflows/w1/members', 'POST', { email: 'new@example.com' }), params),
      ok: 201,
      write: ['insert', workflowMembers],
    },
    {
      route: 'DELETE /api/workflows/[id]/members/[userId]',
      call: () => memberRoute.DELETE(req('/api/workflows/w1/members/editor', 'DELETE'), { params: Promise.resolve({ id: 'w1', userId: 'editor' }) }),
      ok: 200,
      write: ['delete', workflowMembers],
    },
  ] as const;

  it.each(ownerOnly)("$route: an owner whose email domain the org doesn't allow, writing nothing", async ({ call }) => {
    currentUser = OUTSIDER;
    selectResults.push([{ id: 'w1' }], roleRow('org', 'owner'));
    expect((await workflowRoute.PATCH(req('/api/workflows/w1', 'PATCH', { system_prompt: 'new' }), params)).status).toBe(403);
    selectResults.push(roleRow('org', 'owner'));
    expect((await call()).status).toBe(403);
    expect(writes).toEqual([]);
  });

  it.each(ownerOnly)('$route: an editor PATCH lets in, a viewer, or a workflow in another org', async ({ call }) => {
    currentUser = EDITOR;
    selectResults.push(roleRow('private', 'editor'));
    expect((await call()).status).toBe(403);
    currentUser = OTHER;
    selectResults.push(roleRow('org'));
    expect((await call()).status).toBe(403);
    // Another org's workflow: the role lookup is scoped to the caller's org, so it finds no row.
    currentUser = OWNER;
    wheres.length = 0;
    selectResults.push([]);
    expect((await call()).status).toBe(403);
    const lookup = render(wheres[0]);
    expect(lookup.sql).toContain('"workflows"."org_id" = $2');
    expect(lookup.params).toEqual(['w1', SINGLE_ORG_ID]);
    expect(writes).toEqual([]);
  });

  it.each(ownerOnly)('$route: the owner in the org, as before', async ({ call, ok, write }) => {
    selectResults.push(roleRow('private', 'owner'));
    expect((await call()).status).toBe(ok);
    expect(writes.map((w) => [w.op, w.table])).toContainEqual(write);
  });
});

describe('workflow-builder agent tools', () => {
  it('create_workflow uses the org default, and is_public true lists it', async () => {
    getOrgSection.mockResolvedValue(undefined);
    await executeCreateWorkflow('owner', SINGLE_ORG_ID, { name: 'A', system_prompt: 'p', allowed_tools: [] });
    expect((writes[0].values as { visibility: string }).visibility).toBe('private');
    expect(writes[1]).toMatchObject({ table: workflowMembers, values: { role: 'owner' } });
    writes.length = 0;
    await executeCreateWorkflow('owner', SINGLE_ORG_ID, { name: 'A', system_prompt: 'p', allowed_tools: [], is_public: true });
    expect((writes[0].values as { visibility: string }).visibility).toBe('org');
  });

  it('create_workflow audits a workflow shared from the start, as POST /api/workflows does', async () => {
    getOrgSection.mockResolvedValue(undefined);
    selectResults.push([{ id: 'owner', email: 'owner@example.com' }]);
    await executeCreateWorkflow('owner', SINGLE_ORG_ID, { name: 'A', system_prompt: 'p', allowed_tools: [], is_public: true });
    expect(writes.find((w) => w.table === auditEvents)?.values).toEqual([
      expect.objectContaining({
        orgId: SINGLE_ORG_ID,
        actorEmail: 'owner@example.com',
        action: 'workflow.visibility_change',
        target: 'w-new',
        metadata: { from: null, to: 'org', via: 'agent' },
      }),
    ]);
    writes.length = 0;
    await executeCreateWorkflow('owner', SINGLE_ORG_ID, { name: 'B', system_prompt: 'p', allowed_tools: [] });
    expect(writes.some((w) => w.table === auditEvents)).toBe(false);
  });

  // As recordUserAuditEvent records an impersonating admin's web request.
  it('create_workflow in a run an admin started while impersonating names the admin, acting as the owner', async () => {
    getOrgSection.mockResolvedValue(undefined);
    selectResults.push([{ id: 'owner', email: 'owner@example.com' }, { id: 'admin', email: 'admin@example.com' }]);
    await executeCreateWorkflow('owner', SINGLE_ORG_ID, { name: 'A', system_prompt: 'p', allowed_tools: [], is_public: true }, 'admin');
    expect(writes.find((w) => w.table === auditEvents)?.values).toEqual([
      expect.objectContaining({
        actorEmail: 'admin@example.com',
        action: 'workflow.visibility_change',
        target: 'w-new',
        metadata: { from: null, to: 'org', via: 'agent', actingAs: 'owner@example.com' },
      }),
    ]);
  });

  // The same rule as PATCH /api/workflows/[id] (getWorkflowRole), not membership alone.
  describe('update_workflow refuses exactly what PATCH refuses', () => {
    const OUTSIDER = { id: 'x', email: 'x@elsewhere.com' };

    it.each(['owner', 'editor'])("an %s whose email domain the org doesn't allow, writing nothing", async (memberRole) => {
      currentUser = OUTSIDER;
      selectResults.push([{ id: 'w1' }], roleRow('org', memberRole));
      expect((await workflowRoute.PATCH(req('/api/workflows/w1', 'PATCH', { system_prompt: 'new' }), params)).status).toBe(403);
      selectResults.push(roleRow('org', memberRole));
      await expect(executeUpdateWorkflow(OUTSIDER.id, SINGLE_ORG_ID, { workflow_id: 'w1', system_prompt: 'new' })).rejects.toThrow(
        'Not authorized to edit this workflow',
      );
      expect(writes).toEqual([]);
    });

    it('a viewer, or a workflow in another org', async () => {
      currentUser = OTHER;
      selectResults.push([{ id: 'w1' }], roleRow('org'));
      expect((await workflowRoute.PATCH(req('/api/workflows/w1', 'PATCH', { system_prompt: 'new' }), params)).status).toBe(403);
      selectResults.push(roleRow('org'));
      await expect(executeUpdateWorkflow(OTHER.id, SINGLE_ORG_ID, { workflow_id: 'w1', system_prompt: 'new' })).rejects.toThrow(/Not authorized/);
      // Another org's workflow: the role lookup is scoped to the caller's org, so it finds no row.
      wheres.length = 0;
      selectResults.push([]);
      await expect(executeUpdateWorkflow(OTHER.id, SINGLE_ORG_ID, { workflow_id: 'w1', system_prompt: 'new' })).rejects.toThrow(/Not authorized/);
      const lookup = render(wheres[0]);
      expect(lookup.sql).toContain('"workflows"."org_id" = $2');
      expect(lookup.params).toEqual(['w1', SINGLE_ORG_ID]);
      expect(writes).toEqual([]);
    });

    it('an editor in the org edits through both', async () => {
      currentUser = EDITOR;
      selectResults.push([{ id: 'w1' }], roleRow('private', 'editor'));
      expect((await workflowRoute.PATCH(req('/api/workflows/w1', 'PATCH', { system_prompt: 'new' }), params)).status).toBe(200);
      selectResults.push(roleRow('private', 'editor'));
      await executeUpdateWorkflow(EDITOR.id, SINGLE_ORG_ID, { workflow_id: 'w1', system_prompt: 'newer' });
      expect(writes.map((w) => [w.table, (w.values as { systemPrompt: string }).systemPrompt])).toEqual([
        [workflows, 'new'],
        [workflows, 'newer'],
      ]);
    });
  });

  it('update_workflow audits an owner changing who can open it', async () => {
    selectResults.push(roleRow('private', 'owner'), [{ visibility: 'private' }], [{ id: 'owner', email: 'owner@example.com' }]);
    await executeUpdateWorkflow('owner', SINGLE_ORG_ID, { workflow_id: 'w1', is_public: true });
    expect(writes.find((w) => w.table === auditEvents)?.values).toEqual([
      expect.objectContaining({ actorEmail: 'owner@example.com', action: 'workflow.visibility_change', target: 'w1', metadata: { from: 'private', to: 'org', via: 'agent' } }),
    ]);
  });

  it('update_workflow in a run an admin started while impersonating names the admin, acting as the owner', async () => {
    selectResults.push(roleRow('private', 'owner'), [{ visibility: 'private' }], [{ id: 'owner', email: 'owner@example.com' }, { id: 'admin', email: 'admin@example.com' }]);
    await executeUpdateWorkflow('owner', SINGLE_ORG_ID, { workflow_id: 'w1', is_public: true }, 'admin');
    expect(writes.find((w) => w.table === auditEvents)?.values).toEqual([
      expect.objectContaining({
        actorEmail: 'admin@example.com',
        action: 'workflow.visibility_change',
        target: 'w1',
        metadata: { from: 'private', to: 'org', via: 'agent', actingAs: 'owner@example.com' },
      }),
    ]);
  });

  it('update_workflow is_public is owner-only', async () => {
    selectResults.push(roleRow('link', 'editor', EDITOR.email), [{ visibility: 'link' }]);
    await expect(
      executeUpdateWorkflow('editor', SINGLE_ORG_ID, { workflow_id: 'w1', system_prompt: 'new', is_public: true }),
    ).rejects.toThrow(/owner/);
    expect(writes).toEqual([]);
  });

  it("update_workflow keeps an editor's other changes when is_public doesn't change visibility", async () => {
    selectResults.push(roleRow('org', 'editor', EDITOR.email), [{ visibility: 'org' }]);
    await executeUpdateWorkflow('editor', SINGLE_ORG_ID, { workflow_id: 'w1', system_prompt: 'new', is_public: true });
    expect(writes[0].values).toMatchObject({ systemPrompt: 'new' });
    expect(writes[0].values).not.toHaveProperty('visibility');
  });

  it('update_workflow is_public false never opens or changes a private app', async () => {
    selectResults.push(roleRow('private', 'editor', EDITOR.email), [{ visibility: 'private' }]);
    await executeUpdateWorkflow('editor', SINGLE_ORG_ID, { workflow_id: 'w1', is_public: false });
    expect(writes[0].values).not.toHaveProperty('visibility');
  });

  it('update_workflow is_public false unlists an org app to link', async () => {
    selectResults.push(roleRow('org', 'owner'), [{ visibility: 'org' }]);
    await executeUpdateWorkflow('owner', SINGLE_ORG_ID, { workflow_id: 'w1', is_public: false });
    expect((writes[0].values as { visibility: string }).visibility).toBe('link');
  });
});
