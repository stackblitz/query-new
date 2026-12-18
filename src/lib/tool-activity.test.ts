import { describe, it, expect } from 'vitest';
import type { ToolActivity } from '@/types';
import {
  applyToolEvent,
  applyUserNote,
  countToolActivities,
  finalizeToolActivities,
  groupToolActivities,
  summarizeToolActivities,
  SPAWN_RESULT_MAX_CHARS,
  toolActivityLabel,
  userNotes,
  type ToolEvent,
} from './tool-activity';

const fold = (events: ToolEvent[]): ToolActivity[] => events.reduce(applyToolEvent, [] as ToolActivity[]);
const use = (toolName: string, callId?: string, parentCallId?: string, toolInput?: Record<string, unknown>): ToolEvent =>
  ({ type: 'tool_use', toolName, callId, parentCallId, toolInput });
const result = (toolName: string, callId?: string, parentCallId?: string, toolResult?: unknown): ToolEvent =>
  ({ type: 'tool_result', toolName, callId, parentCallId, toolResult });

describe('applyToolEvent', () => {
  it('nests sub-agent calls under their spawn, even when parallel spawns interleave', () => {
    const tree = fold([
      use('spawn', 's1', undefined, { task: 'Profile ARR tables' }),
      use('spawn', 's2', undefined, { task: 'Profile usage tables' }),
      use('query_snowflake', 'q1', 's1', { sql: 'SELECT 1' }),
      use('describe_table', 'd1', 's2', { table: 'X' }),
      use('list_tables', 'l0'),
      result('describe_table', 'd1', 's2'),
      result('query_snowflake', 'q1', 's1'),
      result('spawn', 's1', undefined, 'ARR report'),
    ]);
    expect(tree.map((a) => a.id)).toEqual(['s1', 's2', 'l0']);
    expect(tree[0].label).toBe('Sub-agent: Profile ARR tables');
    expect(tree[0].children?.map((c) => [c.id, c.status])).toEqual([['q1', 'done']]);
    expect(tree[0]).toMatchObject({ status: 'done', result: 'ARR report' });
    expect(tree[1].children?.map((c) => [c.id, c.status])).toEqual([['d1', 'done']]);
    expect(tree[1].status).toBe('running');
    expect(tree[2].status).toBe('running');
  });

  it('matches results by call id, not by the newest same-name row', () => {
    const tree = fold([
      use('query_snowflake', 'a'),
      use('query_snowflake', 'b'),
      result('query_snowflake', 'a'),
    ]);
    expect(tree.map((x) => x.status)).toEqual(['done', 'running']);
  });

  it('falls back to the newest running same-name sibling for events without ids', () => {
    const tree = fold([use('query_snowflake'), use('query_snowflake'), result('query_snowflake')]);
    expect(tree.map((x) => x.status)).toEqual(['running', 'done']);
  });

  it('keeps an orphaned child visible at the top level', () => {
    const tree = fold([use('query_snowflake', 'q1', 'missing-spawn')]);
    expect(tree.map((a) => a.id)).toEqual(['q1']);
  });

  it('ignores replayed tool_use events and non-tool events', () => {
    const once = fold([use('spawn', 's1')]);
    expect(applyToolEvent(once, use('spawn', 's1'))).toBe(once);
    expect(applyToolEvent(once, { type: 'text' })).toBe(once);
  });

  it('marks a failed call as error with the message, at any depth', () => {
    const tree = fold([
      use('spawn', 's1'),
      use('query_snowflake', 'q1', 's1'),
      { ...result('query_snowflake', 'q1', 's1', 'Error: SQL compilation error'), toolIsError: true },
      { ...result('spawn', 's1', undefined, '[sub-agent timeout] after 600000ms'), toolIsError: true },
    ]);
    expect(tree[0].children?.[0]).toMatchObject({ status: 'error', errorMessage: 'SQL compilation error' });
    // A failed spawn carries its failure as the error, not as a report.
    expect(tree[0]).toMatchObject({ status: 'error', errorMessage: '[sub-agent timeout] after 600000ms' });
    expect(tree[0].result).toBeUndefined();
  });

  it('caps a stored sub-agent report', () => {
    const [spawn] = fold([use('spawn', 's1'), result('spawn', 's1', undefined, 'x'.repeat(SPAWN_RESULT_MAX_CHARS + 10))]);
    expect(spawn.result?.length).toBeLessThan(SPAWN_RESULT_MAX_CHARS + 20);
    expect(spawn.result).toMatch(/\[truncated\]$/);
  });
});

