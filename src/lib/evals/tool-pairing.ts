import { canonicalToolName } from '../agent/tool-names';
import type { ToolCall } from './types';

/** The slice of a stored StreamChunk that tool pairing needs. */
export interface ToolEventData {
  toolName?: string;
  toolInput?: unknown;
  toolResult?: unknown;
  toolIsError?: boolean;
  callId?: string;
}

function isResolved(call: ToolCall): boolean {
  return call.result !== undefined || call.isError !== undefined;
}

/**
 * Accumulates tool_use / tool_result events into ToolCalls, attaching each result
 * to the call it answers.
 *
 * Pairing is by `callId`. Matching on tool name alone mis-attaches results when the
 * agent issues several calls to the same tool in parallel (results arrive in
 * completion order, so "the latest same-named call missing a result" is the wrong
 * one). Events with no callId fall back to that name heuristic.
 *
 * Calls carry the current tool name: a run from before a rename stored the old
 * one (tool-names.ts), and graders and metrics count both as one tool.
 */
export class ToolCallPairer {
  readonly calls: ToolCall[] = [];

  use(data: ToolEventData): void {
    this.calls.push({ name: canonicalToolName(data.toolName ?? 'unknown'), input: data.toolInput, id: data.callId });
  }

  result(data: ToolEventData): void {
    const target = data.callId
      ? this.calls.find((c) => c.id === data.callId && !isResolved(c))
      : this.latestUnresolvedByName(data.toolName && canonicalToolName(data.toolName));
    if (target) {
      target.result = data.toolResult;
      if (data.toolIsError) target.isError = true;
    }
  }

  private latestUnresolvedByName(name?: string): ToolCall | undefined {
    for (let i = this.calls.length - 1; i >= 0; i--) {
      if (this.calls[i].name === name && !isResolved(this.calls[i])) return this.calls[i];
    }
    return undefined;
  }
}
