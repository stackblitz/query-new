import type { ToolActivity } from '@/types';
import { CONNECTOR_ACTIVITY_LABELS } from '@/lib/agent/connectors/activity-labels';
import type { ActivityLabel } from '@/lib/agent/connectors/types';
import { canonicalToolName, RUN_SQL_TOOL } from '@/lib/agent/tool-names';
import { mentionsAsText } from '@/lib/comments/mentions';

const CONNECTOR_LABELS = new Map<string, ActivityLabel>(
  Object.values(CONNECTOR_ACTIVITY_LABELS).flatMap((labels) => Object.entries(labels ?? {})),
);

// The SQL tools whose `connection` names an org connection (W.9): their steps show it (W.11).
const CONNECTION_TOOLS = new Set(['list_tables', 'describe_table', RUN_SQL_TOOL]);

/**
 * The connection a SQL step names, when it has a connection id's shape (CONNECTION_ID_PATTERN, copied: that
 * module brings every engine's settings schema into the chat bundle). The call isn't validated yet here.
 */
function stepConnection(toolName: string, toolInput?: Record<string, unknown>): string | undefined {
  const connection = toolInput?.connection;
  return CONNECTION_TOOLS.has(toolName) && typeof connection === 'string' && /^[a-z][a-z0-9_]{0,39}$/.test(connection)
    ? connection
    : undefined;
}

export function toolActivityLabel(toolName: string, toolInput?: Record<string, unknown>): string {
  // Agent runtime tools (zidane/tools.ts, run.ts); connector tools label themselves.
  switch (toolName) {
    case 'memory':
      return `Memory: ${toolInput?.command ?? 'accessing'}`;
    case 'ask_user':
      return toolInput?.kind === 'confirm_plan' ? 'Confirming the plan with you' : 'Asking you a few questions';
    case 'create_plan':
      return 'Writing the plan';
    case 'render_block': {
      const kind = String(toolInput?.kind ?? '');
      return kind === 'kpis' ? 'Showing headline figures'
        : kind === 'slide' ? 'Building a slide'
        : kind === 'table' ? 'Showing a table'
        : kind === 'callout' ? 'Adding a note'
        : 'Showing a visual';
    }
    case 'update_plan_step': {
      const step = toolInput?.step_id ? ` ${String(toolInput.step_id)}` : '';
      switch (toolInput?.status) {
        case 'in_progress':
          return `Starting step${step}`;
        case 'done':
          return `Finished step${step}`;
        case 'skipped':
          return `Skipping step${step}`;
        default:
          return 'Updating the plan';
      }
    }
    case 'revise_plan':
      return 'Revising the plan';
    case 'create_scheduled_query':
      return `Preparing alert ${toolInput?.name ?? ''}`.trim();
    case 'propose_config_edit': {
      const file = typeof toolInput?.file === 'string' ? toolInput.file : 'org config';
      return `Proposing an edit to ${file} for admin review`;
    }
    case 'spawn': {
      const task = String(toolInput?.task ?? '').replace(/\s+/g, ' ').trim();
      if (!task) return 'Sub-agent';
      return `Sub-agent: ${task.slice(0, 80)}${task.length > 80 ? '...' : ''}`;
    }
  }
  const label = CONNECTOR_LABELS.get(canonicalToolName(toolName));
  return label ? label(toolInput) : `Running ${toolName}`;
}

// The server formats a failed tool call's result as `Error: <message>` (see
// formatToolResult in mcp-server.ts) — strip the prefix for display.
export function extractToolErrorMessage(toolResult: unknown): string | undefined {
  if (typeof toolResult !== 'string') return undefined;
  return toolResult.replace(/^Error:\s*/, '');
}

/** The tool-related slice of a run stream chunk. */
export interface ToolEvent {
  type: string;
  toolName?: string;
  toolInput?: Record<string, unknown>;
  toolResult?: unknown;
  toolIsError?: boolean;
  /** The model's tool call id. Absent on events from before sub-agents. */
  callId?: string;
  /** Call id of the `spawn` whose sub-agent made this call. */
  parentCallId?: string;
}

// A sub-agent's report is kept for display on the spawn row; cap it so one
// runaway report can't bloat the saved message metadata.
export const SPAWN_RESULT_MAX_CHARS = 20_000;

function mapTree(
  activities: ToolActivity[],
  fn: (a: ToolActivity) => ToolActivity | null,
): ToolActivity[] {
  let changed = false;
  const next = activities.map((a) => {
    const replaced = fn(a);
    if (replaced) {
      changed = true;
      return replaced;
    }
    if (!a.children) return a;
    const children = mapTree(a.children, fn);
    if (children === a.children) return a;
    changed = true;
    return { ...a, children };
  });
  return changed ? next : activities;
}

