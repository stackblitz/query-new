import { describe, expect, it, vi } from 'vitest';

// run-analysis pulls in the agent runtime and database drivers at import time;
// none of that is needed to exercise result formatting.
vi.mock('@/lib/db', () => ({ db: {}, getPool: () => ({}) }));
vi.mock('@/lib/agent/run-manager', () => ({ executeRun: vi.fn() }));
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', () => ({
  resolveWarehouse: vi.fn(),
}));
import { errorExcerpt, formatResult } from './format';
import { isPlainChatSession, type RunAnalysisResult } from './run-analysis';

/**
 * Mirrors the mapping in server.ts. Kept here rather than importing the server
 * factory, which would drag the MCP SDK into these tests.
 */
const auditOutcomeFor = (r: RunAnalysisResult) =>
  r.timedOut ? 'timeout' : r.isError ? 'error' : 'success';

const SESSION = '3f8c1d2e-0000-4000-8000-000000000001';
// A preview host on purpose: the link must come from the request the call
// arrived on, not from APP_URL's production fallback.
const BASE = 'https://pr-183.preview.example.com';
const LINK = `${BASE}/chat/${SESSION}`;

describe('formatResult', () => {
  it('appends the report link to a short answer without cutting it', () => {
    const result = formatResult('MRR was $1.2M, up 4% MoM.', SESSION, BASE);

    expect(result).toContain('MRR was $1.2M, up 4% MoM.');
    expect(result).toContain(LINK);
    expect(result).not.toContain('Truncated');
  });

  // The whole follow-up feature hangs on this: the model only sees content
  // blocks, so an id that lives only in `_meta` is an id Claude cannot use.
  it('states the session id and how to reuse it in the visible text', () => {
    const result = formatResult('MRR was $1.2M.', SESSION, BASE);

    expect(result).toContain(`Session ID: ${SESSION}`);
    expect(result).toContain(`session_id="${SESSION}"`);
  });

  // Asking run_analysis for a paper re-ran the analysis for minutes; create_paper copies it in seconds.
  it('points a finished analysis at create_paper with its session id, truncated or not', () => {
    for (const result of [formatResult('MRR was $1.2M.', SESSION, BASE), formatResult('x'.repeat(5000), SESSION, BASE, 1000)]) {
      expect(result).toContain(`call create_paper with from_session_id="${SESSION}"`);
    }
  });

  it('keeps the session id when the answer is truncated', () => {
    const result = formatResult('x'.repeat(5000), SESSION, BASE, 1000);

    expect(result).toContain(`Session ID: ${SESSION}`);
  });

  it('truncates past the cap and points at the full report', () => {
    const result = formatResult('x'.repeat(5000), SESSION, BASE, 1000);

    expect(result.length).toBeLessThan(2000);
    expect(result).toContain('Truncated');
    expect(result).toContain(LINK);
  });

  it('cuts at a paragraph break rather than mid-sentence', () => {
    const body = `${'a'.repeat(700)}\n\n${'b'.repeat(700)}`;
    const result = formatResult(body, SESSION, BASE, 1000);

    // The 'b' paragraph starts past the cap, so the cut lands on the break and
    // the excerpt ends with a whole paragraph.
    expect(result).toContain('a'.repeat(700));
    expect(result).not.toContain('b'.repeat(10));
  });

  it('falls back to a hard cut when the only break is too early to be useful', () => {
    const body = `short\n\n${'c'.repeat(5000)}`;
    const result = formatResult(body, SESSION, BASE, 1000);

    expect(result).toContain('c'.repeat(900));
    expect(result).toContain('Truncated');
  });

  it('builds the report link from the injected base URL, not a fixed host', () => {
    const other = formatResult('MRR was $1.2M.', SESSION, 'https://app.example.com');

    expect(other).toContain(`https://app.example.com/chat/${SESSION}`);
    expect(other).not.toContain(BASE);
  });
});

// runs.error is an unbounded text column, and the failure branches interpolate
// it without going through formatResult — so this is the only thing keeping a
// failure from returning more into the model's context than a success may.
describe('errorExcerpt', () => {
  it('passes a normal diagnostic through unchanged', () => {
    expect(errorExcerpt('Snowflake connection refused')).toBe('Snowflake connection refused');
  });

  it('names the failure when the run recorded nothing', () => {
    expect(errorExcerpt(null)).toBe('unknown error');
    expect(errorExcerpt('   ')).toBe('unknown error');
  });

  it('caps a runaway error and says that it did', () => {
    const capped = errorExcerpt('x'.repeat(50_000));

    expect(capped.length).toBeLessThan(700);
    expect(capped).toContain('[truncated]');
  });

  // A stack trace pasted mid-sentence reads as a broken response, and the
  // frames are in the logs either way.
  it('collapses a multi-line trace onto one line', () => {
    expect(errorExcerpt('failed:\n  at foo\n  at bar')).toBe('failed: at foo at bar');
  });
});

// The audit log declares a 'timeout' outcome; server.ts can only write it if
// the result says so, since a timeout deliberately isn't an error.
describe('timeout results', () => {
  it('marks the timeout result so it is auditable as a timeout', () => {
    const timedOut: RunAnalysisResult = {
      text: 'still running',
      isError: false,
      timedOut: true,
      sessionId: SESSION,
      runId: null,
    };

    expect(timedOut.timedOut).toBe(true);
    // Still not an error: the caller got a usable answer with a link.
    expect(timedOut.isError).toBe(false);
    expect(auditOutcomeFor(timedOut)).toBe('timeout');
  });

  it('keeps ordinary results on success and error', () => {
    expect(
      auditOutcomeFor({ text: 'x', isError: false, sessionId: SESSION, runId: null }),
    ).toBe('success');
    expect(
      auditOutcomeFor({ text: 'x', isError: true, sessionId: SESSION, runId: null }),
    ).toBe('error');
  });
});

// session_id arrives from the model. Ownership alone isn't enough: a dashboard
// or workflow session carries mode context this path cannot thread into a run.
describe('isPlainChatSession', () => {
  const plain = { isBuilder: false, workflowId: null, backsDashboard: false };

  it('accepts an ordinary chat session', () => {
    expect(isPlainChatSession(plain)).toBe(true);
  });

  it('rejects a dashboard-backed session', () => {
    expect(isPlainChatSession({ ...plain, backsDashboard: true })).toBe(false);
  });

  it('rejects a workflow session', () => {
    expect(isPlainChatSession({ ...plain, workflowId: 'wf-1' })).toBe(false);
  });

  it('rejects a builder session', () => {
    expect(isPlainChatSession({ ...plain, isBuilder: true })).toBe(false);
  });
});
