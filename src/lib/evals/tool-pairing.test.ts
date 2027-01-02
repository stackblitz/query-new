import { describe, it, expect } from 'vitest';
import { ToolCallPairer } from './tool-pairing';

describe('ToolCallPairer', () => {
  it('pairs parallel same-named calls by callId, not by arrival order', () => {
    const p = new ToolCallPairer();
    p.use({ toolName: 'query_snowflake', toolInput: { sql: 'A' }, callId: 'a' });
    p.use({ toolName: 'query_snowflake', toolInput: { sql: 'B' }, callId: 'b' });
    // Results land in completion order: B finishes first.
    p.result({ toolName: 'query_snowflake', toolResult: 'result-B', callId: 'b' });
    p.result({ toolName: 'query_snowflake', toolResult: 'result-A', callId: 'a' });
    expect(p.calls.map((c) => [c.input, c.result])).toEqual([
      [{ sql: 'A' }, 'result-A'],
      [{ sql: 'B' }, 'result-B'],
    ]);
  });

  it('names calls by the current tool name, pairing an old-name result too', () => {
    const p = new ToolCallPairer();
    p.use({ toolName: 'query_snowflake', toolInput: { sql: 'A' } });
    p.use({ toolName: 'run_sql', toolInput: { sql: 'B' }, callId: 'b' });
    p.result({ toolName: 'run_sql', toolResult: 'result-B', callId: 'b' });
    // No callId: the name fallback finds the old-name call under the current name.
    p.result({ toolName: 'query_snowflake', toolResult: 'result-A' });
    expect(p.calls.map((c) => [c.name, c.result])).toEqual([['run_sql', 'result-A'], ['run_sql', 'result-B']]);
  });

  it('falls back to the latest unresolved same-named call when there is no callId', () => {
    const p = new ToolCallPairer();
    p.use({ toolName: 't', toolInput: 1 });
    p.use({ toolName: 't', toolInput: 2 });
    p.result({ toolName: 't', toolResult: 'r' });
    expect(p.calls.map((c) => c.result)).toEqual([undefined, 'r']);
  });

  it('ignores a result for an unknown callId rather than mis-attaching it', () => {
    const p = new ToolCallPairer();
    p.use({ toolName: 't', callId: 'a' });
    p.result({ toolName: 't', toolResult: 'x', callId: 'zzz' });
    expect(p.calls[0].result).toBeUndefined();
  });

  it('does not overwrite an already-resolved call', () => {
    const p = new ToolCallPairer();
    p.use({ toolName: 't', callId: 'a' });
    p.result({ toolName: 't', toolResult: 'first', callId: 'a' });
    p.result({ toolName: 't', toolResult: 'second', callId: 'a' });
    expect(p.calls[0].result).toBe('first');
  });

  it('carries toolIsError onto the paired call and leaves it unset on success', () => {
    const p = new ToolCallPairer();
    p.use({ toolName: 'add_dashboard_widget', toolInput: { title: 'Bad' }, callId: 'a' });
    p.use({ toolName: 'add_dashboard_widget', toolInput: { title: 'Good' }, callId: 'b' });
    p.use({ toolName: 'remove_dashboard_widget', toolInput: { widget_id: 'w1' } });
    p.result({ toolName: 'add_dashboard_widget', toolResult: "Error: The widget wasn't saved", toolIsError: true, callId: 'a' });
    p.result({ toolName: 'add_dashboard_widget', toolResult: { widget_id: 'w1' }, toolIsError: false, callId: 'b' });
    p.result({ toolName: 'remove_dashboard_widget', toolResult: 'Error: Widget w1 not found', toolIsError: true });
    expect(p.calls[0].isError).toBe(true);
    expect(p.calls[1].isError).toBeUndefined();
    expect(p.calls[2].isError).toBe(true);
  });

  it('treats an errored call with undefined toolResult as resolved so later results do not overwrite it', () => {
    const p = new ToolCallPairer();
    p.use({ toolName: 't', callId: 'a' });
    p.result({ toolName: 't', toolIsError: true, callId: 'a' });
    p.result({ toolName: 't', toolResult: 'late', toolIsError: false, callId: 'a' });
    expect(p.calls[0].isError).toBe(true);
    expect(p.calls[0].result).toBeUndefined();
  });
});
