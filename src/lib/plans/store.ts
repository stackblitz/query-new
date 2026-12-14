import { and, eq, inArray, notExists, sql, type SQL } from 'drizzle-orm';
import { db } from '@/lib/db';
import { artifacts, messages, runs, sessionPlans } from '@/lib/db/schema';
import {
  applyRevision,
  applyStepUpdate,
  applyUserSteps,
  newSteps,
  PlanInputError,
  stripLinks,
  stripMissingLinks,
  type StepUpdate,
} from './ops';
import { renderPlan, type PlanEdit, type PlanStep, type PlanStepStatus, type SessionPlan } from './types';

// The session plan store. Org-scoped like every org_id table, and
// versioned: each write is `version = expected + 1 WHERE version = expected`,
// so two writers can't silently overwrite each other. The agent's tools retry
// on the latest copy (their edits are small and self-contained); a user's edit
// was made against what they saw, so it is refused (PlanConflictError -> 409).

/** 'agent' or a user id. */
export type PlanAuthor = string;
export const AGENT_AUTHOR = 'agent';

export class PlanConflictError extends Error {
  readonly current: SessionPlan | null;
  constructor(current: SessionPlan | null) {
    super('The plan changed since it was loaded.');
    this.name = 'PlanConflictError';
    this.current = current;
  }
}

/**
 * revise_plan made against a plan a user has edited since the agent last saw
 * it: re-applying the agent's full list would drop the user's changes. The
 * message carries the current plan, so the model can revise from it.
 */
export class PlanRevisionConflictError extends PlanInputError {
  readonly current: SessionPlan;
  constructor(current: SessionPlan, seenVersion: number) {
    super(
      `The user edited the plan since you last saw it (v${seenVersion} -> v${current.version}), so this revision was not applied. ` +
        `Revise from the current plan, keeping their changes:\n${renderPlan(current)}`,
    );
    this.name = 'PlanRevisionConflictError';
    this.current = current;
  }
}

export class PlanNotFoundError extends Error {
  constructor() {
    super('This conversation has no plan yet.');
    this.name = 'PlanNotFoundError';
  }
}

const AGENT_WRITE_ATTEMPTS = 3;

type Row = typeof sessionPlans.$inferSelect;

