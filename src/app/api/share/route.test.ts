import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { PgDialect } from 'drizzle-orm/pg-core';
import { getTableName, type SQL, type Table } from 'drizzle-orm';

/**
 * GET /api/share: a public link opens its session without sign-in, so the
 * link lookup is the whole grant. A suspended org's link answers exactly as an
 * unknown one, expired or not. The DB is mocked: the link lookup runs against
 * a fake that applies the query's own filters (as in mcp-server/tokens.test),
 * and every later select resolves to the next queued rows.
 */

const SHARE_ID = '55555555-5555-4555-8555-555555555555';
const UNKNOWN_ID = '77777777-7777-4777-8777-777777777777';
const SESSION_ID = '11111111-1111-4111-8111-111111111111';
const ACTIVE_ORG = `exists (select 1 from "app"."organizations" where "app"."organizations"."id" = "app"."sessions"."org_id" and "app"."organizations"."status" = 'active')`;
const JOIN = `"app"."sessions"."id" = "app"."share_links"."session_id"`;

interface LinkRow {
  id: string;
  expiresAt: Date | null;
  /** The org of the link's session is suspended. */
  suspended?: boolean;
  disabled?: boolean;
  removed?: boolean;
  transferred?: boolean;
}

const links: LinkRow[] = [];
const selectResults: unknown[][] = [];
const linkQueries: { where: { sql: string; params: unknown[] }; join?: string }[] = [];
/** Each select's table and the columns it asked for (undefined: every column). */
const selections: { table: string; columns?: string[] }[] = [];

vi.mock('@/lib/db', () => {
  const dialect = new PgDialect();
  const select = (fields?: Record<string, unknown>) => {
    let table: string | undefined;
    let where: SQL | undefined;
    const joins: SQL[] = [];
    const proxy: unknown = new Proxy(() => {}, {
      get(_t, prop) {
        if (prop === 'from') {
          return (t: Table) => {
            table = getTableName(t);
            selections.push({ table, columns: fields && Object.keys(fields) });
            return proxy;
          };
        }
        if (prop === 'innerJoin') return (_t2: Table, cond: SQL) => (joins.push(cond), proxy);
        if (prop === 'where') return (cond: SQL) => ((where = cond), proxy);
        if (prop === 'then') {
          return (resolve: (v: unknown) => void) => {
            if (table !== 'share_links') return resolve(selectResults.shift() ?? []);
            const w = dialect.sqlToQuery(where!);
            const joinSql = joins.map((j) => dialect.sqlToQuery(j).sql);
            const j = joinSql[0];
            const creatorJoined = joinSql.includes('"app"."profiles"."id" = "app"."share_links"."created_by"');
            linkQueries.push({ where: w, join: j });
            // The org filter only takes effect when it reaches the link's own session.
            const orgFiltered = w.sql.includes(ACTIVE_ORG) && j === JOIN;
            resolve(
              links
                .filter((l) => w.params.includes(l.id) && (!l.suspended || !orgFiltered))
                .filter((l) => !l.disabled || !(creatorJoined && w.sql.includes('"app"."profiles"."disabled_at" is null')))
                .filter((l) => !l.removed || !(creatorJoined && w.sql.includes('"app"."profiles"."removed_at" is null')))
                .filter((l) => !l.transferred || !w.sql.includes('"app"."sessions"."user_id" = "app"."share_links"."created_by"'))
                .map((l) => ({ id: l.id, sessionId: SESSION_ID, isActive: true, expiresAt: l.expiresAt })),
            );
          };
        }
        return () => proxy;
      },
    });
    return proxy;
  };
  return { db: { select } };
});
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: async () => null }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: vi.fn() }));

const { GET } = await import('./route');

const open = (id: string) => GET(new NextRequest(`http://localhost/api/share?id=${id}`));
const answer = async (id: string) => {
  const res = await open(id);
  return { status: res.status, body: await res.json() };
};
const YESTERDAY = new Date(Date.now() - 86_400_000);

beforeEach(() => {
  links.length = 0;
  selectResults.length = 0;
  linkQueries.length = 0;
  selections.length = 0;
});

