import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

/** createPaperFromSession: a conversation's text and blocks, in reading order, as a private paper. */

const SESSION = '11111111-1111-4111-8111-111111111111';
const USER = '33333333-3333-4333-8333-333333333333';

const h = vi.hoisted(() => ({
  messages: [] as { id: string; role: string; content: string; steerStatus?: string; steerKind?: string }[],
  sessionTitle: 'Q3 revenue' as string | null,
  forkedFrom: null as string | null,
  /** The charts and story blocks a fork copied, and the query that counted them. */
  copied: 0,
  copiedQuery: null as SQL | null,
  /** The first message's drill-down source, and the charts it seeded. */
  seedSource: null as unknown,
  seedCharts: [] as { id: string; messageId: string; type: string; title: string; query: string | null; queryParams?: { limit?: number } | null; rows?: number | null }[],
  seedChartsQuery: null as SQL | null,
  /** The messages query: its selected fields, filter and order, to assert on. */
  messagesQuery: null as { fields: Record<string, unknown>; where?: SQL; orderBy?: SQL[] } | null,
  load: vi.fn(),
  connections: vi.fn(),
  createPaper: vi.fn(),
  sessionBlocks: vi.fn(),
  checkBlocks: vi.fn(),
  insertContent: vi.fn(),
  kit: vi.fn(),
  /** Rows inserted into messages: the turns copied into the paper's chat for its draft. */
  inserted: [] as Record<string, unknown>[],
  refusal: vi.fn(),
  startRun: vi.fn(),
}));

vi.mock('@/lib/db', async () => {
  const schema = await import('@/lib/db/schema');
  // select().from(table).where(...) [.orderBy(...) [.limit(n)]]: the session's row, the messages, the drill-down seed
  // (its first message, then its charts), or the copied blocks' count.
  return {
    db: {
      insert: (table: unknown) => ({
        values: async (rows: Record<string, unknown>[]) => {
          if (table === schema.messages) h.inserted.push(...rows);
        },
      }),
      select: (fields: Record<string, unknown>) => ({
        from: (table: unknown) => ({
          where: (where: SQL) => {
            const seedMessage = table === schema.messages && 'source' in fields;
            if (table === schema.messages && !seedMessage) h.messagesQuery = { fields, where };
            if (table === schema.artifacts && 'n' in fields) h.copiedQuery = where;
            if (table === schema.artifacts && !('n' in fields)) h.seedChartsQuery = where;
            const rows = seedMessage
              ? h.messages.slice(0, 1).map((m) => ({ id: m.id, source: h.seedSource }))
              : table === schema.messages
                ? h.messages
                : table === schema.artifacts
                  ? 'n' in fields ? [{ n: h.copied }] : h.seedCharts
                  : [{ title: h.sessionTitle, forkedFrom: h.forkedFrom }];
            return Object.assign(Promise.resolve(rows), {
              orderBy: (...by: SQL[]) => {
                if (!seedMessage) h.messagesQuery!.orderBy = by;
                return Object.assign(Promise.resolve(rows), { limit: async () => rows });
              },
            });
          },
        }),
      }),
    },
  };
});
vi.mock('@/lib/mcp-server/tools/session-artifacts', () => ({ loadSessionArtifacts: h.load }));
vi.mock('@/lib/warehouse/run-connections', () => ({ listRunConnections: h.connections }));
vi.mock('./service', () => ({ createPaper: h.createPaper }));
vi.mock('./session-blocks', () => ({ paperBlockKit: h.kit }));
vi.mock('./run', () => ({ paperRunRefusal: h.refusal, startPaperRun: h.startRun }));

const { createPaperFromSession, draftRequest, listSessionTurns, MAX_SESSION_PAPER_TEXT } = await import('./from-session');

const input = { sessionId: SESSION, userId: USER, orgId: 'org', email: 'owner@example.com' };
const chart = (title: string, sql?: string) => ({ kind: 'chart' as const, chart: { title }, ...(sql && { sql }) });
const kept = (index: number, messageId: string | null, title: string, sql?: string) => ({ index, messageId, title, block: chart(title, sql) });
const found = (artifacts: { query: string | null }[] = [], collaborators: string[] = []) => ({ artifacts, olderRunsLeftOut: false, loadData: vi.fn(), collaboratorReplies: vi.fn(async () => new Set(collaborators)) });
const sqlOf = (s: SQL) => new PgDialect().sqlToQuery(s);

/** What insertContent was given, with each block shown as its title. */
const inserted = () => (h.insertContent.mock.calls[0][1] as ({ markdown: string } | { chart: { title: string } })[]).map((i) => ('markdown' in i ? i.markdown : `[${i.chart.title}]`));