function toPlan(row: Row): SessionPlan {
  return {
    id: row.id,
    sessionId: row.sessionId,
    purpose: row.purpose,
    steps: row.steps,
    version: row.version,
    updatedBy: row.updatedBy,
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function getPlan(sessionId: string, orgId: string): Promise<SessionPlan | null> {
  const [row] = await db
    .select()
    .from(sessionPlans)
    .where(and(eq(sessionPlans.sessionId, sessionId), eq(sessionPlans.orgId, orgId)));
  return row ? toPlan(row) : null;
}

/**
 * create_plan: a new plan for the session, replacing any earlier one (a new
 * request in the same conversation gets a fresh plan). The version keeps
 * counting so a panel holding the old plan can't write over the new one.
 */
export async function createPlan(
  sessionId: string,
  orgId: string,
  input: { purpose: string; steps: Array<{ title: string }> },
  author: PlanAuthor,
): Promise<SessionPlan> {
  const steps = newSteps(input.steps);
  const [row] = await db
    .insert(sessionPlans)
    .values({ orgId, sessionId, purpose: input.purpose, steps, version: 1, updatedBy: author })
    .onConflictDoUpdate({
      target: sessionPlans.sessionId,
      set: {
        purpose: input.purpose,
        steps,
        version: sql`${sessionPlans.version} + 1`,
        updatedBy: author,
        updatedAt: new Date(),
      },
      // A session is in one org; this keeps a write from crossing into another.
      setWhere: eq(sessionPlans.orgId, orgId),
    })
    .returning();
  if (!row) throw new PlanNotFoundError();
  return toPlan(row);
}

/** Write `next` over the plan at `expectedVersion`; null when it moved on meanwhile. */
async function writeIfVersion(
  sessionId: string,
  orgId: string,
  expectedVersion: number,
  next: { purpose: string; steps: PlanStep[] },
  author: PlanAuthor,
  also?: SQL,
): Promise<SessionPlan | null> {
  const [row] = await db
    .update(sessionPlans)
    .set({ purpose: next.purpose, steps: next.steps, version: expectedVersion + 1, updatedBy: author, updatedAt: new Date() })
    .where(
      and(
        eq(sessionPlans.sessionId, sessionId),
        eq(sessionPlans.orgId, orgId),
        eq(sessionPlans.version, expectedVersion),
        also,
      ),
    )
    .returning();
  return row ? toPlan(row) : null;
}

/**
 * The agent's edits: applied to the latest copy, retried if a user edit lands
 * in between. `change` returning null means nothing to write: the current plan
 * is returned as is, without a new version.
 */
async function agentWrite(
  sessionId: string,
  orgId: string,
  change: (plan: SessionPlan) => { purpose: string; steps: PlanStep[] } | null,
): Promise<SessionPlan> {
  for (let attempt = 0; attempt < AGENT_WRITE_ATTEMPTS; attempt++) {
    const current = await getPlan(sessionId, orgId);
    if (!current) throw new PlanNotFoundError();
    const next = change(current);
    if (!next) return current;
    const written = await writeIfVersion(sessionId, orgId, current.version, next, AGENT_AUTHOR);
    if (written) return written;
  }
  throw new PlanConflictError(await getPlan(sessionId, orgId));
}

export function updatePlanStep(sessionId: string, orgId: string, update: StepUpdate): Promise<SessionPlan> {
  return agentWrite(sessionId, orgId, (plan) => ({ purpose: plan.purpose, steps: applyStepUpdate(plan.steps, update) }));
}

/**
 * `seenVersion`: the newest plan the agent has seen (its last plan tool result,
 * or the plan in its prompt). Refused when a user has edited it since.
 */
export function revisePlan(
  sessionId: string,
  orgId: string,
  input: { steps: Array<{ id?: string; title: string; status?: PlanStepStatus }>; purpose?: string },
  seenVersion?: number,
): Promise<SessionPlan> {
  return agentWrite(sessionId, orgId, (plan) => {
    if (seenVersion !== undefined && plan.version > seenVersion && plan.updatedBy !== AGENT_AUTHOR) {
      throw new PlanRevisionConflictError(plan, seenVersion);
    }
    return { purpose: input.purpose ?? plan.purpose, steps: applyRevision(plan.steps, input.steps) };
  });
}

/**
 * A run ended without saving its reply (`messageId`) or some charts: drop the
 * links its steps got to them. Returns the plan when it changed, null when there
 * was nothing to drop (or no plan).
 */
export async function clearRunLinks(
  sessionId: string,
  orgId: string,
  run: { messageId?: string; artifactIds: readonly string[] },
): Promise<SessionPlan | null> {
  let changed = false;
  try {
    const plan = await agentWrite(sessionId, orgId, (current) => {
      const steps = stripLinks(current.steps, run.messageId, run.artifactIds);
      changed = steps !== null;
      return steps && { purpose: current.purpose, steps };
    });
    return changed ? plan : null;
  } catch (err) {
    if (err instanceof PlanNotFoundError) return null;
    throw err;
  }
}

/**
 * clearRunLinks for a run whose process died: the ids of what it
 * didn't save went with that process, so every link without a row is dropped.
 * Not while a run in the session is pending or running: its reply and charts
 * aren't saved yet either, and its own end drops whichever it doesn't save.
 * Checked again in the write, so a run admitted meanwhile is never stripped.
 * Returns the plan when it changed, null when there was nothing to drop, no
 * plan, or a live run.
 */
export async function clearDeadRunLinks(sessionId: string, orgId: string): Promise<SessionPlan | null> {
  const liveRun = () =>
    db
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.sessionId, sessionId), eq(runs.orgId, orgId), inArray(runs.status, ['pending', 'running'])));
  for (let attempt = 0; attempt < AGENT_WRITE_ATTEMPTS; attempt++) {
    const current = await getPlan(sessionId, orgId);
    if (!current) return null;
    if ((await liveRun().limit(1)).length > 0) return null;
    const steps = stripMissingLinks(current.steps, await savedLinks(sessionId, current.steps));
    if (!steps) return null;
    const written = await writeIfVersion(sessionId, orgId, current.version, { purpose: current.purpose, steps }, AGENT_AUTHOR, notExists(liveRun()));
    if (written) return written;
  }
  throw new PlanConflictError(await getPlan(sessionId, orgId));
}

/** Which of the replies and artifacts the steps link to exist, in the plan's session. */
async function savedLinks(sessionId: string, steps: PlanStep[]): Promise<{ messageIds: Set<string>; artifactIds: Set<string> }> {
  const messageIds = [...new Set(steps.flatMap((s) => (s.messageId ? [s.messageId] : [])))];
  const artifactIds = [...new Set(steps.flatMap((s) => s.artifactIds ?? []))];
  const [savedMessages, savedArtifacts] = await Promise.all([
    messageIds.length > 0
      ? db.select({ id: messages.id }).from(messages).where(and(eq(messages.sessionId, sessionId), inArray(messages.id, messageIds)))
      : [],
    artifactIds.length > 0
      ? db.select({ id: artifacts.id }).from(artifacts).where(and(eq(artifacts.sessionId, sessionId), inArray(artifacts.id, artifactIds)))
      : [],
  ]);
  return { messageIds: new Set(savedMessages.map((m) => m.id)), artifactIds: new Set(savedArtifacts.map((a) => a.id)) };
}

/**
 * A user's edit from the plan panel, made against `edit.version`. Returns the
 * plan before and after, so the caller can tell a running agent what changed.
 */
export async function editPlan(
  sessionId: string,
  orgId: string,
  edit: PlanEdit,
  userId: string,
): Promise<{ before: SessionPlan; after: SessionPlan }> {
  const current = await getPlan(sessionId, orgId);
  if (!current) throw new PlanNotFoundError();
  if (current.version !== edit.version) throw new PlanConflictError(current);
  const next = {
    purpose: edit.purpose ?? current.purpose,
    steps: edit.steps ? applyUserSteps(current.steps, edit.steps) : current.steps,
  };
  const written = await writeIfVersion(sessionId, orgId, edit.version, next, userId);
  if (!written) throw new PlanConflictError(await getPlan(sessionId, orgId));
  return { before: current, after: written };
}