describe('the connection a SQL step names', () => {
  it('is kept on run_sql, describe_table and list_tables steps, old names included', () => {
    const tree = fold([
      use('run_sql', 'q1', undefined, { sql: 'SELECT 1', connection: 'finance' }),
      use('describe_table', 'd1', undefined, { table: 'T', connection: 'app_db' }),
      use('list_tables', 'l1', undefined, { connection: 'finance' }),
      use('query_snowflake', 'q2', undefined, { sql: 'SELECT 2', connection: 'app_db' }),
      result('run_sql', 'q1'),
    ]);
    expect(tree.map((a) => [a.id, a.connection])).toEqual([['q1', 'finance'], ['d1', 'app_db'], ['l1', 'finance'], ['q2', 'app_db']]);
    expect(tree[0].status).toBe('done');
  });

  it("isn't set without one: a single-connection org's calls, or list_tables over every connection", () => {
    const tree = fold([use('run_sql', 'q1', undefined, { sql: 'SELECT 1' }), use('list_tables', 'l1')]);
    expect(tree.every((a) => !('connection' in a))).toBe(true);
  });

  it.each([
    ['another tool', 'fetch_url', { url: 'https://x', connection: 'finance' }],
    ['a non-string', 'run_sql', { sql: 'SELECT 1', connection: 5 }],
    ['an id of the wrong shape', 'run_sql', { sql: 'SELECT 1', connection: 'Finance DB' }],
    ['an id past 40 characters', 'run_sql', { sql: 'SELECT 1', connection: `a${'b'.repeat(40)}` }],
  ])("isn't set for %s", (_case, tool, input) => {
    expect(fold([use(tool, 'c1', undefined, input)])[0]).not.toHaveProperty('connection');
  });

  it('accepts a 40-character id, the longest a connection id may be', () => {
    const id = `a${'b'.repeat(39)}`;
    expect(fold([use('run_sql', 'q1', undefined, { sql: 'SELECT 1', connection: id })])[0].connection).toBe(id);
  });
});

describe('finalizeToolActivities', () => {
  it('marks every level done so history never spins', () => {
    const tree = finalizeToolActivities(fold([use('spawn', 's1'), use('query_snowflake', 'q1', 's1')]));
    expect(tree[0].status).toBe('done');
    expect(tree[0].children?.[0].status).toBe('done');
  });

  it('keeps failures failed', () => {
    const tree = finalizeToolActivities(
      fold([use('spawn', 's1'), use('query_snowflake', 'q1', 's1'), { ...result('query_snowflake', 'q1', 's1'), toolIsError: true }]),
    );
    expect(tree[0].status).toBe('done');
    expect(tree[0].children?.[0].status).toBe('error');
  });
});

const a = (toolName: string, label: string, status: ToolActivity['status'] = 'done', id = label): ToolActivity =>
  ({ id, toolName, label, status });

describe('groupToolActivities', () => {
  it('collapses consecutive same-tool activities into one group', () => {
    const groups = groupToolActivities([
      a('memory', 'Memory: view'),
      a('describe_table', 'Describing table A'),
      a('describe_table', 'Describing table B'),
      a('describe_table', 'Describing table C', 'running'),
      a('query_snowflake', 'Running query SELECT 1', 'running'),
    ]);
    expect(groups.map((g) => g.items.length)).toEqual([1, 3, 1]);
    expect(groups[1].label).toBe('Describing 3 tables');
    expect(groups[1].status).toBe('running');
    expect(groups[1].doneCount).toBe(2);
    expect(groups[1].id).toBe('Describing table A');
  });

  it('keeps a single activity label untouched', () => {
    const [g] = groupToolActivities([a('describe_table', 'Describing table A')]);
    expect(g.label).toBe('Describing table A');
    expect(g.status).toBe('done');
  });

  it('does not merge the same tool across an interleaved call', () => {
    const groups = groupToolActivities([
      a('query_snowflake', 'q1'),
      a('memory', 'Memory: view'),
      a('query_snowflake', 'q2'),
    ]);
    expect(groups).toHaveLength(3);
  });

  it('never merges consecutive spawns', () => {
    const groups = groupToolActivities([a('spawn', 'Sub-agent: a'), a('spawn', 'Sub-agent: b')]);
    expect(groups).toHaveLength(2);
  });

  it('falls back to a count suffix for tools without a plural label', () => {
    const [g] = groupToolActivities([a('fetch_url', 'Fetching a'), a('fetch_url', 'Fetching b')]);
    expect(g.label).toBe('Fetching a (+1 more)');
  });

  it('marks a group as error when any item failed', () => {
    const [g] = groupToolActivities([a('query_snowflake', 'q1', 'done'), a('query_snowflake', 'q2', 'error')]);
    expect(g.status).toBe('error');
  });

  it('surfaces the failure immediately even while a sibling call is still in flight', () => {
    const [g] = groupToolActivities([a('query_snowflake', 'q1', 'error'), a('query_snowflake', 'q2', 'running')]);
    expect(g.status).toBe('error');
  });

  it('marks a single failed activity as error', () => {
    const [g] = groupToolActivities([a('query_snowflake', 'q1', 'error')]);
    expect(g.status).toBe('error');
  });
});

