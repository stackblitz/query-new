import { describe, expect, it } from 'vitest';
import { forkRows } from './fork';

const T0 = new Date('2026-11-30T12:00:00.000Z');
const at = (ms: number) => new Date(T0.getTime() + ms);
const msg = (id: string, role: string, createdAt: Date | null = T0) => ({ id, role, content: id, metadata: null, createdByUserId: 'u1', createdAt });
const art = (messageId: string | null, type = 'block') => ({ messageId, type, data: { kind: 'callout' }, query: null, queryParams: null });

describe('forkRows', () => {
  it('points each copied artifact at its reply copy', () => {
    let n = 0;
    const { messageRows, artifactRows } = forkRows(
      'fork-1',
      [msg('m1', 'user'), msg('m2', 'assistant', at(5))],
      [art('m2'), art('m2', 'chart'), art(null, 'chart'), art('gone')],
      () => `new-${++n}`,
    );
    expect(messageRows).toEqual([
      { id: 'new-1', sessionId: 'fork-1', role: 'user', content: 'm1', metadata: null, createdByUserId: 'u1', createdAt: T0 },
      { id: 'new-2', sessionId: 'fork-1', role: 'assistant', content: 'm2', metadata: null, createdByUserId: 'u1', createdAt: at(5) },
    ]);
    expect(artifactRows.map((a) => [a.type, a.messageId, a.sessionId])).toEqual([
      ['block', 'new-2', 'fork-1'],
      ['chart', 'new-2', 'fork-1'],
      ['chart', null, 'fork-1'],
      // Its message wasn't copied (deleted from the source): no link, never the source's id.
      ['block', null, 'fork-1'],
    ]);
  });
});

// Copies in one insert all took the column default and tied, so the
// chat view and the fork's paper could show them out of order.
describe('forkRows createdAt', () => {
  const times = (sources: ReturnType<typeof msg>[]) => forkRows('f', sources, []).messageRows.map((m) => m.createdAt.getTime() - T0.getTime());

  it("keeps each source message's own time, in source order", () => {
    expect(times([msg('a', 'user'), msg('b', 'assistant', at(1500)), msg('c', 'user', at(90_000))])).toEqual([0, 1500, 90_000]);
  });

  it('puts a copy 1 ms after the previous one where the source ties (an older fork, or two rows in one ms)', () => {
    expect(times([msg('a', 'user'), msg('b', 'assistant'), msg('c', 'user'), msg('d', 'assistant', at(1)), msg('e', 'user', at(10))])).toEqual([0, 1, 2, 3, 10]);
  });

  it('stays strictly increasing in source order whatever the source times', () => {
    const t = times([msg('a', 'user', at(50)), msg('b', 'assistant', at(20)), msg('c', 'user', null), msg('d', 'assistant', at(5))]);
    expect(t.slice(0, 2)).toEqual([50, 51]);
    for (let i = 1; i < t.length; i++) expect(t[i]).toBeGreaterThan(t[i - 1]);
  });
});

// W.8: a forked chart re-runs on the connection the original ran on.
describe('forkRows connection', () => {
  it("copies each artifact's connection", () => {
    const { artifactRows } = forkRows('s2', [msg('m1', 'assistant')], [{ ...art('m1', 'chart'), query: 'SELECT 1', connectionId: 'finance' }], () => 'm1-copy');
    expect(artifactRows[0]).toMatchObject({ query: 'SELECT 1', connectionId: 'finance' });
  });
});
