import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppQueries } from '@/lib/workflow-app/types';

/**
 * read_app_files from a builder run: the saved queries' SQL only
 * for a caller who may edit the workflow, publicQueryView for a viewer, as
 * GET /api/workflows/[id]/app. The DB is mocked: getWorkflowRole's lookup
 * gives `memberRole` on a 'link' app, the row read gives the app.
 * workflow-app-read.db.test.ts runs the same against Postgres.
 */

const QUERIES: AppQueries = {
  margins: { sql: 'SELECT secret_margin FROM finance.deals', description: 'Margins', params: {}, columns: ['SECRET_MARGIN'], connectionId: 'finance' },
};
const FILES = { 'src/App.tsx': 'app' };
let memberRole: string | null = null;

vi.mock('@/lib/db', () => ({
  db: {
    select: () => ({
      from: () => ({
        // getWorkflowRole
        leftJoin: () => ({
          leftJoin: () => ({ where: async () => [{ id: 'w1', visibility: 'link', role: memberRole, email: 'u@example.com' }] }),
        }),
        // the app row
        where: async () => [{ appFiles: FILES, appQueries: QUERIES }],
      }),
    }),
  },
}));
vi.mock('@/lib/auth/config', () => ({ getAllowedEmailDomains: async () => ['example.com'] }));

const { workflowBuilderConnector } = await import('@/lib/agent/connectors/workflow-builder');

const read = () =>
  workflowBuilderConnector.execute(
    'read_app_files',
    { workflow_id: 'w1' },
    { userId: 'u1', orgId: 'org1' } as unknown as Parameters<typeof workflowBuilderConnector.execute>[2],
  );

beforeEach(() => {
  memberRole = null;
});

describe('read_app_files', () => {
  it("gives a viewer's run the files without the queries' SQL", async () => {
    const result = await read();
    expect(result).toEqual({
      type: 'data',
      data: {
        files: FILES,
        all_paths: ['src/App.tsx'],
        queries: { margins: { sql: '', description: 'Margins', params: {}, columns: ['SECRET_MARGIN'], connectionId: 'finance' } },
        can_edit: false,
      },
    });
    expect(JSON.stringify(result)).not.toContain('secret_margin');
  });

  it.each(['owner', 'editor'])("gives an %s's run the SQL", async (role) => {
    memberRole = role;
    expect(await read()).toEqual({ type: 'data', data: { files: FILES, all_paths: ['src/App.tsx'], queries: QUERIES, can_edit: true } });
  });
});