describe('a tool renamed since (query_snowflake, now run_sql)', () => {
  it("labels and stores a run's old-name events under the current name", () => {
    const [q] = fold([use('query_snowflake', 'q1', undefined, { sql: 'SELECT 1' }), result('query_snowflake', 'q1')]);
    expect(q).toMatchObject({ toolName: 'run_sql', label: 'Running query SELECT 1', status: 'done' });
    expect(toolActivityLabel('query_snowflake', { sql: 'SELECT 1' })).toBe(toolActivityLabel('run_sql', { sql: 'SELECT 1' }));
  });

  it('groups saved history under the old name with the new one', () => {
    const [g] = groupToolActivities([a('query_snowflake', 'q1'), a('run_sql', 'q2'), a('query_snowflake', 'q3')]);
    expect(g).toMatchObject({ toolName: 'run_sql', label: 'Running 3 queries' });
  });
});

describe('summarizeToolActivities', () => {
  const running = (label: string, id = label): ToolActivity => a('describe_table', label, 'running', id);

  it('headlines the newest running step with the total count while running', () => {
    const s = summarizeToolActivities([a('memory', 'Memory: view'), running('Describing table A'), running('Describing table B')]);
    expect(s.status).toBe('running');
    expect(s.count).toBe(3);
    expect(s.headline).toBe('Describing table B · 3 steps');
  });

  it('falls back to the newest step when nothing is running yet finished', () => {
    const s = summarizeToolActivities([a('memory', 'Memory: view'), a('list_tables', 'Listing available tables')]);
    expect(s.status).toBe('done');
    expect(s.headline).toBe('Completed 2 steps');
  });

  it('counts failed sub-agent steps in the failure total', () => {
    const s = summarizeToolActivities(finalizeToolActivities(fold([
      use('spawn', 's1'),
      use('query_snowflake', 'q1', 's1'),
      { ...result('query_snowflake', 'q1', 's1'), toolIsError: true },
    ])));
    expect(s).toMatchObject({ status: 'error', headline: 'Completed 2 steps · 1 failed' });
  });

  it('counts sub-agent steps in the total', () => {
    const s = summarizeToolActivities(fold([use('spawn', 's1'), use('query_snowflake', 'q1', 's1'), use('list_tables', 'l1', 's1')]));
    expect(s.count).toBe(3);
  });

  it('uses the singular for one step', () => {
    expect(summarizeToolActivities([a('memory', 'Memory: view')]).headline).toBe('Completed 1 step');
    expect(summarizeToolActivities([running('Describing table A')]).headline).toBe('Describing table A');
  });

  it('surfaces a failure once nothing is running', () => {
    const s = summarizeToolActivities([a('memory', 'Memory: view'), a('query_snowflake', 'q1', 'error')]);
    expect(s.status).toBe('error');
    expect(s.headline).toBe('Completed 2 steps · 1 failed');
  });

  it('prefers running over error while a later step is still in flight', () => {
    const s = summarizeToolActivities([a('query_snowflake', 'q1', 'error'), running('Describing table A')]);
    expect(s.status).toBe('running');
  });
});

describe('user notes', () => {
  const done = (id: string, toolName = 'query_snowflake'): ToolActivity => ({ id, toolName, label: id, status: 'done' });

  it('are recorded where the agent read them, once per message', () => {
    let acts = applyUserNote([done('t1')], { messageId: 'm1', content: 'only EMEA', senderEmail: 'a@x.com' });
    acts = applyUserNote(acts, { messageId: 'm1', content: 'only EMEA' });
    expect(acts.map((a) => a.id)).toEqual(['t1', 'm1']);
  });

  it('say how many steps had run, sub-agent steps included', () => {
    const spawn: ToolActivity = { ...done('s1', 'spawn'), children: [done('c1'), done('c2')] };
    // A steer shows only as its note: it reads as the message's bubble would.
    expect(applyUserNote([], { messageId: 'm9', content: 'and @[Jane Doe](jane@acme.com) too' })[0].label).toBe('and @Jane Doe too');
    let acts = applyUserNote([], { messageId: 'm0', content: 'early' });
    acts = applyUserNote([...acts, done('t1'), spawn], { messageId: 'm1', content: 'later' });
    expect(userNotes(acts).map((n) => [n.note.id, n.afterStep])).toEqual([['m0', 0], ['m1', 4]]);
  });

  it("aren't steps: not counted, grouped or summarized as one", () => {
    const acts = applyUserNote([done('t1'), done('t2')], { messageId: 'm1', content: 'x' });
    expect(countToolActivities(acts)).toBe(2);
    expect(summarizeToolActivities(acts).headline).toBe('Completed 2 steps');
    const between = [done('t1'), ...applyUserNote([], { messageId: 'm1', content: 'x' }), done('t2')];
    expect(groupToolActivities(between).map((g) => g.items.length)).toEqual([1, 1, 1]);
  });
});
