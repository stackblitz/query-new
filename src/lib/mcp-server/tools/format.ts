import { positiveIntEnv } from '../env';

/**
 * Above this, the full answer is replaced by its opening section plus a link
 * (RFC §6). Two reasons: it bounds how much of Claude's context one tool call
 * can eat, and the full report — charts, tables, drill-downs — is a richer
 * artifact on the website than flattened text ever is.
 */
const MAX_RESULT_CHARS = positiveIntEnv('MCP_MAX_RESULT_CHARS', 12_000);

/**
 * Shared by every tool that hands an analysis back, so the deep link and the
 * session-id contract are worded once. `run_analysis` and
 * `get_analysis_result` return the same artifact — only the way they got to it
 * differs — and a caller that learned the footer from one should not have to
 * relearn it from the other.
 */
/**
 * Cap on a run's stored error when it is echoed back to the model.
 *
 * `runs.error` is an unbounded `text` column holding whatever the engine (or
 * the Snowflake driver) threw, and only the *success* path goes through
 * `formatResult`. Without this, a failure returns more into the model's context
 * than a successful answer is allowed to — the exact thing MAX_RESULT_CHARS
 * exists to stop. Kept well under that cap: a diagnostic is worth a paragraph,
 * not a page.
 */
const MAX_ERROR_CHARS = 600;

/**
 * A run's error, safe to interpolate into a tool result.
 *
 * Also collapses whitespace: a multi-line stack trace inside a sentence reads
 * as a broken response, and the frames are in the logs either way.
 */
export function errorExcerpt(raw: string | null | undefined): string {
  const text = raw?.replace(/\s+/g, ' ').trim();
  if (!text) return 'unknown error';

  return text.length <= MAX_ERROR_CHARS ? text : `${text.slice(0, MAX_ERROR_CHARS)}… [truncated]`;
}

export function analysisUrl(sessionId: string, baseUrl: string): string {
  return `${baseUrl}/chat/${sessionId}`;
}

/**
 * Footer appended to every successful result.
 *
 * The session id is stated in the *text* rather than left to `_meta`: `_meta`
 * is metadata for the client application, and the model only ever sees the
 * content blocks. If the id lived solely in `_meta`, Claude could only recover
 * it by scraping the UUID out of the report URL — which is exactly the kind of
 * implicit contract that works in testing and fails in a real conversation.
 * Spelling out what the id is *for* is what makes follow-ups actually reachable.
 */
export function resultFooter(sessionId: string, baseUrl: string): string {
  return [
    `Session ID: ${sessionId}`,
    `To ask a follow-up question about this analysis, call run_analysis again with session_id="${sessionId}".`,
    `Full report (charts, tables, drill-down): ${analysisUrl(sessionId, baseUrl)}`,
  ].join('\n');
}

/**
 * A finished analysis's way to a paper: create_paper copies its charts and SQL
 * in seconds, where asking run_analysis for a paper re-runs it. Not
 * in resultFooter: a still-running analysis has nothing to copy yet.
 */
function publishLine(sessionId: string): string {
  return `To publish this analysis as a paper (its charts with their SQL), call create_paper with from_session_id="${sessionId}".`;
}

/**
 * Formats an analysis for return: the answer (truncated if over-long) plus the
 * footer that makes the conversation continuable.
 *
 * Truncation cuts at a paragraph boundary when there is one nearby, because
 * slicing mid-sentence reads as a bug to whoever is looking at the conversation.
 */
export function formatResult(
  text: string,
  sessionId: string,
  baseUrl: string,
  maxChars = MAX_RESULT_CHARS,
): string {
  if (text.length <= maxChars) {
    return `${text}\n\n---\n${resultFooter(sessionId, baseUrl)}\n${publishLine(sessionId)}`;
  }

  const head = text.slice(0, maxChars);
  const lastBreak = head.lastIndexOf('\n\n');
  const excerpt = lastBreak > maxChars * 0.6 ? head.slice(0, lastBreak) : head;

  return `${excerpt}\n\n---\n[Truncated — this analysis is longer than fits in one response.]\n${resultFooter(sessionId, baseUrl)}\n${publishLine(sessionId)}`;
}