beforeEach(() => {
  vi.clearAllMocks();
  h.sessionTitle = 'Q3 revenue';
  h.forkedFrom = null;
  h.copied = 0;
  h.copiedQuery = null;
  h.seedSource = null;
  h.seedCharts = [];
  h.seedChartsQuery = null;
  h.messagesQuery = null;
  h.messages = [
    { id: 'm1', role: 'user', content: 'What was revenue?\nBy region.' },
    { id: 'm2', role: 'assistant', content: 'Revenue was $4M.' },
    { id: 'm3', role: 'user', content: 'Break it down' },
    { id: 'm4', role: 'assistant', content: 'Here is the split.' },
  ];
  h.load.mockResolvedValue(found([{ query: 'select 1' }]));
  h.connections.mockResolvedValue([{ id: 'wh', default: true }]);
  h.kit.mockReturnValue({ sessionBlocks: h.sessionBlocks, checkBlocks: h.checkBlocks, insertContent: h.insertContent });
  h.sessionBlocks.mockResolvedValue({ kept: [kept(0, 'm2', 'Revenue', 'select 1'), kept(1, 'm4', 'Split')], dropped: 0, warnings: [] });
  h.checkBlocks.mockResolvedValue({ errors: [], blockCtx: { ctx: true } });
  h.insertContent.mockResolvedValue({ blocksAdded: 2, errors: [] });
  h.createPaper.mockImplementation(async ({ title, markdown }) => ({ id: 'paper-1', sessionId: 'paper-session', title, markdown, viewAccess: 'private' }));
  h.inserted = [];
  h.refusal.mockResolvedValue(null);
  h.startRun.mockResolvedValue({ runId: 'run-1' });
});