function findById(activities: ToolActivity[], id: string): ToolActivity | undefined {
  for (const a of activities) {
    if (a.id === id) return a;
    const hit = a.children && findById(a.children, id);
    if (hit) return hit;
  }
  return undefined;
}

function spawnResultText(toolResult: unknown): string | undefined {
  if (toolResult == null) return undefined;
  const text = typeof toolResult === 'string' ? toolResult : JSON.stringify(toolResult);
  return text.length > SPAWN_RESULT_MAX_CHARS
    ? text.slice(0, SPAWN_RESULT_MAX_CHARS) + '\n\n[truncated]'
    : text;
}

/**
 * A message the user sent into the run, recorded among the steps at the point
 * the agent read it (see src/lib/agent/run-steering.ts). Lives in the activity
 * list so its position survives a reload, but it isn't a step: counts and
 * summaries skip it.
 */
export const USER_NOTE = 'user_note';

const isStep = (a: ToolActivity) => a.toolName !== USER_NOTE;

export interface UserNoteEvent {
  messageId: string;
  content: string;
  senderEmail?: string;
}

/** Append a note at the current point of the run. Idempotent per message. */
export function applyUserNote(activities: ToolActivity[], note: UserNoteEvent): ToolActivity[] {
  if (activities.some((a) => a.id === note.messageId)) return activities;
  return [
    ...activities,
    {
      id: note.messageId,
      toolName: USER_NOTE,
      // As the message's bubble reads: a picked mention is "@Jane Doe", not the stored "@[Jane Doe](jane@acme.com)".
      label: mentionsAsText(note.content),
      status: 'done',
      ...(note.senderEmail ? { senderEmail: note.senderEmail } : {}),
    },
  ];
}

/** The run's notes, each with how many steps had run when the agent read it. */
export function userNotes(activities: ToolActivity[]): Array<{ note: ToolActivity; afterStep: number }> {
  const notes: Array<{ note: ToolActivity; afterStep: number }> = [];
  let steps = 0;
  for (const a of activities) {
    if (a.toolName === USER_NOTE) notes.push({ note: a, afterStep: steps });
    else steps += 1 + (a.children ? countToolActivities(a.children) : 0);
  }
  return notes;
}

/**
 * Fold one `tool_use` / `tool_result` event into the activity tree. Pure and
 * shared by the live client stream and the server-side copy persisted with the
 * assistant message, so reloaded history renders exactly like the live run.
 * Sub-agent calls nest under their spawn via `parentCallId`; results match by
 * `callId`, falling back to the newest running same-name sibling for events
 * that predate call ids.
 */
export function applyToolEvent(activities: ToolActivity[], toolEvent: ToolEvent): ToolActivity[] {
  if (!toolEvent.toolName) return activities;
  // Runs from before a rename stream and store the old name (tool-names.ts).
  const event = { ...toolEvent, toolName: canonicalToolName(toolEvent.toolName) };
  const parent = event.parentCallId ? findById(activities, event.parentCallId) : undefined;

  if (event.type === 'tool_use') {
    if (event.callId && findById(activities, event.callId)) return activities;
    const connection = stepConnection(event.toolName, event.toolInput);
    const activity: ToolActivity = {
      id: event.callId ?? `${event.toolName}-${crypto.randomUUID()}`,
      toolName: event.toolName,
      label: toolActivityLabel(event.toolName, event.toolInput),
      status: 'running',
      ...(connection && { connection }),
    };
    // An orphan (its spawn row never arrived) still shows, at the top level.
    if (!parent) return [...activities, activity];
    return mapTree(activities, (a) =>
      a.id === parent.id ? { ...a, children: [...(a.children ?? []), activity] } : null,
    );
  }

  if (event.type !== 'tool_result') return activities;

  const complete = (a: ToolActivity): ToolActivity => {
    if (event.toolIsError) {
      return { ...a, status: 'error', errorMessage: extractToolErrorMessage(event.toolResult) };
    }
    const done: ToolActivity = { ...a, status: 'done' };
    if (a.toolName === 'spawn') {
      const result = spawnResultText(event.toolResult);
      if (result !== undefined) done.result = result;
    }
    return done;
  };

  if (event.callId && findById(activities, event.callId)) {
    return mapTree(activities, (a) => (a.id === event.callId ? complete(a) : null));
  }

  // Legacy: newest running same-name activity among the right siblings.
  const siblings = parent ? parent.children ?? [] : activities;
  const target = [...siblings].reverse().find(
    (a) => a.toolName === event.toolName && a.status === 'running',
  );
  if (!target) return activities;
  return mapTree(activities, (a) => (a === target ? complete(a) : null));
}