describe('GET /api/share', () => {
  it.each(['disabled', 'removed', 'transferred'] as const)('rejects a legacy link whose creator is %s', async (state) => {
    links.push({ id: SHARE_ID, expiresAt: null, [state]: true });
    selectResults.push([{ id: SESSION_ID, title: 'Successor conversation', createdAt: null }], [{ id: 'm1', role: 'user', content: 'post-removal', createdAt: null }], []);
    expect(await answer(SHARE_ID)).toEqual({ status: 404, body: { error: 'Share link not found' } });
    expect(selections.map((s) => s.table)).toEqual(['share_links']);
  });

  it("looks the link up only in its session's active org", async () => {
    await open(SHARE_ID);
    const [{ where, join }] = linkQueries;
    expect(where.sql).toContain(ACTIVE_ORG);
    expect(join).toBe(JOIN);
    expect(where.params).toEqual(expect.arrayContaining([SHARE_ID]));
  });

  it("answers a suspended org's link as an unknown one", async () => {
    links.push({ id: SHARE_ID, expiresAt: null, suspended: true });
    const suspended = await answer(SHARE_ID);
    expect(suspended).toEqual(await answer(UNKNOWN_ID));
    expect(suspended).toEqual({ status: 404, body: { error: 'Share link not found' } });
  });

  it("answers a suspended org's expired link as an unknown one, not as expired", async () => {
    links.push({ id: SHARE_ID, expiresAt: YESTERDAY, suspended: true });
    expect(await answer(SHARE_ID)).toEqual({ status: 404, body: { error: 'Share link not found' } });
  });

  it("still answers an active org's expired link as expired", async () => {
    links.push({ id: SHARE_ID, expiresAt: YESTERDAY });
    expect(await answer(SHARE_ID)).toEqual({ status: 410, body: { error: 'Share link has expired' } });
  });

  it("opens an active org's live link", async () => {
    links.push({ id: SHARE_ID, expiresAt: null });
    selectResults.push(
      [{ id: SESSION_ID, userId: 'u1', title: 'Signups', createdAt: null, updatedAt: null }],
      [{ id: 'm1', sessionId: SESSION_ID, role: 'user', content: 'hi', metadata: null, createdAt: null }],
      [],
    );
    const res = await open(SHARE_ID);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.session).toMatchObject({ id: SESSION_ID, title: 'Signups' });
    expect(body.messages).toHaveLength(1);
  });

  it("returns only what the share page renders: no message metadata, owner id, comments, reactions or emails", async () => {
    links.push({ id: SHARE_ID, expiresAt: null });
    const at = '2026-12-01T10:00:00.000Z';
    // Full rows, as a select of every column would return them; then the
    // comments, reactions and commenter emails, should the route ask for them.
    selectResults.push(
      [{ id: SESSION_ID, orgId: 'org-1', userId: 'owner-1', title: 'Signups', createdAt: at, updatedAt: at }],
      [{
        id: 'm1', sessionId: SESSION_ID, role: 'user', content: 'hi', createdByUserId: 'owner-1', createdAt: at,
        metadata: {
          files: [{ id: 'f1', content: 'JVBERi0xLjSECRETFILE', mediaType: 'application/pdf', encoding: 'base64', name: 'board.pdf' }],
          images: [{ id: 'i1', base64: 'iVBORw0KGgoSECRETIMAGE', mediaType: 'image/png', name: 'chart.png' }],
          toolActivities: [
            { id: 't1', toolName: 'run_sql', label: 'Running SQL', status: 'done' },
            { id: 'n1', toolName: 'user_note', label: 'also by region', status: 'done', senderEmail: 'note-sender@acme.com' },
          ],
          statement_connections: [{ sql: 'select secret_sql', connection: 'conn-secret' }],
          slack_reply: { channel: 'C-SECRET', thread_ts: '1.2' },
        },
      }],
      [{ id: 'a1', sessionId: SESSION_ID, messageId: 'm1', type: 'chart', title: 'Chart', data: { type: 'line' }, query: 'select secret_sql', connectionId: 'conn-secret', createdAt: at }],
      [{ id: 'c1', artifactId: 'a1', messageId: null, userId: 'commenter-1', parentId: null, content: 'nice', createdAt: at, updatedAt: at }],
      [{ id: 'r1', artifactId: 'a1', messageId: null, userId: 'reactor-1', emoji: '+1', createdAt: at }],
      [{ id: 'commenter-1', email: 'commenter@acme.com' }],
    );
    const res = await open(SHARE_ID);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      session: { id: SESSION_ID, title: 'Signups', created_at: at },
      messages: [{ id: 'm1', role: 'user', content: 'hi', created_at: at }],
      artifacts: [{ id: 'a1', message_id: 'm1', type: 'chart', title: 'Chart', data: { type: 'line' }, created_at: at }],
    });
    const text = JSON.stringify(body);
    for (const secret of ['SECRETFILE', 'SECRETIMAGE', 'run_sql', 'secret_sql', 'conn-secret', 'C-SECRET', 'owner-1', 'commenter', 'reactor-1', '@acme.com']) {
      expect(text).not.toContain(secret);
    }
  });

  it('selects no message metadata, comments, reactions or profile columns', async () => {
    links.push({ id: SHARE_ID, expiresAt: null });
    selectResults.push([{ id: SESSION_ID, title: 'Signups', createdAt: null }], [], [{ id: 'a1' }]);
    await open(SHARE_ID);
    const read = Object.fromEntries(selections.filter((s) => s.table !== 'share_links').map((s) => [s.table, s.columns]));
    expect(read).toEqual({
      sessions: ['id', 'title', 'createdAt'],
      messages: ['id', 'role', 'content', 'createdAt'],
      artifacts: ['id', 'messageId', 'type', 'title', 'data', 'createdAt'],
    });
  });
});