describe('createPaperFromSession', () => {
  it("reads the session as its owner, in their org, and words the refusals for the web app", async () => {
    await createPaperFromSession(input);
    expect(h.load).toHaveBeenCalledWith(SESSION, { userId: USER, orgId: 'org' }, { notFound: expect.stringContaining("isn't yours"), noRuns: expect.stringContaining('no finished analysis') });
  });

  it('puts each question (quoted), its reply and the reply\'s blocks in order, as a private paper titled for the chat', async () => {
    const made = await createPaperFromSession(input);
    // The opening text is the paper's to begin with; the rest goes in after it.
    expect(h.createPaper).toHaveBeenCalledWith({ userId: USER, orgId: 'org', title: 'Q3 revenue', markdown: '> What was revenue?\n> By region.\n\nRevenue was $4M.' });
    expect(h.insertContent.mock.calls[0][0]).toBe('paper-1');
    expect(inserted()).toEqual(['> What was revenue?\n> By region.\n\nRevenue was $4M.', '[Revenue]', '> Break it down\n\nHere is the split.', '[Split]']);
    expect(h.insertContent.mock.calls[0][2]).toBe(1);
    expect(made).toMatchObject({ ok: true, blocks: 2, refreshable: 1, snapshotOnly: ['Split'], dropped: 0, warnings: [] });
  });

  it('merges neighbouring text into one insert, and skips messages that render to nothing', async () => {
    h.messages = [
      { id: 'm1', role: 'user', content: 'Hi' },
      { id: 'm2', role: 'system', content: 'ignored' },
      { id: 'm3', role: 'assistant', content: '   ' },
      { id: 'm4', role: 'assistant', content: 'Answer' },
    ];
    h.sessionBlocks.mockResolvedValue({ kept: [], dropped: 0, warnings: [] });
    await createPaperFromSession(input);
    expect(inserted()).toEqual(['> Hi\n\nAnswer']);
  });

  it('puts blocks whose reply is not in the conversation at the end', async () => {
    h.sessionBlocks.mockResolvedValue({ kept: [kept(0, 'gone', 'Orphan'), kept(1, null, 'Loose'), kept(2, 'm2', 'Revenue')], dropped: 0, warnings: [] });
    await createPaperFromSession(input);
    expect(inserted()).toEqual(['> What was revenue?\n> By region.\n\nRevenue was $4M.', '[Revenue]', '> Break it down\n\nHere is the split.', '[Orphan]', '[Loose]']);
  });

  it("with the agent's own markdown, uses it instead of the conversation, then the blocks, and reads no messages", async () => {
    h.messages = [];
    await createPaperFromSession({ ...input, title: 'Summary', markdown: '# Findings' });
    expect(h.createPaper).toHaveBeenCalledWith(expect.objectContaining({ title: 'Summary', markdown: '# Findings' }));
    expect(inserted()).toEqual(['# Findings', '[Revenue]', '[Split]']);
  });

  it('falls back to the conversation when the markdown given is blank, and to the title when the title is', async () => {
    await createPaperFromSession({ ...input, title: '  ', markdown: '  ' });
    expect(h.createPaper).toHaveBeenCalledWith(expect.objectContaining({ title: 'Q3 revenue', markdown: expect.stringContaining('> What was revenue?') }));
  });

  it("lets createPaper name the paper when neither the caller nor the chat has a title", async () => {
    h.sessionTitle = null;
    await createPaperFromSession(input);
    expect(h.createPaper.mock.calls[0][0].title).toBeUndefined();
  });

  it('starts with a block when the paper has no text to open with', async () => {
    h.messages = [];
    await createPaperFromSession(input);
    expect(h.createPaper.mock.calls[0][0].markdown).toBeUndefined();
    expect(h.insertContent.mock.calls[0][2]).toBe(0);
  });

  it('refuses a session that is not the caller\'s as not_found, and one with no analysis as empty, creating nothing', async () => {
    h.load.mockResolvedValueOnce({ error: "That conversation doesn't exist or isn't yours to turn into a paper." });
    expect(await createPaperFromSession(input)).toMatchObject({ ok: false, reason: 'not_found' });
    h.load.mockResolvedValueOnce({ error: 'This conversation has no finished analysis yet.' });
    expect(await createPaperFromSession(input)).toMatchObject({ ok: false, reason: 'empty' });
    expect(h.createPaper).not.toHaveBeenCalled();
  });

  it('refuses text over the paper limit, pointing at a summary, before reading any block, creating nothing', async () => {
    h.messages = [
      { id: 'm1', role: 'user', content: 'Q' },
      { id: 'm2', role: 'assistant', content: 'x'.repeat(MAX_SESSION_PAPER_TEXT + 1) },
    ];
    const res = await createPaperFromSession(input);
    expect(res).toMatchObject({ ok: false, reason: 'too_long', error: expect.stringContaining('summary') });
    expect(h.sessionBlocks).not.toHaveBeenCalled();
    expect(h.createPaper).not.toHaveBeenCalled();
  });

  it("refuses the agent's own text over the limit too", async () => {
    expect(await createPaperFromSession({ ...input, markdown: 'x'.repeat(MAX_SESSION_PAPER_TEXT + 1) })).toMatchObject({ ok: false, reason: 'too_long' });
    expect(h.createPaper).not.toHaveBeenCalled();
  });

  it("leaves out the question being asked now and any no run answered: the messages after the last reply", async () => {
    h.messages = [...h.messages, { id: 'm5', role: 'user', content: 'Turn this into a paper' }, { id: 'm6', role: 'user', content: 'and share it' }];
    await createPaperFromSession(input);
    expect(inserted().join('\n')).not.toMatch(/Turn this into a paper|share it/);
    expect(inserted().at(-1)).toBe('[Split]');
  });

  it('leaves out a steer a run refused, and keeps one it took', async () => {
    h.messages = [
      { id: 'm1', role: 'user', content: 'Revenue?' },
      { id: 'm2', role: 'user', content: 'refused steer', steerStatus: 'discarded' },
      { id: 'm3', role: 'user', content: 'taken steer', steerStatus: 'delivered' },
      { id: 'm4', role: 'assistant', content: 'Answer' },
    ];
    h.sessionBlocks.mockResolvedValue({ kept: [], dropped: 0, warnings: [] });
    await createPaperFromSession(input);
    expect(inserted()).toEqual(['> Revenue?\n\n> taken steer\n\nAnswer']);
  });

  it("leaves out a plan edit the app posted as a steer, taken or not: the user didn't write it", async () => {
    h.messages = [
      { id: 'm1', role: 'user', content: 'Revenue?' },
      { id: 'm2', role: 'user', content: 'The user revised the plan: added a step.\nWork from this version:\n1. x', steerStatus: 'injected', steerKind: 'plan_revision' },
      { id: 'm3', role: 'user', content: 'The user revised the plan.\nWork from this version:\n1. y', steerStatus: 'pending', steerKind: 'plan_revision' },
      { id: 'm4', role: 'assistant', content: 'Answer' },
    ];
    h.sessionBlocks.mockResolvedValue({ kept: [], dropped: 0, warnings: [] });
    await createPaperFromSession(input);
    expect(inserted()).toEqual(['> Revenue?\n\nAnswer']);
  });

  it("reads only this session's messages, and of their metadata only the steer's status and kind", async () => {
    await createPaperFromSession(input);
    const { fields, where } = h.messagesQuery!;
    expect(Object.keys(fields)).toEqual(['id', 'role', 'content', 'createdByUserId', 'createdAt', 'steerStatus', 'steerKind']);
    expect(Object.values(fields).slice(5).map((f) => sqlOf(f as SQL).sql)).toEqual([`"app"."messages"."metadata"->'steer'->>'status'`, `"app"."messages"."metadata"->'steer'->>'kind'`]);
    expect(sqlOf(where!)).toEqual({ sql: '"app"."messages"."session_id" = $1', params: [SESSION], typings: expect.anything() });
  });

  it('orders messages by time, then by id, so an older fork\'s messages (one timestamp) read the same every time', async () => {
    await createPaperFromSession(input);
    expect(h.messagesQuery!.orderBy!.map((o) => sqlOf(o).sql)).toEqual(['"app"."messages"."created_at" asc', '"app"."messages"."id" asc']);
  });

  it("keeps a collaborator's turn and warns that their reply went in without its charts", async () => {
    // m4 answered a collaborator's run: its charts aren't the owner's to publish, so the kit never got them.
    h.load.mockResolvedValue(found([{ query: 'select 1' }], ['m4', 'not-in-conversation']));
    h.sessionBlocks.mockResolvedValue({ kept: [kept(0, 'm2', 'Revenue', 'select 1')], dropped: 0, warnings: [] });
    const res = await createPaperFromSession(input);
    expect(inserted()).toEqual(['> What was revenue?\n> By region.\n\nRevenue was $4M.', '[Revenue]', '> Break it down\n\nHere is the split.']);
    expect(res).toMatchObject({ ok: true, warnings: ['1 reply from collaborators went in without its charts and story blocks, which are theirs to publish.'] });

    h.load.mockResolvedValue(found([{ query: 'select 1' }], ['m2', 'm4']));
    h.sessionBlocks.mockResolvedValue({ kept: [], dropped: 0, warnings: [] });
    expect(await createPaperFromSession(input)).toMatchObject({ warnings: ['2 replies from collaborators went in without their charts and story blocks, which are theirs to publish.'] });
  });

  // No run of the fork made them, so they were dropped unsaid.
  it('warns that the charts and story blocks a fork copied were left out, counting them', async () => {
    h.forkedFrom = 'source-session';
    h.copied = 1;
    expect(await createPaperFromSession(input)).toMatchObject({
      ok: true,
      warnings: ["1 chart or story block copied from the conversation this one was forked from was left out: a paper takes only the charts and story blocks this conversation's own analyses made."],
    });
    // The agent's own text leaves the copied charts out too. A fresh kit result: the first call's warnings array was added to.
    h.copied = 3;
    h.sessionBlocks.mockResolvedValue({ kept: [], dropped: 0, warnings: [] });
    expect(await createPaperFromSession({ ...input, markdown: '# Findings' })).toMatchObject({ warnings: [expect.stringMatching(/^3 charts or story blocks copied .* were left out/)] });
  });

  it("counts only this fork's charts and story blocks with a reply, older than its first run", async () => {
    h.forkedFrom = 'source-session';
    await createPaperFromSession(input);
    expect(sqlOf(h.copiedQuery!)).toEqual({
      sql: '("app"."artifacts"."session_id" = $1 and "app"."artifacts"."message_id" is not null and "app"."artifacts"."type" in ($2, $3) and "app"."artifacts"."created_at" < (select min("app"."runs"."created_at") from "app"."runs" where ("app"."runs"."session_id" = $4 and "app"."runs"."org_id" = $5)))',
      params: [SESSION, 'chart', 'block', SESSION, 'org'],
      typings: expect.anything(),
    });
  });

  it("doesn't count copies, or warn, for a conversation that isn't a fork", async () => {
    h.copied = 2;
    expect(await createPaperFromSession(input)).toMatchObject({ ok: true, warnings: [] });
    expect(h.copiedQuery).toBeNull();
  });

  it("doesn't warn for a fork whose source had no charts", async () => {
    h.forkedFrom = 'source-session';
    expect(await createPaperFromSession(input)).toMatchObject({ ok: true, warnings: [] });
  });

  it("doesn't look for collaborators' replies when the agent wrote the text", async () => {
    const loaded = found([{ query: 'select 1' }], ['m4']);
    h.load.mockResolvedValue(loaded);
    expect(await createPaperFromSession({ ...input, markdown: '# Findings' })).toMatchObject({ ok: true, warnings: [] });
    expect(loaded.collaboratorReplies).not.toHaveBeenCalled();
  });

  it('skips a message with no text (an image-only question) rather than quote nothing', async () => {
    h.messages = [
      { id: 'm1', role: 'user', content: '  ' },
      { id: 'm2', role: 'assistant', content: 'I see a chart.' },
    ];
    h.sessionBlocks.mockResolvedValue({ kept: [], dropped: 0, warnings: [] });
    await createPaperFromSession(input);
    expect(inserted()).toEqual(['I see a chart.']);
  });

  it('closes a code fence a reply left open, so the text after it is not code', async () => {
    h.messages = [
      { id: 'm1', role: 'user', content: 'Query?' },
      { id: 'm2', role: 'assistant', content: 'Run:\n\n```sql\nselect 1' },
      { id: 'm3', role: 'user', content: 'Next' },
      { id: 'm4', role: 'assistant', content: 'Closed:\n\n~~~\nx\n~~~\n\nand ```js\nnot a fence start' },
    ];
    h.sessionBlocks.mockResolvedValue({ kept: [], dropped: 0, warnings: [] });
    await createPaperFromSession(input);
    expect(inserted()).toEqual(['> Query?\n\nRun:\n\n```sql\nselect 1\n```\n\n> Next\n\nClosed:\n\n~~~\nx\n~~~\n\nand ```js\nnot a fence start']);
  });

  it('uses the conversation when the agent text renders to nothing', async () => {
    await createPaperFromSession({ ...input, markdown: '<!-- nothing -->' });
    expect(h.createPaper.mock.calls[0][0].markdown).toContain('> What was revenue?');
  });

  it('refuses a chat with no text and no blocks, creating nothing', async () => {
    h.messages = [];
    h.sessionBlocks.mockResolvedValue({ kept: [], dropped: 0, warnings: [] });
    expect(await createPaperFromSession(input)).toMatchObject({ ok: false, reason: 'empty' });
    expect(h.createPaper).not.toHaveBeenCalled();
  });

  it('reads the org connections only when a chart has SQL, and tells when it could not', async () => {
    h.load.mockResolvedValue(found([{ query: null }]));
    await createPaperFromSession(input);
    expect(h.connections).not.toHaveBeenCalled();
    expect(h.sessionBlocks.mock.calls[0][1]).toEqual([]);

    h.load.mockResolvedValue(found([{ query: 'select 1' }]));
    h.connections.mockRejectedValue(new Error('down'));
    await createPaperFromSession(input);
    expect(h.sessionBlocks.mock.calls[1][1]).toBeNull();
  });

  it('caps the blocks at the paper limit of 40 and carries the kit\'s warnings and dropped count', async () => {
    h.sessionBlocks.mockResolvedValue({ kept: [kept(0, 'm2', 'Revenue')], dropped: 3, warnings: ['"Old" was left out: bad'] });
    const res = await createPaperFromSession(input);
    expect(h.sessionBlocks.mock.calls[0][2]).toBe(40);
    expect(res).toMatchObject({ ok: true, dropped: 3, warnings: ['"Old" was left out: bad', '3 older chart or story blocks were left out: a paper takes 40.'] });
  });

  it('warns when charts were left out for want of room', async () => {
    h.sessionBlocks.mockResolvedValue({ kept: [kept(0, 'm2', 'Revenue')], dropped: 1, warnings: [] });
    expect(await createPaperFromSession(input)).toMatchObject({ ok: true, dropped: 1, warnings: ['1 older chart or story block was left out: a paper takes 40.'] });
    h.sessionBlocks.mockResolvedValue({ kept: [kept(0, 'm2', 'Revenue')], dropped: 3, warnings: [] });
    expect(await createPaperFromSession(input)).toMatchObject({ warnings: ['3 older chart or story blocks were left out: a paper takes 40.'] });
  });

  it("lists only charts as snapshots: a story block never has SQL", async () => {
    const story = { index: 1, messageId: 'm4', title: 'KPIs', block: { kind: 'story' as const, story: {} } };
    h.sessionBlocks.mockResolvedValue({ kept: [kept(0, 'm2', 'Revenue'), story], dropped: 0, warnings: [] });
    expect(await createPaperFromSession(input)).toMatchObject({ ok: true, blocks: 2, refreshable: 0, snapshotOnly: ['Revenue'] });
  });

  it('says when older analyses were not read', async () => {
    h.load.mockResolvedValue({ ...found(), olderRunsLeftOut: true });
    const res = await createPaperFromSession(input);
    expect(res).toMatchObject({ ok: true, warnings: [expect.stringContaining('older ones were left out')] });
  });

  it('keeps the paper and warns, naming each block or text that failed to go in, and counts only what did', async () => {
    h.insertContent.mockResolvedValue({
      blocksAdded: 1,
      errors: [
        { at: 'from_session[0]', error: 'Too big.' },
        { at: 'text[2]', error: 'Odd text.' },
      ],
    });
    const res = await createPaperFromSession(input);
    expect(res).toMatchObject({ ok: true, blocks: 1, refreshable: 0, snapshotOnly: ['Split'] });
    if (!res.ok) throw new Error();
    expect(res.warnings).toEqual(['"Revenue" was not inserted: Too big.', 'Part of the text was not inserted: Odd text.']);
  });

  describe('a drill-down from a dashboard chart', () => {
    const source = { dashboard_id: 'dash-1', dashboard_title: 'Revenue [FY]', widget_id: 'w1', widget_title: 'MRR *by* plan' };
    const seedChart = { id: 'seed-a', messageId: 's0', type: 'chart', title: 'MRR by plan', query: 'select mrr', queryParams: null, rows: 12 };
    const asGiven = { id: 'seed-a', messageId: 's0', type: 'chart', title: 'MRR by plan', query: 'select mrr', queryParams: null };
    beforeEach(() => {
      h.messages = [
        { id: 's0', role: 'assistant', content: 'Loaded dashboard context…\n\n<details open>\n<summary>SQL definition</summary>\n\n```sql\nselect mrr\n```\n\n</details>\n\n```json\n{ "raw": true }\n```' },
        { id: 'm1', role: 'user', content: 'Why did Pro dip?' },
        { id: 'm2', role: 'assistant', content: 'Churn in October.' },
      ];
      h.seedSource = source;
      h.seedCharts = [seedChart];
      h.load.mockResolvedValue(found([{ query: 'select 1' }]));
      h.sessionBlocks.mockResolvedValue({ kept: [kept(0, 's0', 'MRR by plan', 'select mrr'), kept(1, 'm2', 'Churn', 'select 1')], dropped: 0, warnings: [] });
    });

    it("opens with a line naming the chart and its dashboard in place of the seed's SQL and raw JSON, then the chart", async () => {
      const made = await createPaperFromSession({ ...input, appUrl: 'https://q.example' });
      expect(inserted()).toEqual([
        'From **MRR \\*by\\* plan** on the [Revenue \\[FY\\]](https://q.example/dashboard/dash-1) dashboard.',
        '[MRR by plan]',
        '> Why did Pro dip?\n\nChurn in October.',
        '[Churn]',
      ]);
      expect(made).toMatchObject({ ok: true, blocks: 2, refreshable: 2 });
    });

    it("gives the kit the seed's charts first, oldest, so they're the first left out for want of room", async () => {
      await createPaperFromSession(input);
      expect(h.sessionBlocks.mock.calls[0][0].artifacts).toEqual([asGiven, { query: 'select 1' }]);
      expect(sqlOf(h.seedChartsQuery!)).toEqual({
        sql: '("app"."artifacts"."session_id" = $1 and "app"."artifacts"."message_id" = $2 and "app"."artifacts"."type" = $3)',
        params: [SESSION, 's0', 'chart'],
        typings: expect.anything(),
      });
    });

    it("reads the org connections for a seed chart's SQL even when no run's chart has any", async () => {
      h.load.mockResolvedValue(found([]));
      await createPaperFromSession(input);
      expect(h.connections).toHaveBeenCalled();
    });

    it('keeps the seed chart beside the agent\'s own text', async () => {
      await createPaperFromSession({ ...input, markdown: '# Findings' });
      expect(h.sessionBlocks.mock.calls[0][0].artifacts[0]).toEqual(asGiven);
      expect(inserted()).toEqual(['# Findings', '[MRR by plan]', '[Churn]']);
    });

    it("doesn't warn that a forked drill-down's seed chart was left out: it went in", async () => {
      h.forkedFrom = 'source-session';
      h.copied = 1;
      expect(await createPaperFromSession(input)).toMatchObject({ ok: true, warnings: [] });
      h.copied = 3;
      expect(await createPaperFromSession(input)).toMatchObject({ warnings: [expect.stringMatching(/^2 charts or story blocks copied/)] });
    });

    // The seed ran at QUERY_MAX_LIMIT; Refresh runs at QUERY_DEFAULT_LIMIT, which sessionBlock would take as a snapshot.
    it('gives a seed chart with fewer rows than Refresh returns the default limit, so it keeps its SQL, and leaves a fuller one as it ran', async () => {
      h.seedCharts = [
        { ...seedChart, queryParams: { limit: 1000 }, rows: 499 },
        { ...seedChart, id: 'seed-b', queryParams: { limit: 1000 }, rows: 500 },
        { ...seedChart, id: 'seed-c', queryParams: { limit: 1000 }, rows: null },
        { ...seedChart, id: 'seed-d', query: null, queryParams: { limit: 1000 }, rows: 3 },
      ];
      await createPaperFromSession(input);
      expect(h.sessionBlocks.mock.calls[0][0].artifacts.slice(0, 4).map((a: { id: string; queryParams: unknown }) => [a.id, a.queryParams])).toEqual([
        ['seed-a', { limit: 500 }],
        ['seed-b', { limit: 1000 }],
        ['seed-c', { limit: 1000 }],
        ['seed-d', { limit: 1000 }],
      ]);
    });

    it("links the dashboard on the app's own host when the caller gave none, and keeps a title on one line", async () => {
      h.seedSource = { ...source, widget_title: 'MRR\n# not a heading ~~x~~ &amp;' };
      await createPaperFromSession(input);
      expect(inserted()[0]).toMatch(/^From \*\*MRR # not a heading \\~\\~x\\~\\~ \\&amp;\*\* on the \[Revenue \\\[FY\\\]\]\(https?:\/\/[^/]+\/dashboard\/dash-1\) dashboard\.$/);
    });

    it('reads no seed charts, and leaves the first message as it is, when the chat is no drill-down', async () => {
      h.seedSource = null;
      await createPaperFromSession(input);
      expect(h.seedChartsQuery).toBeNull();
      expect(inserted()[0]).toContain('Loaded dashboard context');
    });
  });

  // Long chats made huge papers; pick the questions, and query drafts the text.
  describe('picking questions', () => {
    beforeEach(() => {
      h.messages = [
        { id: 'm1', role: 'user', content: 'What was revenue?' },
        { id: 'm2', role: 'assistant', content: 'Revenue was $4M.' },
        { id: 'm3', role: 'user', content: 'Break it down' },
        { id: 'm3b', role: 'user', content: 'by region', steerStatus: 'delivered' },
        { id: 'm4', role: 'assistant', content: 'Here is the split.' },
        { id: 'm5', role: 'user', content: 'And churn?' },
        { id: 'm6', role: 'assistant', content: 'Churn is 2%.' },
      ];
      h.load.mockResolvedValue(found([
        { id: 'a', messageId: 'm2', query: 'select 1' },
        { id: 'b', messageId: 'm4', query: 'select 2' },
        { id: 'c', messageId: 'm4', query: null },
        { id: 'd', messageId: null, query: null },
      ] as never));
    });

    it('lists each question once, with a steer sent while it ran in its turn, and the blocks its replies made', async () => {
      expect(await listSessionTurns(input)).toEqual({
        ok: true,
        turns: [
          { id: 'm1', question: 'What was revenue?', blocks: 1 },
          { id: 'm3', question: 'Break it down', blocks: 2 },
          { id: 'm5', question: 'And churn?', blocks: 0 },
        ],
      });
    });

    it('lists a question on one line, cut, and refuses as the paper does', async () => {
      h.messages = [{ id: 'm1', role: 'user', content: `Long\n${'x'.repeat(300)}` }, { id: 'm2', role: 'assistant', content: 'A' }];
      const listed = await listSessionTurns(input);
      if (!listed.ok) throw new Error();
      expect(listed.turns[0].question).toMatch(/^Long x+…$/);
      expect(listed.turns[0].question).toHaveLength(200);
      h.load.mockResolvedValueOnce({ error: "That conversation doesn't exist or isn't yours to turn into a paper." });
      expect(await listSessionTurns(input)).toMatchObject({ ok: false, reason: 'not_found' });
    });

    it('keeps only the picked turns: their text, and only their blocks go to the kit', async () => {
      h.sessionBlocks.mockResolvedValue({ kept: [kept(0, 'm4', 'Split')], dropped: 0, warnings: [] });
      await createPaperFromSession({ ...input, turns: ['m3', 'nope'] });
      expect(h.sessionBlocks.mock.calls[0][0].artifacts.map((a: { id: string }) => a.id)).toEqual(['b', 'c']);
      expect(inserted()).toEqual(['> Break it down\n\n> by region\n\nHere is the split.', '[Split]']);
    });

    // Review of #941: a reply that is only a chart has no text, and dropping it dropped its chart from a pick.
    it("keeps the chart of a picked reply that has no text, and that reply's place in its turn", async () => {
      h.messages = [
        { id: 'm1', role: 'user', content: 'What was revenue?' },
        { id: 'm2', role: 'assistant', content: '' },
        { id: 'm3', role: 'user', content: 'And churn?' },
        { id: 'm4', role: 'assistant', content: 'Churn is 2%.' },
      ];
      h.load.mockResolvedValue(found([{ id: 'a', messageId: 'm2', query: 'select 1' }] as never));
      h.sessionBlocks.mockResolvedValue({ kept: [kept(0, 'm2', 'Revenue')], dropped: 0, warnings: [] });
      expect(await listSessionTurns(input)).toMatchObject({ turns: [{ id: 'm1', blocks: 1 }, { id: 'm3', blocks: 0 }] });
      await createPaperFromSession({ ...input, turns: ['m1'] });
      expect(h.sessionBlocks.mock.calls[0][0].artifacts.map((a: { id: string }) => a.id)).toEqual(['a']);
      expect(inserted()).toEqual(['> What was revenue?', '[Revenue]']);
    });

    it("labels a turn by its first words, when it opens with an image alone", async () => {
      h.messages = [
        { id: 'm1', role: 'user', content: '' },
        { id: 'm1b', role: 'user', content: 'What is this chart?' },
        { id: 'm2', role: 'assistant', content: 'MRR.' },
      ];
      expect(await listSessionTurns(input)).toMatchObject({ turns: [{ id: 'm1', question: 'What is this chart?' }] });
    });

    it('refuses a pick with no question of this conversation, creating nothing', async () => {
      expect(await createPaperFromSession({ ...input, turns: ['nope'] })).toMatchObject({ ok: false, reason: 'empty', error: expect.stringContaining('Pick at least one') });
      expect(await createPaperFromSession({ ...input, turns: [] })).toMatchObject({ ok: false, reason: 'empty' });
      expect(h.createPaper).not.toHaveBeenCalled();
    });

    it("keeps a drill-down's seed, before the first question, whatever is picked", async () => {
      h.messages = [{ id: 's0', role: 'assistant', content: 'seed' }, ...h.messages];
      h.sessionBlocks.mockResolvedValue({ kept: [], dropped: 0, warnings: [] });
      await createPaperFromSession({ ...input, turns: ['m5'] });
      expect(inserted()).toEqual(['seed\n\n> And churn?\n\nChurn is 2%.']);
      expect(await listSessionTurns(input)).toMatchObject({ turns: [{ id: 'm1' }, { id: 'm3' }, { id: 'm5' }] });
    });
  });

  describe('drafted by query', () => {
    const draft = { focus: 'the split, for execs' };

    it('puts in only the blocks, copies the turns into the paper chat as text, and starts the draft there', async () => {
      const made = await createPaperFromSession({ ...input, appUrl: 'https://q.example', draft });
      expect(h.createPaper).toHaveBeenCalledWith({ userId: USER, orgId: 'org', title: 'Q3 revenue', markdown: undefined });
      expect(inserted()).toEqual(['[Revenue]', '[Split]']);
      expect(h.inserted.map((r) => [r.sessionId, r.role, r.content, r.metadata])).toEqual([
        ['paper-session', 'user', 'What was revenue?\nBy region.', null],
        ['paper-session', 'assistant', 'Revenue was $4M.', null],
        ['paper-session', 'user', 'Break it down', null],
        ['paper-session', 'assistant', 'Here is the split.', null],
      ]);
      expect(h.startRun).toHaveBeenCalledWith({
        paper: expect.objectContaining({ id: 'paper-1' }),
        user: { id: USER, email: 'owner@example.com' },
        orgId: 'org',
        message: draftRequest('the split, for execs'),
        appUrl: 'https://q.example',
        draft: true,
        history: [
          { role: 'user', content: 'What was revenue?\nBy region.' },
          { role: 'assistant', content: 'Revenue was $4M.' },
          { role: 'user', content: 'Break it down' },
          { role: 'assistant', content: 'Here is the split.' },
        ],
      });
      expect(made).toMatchObject({ ok: true, blocks: 2, draftRunId: 'run-1', warnings: [] });
    });

    // Seen in a local run: with the reply left out, its question read as unanswered and the draft couldn't tie the chart to it.
    it('copies a reply with no text as a note naming its charts, and leaves out one that made none', async () => {
      h.messages = [
        { id: 'm1', role: 'user', content: 'What was revenue?' },
        { id: 'm2', role: 'assistant', content: '  ' },
        { id: 'm2b', role: 'assistant', content: '' },
        { id: 'm3', role: 'user', content: 'Break it down' },
        { id: 'm4', role: 'assistant', content: 'Here is the split.' },
      ];
      await createPaperFromSession({ ...input, draft: {} });
      const said = ['What was revenue?', '(Answered with "Revenue", now in this paper.)', 'Break it down', 'Here is the split.'];
      expect(h.inserted.map((r) => r.content)).toEqual(said);
      expect(h.startRun.mock.calls[0][0].history.map((m: { content: string }) => m.content)).toEqual(said);
      expect(inserted()).toEqual(['[Revenue]', '[Split]']);
    });

    it('asks for a TL;DR-first draft, with the focus when there is one', () => {
      expect(draftRequest()).toMatch(/^Draft this paper from our conversation above: a TL;DR first/);
      expect(draftRequest('  ')).toBe(draftRequest());
      expect(draftRequest('churn')).toBe(`${draftRequest()}\n\nFocus on: churn`);
    });

    it('makes an empty paper to draft into when the turns saved no blocks', async () => {
      h.sessionBlocks.mockResolvedValue({ kept: [], dropped: 0, warnings: [] });
      expect(await createPaperFromSession({ ...input, draft: {} })).toMatchObject({ ok: true, blocks: 0, draftRunId: 'run-1' });
      expect(h.insertContent).not.toHaveBeenCalled();
    });

    it("falls back to the questions and replies as text when no run can start, saying why, and starts none", async () => {
      h.refusal.mockResolvedValue('No LLM is set up.');
      const made = await createPaperFromSession({ ...input, draft });
      expect(inserted()[0]).toContain('> What was revenue?');
      expect(h.startRun).not.toHaveBeenCalled();
      expect(h.inserted).toEqual([]);
      expect(made).toMatchObject({ ok: true, warnings: [expect.stringContaining('No LLM is set up.')] });
      expect(made).not.toHaveProperty('draftRunId');
    });

    it('keeps the paper and says so when the draft run fails to start', async () => {
      h.startRun.mockResolvedValue({ error: 'Too many runs.' });
      const made = await createPaperFromSession({ ...input, draft });
      expect(made).toMatchObject({ ok: true, warnings: [expect.stringMatching(/couldn't start drafting it: Too many runs\. Ask query/)] });
      expect(made).not.toHaveProperty('draftRunId');
    });

    it("drafts nothing when the agent gave its own text", async () => {
      await createPaperFromSession({ ...input, markdown: '# Findings', draft });
      expect(h.refusal).not.toHaveBeenCalled();
      expect(h.startRun).not.toHaveBeenCalled();
      expect(inserted()).toEqual(['# Findings', '[Revenue]', '[Split]']);
    });
  });

  it('builds the kit as the owner, and inserts with the checked block context on the connections it read', async () => {
    await createPaperFromSession({ ...input, appUrl: 'https://q.example' });
    expect(h.kit).toHaveBeenCalledWith({ userId: USER, orgId: 'org', author: 'owner@example.com', appUrl: 'https://q.example', lostAnchorHint: '.' });
    expect(h.checkBlocks).toHaveBeenCalledWith([], 'direct', undefined, expect.any(Function), [{ id: 'wh', default: true }]);
    expect(h.insertContent.mock.calls[0][3]).toEqual({ ctx: true });
  });
});