/**
 * Close out a run's activities for persistence: anything still marked running
 * (a result event lost to a crash or cancel) would spin forever in history.
 */
export function finalizeToolActivities(activities: ToolActivity[]): ToolActivity[] {
  return activities.map((a) => ({
    ...a,
    status: a.status === 'running' ? 'done' : a.status,
    ...(a.children ? { children: finalizeToolActivities(a.children) } : {}),
  }));
}

/** Count every step (or those matching `filter`), sub-agent steps included. */
export function countToolActivities(
  activities: ToolActivity[],
  filter: (a: ToolActivity) => boolean = isStep,
): number {
  return activities.reduce(
    (n, a) => n + (filter(a) ? 1 : 0) + (a.children ? countToolActivities(a.children, filter) : 0),
    0,
  );
}

export interface ToolActivityGroup {
  id: string;
  toolName: string;
  label: string;
  status: ToolActivity['status'];
  doneCount: number;
  items: ToolActivity[];
}

// Tools the model commonly fans out in one turn. Anything else falls back to
// "<first label> (+N more)".
const PLURAL_LABELS: Record<string, (n: number) => string> = {
  describe_table: (n) => `Describing ${n} tables`,
  [RUN_SQL_TOOL]: (n) => `Running ${n} queries`,
  get_dbt_file: (n) => `Reading ${n} dbt files`,
  search_dbt_code: (n) => `Searching dbt code (${n} searches)`,
  list_tables: (n) => `Listing tables (${n} lookups)`,
  memory: (n) => `Memory: ${n} operations`,
};

// Each spawn is its own expandable row with its own steps and report; merging
// parallel spawns into "Sub-agent (+2 more)" would hide exactly that.
const NEVER_GROUPED = new Set(['spawn', USER_NOTE]);

/**
 * Collapse consecutive activities of the same tool into one row, so a turn
 * that describes 17 tables reads as one step with a progress count instead of
 * 17 identical lines. Grouping is render-time only; the stored activities are
 * untouched. Apply it per level: a spawn's children are grouped separately.
 */
export function groupToolActivities(activities: ToolActivity[]): ToolActivityGroup[] {
  const groups: ToolActivityGroup[] = [];
  for (const activity of activities) {
    const last = groups[groups.length - 1];
    // Saved history can carry an old tool name (tool-names.ts).
    const toolName = canonicalToolName(activity.toolName);
    if (last && last.toolName === toolName && !NEVER_GROUPED.has(toolName)) {
      last.items.push(activity);
    } else {
      groups.push({ id: activity.id, toolName, label: '', status: 'done', doneCount: 0, items: [activity] });
    }
  }
  for (const g of groups) {
    g.doneCount = g.items.filter((i) => i.status === 'done').length;
    const hasError = g.items.some((i) => i.status === 'error');
    const allSettled = g.items.every((i) => i.status !== 'running');
    g.status = hasError ? 'error' : allSettled ? 'done' : 'running';
    const n = g.items.length;
    g.label = n === 1
      ? g.items[0].label
      : (PLURAL_LABELS[g.toolName]?.(n) ?? `${g.items[0].label} (+${n - 1} more)`);
  }
  return groups;
}

export interface ToolActivitySummary {
  status: ToolActivity['status'];
  count: number;
  /** One line for the chat bubble: the newest running step while working, a total when done. */
  headline: string;
}

/** Collapse a message's activities to a single rolling line. */
export function summarizeToolActivities(activities: ToolActivity[]): ToolActivitySummary {
  const count = countToolActivities(activities);
  const steps = `${count} step${count === 1 ? '' : 's'}`;
  const newestRunning = [...activities].reverse().find((a) => a.status === 'running' && isStep(a));
  if (newestRunning) {
    return {
      status: 'running',
      count,
      headline: count === 1 ? newestRunning.label : `${newestRunning.label} · ${steps}`,
    };
  }
  // Nested like `count`, so "N steps · M failed" describes the same set.
  const errorCount = countToolActivities(activities, (a) => isStep(a) && a.status === 'error');
  if (errorCount > 0) {
    return {
      status: 'error',
      count,
      headline: `Completed ${steps} · ${errorCount} failed`,
    };
  }
  return { status: 'done', count, headline: `Completed ${steps}` };
}
