import { describe, expect, it } from 'vitest';
import type { artifacts, messages, sessions } from '@/lib/db/schema';
import { toPublicShareDTO } from './public-share-dto';

/**
 * GET /api/share's body: a whitelist of what /share/[id] renders.
 * Full rows go in, so each field the page does not render is pinned out.
 */

const OWNER = '22222222-2222-4222-8222-222222222222';
const CREATED = new Date('2026-12-01T10:00:00Z');

const session: typeof sessions.$inferSelect = {
  id: 's1',
  orgId: 'org-1',
  userId: OWNER,
  title: 'Signups',
  createdAt: CREATED,
  updatedAt: CREATED,
} as typeof sessions.$inferSelect;

const userMessage: typeof messages.$inferSelect = {
  id: 'm1',
  sessionId: 's1',
  role: 'user',
  content: 'Why did signups drop?',
  createdByUserId: OWNER,
  createdAt: CREATED,
  metadata: {
    images: [{ id: 'i1', base64: 'iVBORw0KGgoSECRETIMAGE', mediaType: 'image/png', name: 'chart.png' }],
    files: [{ id: 'f1', content: 'JVBERi0xLjSECRETFILE', mediaType: 'application/pdf', encoding: 'base64', name: 'board.pdf' }],
    connection_ids: ['conn-secret'],
    slack_reply: { channel: 'C-SECRET', thread_ts: '1.2' },
  },
} as typeof messages.$inferSelect;

const reply: typeof messages.$inferSelect = {
  id: 'm2',
  sessionId: 's1',
  role: 'assistant',
  content: 'They fell 12%.',
  createdByUserId: null,
  createdAt: CREATED,
  metadata: {
    toolActivities: [
      { id: 't1', toolName: 'run_sql', label: 'Running SQL', status: 'done' },
      { id: 'n1', toolName: 'user_note', label: 'also by region', status: 'done', senderEmail: 'note-sender@acme.com' },
    ],
    connection_id: null,
    statement_connections: [{ sql: 'select secret_sql', connection: 'conn-secret' }],
    query_sources: [{ connection: 'conn-secret', queries: 1 }],
  },
} as typeof messages.$inferSelect;

const artifact: typeof artifacts.$inferSelect = {
  id: 'a1',
  sessionId: 's1',
  messageId: 'm2',
  type: 'chart',
  title: 'Signups',
  data: { type: 'line', xAxis: 'day', yAxis: 'n', data: [{ day: '2026-12-01', n: 3 }] },
  query: 'select secret_sql',
  queryParams: { limit: 1000 },
  connectionId: 'conn-secret',
  createdAt: CREATED,
} as unknown as typeof artifacts.$inferSelect;

describe('toPublicShareDTO', () => {
  const dto = toPublicShareDTO(session, [userMessage, reply], [artifact]);

  it('keeps only the session fields the page reads, not its owner', () => {
    expect(dto.session).toEqual({ id: 's1', title: 'Signups', created_at: CREATED });
  });

  it("keeps each message's id, role, content and time, not its metadata or author", () => {
    expect(dto.messages).toEqual([
      { id: 'm1', role: 'user', content: 'Why did signups drop?', created_at: CREATED },
      { id: 'm2', role: 'assistant', content: 'They fell 12%.', created_at: CREATED },
    ]);
  });

  it("shows a user message's picked @mention by name, without the teammate's email", () => {
    const mentioned = { ...userMessage, content: 'cc @[Jane Doe](jane@acme.com) on this' };
    const [shared] = toPublicShareDTO(session, [mentioned], []).messages;
    expect(shared.content).toBe('cc @Jane Doe on this');
  });

  // A pick of someone without a name is stored as "@email", and a title can be the first message's text.
  it("shows no teammate's email for a mention stored as an email, in a message or the title", () => {
    const mentioned = { ...userMessage, content: 'cc @jane@acme.com and @[Bob](bob@acme.com)' };
    const shared = toPublicShareDTO({ ...session, title: 'cc @jane@acme.com and @[Bob](bob@acme.com)' }, [mentioned, { ...reply, content: 'Asked jane@acme.com' }], []);
    expect(shared.messages[0].content).toBe('cc @jane and @Bob');
    expect(shared.session?.title).toBe('cc @jane and @Bob');
    // Only what the user wrote is rewritten: the agent's reply is its own text.
    expect(shared.messages[1].content).toBe('Asked jane@acme.com');
    expect(toPublicShareDTO({ ...session, title: null }, [], []).session?.title).toBeNull();
  });

  it("keeps what the page draws of an artifact, not its SQL or connection", () => {
    expect(dto.artifacts).toEqual([
      { id: 'a1', message_id: 'm2', type: 'chart', title: 'Signups', data: artifact.data, created_at: CREATED },
    ]);
  });

  it('has no comments or reactions, and none of the excluded values anywhere', () => {
    expect(Object.keys(dto).sort()).toEqual(['artifacts', 'messages', 'session']);
    const body = JSON.stringify(dto);
    for (const secret of ['SECRETIMAGE', 'SECRETFILE', 'conn-secret', 'C-SECRET', 'secret_sql', 'run_sql', 'note-sender@acme.com', OWNER, 'org-1', 'metadata']) {
      expect(body).not.toContain(secret);
    }
  });

  it("drops the SQL a chart's config holds, per grain and the aggregate's, keeping what the chart draws", () => {
    // A chat opened from a dashboard chart with grains or an aggregate stores the widget's config as data, and no query column (buildSeedArtifact).
    const seeded = {
      ...artifact,
      id: 'a2',
      query: null,
      connectionId: null,
      data: {
        type: 'line',
        xAxis: 'day',
        yAxis: 'n',
        data: [{ day: '2026-12-01', n: 3 }],
        granularity: {
          active: 'day',
          options: [
            { key: 'day', label: 'Daily', data: [{ day: '2026-12-01', n: 3 }], query: 'select grain_secret_sql' },
            { key: 'week', label: 'Weekly', data: [{ day: '2026-11-30', n: 9 }] },
          ],
        },
        aggregate: { label: 'Total', query: 'select aggregate_secret_sql', values: { n: 12 } },
      },
    } as unknown as typeof artifacts.$inferSelect;
    const [shared] = toPublicShareDTO(session, [], [seeded]).artifacts;
    const body = JSON.stringify(shared);
    expect(body).not.toContain('grain_secret_sql');
    expect(body).not.toContain('aggregate_secret_sql');
    expect(shared.data).toEqual({
      type: 'line',
      xAxis: 'day',
      yAxis: 'n',
      data: [{ day: '2026-12-01', n: 3 }],
      granularity: {
        active: 'day',
        options: [
          { key: 'day', label: 'Daily', data: [{ day: '2026-12-01', n: 3 }], has_query: true },
          { key: 'week', label: 'Weekly', data: [{ day: '2026-11-30', n: 9 }], has_query: false },
        ],
      },
      aggregate: { label: 'Total', values: { n: 12 } },
    });
  });

  it('answers a missing session as null', () => {
    expect(toPublicShareDTO(undefined, [], []).session).toBeNull();
  });
});
