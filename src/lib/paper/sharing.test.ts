import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PaperAccess, PaperRow } from './access';

/** updatePaperMeta: the paper and session rows in one transaction, the title cleaned, open pages told. */

const writes = vi.hoisted(() => [] as { table: string; values: Record<string, unknown>; returned?: string[] }[]);
/** The stored title isn't one of if_title_in: the update matches no row. */
const conflict = vi.hoisted(() => ({ stored: null as string | null }));
vi.mock('@/lib/db', async () => {
  const { getTableName } = await import('drizzle-orm');
  const tx = {
    update: (table: Parameters<typeof getTableName>[0]) => ({
      set: (values: Record<string, unknown>) => {
        const write: (typeof writes)[number] = { table: getTableName(table), values };
        writes.push(write);
        const done = {
          returning: async (columns?: Record<string, unknown>) => {
            write.returned = columns ? Object.keys(columns) : ['*'];
            return conflict.stored !== null ? [] : [{ ...PAPER, ...values }];
          },
          then: (resolve: (v: unknown) => void) => resolve(undefined),
        };
        return { where: () => done };
      },
    }),
  };
  const select = () => ({ from: () => ({ where: async () => [{ title: conflict.stored }] }) });
  return { db: { transaction: async (fn: (t: typeof tx) => unknown) => fn(tx), select } };
});
const notifyPaper = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('./sync', async (importOriginal) => ({ ...(await importOriginal<typeof import('./sync')>()), notifyPaper }));
const recordUserAuditEvent = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('@/lib/audit', () => ({ recordUserAuditEvent }));

const { updatePaperMeta } = await import('./sharing');

const PAPER = { id: '11111111-1111-4111-8111-111111111111', sessionId: '22222222-2222-4222-8222-222222222222', userId: 'u1', title: 'Old', viewAccess: 'private', editAccess: 'private' } as unknown as PaperRow;
const OWNER: PaperAccess = { role: 'owner', isOwner: true, canView: true, canEdit: true, canComment: true, canManage: true };
const EDITOR: PaperAccess = { ...OWNER, role: 'editor', isOwner: false, canManage: false };

beforeEach(() => {
  conflict.stored = null;
  writes.length = 0;
  notifyPaper.mockClear();
  recordUserAuditEvent.mockClear();
});

