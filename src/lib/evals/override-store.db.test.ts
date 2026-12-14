import { afterAll, describe, expect, it } from 'vitest';

/**
 * Overrides of repo eval cases against a real, migrated Postgres:
 * one per org, pack and case, saved and replaced, listed per org and pack,
 * discarded, re-applied only while the patch still fits the case, read for
 * the harness (a stored patch today's rules refuse comes back with why), and
 * gone with their org. Runs only with EVAL_RUNS_DB_TESTS=1 and DATABASE_URL.
 */
describe.runIf(process.env.EVAL_RUNS_DB_TESTS === '1')('eval case overrides against Postgres', async () => {
  const { db, getPool } = await import('@/lib/db');
  const { eq, inArray } = await import('drizzle-orm');
  const { evalCaseOverrides, organizations, profiles } = await import('@/lib/db/schema');
  const store = await import('./override-store');
  const { exampleEntry } = await import('./__fixtures__/example-catalog');

  const listTables = exampleEntry('analytics-list-tables');
  const kpiCase = exampleEntry('dashboard-current-arr-kpi');
  const tag = crypto.randomUUID().slice(0, 8);
  const created = { orgs: [] as string[], users: [] as string[] };

  async function org() {
    const [o] = await db.insert(organizations).values({ slug: `evov-${tag}-${created.orgs.length}`, name: 'Eval overrides' }).returning({ id: organizations.id });
    created.orgs.push(o.id);
    return o.id;
  }
  async function user(name: string) {
    const [p] = await db.insert(profiles).values({ email: `evov-${name}-${tag}@example.test` }).returning({ id: profiles.id, email: profiles.email });
    created.users.push(p.id);
    return p;
  }

  afterAll(async () => {
    if (created.orgs.length) {
      await db.delete(evalCaseOverrides).where(inArray(evalCaseOverrides.orgId, created.orgs));
      await db.delete(organizations).where(inArray(organizations.id, created.orgs));
    }
    if (created.users.length) await db.delete(profiles).where(inArray(profiles.id, created.users));
    await getPool().end();
  });

  it('saves one override per org, pack and case, replacing it on a second save', async () => {
    const orgId = await org();
    const [ann, bob] = [await user('ann'), await user('bob')];
    const first = await store.upsertEvalOverride({ orgId, pack: 'example', caseId: listTables.id, patch: { passThreshold: 0.5 }, disabled: false, baseHash: listTables.hash, actorId: ann.id });
    expect(first).toMatchObject({ orgId, pack: 'example', caseId: listTables.id, patch: { passThreshold: 0.5 }, disabled: false, createdBy: ann.id, updatedBy: ann.id });

    const second = await store.upsertEvalOverride({ orgId, pack: 'example', caseId: listTables.id, patch: {}, disabled: true, baseHash: 'newhash', actorId: bob.id });
    expect(second).toMatchObject({ id: first.id, patch: {}, disabled: true, baseHash: 'newhash', createdBy: ann.id, updatedBy: bob.id, createdAt: first.createdAt });
    expect(second.updatedAt.getTime()).toBeGreaterThanOrEqual(first.updatedAt.getTime());
    expect(await db.select().from(evalCaseOverrides).where(eq(evalCaseOverrides.orgId, orgId))).toHaveLength(1);

    // Its last editor's email, until their account is gone.
    expect((await store.listEvalOverrides(orgId, 'example'))[0].updatedByEmail).toBe(bob.email);
    await db.delete(profiles).where(eq(profiles.id, bob.id));
    expect((await store.listEvalOverrides(orgId, 'example'))[0]).toMatchObject({ updatedBy: null, updatedByEmail: null, createdBy: ann.id });
  });

  it("lists, discards and reads for a run only the org's own overrides of the pack", async () => {
    const [a, b] = [await org(), await org()];
    const ann = await user('lister');
    const save = (orgId: string, pack: string, caseId: string) =>
      store.upsertEvalOverride({ orgId, pack, caseId, patch: { weight: 2 }, disabled: false, baseHash: 'h', actorId: ann.id });
    await save(a, 'example', 'case-2');
    await save(a, 'example', 'case-1');
    await save(a, 'acme', 'case-1');
    await save(b, 'example', 'case-1');

    expect((await store.listEvalOverrides(a, 'example')).map((o) => [o.orgId, o.caseId])).toEqual([[a, 'case-1'], [a, 'case-2']]);
    expect((await store.getEvalOverridesForRun(a, 'example')).map((o) => o.caseId)).toEqual(['case-1', 'case-2']);
    expect(await store.getEvalOverride(b, 'example', 'case-2')).toBeNull();

    expect(await store.discardEvalOverride(b, 'example', 'case-2')).toBeNull();
    expect(await store.discardEvalOverride(a, 'example', 'case-2')).toMatchObject({ orgId: a, caseId: 'case-2' });
    expect(await store.discardEvalOverride(a, 'example', 'case-2')).toBeNull();
    expect((await store.listEvalOverrides(b, 'example')).map((o) => o.caseId)).toEqual(['case-1']);
    expect((await store.listEvalOverrides(a, 'acme')).map((o) => o.caseId)).toEqual(['case-1']);
  });

  it("re-applies onto the case's current hash only while the patch still fits it", async () => {
    const orgId = await org();
    const ann = await user('reapply');
    await store.upsertEvalOverride({ orgId, pack: 'example', caseId: listTables.id, patch: { passThreshold: 0.5 }, disabled: false, baseHash: 'old', actorId: ann.id });
    const ok = await store.reapplyEvalOverride({ orgId, pack: 'example', entry: listTables, actorId: ann.id });
    expect(ok).toMatchObject({ ok: true, previousHash: 'old', row: { baseHash: listTables.hash, patch: { passThreshold: 0.5 } } });
    // Only the hash moves; the stored patch isn't rewritten (not even normalized), so a save racing it keeps its own.
    await db.update(evalCaseOverrides).set({ patch: { prompt: '  As stored.  ' } }).where(eq(evalCaseOverrides.orgId, orgId));
    expect(await store.reapplyEvalOverride({ orgId, pack: 'example', entry: listTables, actorId: ann.id })).toMatchObject({ ok: true, row: { patch: { prompt: '  As stored.  ' } } });

    // Saved when the KPIs were data; the repo now writes them as code.
    await store.upsertEvalOverride({ orgId, pack: 'example', caseId: kpiCase.id, patch: { expectKpis: [] }, disabled: false, baseHash: 'old', actorId: ann.id });
    expect(await store.reapplyEvalOverride({ orgId, pack: 'example', entry: kpiCase, actorId: ann.id })).toEqual({
      ok: false,
      reason: 'invalid',
      error: 'expectKpis is written as code in packs/example/evals/cases/dashboard.eval.ts; edit it in the repo.',
    });
    expect((await store.getEvalOverride(orgId, 'example', kpiCase.id))?.baseHash).toBe('old');
    expect(await store.reapplyEvalOverride({ orgId, pack: 'acme', entry: listTables, actorId: ann.id })).toEqual({ ok: false, reason: 'not_found' });
  });

  it("returns a stored patch today's rules refuse with why, for the harness to run the repo version", async () => {
    const orgId = await org();
    await db.insert(evalCaseOverrides).values([
      { orgId, pack: 'example', caseId: 'good', baseHash: 'h', patch: { judgeRubric: 'Fine.' } },
      { orgId, pack: 'example', caseId: 'bad', baseHash: 'h', patch: { expectedFacts: ['/x/g'], extra: true } as never, disabled: true },
    ]);
    expect(await store.getEvalOverridesForRun(orgId, 'example')).toEqual([
      { caseId: 'bad', baseHash: 'h', disabled: true, patch: null, patchError: expect.stringContaining('expectedFacts.0: Unsupported regex flags "g"') },
      { caseId: 'good', baseHash: 'h', disabled: false, patch: { judgeRubric: 'Fine.' } },
    ]);
  });

  it('goes with its org', async () => {
    const orgId = await org();
    await db.insert(evalCaseOverrides).values({ orgId, pack: 'example', caseId: 'c', baseHash: 'h' });
    await db.delete(organizations).where(eq(organizations.id, orgId));
    expect(await db.select().from(evalCaseOverrides).where(eq(evalCaseOverrides.orgId, orgId))).toEqual([]);
  });
});
