// Tool names that outlive a rename. No imports: the browser bundle
// (tool-activity.ts) and the eval config chain (relative imports only, see
// evals/harness/evals-config-load.test.ts) both read this module.

/** The agent's SQL tool (was query_snowflake). */
export const RUN_SQL_TOOL = 'run_sql';

/**
 * Old tool names and the tool each resolves to. Resolution only: the model is
 * offered the current name, never both. Whatever reads a name that was stored
 * or written before the rename (run events, saved chat activity, eval cases
 * and traces, a workflow's allowed_tools or system prompt) goes through
 * canonicalToolName, so the old and the new name run, count and group as one
 * tool.
 */
export const TOOL_ALIASES: ReadonlyMap<string, string> = new Map([['query_snowflake', RUN_SQL_TOOL]]);

/** The current name of `name`: itself unless it is an alias. */
export function canonicalToolName(name: string): string {
  return TOOL_ALIASES.get(name) ?? name;
}

/** The tools a saved workflow enables, by current name: its allowed_tools can predate a rename. */
export function allowedToolSet(allowedTools: readonly string[]): ReadonlySet<string> {
  return new Set(allowedTools.map(canonicalToolName));
}
