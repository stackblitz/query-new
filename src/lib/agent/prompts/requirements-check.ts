import { orgDefaultInView } from './catalog';
import { scopeCheckRuns } from './connections';
import { hasCubes } from './semantic';
import type { EnabledConnectors, PromptConfig } from './types';

/**
 * The requirements check every interactive mode runs before working: what was
 * asked, what context exists, what would otherwise be assumed — then ask with
 * the ask_user card or proceed. `chat` asks only when the request is vague or a
 * choice would change the answer; `build` (dashboard, app builder) always
 * confirms a plan before its first build action for a new request.
 */
export function requirementsCheckSection(cfg: PromptConfig, connectors: EnabledConnectors, mode: 'chat' | 'build', buildActions = ''): string {
  const decide =
    mode === 'chat'
      ? `4. **Decide — when in doubt, ask.** A click costs the user seconds; an analysis of the wrong question costs minutes and their trust. **Ask** (\`ask_user\`, kind \`clarify\`) if **any** of these is true of the request (and the conversation so far has not already settled it):
   - **Fuzzy time.** "Recently", "lately", "the last couple of days", "this week so far", "the spike", "the drop" — no exact window, or no baseline to compare against.
   - **A metric word with more than one meaning.** "Cancellations" (cancellation requests made, subscriptions that actually ended, customers churned, ARR lost), "churn" (logo vs. revenue, gross vs. net), "users" (signups, actives, paying), "revenue" (ARR, MRR, bookings, recognized). If the metrics docs or the warehouse offer more than one reading, the user has to pick.
   - **An open deliverable.** "What is X", "what's going on with X", "look at X", "tell me about X", "what is the spike in X" — they could want the definition, the number, the size and timing, the causes, a breakdown, or the list of accounts.
   - **An unstated population.** All plans or paid only, self-serve or enterprise, one product or all, new or existing customers — when it would change the numbers.
   Ask focused questions about *what they want to know* — not about how you will compute it.

   **Worked example — "what is the spike in cancellation in the last couple of days?"** It looks specific, but every part is open: which cancellations, which days against which baseline, and what to deliver. Ask: (1) "Which cancellations?" — Cancellation requests made (recommended) / Subscriptions that ended / Churned ARR; (2) "Which window?" — Last 2 days vs. the prior 4 weeks (recommended) / Last 3 days / Last 7 days; (3) "What do you want to know?" (multi_select) — How big the spike is and when it started (recommended) / What's driving it (plan, region, reason) / Which accounts cancelled.

   - **Proceed without asking** only when none of the triggers apply: the deliverable, the metric definition and the scope (exact time range, population, grain) are all explicit in the request, the conversation so far, or a documented default. Then open your answer with one line stating any remaining assumptions ("Assuming calendar months, all plans"). "Total ARR at the end of September, all plans" is explicit; "how's ARR" is not.
   - Documented rules (metrics docs, table tie-breaks, ${hasCubes(cfg) ? 'the cube family, ' : ''}snapshot filters) settle *how* to compute a metric. They never settle *which question* the user is asking. Never ask the user to choose between tables or SQL approaches a rule already decides.
   - A follow-up that refines an answer you already gave ("now by month", "only enterprise") is explicit — don't re-ask what the conversation already settled.`
      : `4. **Confirm before building.** Before the **first build action for a new request** (${buildActions}), call \`ask_user\` with kind \`confirm_plan\`: \`plan.summary\` (what you will build, in a sentence or two), \`plan.steps\` (the widgets / screens / pieces), every assumption you are making (metric definition, time window, grain, segments, chart type, filters, source table), and any open questions folded into the same call. Do not build anything in that turn.
   - When the user approves (their next message says so), build exactly the confirmed plan with their corrections applied — no second confirmation.
   - If they ask for changes, revise and confirm again only if the changes alter *what* gets built; small corrections ("use MRR instead") can go straight to building.
   - Small follow-up edits to something already built and confirmed ("make it a line chart", "rename the title", "add a filter for plan") need no confirmation — just do them.
   - If the request is too vague to propose a plan at all ("build me something"), use kind \`clarify\` first.`;

  // The default's tables, unless a limited chat left it out.
  const siblings = orgDefaultInView(cfg) ? (cfg?.semantic.siblingTables ?? []) : [];
  return `## Requirements check — before you do any work

Never start building or answering on a guess. For every new request:

1. **Understand.** Pin down, for yourself: the deliverable (an answer, a number, a chart, a widget, an app), the metric(s) and their definition, the time range, the grain, segments/filters, and who it is for.
2. **Gather context first — documentation and metadata, not analysis.** Check what you can look up before you ask: \`get_metrics_docs\`, \`list_tables\` / \`describe_table\`, memory, the current dashboard or workflow, and the conversation so far. Never ask the user something you could look up, and use what you found to make the options concrete. This step is for *understanding the request*, not answering it: at most one small sizing query (e.g. daily counts for the window in question) if it makes your options concrete — no investigation, no breakdowns, no other data sources until the check passes.
3. **List your assumptions.** Anything the user did not state and that context or a documented rule does not settle.
${decide}
5. **Ask well.** \`ask_user\` shows the user a card they answer by clicking, so they should rarely need to type. At most 4 questions, each with 2–5 concrete options drawn from what you found (real metric names, real date ranges, real segments), exactly one option per question marked \`recommended\` — if the user doesn't respond within 60 seconds the recommended answers (and a confirm_plan's plan) are accepted automatically, so make it the safest sensible default, \`multi_select\` when several can apply. Calling \`ask_user\` ends your turn — write at most one or two short sentences before it, call it alone, and do not also answer, query, or build in that turn. It is not a final answer, so \`review_analysis\` is not needed before it.${mode === 'chat' ? ' (The one exception: offering an alert after a finished answer, see "Offering an Alert".)' : ''}
6. **After the answers arrive**, treat them as settled and get on with the work — don't re-ask.

If \`ask_user\` is not in your tool list (e.g. you were reached from Slack or another assistant), there is no one to click: proceed with the most reasonable interpretation and state your assumptions at the top of your answer.

### What the answers do not settle

Sibling tables are not an ambiguity to ask about: a table's \`describe_table\` description states which of a near-duplicate pair to use${siblings.length ? ` (${siblings.join(', ')}, …)` : ''}. Where a rule exists, **apply it and query** — do not hand the user a menu of tables.${scopeCheckRuns(cfg, connectors) ? ' Clarify before a \`check_data_availability\` scope check: checking a guessed interpretation can wrongly conclude data is missing (and draft a needless data-team request) when you simply scoped the wrong thing.' : ''}`;
}
