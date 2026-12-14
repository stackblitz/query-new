/**
 * Guidance for the plan tools (create_plan, update_plan_step, revise_plan).
 * `chat` plans multi-step analyses by the agent's own judgement;
 * `build` (dashboard, app builder) seeds the plan from the approved
 * confirm_plan. Short on purpose: the tools' descriptions carry the details.
 */
export function workingPlanGuidance(mode: 'chat' | 'build'): string {
  const when =
    mode === 'chat'
      ? 'Make a plan only when the request has 3+ distinct parts the user would want to track (separate questions, sections, or charts); exploratory, schema and validation queries don\'t count. "What was ARR last month, by plan?" is one part: no plan. "Why did ARR dip in October: size it, break it down by region and segment, and draft a summary for leadership" has three: plan it. Then call `create_plan` once the requirements check passes, before you start: `purpose` is the user\'s goal in their words, `steps` the parts they asked for. A follow-up to work already planned needs no new plan.'
      : 'Once a `confirm_plan` is approved, call `create_plan` before your first build action: `purpose` from the plan summary, `steps` from its steps. Small follow-up edits need no plan.';
  return `${when} Mark a step \`in_progress\` when you start it and \`done\` (with a one-line \`note\`) when you finish it (\`update_plan_step\`); when the approach changes or the user redirects, \`revise_plan\`. Before your final answer, re-read the purpose and check the answer serves it. The user sees the plan as you work: never ask them to approve it. If these tools are not in your tool list, skip this.`;
}

export function workingPlanSection(mode: 'chat' | 'build'): string {
  return `## Working plan

${workingPlanGuidance(mode)}`;
}
