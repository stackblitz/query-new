import { and, desc, eq, lt, sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import { messages, runEvents, runs } from '@/lib/db/schema';
import { recordRunAuditEvent, type AuditEvent, type RunAuditActor } from '@/lib/audit';
import { ASK_USER_TOOL_NAME, formatAnswersMessage, stripAskUserCopy, type AskUserInput } from '@/lib/ask-user';
import { createScheduledQuery, type CreateScheduledQueryResult } from '@/lib/scheduler/create-scheduled-query';
import { THRESHOLD_METRICS, THRESHOLD_OPERATORS } from '@/lib/scheduler/report-mode';
import { CreateBodySchema, type FlatCreateBody } from '@/lib/scheduler/scheduled-query-body';
import { DIALECTS } from '@/lib/warehouse/dialects';
import { checkReadOnlySql } from '@/lib/warehouse/read-only';
import { savedSqlDialects } from '@/lib/warehouse/saved-sql';
import { renderMessageHast, type HastNode } from '@/lib/markdown/message-markdown';
import type { RunConnection } from '@/lib/warehouse/run-connections';
import type { ToolResult } from '../connectors/types';
import { ALERT_NO, ALERT_QUESTION_ID, ALERT_YES, CREATE_SCHEDULED_QUERY_TOOL_NAME } from '../alert-offer';

// create_scheduled_query (WRITE): saves a scheduled alert for the run's user,
// in the run's org, through the same createScheduledQuery as
// POST /api/scheduled-queries. Confirm-first, in two calls:
//  1. Before asking, the agent calls it with the alert. Nothing is saved: it
//     validates and returns the proposal line (proposalLine) to show on the
//     ask_user card as the description of the ALERT_YES option.
//  2. In the run the user's ALERT_YES answer starts, the same call saves it,
//     but only when the stored ask matches: the yes option's description is
//     the proposal line of this call (name, condition, cron, zone), the last
//     ```sql block of the asking message is this call's SQL, and the user who
//     answered is the user the offer was made to. All read from the stored
//     messages and run events, never from what the model says.

// The POST body fields the agent may set: each is either in the proposal line
// or the SQL, so the user saw it. The rest (description, alert message, Slack,
// report mode, owner) stay the user's to set in Settings; the scheduler has a
// default alert message. thresholdEnabled is always on: it is an alert.
const TOOL_FIELDS = [
  'name',
  'sqlQuery',
  'cronExpression',
  'scheduleLabel',
  'timezone',
  'thresholdMetric',
  'thresholdColumn',
  'thresholdOperator',
  'thresholdValue',
] as const;

// Saved as shown: the proposal line renders these exactly, so they are trimmed first.
const TRIMMED_FIELDS = ['name', 'scheduleLabel', 'thresholdColumn', 'thresholdValue'] as const;

/** ask_user's limit on an option description, which carries the proposal line. */
const MAX_PROPOSAL_LENGTH = 240;

export const createScheduledQueryTool = {
  name: CREATE_SCHEDULED_QUERY_TOOL_NAME,
  description: `Set up a scheduled alert: a saved SQL query that runs on a cron schedule and notifies the user in the app whenever its result meets the threshold condition. WRITE action, owned by the user, confirm-first in two calls with identical input:
1. Before asking: call it with the alert. Nothing is saved; it validates the alert and returns \`proposal\`, the exact line to show the user.
2. Propose with ask_user: one question, id "${ALERT_QUESTION_ID}", options "${ALERT_NO}" and "${ALERT_YES}" (neither recommended), with \`proposal\` copied verbatim as the "${ALERT_YES}" option's description, and the alert SQL as the last \`\`\`sql block in your text.
3. Only in the turn the user's "${ALERT_YES}" answer starts, call it again with the same input to save it. The server refuses unless the user the offer was made to clicked "${ALERT_YES}" on exactly that card (no other questions, no assumptions), the option description equals this call's proposal (name, condition, schedule label, cron and time zone), and the SQL equals the last sql block you showed.
If the user did not accept, do not offer this alert again. Returns the saved alert and its next run.`,
  input_schema: {
    type: 'object' as const,
    properties: {
      name: { type: 'string', description: 'Short name, e.g. "Signup → activation conversion below 32%".' },
      sqlQuery: { type: 'string', description: 'A single read-only SELECT you already ran in this conversation.' },
      cronExpression: { type: 'string', description: '5-field cron, e.g. "0 9 * * 1-5" (09:00 on weekdays).' },
      scheduleLabel: { type: 'string', description: 'The schedule in words, e.g. "Weekdays at 09:00".' },
      timezone: { type: 'string', description: 'IANA zone name, e.g. "America/New_York". Default UTC.' },
      thresholdMetric: {
        type: 'string',
        enum: [...THRESHOLD_METRICS],
        description: 'What is compared: row_count (number of rows returned), or, over thresholdColumn\'s numeric values: first_value (the first row that has one), sum or avg.',
      },
      thresholdColumn: {
        type: 'string',
        description: 'Required for first_value, sum and avg (not used by row_count): the result column, spelled exactly as run_sql returned it (e.g. CONVERSION_RATE).',
      },
      thresholdOperator: { type: 'string', enum: [...THRESHOLD_OPERATORS], description: 'The alert fires when <metric> <operator> <thresholdValue>.' },
      thresholdValue: { type: 'number' },
    },
    required: ['name', 'sqlQuery', 'cronExpression', 'scheduleLabel', 'thresholdMetric', 'thresholdOperator', 'thresholdValue'],
  },
};

/**
 * The tool for the run's connections (runConnectionList). With two or more, the
 * alert names the connection its SQL ran on: run_sql's can be any of them, and
 * the scheduler runs the alert on the one saved with it.
 */
export function scheduledQueryToolFor(connections: readonly RunConnection[]) {
  const { properties, required } = createScheduledQueryTool.input_schema;
  if (connections.length < 2) return createScheduledQueryTool;
  const connection = {
    type: 'string',
    enum: connections.map((c) => c.id),
    description: 'The connection the SQL ran on (its run_sql `connection`): the alert runs there.',
  };
  return { ...createScheduledQueryTool, input_schema: { type: 'object' as const, properties: { ...properties, connection }, required: [...required, 'connection'] } };
}

type AlertBody = Pick<
  FlatCreateBody,
  'name' | 'scheduleLabel' | 'cronExpression' | 'timezone' | 'thresholdMetric' | 'thresholdColumn' | 'thresholdOperator' | 'thresholdValue'
>;

const METRIC_WORDS: Record<AlertBody['thresholdMetric'], string> = { row_count: 'row count', first_value: 'first value', sum: 'sum', avg: 'average' };

const OPERATOR_SYMBOLS: Record<AlertBody['thresholdOperator'], string> = { gt: '>', lt: '<', gte: '>=', lte: '<=', eq: '=', neq: '!=' };

/**
 * The line the user confirms, rendered by the server from the validated alert
 * (canonical cron and zone), so the same alert always renders the same line.
 * Free text is JSON-quoted, so a quote in it can't make two alerts render alike.
 */
export function proposalLine(body: AlertBody, connection?: string): string {
  const metric =
    body.thresholdMetric === 'row_count'
      ? 'row count'
      : `${METRIC_WORDS[body.thresholdMetric]} of ${JSON.stringify(body.thresholdColumn ?? '')}`;
  const line = `${JSON.stringify(body.name)}: alert when ${metric} ${OPERATOR_SYMBOLS[body.thresholdOperator]} ${body.thresholdValue}, ${JSON.stringify(body.scheduleLabel)} (cron "${body.cronExpression}", ${body.timezone})`;
  // Named with two or more connections, so the user confirms where it runs too.
  return connection === undefined ? line : `${line}, on connection ${JSON.stringify(connection)}`;
}

export type ShownSql = { ok: true; sql: string } | { ok: false; reason: string };

/**
 * The SQL the user saw: the last sql code block of the agent's words as the
 * chat renders them (renderMessageHast, the browser's own markdown pipeline),
 * read from the rendered tree rather than the raw markdown. Raw HTML renders
 * too: rehype-sanitize drops comments, removes disallowed tags but keeps their
 * contents, and allows <details>, which collapses what it holds. So the last
 * sql block must be a top-level code block (a `pre` directly under the root),
 * and no sql block may follow it anywhere, or nothing counts as shown.
 */
export function shownSql(content: string): ShownSql {
  const root = renderMessageHast(stripAskUserCopy(content));
  const block = lastSqlBlock(root, null, null);
  if (!block) return { ok: false, reason: 'no sql block was shown' };
  if (!block.topLevel) return { ok: false, reason: 'the last sql block is not a top-level code block (it is inside HTML, a quote or a list)' };
  // Markup kept inside the code (<details>, <br>, <span>) shows differently
  // from its text: collapsed, or as a line break the text doesn't have.
  if (!block.code.children?.every((child) => child.type === 'text')) {
    return { ok: false, reason: 'the last sql block holds HTML' };
  }
  return { ok: true, sql: normalizeSql(block.code.children.map((child) => child.value ?? '').join('')) };
}

/** The last sql `code` element under `node`, in document order, and whether it is a `pre` directly under the root. */
function lastSqlBlock(node: HastNode, parent: HastNode | null, grandparent: HastNode | null): { code: HastNode; topLevel: boolean } | null {
  let found: { code: HastNode; topLevel: boolean } | null = null;
  const classes = node.properties?.className;
  // Case-insensitive: the chat renders ```SQL exactly like ```sql.
  if (node.tagName === 'code' && Array.isArray(classes) && classes.some((c) => String(c).toLowerCase() === 'language-sql')) {
    // A markdown fence renders `pre > code` alone; a raw <pre> can hold text
    // beside the code, shown in the same panel but outside what is checked.
    const alone = parent?.children?.length === 1;
    found = { code: node, topLevel: parent?.tagName === 'pre' && alone && grandparent?.type === 'root' };
  }
  for (const child of node.children ?? []) found = lastSqlBlock(child, node, parent) ?? found;
  return found;
}

/**
 * Only differences that can't change what runs: line endings, trailing
 * whitespace on a line, surrounding blank space and a final `;`. Line breaks
 * and inner whitespace stay (a `--` comment ends at its line; literals keep spaces).
 */
export function normalizeSql(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .trim()
    .replace(/;+$/, '')
    .trimEnd();
}

/** The stored ask and answer a run's confirmation is read from (loadAlertConfirmation). */
export interface AlertConfirmationSource {
  /** pending_questions of the assistant message right before the run's message. */
  asked: AskUserInput | null;
  /** That assistant message's content: the agent's words, then the question copy. */
  askedContent: string;
  /** The user of the run that asked: the one the offer was made to. */
  offeredTo: string | null;
  /** The run's own user message, and who sent it. */
  answer: string;
  answeredBy: string | null;
}

/** Whether `source` holds an alert offer (answered or not). */
function isAlertOffer(source: AlertConfirmationSource | null): boolean {
  return Boolean(source?.asked?.questions.some((q) => q.id === ALERT_QUESTION_ID));
}

/**
 * Whether `answer` is the user clicking ALERT_YES on an alert offer and nothing
 * else: a clarify ask with the one ALERT_QUESTION_ID question (single-select,
 * yes not recommended) and no assumptions, which the card sends on that click,
 * and an answer that is exactly what formatAnswersMessage writes for it. A
 * correction, a note, another question, a plan to revise or the auto-accept
 * note all make the answer differ.
 */
export function isAlertConfirmed(source: AlertConfirmationSource | null): boolean {
  const asked = source?.asked;
  if (!source || !asked || asked.kind !== 'clarify' || asked.assumptions?.length || asked.questions.length !== 1) return false;
  const [question] = asked.questions;
  if (question.id !== ALERT_QUESTION_ID || question.multi_select) return false;
  const yes = question.options.find((o) => o.label === ALERT_YES);
  if (!yes || yes.recommended) return false;
  return source.answer === formatAnswersMessage(asked, { answers: { [ALERT_QUESTION_ID]: { selected: [ALERT_YES] } } });
}

/** unconfirmed: no alert offer to answer yet, so the call is a proposal. */
type Binding = { ok: true } | { ok: false; unconfirmed: true } | { ok: false; unconfirmed: false; error: string };

/** Whether `source` confirms exactly this alert (`body`, `sqlQuery`) for `userId`. */
export function checkAlertConfirmation(
  source: AlertConfirmationSource | null,
  alert: { body: AlertBody; sqlQuery: string; connection?: string },
  userId: string,
): Binding {
  if (!source || !isAlertOffer(source)) return { ok: false, unconfirmed: true };
  if (!isAlertConfirmed(source)) {
    return {
      ok: false,
      unconfirmed: false,
      error: 'Not confirmed: the user did not accept this alert. Nothing was saved; do not offer it again.',
    };
  }
  const mismatch = (what: string): Binding => ({
    ok: false,
    unconfirmed: false,
    error: `Not created: ${what}. Nothing was saved; propose the alert again (step 1 and 2) if it should change.`,
  });
  if (!source.offeredTo || source.offeredTo !== userId || source.answeredBy !== userId) {
    return mismatch('the alert was offered to another user, and only they can confirm it');
  }
  const yes = source.asked?.questions.find((q) => q.id === ALERT_QUESTION_ID)?.options.find((o) => o.label === ALERT_YES);
  if (yes?.description?.trim() !== proposalLine(alert.body, alert.connection)) {
    return mismatch(`the name, condition or schedule (label, cron or time zone)${alert.connection === undefined ? '' : ' or connection'} differs from the proposal the user confirmed`);
  }
  const shown = shownSql(source.askedContent);
  if (!shown.ok) {
    return mismatch(`the proposal's SQL was not shown as a top-level sql block (${shown.reason})`);
  }
  if (shown.sql !== normalizeSql(alert.sqlQuery)) {
    return mismatch('the SQL differs from the last sql block shown with the proposal');
  }
  return { ok: true };
}

export interface CreateScheduledQueryCtx {
  userId: string;
  /** The admin who started the run while impersonating userId: the audit event's actor. */
  actingUserId?: string;
  orgId: string;
  runId: string;
  /** The run's SQL connection: the alert's SQL runs on it (W.8), unless the run has two or more. */
  connectionId?: string;
  /** The run's connections (runConnectionList): with two or more, the call names the one its SQL ran on. */
  connections?: readonly RunConnection[];
  /** RunConnections.stalePicksRefusal: set, nothing is proposed or saved. */
  stalePicksRefusal?: string;
  /** Injectable for tests; the default is loadAlertConfirmation. */
  loadConfirmation?: (params: { runId: string; orgId: string }) => Promise<AlertConfirmationSource | null>;
  /** Injectable for tests; the default is the route's createScheduledQuery. */
  create?: (raw: unknown, owner: { userId: string; orgId: string; connectionId?: string }) => Promise<CreateScheduledQueryResult>;
  /** Injectable for tests; the default is recordRunAuditEvent. */
  recordAudit?: (run: RunAuditActor, event: Omit<AuditEvent, 'actorEmail'>) => Promise<void>;
}

type AlertConnection = { ok: true; id?: string } | { ok: false; error: string };

/**
 * The connection the alert is saved on: the one the call names with two or more
 * connections, else the run's. The scheduler runs it there, on any engine.
 */
function alertConnection(connections: readonly RunConnection[], named: unknown, runConnectionId: string | undefined): AlertConnection {
  if (connections.length > 1) {
    if (typeof named !== 'string' || !named) return { ok: false, error: 'connection is required: the connection the alert SQL ran on (its run_sql `connection`).' };
    const connection = connections.find((c) => c.id === named);
    if (!connection) return { ok: false, error: `No connection "${named}". Use one of: ${connections.map((c) => c.id).join(', ')}.` };
    return { ok: true, id: connection.id };
  }
  return { ok: true, id: runConnectionId };
}

export async function executeCreateScheduledQuery(
  input: Record<string, unknown>,
  ctx: CreateScheduledQueryCtx,
): Promise<ToolResult> {
  // Every pick is stale: connectionId is the org's default, which the user left out. Refused before the proposal,
  // so the user isn't asked to confirm an alert that can't be saved.
  if (ctx.stalePicksRefusal) return { type: 'error', error: `Not created: ${ctx.stalePicksRefusal}` };
  const connections = ctx.connections ?? [];
  const multi = connections.length > 1;
  // Same wording as the route's strict body check.
  const fields: readonly string[] = multi ? [...TOOL_FIELDS, 'connection'] : TOOL_FIELDS;
  const refused = Object.keys(input).filter((k) => !fields.includes(k));
  if (refused.length) return { type: 'error', error: `Field cannot be set: ${refused.join(', ')}` };

  const { connection: named, ...body } = input;
  const raw: Record<string, unknown> = { ...body, thresholdEnabled: true };
  for (const key of TRIMMED_FIELDS) if (typeof raw[key] === 'string') raw[key] = (raw[key] as string).trim();
  // The route's own validation; createScheduledQuery runs it again before saving.
  const parsed = CreateBodySchema.safeParse(raw);
  if (!parsed.success) return { type: 'error', error: parsed.error.issues[0].message };
  // Never true: `checks` is not in TOOL_FIELDS. Narrows to the flat one-check body.
  if (parsed.data.checks) return { type: 'error', error: 'Field cannot be set: checks' };
  // The scheduler reads every metric but row_count from this column, and finds
  // no value (so never alerts) without it. The Settings form requires it too.
  if (parsed.data.thresholdMetric !== 'row_count' && !parsed.data.thresholdColumn) {
    return { type: 'error', error: `Threshold column is required for ${parsed.data.thresholdMetric}` };
  }
  const target = alertConnection(connections, named, ctx.connectionId);
  if (!target.ok) return { type: 'error', error: target.error };
  // The scheduler refuses anything else when it runs; say so now instead, by the rules of the engine it runs
  // on: Snowflake's would refuse valid Postgres. No id: the default's, once the one-time pin has run;
  // it is passed on, so createScheduledQuery doesn't check it again.
  const dialect =
    target.id === undefined
      ? (await savedSqlDialects(ctx.orgId, connections))(undefined)
      : (connections.find((c) => c.id === target.id)?.dialect ?? 'snowflake');
  if (!checkReadOnlySql(parsed.data.sqlQuery, DIALECTS[dialect]).ok) return { type: 'error', error: 'Only SELECT queries are allowed' };
  const proposal = proposalLine(parsed.data, multi ? target.id : undefined);
  if (proposal.length > MAX_PROPOSAL_LENGTH) {
    return { type: 'error', error: `The proposal line is ${proposal.length} characters; the card shows at most ${MAX_PROPOSAL_LENGTH}. Shorten the name.` };
  }

  const load = ctx.loadConfirmation ?? loadAlertConfirmation;
  const binding = checkAlertConfirmation(
    await load({ runId: ctx.runId, orgId: ctx.orgId }),
    { body: parsed.data, sqlQuery: parsed.data.sqlQuery, ...(multi && { connection: target.id }) },
    ctx.userId,
  );
  if (!binding.ok && binding.unconfirmed) {
    return {
      type: 'data',
      data: {
        created: false,
        proposal,
        next_step: `Nothing was saved. Show the alert SQL as the last \`\`\`sql block of your answer, then call ask_user with question id "${ALERT_QUESTION_ID}", options "${ALERT_NO}" and "${ALERT_YES}" (neither recommended), and \`proposal\` verbatim as the "${ALERT_YES}" description.`,
      },
    };
  }
  if (!binding.ok) return { type: 'error', error: binding.error };

  const created = await (ctx.create ?? createScheduledQuery)(raw, { userId: ctx.userId, orgId: ctx.orgId, ...(target.id !== undefined && { connectionId: target.id }), dialect });
  if (!created.ok) return { type: 'error', error: created.error };

  const sq = created.scheduledQuery;
  // The same event POST /api/scheduled-queries records, so an alert created
  // through the agent shows in the audit log too. The actor is the admin who
  // started the run while impersonating its user, if one did.
  const auditEvent = {
    orgId: ctx.orgId,
    action: 'scheduled_query.create',
    target: sq.id,
    metadata: { name: sq.name, cronExpression: sq.cronExpression, slackChannels: sq.slackChannels, via: 'agent' },
  };
  try {
    await (ctx.recordAudit ?? recordRunAuditEvent)({ userId: ctx.userId, actingUserId: ctx.actingUserId }, auditEvent);
  } catch (err) {
    // Best effort: the alert is saved either way.
    console.error('[audit] failed to record scheduled_query.create (agent):', err instanceof Error ? err.message : err);
  }
  return {
    type: 'data',
    data: {
      created: true,
      id: sq.id,
      name: sq.name,
      schedule: sq.scheduleLabel,
      cron_expression: sq.cronExpression,
      timezone: sq.timezone,
      condition: proposal,
      next_run_at: sq.nextRunAt,
      notifies: 'the user, in the app, whenever the condition holds',
      manage_at: '/settings/scheduled-queries',
    },
  };
}

/** The reads loadAlertConfirmation makes; injectable so its rules are testable without a database. */
export interface ConfirmationStore {
  run(runId: string, orgId: string): Promise<{ sessionId: string; messageId: string | null } | null>;
  message(id: string, sessionId: string): Promise<{ content: string; createdAt: Date | null; createdByUserId: string | null } | null>;
  /** The latest message of the session created before `before`. */
  messageBefore(sessionId: string, before: Date): Promise<{ role: string; content: string; metadata: { pending_questions?: AskUserInput & { id: string } } | null } | null>;
  /** The user of the session's run whose ask_user call had this id. */
  askedBy(sessionId: string, orgId: string, callId: string): Promise<string | null>;
}

export const dbConfirmationStore: ConfirmationStore = {
  async run(runId, orgId) {
    const [row] = await db
      .select({ sessionId: runs.sessionId, messageId: runs.messageId })
      .from(runs)
      .where(and(eq(runs.id, runId), eq(runs.orgId, orgId)));
    return row ?? null;
  },
  async message(id, sessionId) {
    const [row] = await db
      .select({ content: messages.content, createdAt: messages.createdAt, createdByUserId: messages.createdByUserId })
      .from(messages)
      .where(and(eq(messages.id, id), eq(messages.sessionId, sessionId)));
    return row ?? null;
  },
  async messageBefore(sessionId, before) {
    const [row] = await db
      .select({ role: messages.role, content: messages.content, metadata: messages.metadata })
      .from(messages)
      .where(and(eq(messages.sessionId, sessionId), lt(messages.createdAt, before)))
      .orderBy(desc(messages.createdAt))
      .limit(1);
    return row ?? null;
  },
  // The ask's id is its tool call id (run.ts), and the ask_user tool_result
  // event carries that call id: the event names the run, the run its user.
  async askedBy(sessionId, orgId, callId) {
    const [row] = await db
      .select({ userId: runs.userId })
      .from(runEvents)
      .innerJoin(runs, eq(runs.id, runEvents.runId))
      .where(
        and(
          eq(runs.sessionId, sessionId),
          eq(runs.orgId, orgId),
          eq(runEvents.type, 'tool_result'),
          sql`${runEvents.data}->>'toolName' = ${ASK_USER_TOOL_NAME}`,
          sql`${runEvents.data}->>'callId' = ${callId}`,
        ),
      )
      .limit(1);
    return row?.userId ?? null;
  },
};

/**
 * The run's user message (the answer) and the assistant message right before
 * it (the ask), with who asked and who answered. Null when the run, its message
 * or a preceding ask isn't there.
 */
export async function loadAlertConfirmation(
  { runId, orgId }: { runId: string; orgId: string },
  store: ConfirmationStore = dbConfirmationStore,
): Promise<AlertConfirmationSource | null> {
  const run = await store.run(runId, orgId);
  if (!run?.messageId) return null;
  const answer = await store.message(run.messageId, run.sessionId);
  if (!answer?.createdAt) return null;
  const asked = await store.messageBefore(run.sessionId, answer.createdAt);
  const pending = asked?.role === 'assistant' ? asked.metadata?.pending_questions : undefined;
  if (!asked || !pending) return null;
  return {
    asked: pending,
    askedContent: asked.content,
    offeredTo: await store.askedBy(run.sessionId, orgId, pending.id),
    answer: answer.content,
    answeredBy: answer.createdByUserId,
  };
}