describe('updatePaperMeta', () => {
  it.each([
    { isImpersonating: true, supportSessionId: 'sess-1' },
    { isImpersonating: true },
    { supportSessionId: 'sess-1' },
  ])('refuses acting-as publication for %j without writing either row', async (actingAs) => {
    const actor = { email: 'member@acme.test', realEmail: 'staff@platform.test', ...actingAs };
    const result = await updatePaperMeta({ paper: PAPER, access: OWNER }, 'org1', actor, { view_access: 'public', title: 'Changed' });
    expect(result).toEqual({ ok: false, status: 403, error: 'Papers cannot be made public while acting as another user' });
    expect(writes).toEqual([]);
    expect(notifyPaper).not.toHaveBeenCalled();
    expect(recordUserAuditEvent).not.toHaveBeenCalled();
  });

  it.each([
    { view_access: 'org' },
    { edit_access: 'org' },
    { view_access: 'org', edit_access: 'org' },
  ])('refuses acting-as sharing with the org (%j) without writing either row', async (change) => {
    const actor = { email: 'member@acme.test', realEmail: 'staff@platform.test', isImpersonating: true };
    const result = await updatePaperMeta({ paper: PAPER, access: OWNER }, 'org1', actor, change);
    expect(result).toEqual({ ok: false, status: 403, error: 'Papers cannot be shared while acting as another user' });
    expect(writes).toEqual([]);
    expect(notifyPaper).not.toHaveBeenCalled();
    expect(recordUserAuditEvent).not.toHaveBeenCalled();
  });

  it('allows acting-as unsharing from the org', async () => {
    const actor = { email: 'member@acme.test', supportSessionId: 'sess-1' };
    const result = await updatePaperMeta({ paper: { ...PAPER, viewAccess: 'org', editAccess: 'org' }, access: OWNER }, 'org1', actor, { view_access: 'private', edit_access: 'private' });
    expect(result.ok).toBe(true);
    expect(writes[0].values).toMatchObject({ viewAccess: 'private', editAccess: 'private' });
  });

  it('lets the real owner share with the org', async () => {
    const result = await updatePaperMeta({ paper: PAPER, access: OWNER }, 'org1', { email: 'member@acme.test' }, { view_access: 'org', edit_access: 'org' });
    expect(result.ok).toBe(true);
    expect(writes[0].values).toMatchObject({ viewAccess: 'org', editAccess: 'org' });
  });

  it('allows acting-as unpublishing and ordinary edits', async () => {
    const actor = { email: 'member@acme.test', isImpersonating: true };
    const result = await updatePaperMeta({ paper: { ...PAPER, viewAccess: 'public' }, access: OWNER }, 'org1', actor, { view_access: 'private', title: 'Changed' });
    expect(result.ok).toBe(true);
    expect(writes[0].values).toMatchObject({ viewAccess: 'private', title: 'Changed' });
  });

  it('cleans the title, renames both rows, and tells open pages', async () => {
    const r = await updatePaperMeta({ paper: PAPER, access: EDITOR }, 'org1', { email: 'e@acme.com' }, { title: '  Q3\n  revenue ' });
    expect(r.ok && r.paper.title).toBe('Q3 revenue');
    expect(writes.map((w) => [w.table, w.values.title])).toEqual([['papers', 'Q3 revenue'], ['sessions', 'Paper: Q3 revenue']]);
    expect(notifyPaper).toHaveBeenCalledWith({ paperId: PAPER.id, kind: 'meta' });
    expect(recordUserAuditEvent).not.toHaveBeenCalled();
    // Not the document (ydoc_state, up to 25 MB) nor the whole content_text: the access columns.
    const { paperRowColumns } = await import('./access');
    expect(writes[0].returned).toEqual(Object.keys(paperRowColumns));
    expect(writes[0].returned).not.toContain('ydocState');
  });

  it("shares both rows, audits the change with how it came, and tells open pages", async () => {
    const r = await updatePaperMeta({ paper: PAPER, access: OWNER }, 'org1', { email: 'o@acme.com' }, { view_access: 'public', edit_access: 'org' }, 'mcp');
    expect(r.ok).toBe(true);
    expect(writes.map((w) => [w.table, w.values.viewAccess, w.values.editAccess])).toEqual([['papers', 'public', 'org'], ['sessions', 'org', 'org']]);
    expect(recordUserAuditEvent).toHaveBeenCalledWith({ email: 'o@acme.com' }, { orgId: 'org1', action: 'paper.sharing_change', target: PAPER.id, metadata: { via: 'mcp', viewAccess: 'public', editAccess: 'org' } });
    expect(notifyPaper).toHaveBeenCalledWith({ paperId: PAPER.id, kind: 'meta' });
  });

  it("409s a rename whose if_title_in doesn't hold the stored title, renaming neither row, with the stored title", async () => {
    conflict.stored = 'New';
    const r = await updatePaperMeta({ paper: PAPER, access: EDITOR }, 'org1', { email: 'e@acme.com' }, { title: 'Old', if_title_in: ['Untitled'] });
    expect(r).toEqual({ ok: false, status: 409, error: 'The title changed meanwhile', title: 'New' });
    expect(writes.map((w) => w.table)).toEqual(['papers']);
    expect(notifyPaper).not.toHaveBeenCalled();
  });

  it.each([[[]], ['Old'], [[1]], [Array.from({ length: 11 }, (_, i) => `t${i}`)]])('400s if_title_in %j', async (ifTitleIn) => {
    const r = await updatePaperMeta({ paper: PAPER, access: EDITOR }, 'org1', { email: 'e@acme.com' }, { title: 'Old', if_title_in: ifTitleIn });
    expect(r).toMatchObject({ ok: false, status: 400 });
    expect(writes).toEqual([]);
  });

  it('refuses sharing to an editor, and a bad value, writing nothing', async () => {
    expect(await updatePaperMeta({ paper: PAPER, access: EDITOR }, 'org1', { email: 'e@acme.com' }, { view_access: 'public' })).toEqual({ ok: false, status: 403, error: 'Only the owner can change sharing' });
    expect(await updatePaperMeta({ paper: PAPER, access: OWNER }, 'org1', { email: 'o@acme.com' }, { view_access: 'world' })).toEqual({ ok: false, status: 400, error: 'view_access must be private, org or public' });
    expect(writes).toEqual([]);
    expect(notifyPaper).not.toHaveBeenCalled();
  });
});
