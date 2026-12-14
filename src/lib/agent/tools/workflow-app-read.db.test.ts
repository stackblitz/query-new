import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AppQueries } from '@/lib/workflow-app/types';

// The org's sign-in domains, without seeding an org config: membership and visibility stay real.
vi.mock('@/lib/auth/config', () => ({ getAllowedEmailDomains: async () => ['example.test'] }));

/**
 * read_app_files from a builder run against a real, migrated Postgres:
 * the run's user gets the workflow's saved queries' SQL only when
 * they may edit the workflow (owner or invited editor), as GET
 * /api/workflows/[id]/app does. A viewer (an org member on a 'link' or 'org' app) gets
 * the files and publicQueryView: no SQL. Runs only with
 * WORKFLOW_APP_READ_DB_TESTS=1 and a database.
 */
describe.runIf(process.env.WORKFLOW_APP_READ_DB_TESTS === '1')('read_app_files against Postgres', async () => {
  const { db, getPool, getLockPool } = await import('@/lib/db');
  const { inArray } = await import('drizzle-orm');
  const { organizations, profiles, workflowMembers, workflows } = await import('@/lib/db/schema');
  const { workflowBuilderConnector } = await import('@/lib/agent/connectors/workflow-builder');

  const SQL = 'SELECT secret_margin FROM finance.deals WHERE region = :region';
  const queries: AppQueries = {
    margins: {
      sql: SQL,
      description: 'Margins by region',
      params: { region: { type: 'string', default: 'EU' } },
      columns: ['SECRET_MARGIN'],
      connectionId: 'finance',
    },
  };
  const files = { 'src/App.tsx': 'export default function App() { return null; }' };

  const orgIds: string[] = [];
  const userIds: string[] = [];
  let orgId: string;
  let otherOrgId: string;
  const user: Record<'owner' | 'editor' | 'viewer', string> = { owner: '', editor: '', viewer: '' };
  let open: string;
  let listed: string;
  let closed: string;

  const read = (userId: string, workflowId: string, org = orgId) =>
    workflowBuilderConnector.execute(
      'read_app_files',
      { workflow_id: workflowId },
      { userId, orgId: org } as unknown as Parameters<typeof workflowBuilderConnector.execute>[2],
    );

  beforeAll(async () => {
    for (const _ of [0, 1]) {
      const [o] = await db.insert(organizations).values({ slug: `read-app-files-${crypto.randomUUID()}`, name: 'read_app_files test org' }).returning({ id: organizations.id });
      orgIds.push(o.id);
    }
    [orgId, otherOrgId] = orgIds;
    for (const role of ['owner', 'editor', 'viewer'] as const) {
      const [p] = await db.insert(profiles).values({ email: `read-app-files-${role}-${crypto.randomUUID()}@example.test` }).returning({ id: profiles.id });
      user[role] = p.id;
      userIds.push(p.id);
    }
    const insert = async (visibility: 'link' | 'org' | 'private') => {
      const [w] = await db
        .insert(workflows)
        .values({ orgId, userId: user.owner, name: `app ${visibility}`, systemPrompt: 'p', visibility, appFiles: files, appQueries: queries })
        .returning({ id: workflows.id });
      await db.insert(workflowMembers).values([
        { workflowId: w.id, userId: user.owner, role: 'owner' },
        { workflowId: w.id, userId: user.editor, role: 'editor' },
      ]);
      return w.id;
    };
    open = await insert('link');
    listed = await insert('org');
    closed = await insert('private');
  });

  afterAll(async () => {
    if (orgIds.length) {
      await db.delete(workflows).where(inArray(workflows.orgId, orgIds));
      await db.delete(organizations).where(inArray(organizations.id, orgIds));
    }
    if (userIds.length) await db.delete(profiles).where(inArray(profiles.id, userIds));
    await getPool().end();
    await getLockPool().end();
  });

  it.each([['link', () => open], ['org', () => listed]])("gives a viewer's run on an app with visibility '%s' the files but not the saved queries' SQL", async (_visibility, workflowId) => {
    const result = await read(user.viewer, workflowId());
    expect(result).toEqual({
      type: 'data',
      data: {
        files,
        all_paths: ['src/App.tsx'],
        queries: {
          margins: { sql: '', description: 'Margins by region', params: { region: { type: 'string', default: 'EU' } }, columns: ['SECRET_MARGIN'], connectionId: 'finance' },
        },
        can_edit: false,
      },
    });
    expect(JSON.stringify(result)).not.toContain('secret_margin');
  });

  it("keeps giving the owner's and an editor's runs the SQL", async () => {
    for (const role of ['owner', 'editor'] as const) {
      expect(await read(user[role], open)).toEqual({ type: 'data', data: { files, all_paths: ['src/App.tsx'], queries, can_edit: true } });
      expect(await read(user[role], closed)).toEqual({ type: 'data', data: { files, all_paths: ['src/App.tsx'], queries, can_edit: true } });
    }
  });

  it("refuses a private app's non-member and another org's run", async () => {
    await expect(read(user.viewer, closed)).rejects.toThrow('Workflow not found');
    await expect(read(user.owner, open, otherOrgId)).rejects.toThrow('Workflow not found');
  });
});
