import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: async () => null }));

/**
 * GET /api/share against a real, migrated Postgres, opened signed
 * out: the body is the share page's whitelist. A message whose metadata holds
 * uploaded files and images, tool steps, connection ids and a Slack channel
 * comes back as its text only, and the owner's id, the artifacts' comments
 * and reactions and the commenter's email are not in it. Runs only with
 * SHARE_LINK_DB_TESTS=1 and a database.
 */
describe.runIf(process.env.SHARE_LINK_DB_TESTS === '1')('GET /api/share against Postgres', async () => {
  const { db, getPool, getLockPool } = await import('@/lib/db');
  const { eq } = await import('drizzle-orm');
  const { artifactComments, artifactReactions, artifacts, messages, organizations, profiles, sessions, shareLinks } = await import('@/lib/db/schema');
  const { GET } = await import('./route');

  const run = crypto.randomUUID().slice(0, 8);
  const commenterEmail = `share-dto-commenter-${run}@example.test`;
  const profileIds: string[] = [];
  let orgId = '';
  let ownerId = '';
  let sessionId = '';
  let shareId = '';

  beforeAll(async () => {
    const [owner, commenter] = await db
      .insert(profiles)
      .values([{ email: `share-dto-owner-${run}@example.test` }, { email: commenterEmail }])
      .returning({ id: profiles.id });
    profileIds.push(owner.id, commenter.id);
    ownerId = owner.id;
    [{ id: orgId }] = await db.insert(organizations).values({ slug: `share-dto-${run}`, name: 'Share DTO' }).returning({ id: organizations.id });
    [{ id: sessionId }] = await db.insert(sessions).values({ orgId, userId: owner.id, title: 'Signups review' }).returning({ id: sessions.id });
    const [question, reply] = await db
      .insert(messages)
      .values([
        {
          sessionId,
          role: 'user',
          content: 'Why did signups drop?',
          createdByUserId: owner.id,
          metadata: {
            images: [{ id: 'i1', base64: 'iVBORw0KGgoSECRETIMAGE', mediaType: 'image/png', name: 'chart.png' }],
            files: [{ id: 'f1', content: 'JVBERi0xLjSECRETFILE', mediaType: 'application/pdf', encoding: 'base64', name: 'board.pdf' }],
            connection_ids: ['conn-secret'],
            slack_reply: { channel: 'C-SECRET', thread_ts: '1.2' },
          },
        },
        {
          sessionId,
          role: 'assistant',
          content: 'They fell by twelve percent.',
          metadata: {
            toolActivities: [
              { id: 't1', toolName: 'run_sql', label: 'Running SQL', status: 'done' },
              { id: 'n1', toolName: 'user_note', label: 'also by region', status: 'done', senderEmail: 'note-sender@acme.com' },
            ],
            connection_id: null,
            statement_connections: [{ sql: 'select secret_sql', connection: 'conn-secret' }],
            query_sources: [{ connection: 'conn-secret', queries: 1 }],
          },
        },
      ])
      .returning({ id: messages.id });
    const [chart] = await db
      .insert(artifacts)
      .values({
        sessionId,
        messageId: reply.id,
        type: 'chart',
        title: 'Weekly signups',
        data: { type: 'line', xAxis: 'week', yAxis: 'n', data: [{ week: '2026-11-23', n: 3 }] } as never,
        query: 'select secret_sql',
        connectionId: 'conn-secret',
      })
      .returning({ id: artifacts.id });
    await db.insert(artifactComments).values({ artifactId: chart.id, userId: commenter.id, content: 'Looks off' });
    await db.insert(artifactReactions).values({ artifactId: chart.id, userId: commenter.id, emoji: '👍' });
    await db.insert(artifactComments).values({ messageId: question.id, userId: commenter.id, content: 'Good question' });
    [{ id: shareId }] = await db.insert(shareLinks).values({ sessionId, createdBy: owner.id }).returning({ id: shareLinks.id });
  });

  afterAll(async () => {
    // Cascades to its messages, artifacts, comments, reactions and link (whose creator FK doesn't cascade).
    if (sessionId) await db.delete(sessions).where(eq(sessions.id, sessionId));
    for (const id of profileIds) await db.delete(profiles).where(eq(profiles.id, id));
    if (orgId) await db.delete(organizations).where(eq(organizations.id, orgId));
    await getPool().end();
    await getLockPool().end();
  });

  it("returns only what the share page renders", async () => {
    const res = await GET(new NextRequest(`http://localhost/api/share?id=${shareId}`));
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(Object.keys(body).sort()).toEqual(['artifacts', 'messages', 'session']);
    expect(body.session).toEqual({ id: sessionId, title: 'Signups review', created_at: expect.any(String) });
    expect(body.messages.map((m: Record<string, unknown>) => Object.keys(m).sort())).toEqual([
      ['content', 'created_at', 'id', 'role'],
      ['content', 'created_at', 'id', 'role'],
    ]);
    expect(body.messages.map((m: { role: string; content: string }) => [m.role, m.content])).toEqual([
      ['user', 'Why did signups drop?'],
      ['assistant', 'They fell by twelve percent.'],
    ]);
    expect(body.artifacts).toEqual([
      {
        id: expect.any(String),
        message_id: body.messages[1].id,
        type: 'chart',
        title: 'Weekly signups',
        data: { type: 'line', xAxis: 'week', yAxis: 'n', data: [{ week: '2026-11-23', n: 3 }] },
        created_at: expect.any(String),
      },
    ]);

    const text = JSON.stringify(body);
    for (const secret of ['SECRETIMAGE', 'SECRETFILE', 'run_sql', 'note-sender@acme.com', 'secret_sql', 'conn-secret', 'C-SECRET', ownerId, commenterEmail, profileIds[1], 'Looks off', 'Good question', '👍']) {
      expect(text).not.toContain(secret);
    }
  });
});
