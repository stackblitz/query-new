import { beforeEach, describe, expect, it, vi } from 'vitest';

/** loadPaperAccess with the DB mocked: each select resolves to the next queued row set. */

const selectResults: unknown[][] = [];
const selected: unknown[] = [];

vi.mock('@/lib/db', () => ({
  db: {
    select: (fields?: unknown) => {
      selected.push(fields);
      return { from: () => ({ where: async () => selectResults.shift() ?? [] }) };
    },
  },
}));
vi.mock('@/lib/db/org-context', () => ({ runCrossOrg: (_why: string, fn: () => unknown) => fn() }));
vi.mock('@/lib/orgs/status', () => ({ orgActiveCondition: () => undefined }));

const { loadPaperAccess } = await import('./access');

const PAPER_ID = '11111111-1111-4111-8111-111111111111';
const ORG = 'org-1';
const OWNER = 'owner-1';
const MEMBER = 'member-2';
const paper = { id: PAPER_ID, orgId: ORG, userId: OWNER, sessionId: 's1', viewAccess: 'org', editAccess: 'private' };

beforeEach(() => {
  selectResults.length = 0;
  selected.length = 0;
});

describe('loadPaperAccess', () => {
  it('finds nothing for a 36-character id that is not a UUID, without a query', async () => {
    expect(await loadPaperAccess('a'.repeat(36), { id: MEMBER }, ORG)).toBeNull();
    expect(await loadPaperAccess('-'.repeat(36), null, null)).toBeNull();
    expect(selected).toHaveLength(0);
  });

  it('reads the access columns, not the document', async () => {
    selectResults.push([paper]);
    await loadPaperAccess(PAPER_ID, null, null);
    const fields = selected[0] as Record<string, unknown>;
    expect(fields).toBeDefined();
    expect(Object.keys(fields)).not.toContain('ydocState');
    expect(Object.keys(fields)).toEqual(expect.arrayContaining(['id', 'orgId', 'userId', 'sessionId', 'viewAccess', 'editAccess']));
  });

  it('counts a collaborator someone invited', async () => {
    selectResults.push([paper], [{ role: 'editor', invitedBy: OWNER }]);
    expect((await loadPaperAccess(PAPER_ID, { id: MEMBER }, ORG))?.access.canEdit).toBe(true);
  });

  // Builds without the isPaperSession guard auto-join org members who post in
  // the paper's session as editors, with no inviter.
  it('ignores a member row nobody invited', async () => {
    selectResults.push([paper], [{ role: 'editor', invitedBy: null }]);
    const loaded = await loadPaperAccess(PAPER_ID, { id: MEMBER }, ORG);
    expect(loaded?.access.canView).toBe(true);
    expect(loaded?.access.canEdit).toBe(false);
  });

  // A signed-in account in no org reads as signed out: the
  // stream route passes orgId null, so the real path must give the public view
  // of a public paper and nothing for a private one.
  describe('a user in no org', () => {
    it("reads a public paper's foreign public view, with no member lookup", async () => {
      selectResults.push([{ ...paper, viewAccess: 'public' }]);
      const loaded = await loadPaperAccess(PAPER_ID, { id: MEMBER }, null);
      expect(loaded?.foreign).toBe(true);
      expect(loaded?.access.canView).toBe(true);
      expect(loaded?.access.canEdit).toBe(false);
      // userId is null for a no-org reader, so no org grants are read.
      expect(selected).toHaveLength(1);
    });

    it('finds nothing in a private paper', async () => {
      selectResults.push([paper]);
      expect(await loadPaperAccess(PAPER_ID, { id: MEMBER }, null)).toBeNull();
      // Short-circuits before any member lookup.
      expect(selected).toHaveLength(1);
    });
  });
});
