import { describe, expect, it } from 'vitest';
import { buildHistoryTurns, buildPromptParts, historyWindowStart } from './prompt';

function conversation(length: number) {
  return Array.from({ length }, (_, i) => ({
    role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
    content: `message ${i}`,
  }));
}

function texts(turns: ReturnType<typeof buildHistoryTurns>) {
  return turns.map((t) => (t.content[0] as { text: string }).text);
}

describe('buildHistoryTurns', () => {
  it('replays short histories whole', () => {
    expect(texts(buildHistoryTurns(conversation(24)))).toHaveLength(24);
  });

  it('keeps 16–24 messages and moves the window start only every 8 messages', () => {
    const starts = Array.from({ length: 40 }, (_, i) => historyWindowStart(i + 1));
    for (const [i, start] of starts.entries()) {
      const kept = i + 1 - start;
      expect(kept).toBeLessThanOrEqual(24);
      if (i + 1 >= 16) expect(kept).toBeGreaterThanOrEqual(16);
      expect(start % 2).toBe(0);
    }
    expect([...new Set(starts)]).toEqual([0, 8, 16, 24]);
  });

  it('gives consecutive turns the same history prefix while the window holds still', () => {
    const before = texts(buildHistoryTurns(conversation(26)));
    const after = texts(buildHistoryTurns(conversation(28)));
    expect(after.slice(0, before.length)).toEqual(before);
  });

  it("replays a paper draft's history whole: it is the conversation the draft is written from", () => {
    const all = texts(buildHistoryTurns(conversation(60), { whole: true }));
    expect(all).toHaveLength(60);
    expect(all[0]).toBe('message 0');
    expect(texts(buildHistoryTurns(conversation(60)))).toHaveLength(20);
  });

  it('never puts session memory in the history', () => {
    expect(texts(buildHistoryTurns(conversation(10))).some((t) => t.includes('session_memory'))).toBe(false);
  });
});

describe('buildPromptParts', () => {
  it('puts session memory in the current message, before the question', () => {
    expect(buildPromptParts('What is ARR?', undefined, undefined, undefined, 'ARR is in cube_accounts_daily.')).toBe(
      '<session_memory>\nARR is in cube_accounts_daily.\n</session_memory>\n\nWhat is ARR?',
    );
  });

  it('keeps the question last after attachments and memory', () => {
    const parts = buildPromptParts('Chart this', [{ mediaType: 'image/png', base64: 'AA==', name: 'a.png' }] as never, undefined, 'alex', 'facts');
    expect(Array.isArray(parts)).toBe(true);
    const last = (parts as { type: string; text?: string }[]).at(-1);
    expect(last).toEqual({ type: 'text', text: '<session_memory>\nfacts\n</session_memory>\n\n[alex]: Chart this' });
  });

  it('puts changed prompt sections first, then memory, then the question', () => {
    expect(buildPromptParts('Why?', undefined, undefined, undefined, 'facts', '## Dashboard state\n\nv2')).toBe(
      '<context_update>\n## Dashboard state\n\nv2\n</context_update>\n\n<session_memory>\nfacts\n</session_memory>\n\nWhy?',
    );
  });

  it('sends the plain question when there is no memory', () => {
    expect(buildPromptParts('What is ARR?', undefined, undefined)).toBe('What is ARR?');
  });
});
