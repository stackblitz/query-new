import { z } from 'zod';

// ===========================================================================
// Session plans: the working plan an agent writes for a multi-step
// analysis or build, kept on the session so every later run, and the user,
// can see the purpose and how far along it is. Shared by the server (store,
// tools, prompt section) and the client (PlanPanel), so no server imports.
// ===========================================================================

export const PLAN_STEP_STATUSES = ['pending', 'in_progress', 'done', 'skipped'] as const;
export type PlanStepStatus = (typeof PLAN_STEP_STATUSES)[number];

export const MAX_PLAN_STEPS = 20;
export const MAX_PURPOSE_CHARS = 600;
export const MAX_STEP_TITLE_CHARS = 200;
export const MAX_STEP_NOTE_CHARS = 500;
/** Artifacts linked to one step; older links drop off first. */
export const MAX_STEP_ARTIFACTS = 10;

export interface PlanStep {
  id: string;
  title: string;
  status: PlanStepStatus;
  note?: string;
  /** Artifacts (charts) made while the step was being worked on. */
  artifactIds?: string[];
  /** The assistant message of the run that finished the step. */
  messageId?: string;
}

export interface SessionPlan {
  id: string;
  sessionId: string;
  purpose: string;
  steps: PlanStep[];
  version: number;
  /** 'agent', or the id of the user who last edited it. */
  updatedBy: string;
  updatedAt: string;
}

export const purposeSchema = z.string().trim().min(1).max(MAX_PURPOSE_CHARS);
export const stepTitleSchema = z.string().trim().min(1).max(MAX_STEP_TITLE_CHARS);
export const stepNoteSchema = z.string().trim().max(MAX_STEP_NOTE_CHARS);
const stepIdSchema = z.string().trim().min(1).max(40);

/**
 * A step as a user edit sends it: id omitted for a new one; status and note
 * only when the user changed them (otherwise the step keeps what it has).
 */
export const editStepSchema = z.object({
  id: stepIdSchema.optional(),
  title: stepTitleSchema,
  status: z.enum(PLAN_STEP_STATUSES).optional(),
  note: stepNoteSchema.optional(),
});

/** PATCH /api/sessions/[id]/plan. `version`: the plan the edit form was opened on. */
export const planEditSchema = z
  .object({
    version: z.number().int().min(1),
    purpose: purposeSchema.optional(),
    steps: z.array(editStepSchema).min(1).max(MAX_PLAN_STEPS).optional(),
  })
  .refine((v) => v.purpose !== undefined || v.steps !== undefined, { message: 'Nothing to change.' })
  .refine((v) => !v.steps || uniqueIds(v.steps), { message: 'Step ids must be unique.' });

export type PlanEdit = z.infer<typeof planEditSchema>;

/** create_plan. */
export const createPlanSchema = z.object({
  purpose: purposeSchema,
  steps: z.array(z.object({ title: stepTitleSchema })).min(1).max(MAX_PLAN_STEPS),
});

/** update_plan_step. */
export const updateStepSchema = z.object({
  step_id: stepIdSchema,
  status: z.enum(PLAN_STEP_STATUSES),
  note: stepNoteSchema.optional(),
});

/** revise_plan: a kept step passes its id; a new one passes only a title. */
export const revisePlanSchema = z
  .object({
    steps: z
      .array(
        z.object({
          id: stepIdSchema.optional(),
          title: stepTitleSchema,
          status: z.enum(PLAN_STEP_STATUSES).optional(),
        }),
      )
      .min(1)
      .max(MAX_PLAN_STEPS),
    purpose: purposeSchema.optional(),
  })
  .refine((v) => uniqueIds(v.steps), { message: 'Step ids must be unique.' });

function uniqueIds(steps: Array<{ id?: string }>): boolean {
  const ids = steps.map((s) => s.id).filter(Boolean);
  return new Set(ids).size === ids.length;
}

/** Steps finished or set aside, out of all steps. */
export function planProgress(steps: PlanStep[]): { done: number; total: number } {
  return { done: steps.filter((s) => s.status === 'done' || s.status === 'skipped').length, total: steps.length };
}

const STATUS_MARK: Record<PlanStepStatus, string> = {
  pending: '[ ]',
  in_progress: '[~]',
  done: '[x]',
  skipped: '[-]',
};

/**
 * The plan as the agent reads it: in tool results, the per-run prompt section
 * and plan-edit steers. Compact on purpose; it rides along on every run.
 */
export function renderPlan(plan: Pick<SessionPlan, 'purpose' | 'steps' | 'version'>): string {
  const { done, total } = planProgress(plan.steps);
  const lines = plan.steps.map((s) => {
    const note = s.note ? ` — ${s.note}` : '';
    return `${STATUS_MARK[s.status]} ${s.id}: ${s.title}${note}`;
  });
  return [
    `Purpose: ${plan.purpose}`,
    `Progress: ${done}/${total} (v${plan.version}; [ ] pending, [~] in progress, [x] done, [-] skipped)`,
    ...lines,
  ].join('\n');
}
