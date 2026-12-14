import { MAX_PLAN_STEPS, PLAN_STEP_STATUSES } from './types';

// The agent's plan tools. Built in src/lib/agent/zidane/tools.ts,
// for top-level interactive runs only (the modes and surfaces that get
// ask_user); never for sub-agents.

export const CREATE_PLAN_TOOL = 'create_plan';
export const UPDATE_PLAN_STEP_TOOL = 'update_plan_step';
export const REVISE_PLAN_TOOL = 'revise_plan';
export const PLAN_TOOL_NAMES: ReadonlySet<string> = new Set([CREATE_PLAN_TOOL, UPDATE_PLAN_STEP_TOOL, REVISE_PLAN_TOOL]);

export const planToolSpecs = [
  {
    name: CREATE_PLAN_TOOL,
    description: `Write the working plan for a multi-step analysis or build. The user sees it pinned above the chat while you work, and it stays in your context on every later turn, so the purpose and progress survive a long conversation. Use it only when the request has 3+ distinct parts the user would want to track (separate questions, sections, charts, or a build); exploratory, schema and validation queries don't count. Replaces any earlier plan in this conversation. Do not ask the user to approve it. Returns the plan with its step ids.`,
    inputSchema: {
      type: 'object',
      properties: {
        purpose: { type: 'string', description: "The user's goal, in their words: what the analysis or build is for." },
        steps: {
          type: 'array',
          items: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] },
          description: `2-${MAX_PLAN_STEPS} short steps, in order.`,
        },
      },
      required: ['purpose', 'steps'],
    },
  },
  {
    name: UPDATE_PLAN_STEP_TOOL,
    description: `Mark a plan step in_progress when you start it and done (or skipped) when you finish it, with an optional one-line note of what you found or why. Charts made while a step is in progress are linked to it. Returns the updated plan.`,
    inputSchema: {
      type: 'object',
      properties: {
        step_id: { type: 'string', description: 'The step id, e.g. "s2".' },
        status: { type: 'string', enum: [...PLAN_STEP_STATUSES] },
        note: { type: 'string', description: 'Optional: the finding or the reason, in one line.' },
      },
      required: ['step_id', 'status'],
    },
  },
  {
    name: REVISE_PLAN_TOOL,
    description: `Change the plan when the approach changes or the user redirects: pass the full step list in its new order. Keep a step by passing its id (it keeps its status and note); leave id out for a new step; steps left out are removed. Returns the revised plan.`,
    inputSchema: {
      type: 'object',
      properties: {
        steps: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Existing step id, to keep it.' },
              title: { type: 'string' },
              status: { type: 'string', enum: [...PLAN_STEP_STATUSES] },
            },
            required: ['title'],
          },
        },
        purpose: { type: 'string', description: 'Only if the goal itself changed.' },
      },
      required: ['steps'],
    },
  },
] as const;
