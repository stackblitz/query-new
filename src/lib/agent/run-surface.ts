// Which product surface started a run. Stored on runs.surface so usage can be
// split by where value comes from, not only UI vs MCP. The column is NOT NULL
// with no default, so every insert(runs) site has to decide, and this is the
// one place that decides.
export const RUN_SURFACES = [
  'chat',
  'dashboard',
  'drilldown',
  'workflow',
  'builder',
  'certification',
  'mcp',
  'slack',
  'eval',
  'paper',
  'monitor',
] as const;

export type RunSurface = (typeof RUN_SURFACES)[number];

// How the request reached us. Non-web entries only ever start plain chat-mode
// runs (run_analysis refuses dashboard/workflow/builder sessions), so the entry
// alone names the surface. 'monitor': a chat monitor's scheduled slot.
export type RunEntry = 'web' | 'mcp' | 'slack' | 'eval' | 'monitor';

export interface RunModeFlags {
  dashboardId?: string | null;
  workflowId?: string | null;
  paperId?: string | null;
  isDashboardDrilldown?: boolean;
  isCertificationReview?: boolean;
  isCertificationFix?: boolean;
  isBuilder?: boolean;
}

export function resolveRunSurface(entry: RunEntry, mode: RunModeFlags = {}): RunSurface {
  if (entry !== 'web') return entry;
  // Most specific first: a certification review also carries dashboardId, and
  // a drilldown session is a dashboard-scoped chat.
  if (mode.isCertificationReview || mode.isCertificationFix) return 'certification';
  if (mode.isBuilder) return 'builder';
  if (mode.workflowId) return 'workflow';
  if (mode.paperId) return 'paper';
  if (mode.isDashboardDrilldown) return 'drilldown';
  if (mode.dashboardId) return 'dashboard';
  return 'chat';
}

// Surfaces with someone at a screen who can click an ask_user card. MCP and
// Slack callers, and evals (nobody clicks), get the answer as text with no card to answer, so the agent
// proceeds and states its assumptions there instead of stopping to ask.
const ASK_USER_SURFACES: ReadonlySet<RunSurface> = new Set(['chat', 'dashboard', 'drilldown', 'builder', 'paper']);

export function surfaceAllowsAskUser(surface: string | null | undefined): boolean {
  return surface != null && ASK_USER_SURFACES.has(surface as RunSurface);
}

// Eval runs (the harness's and an org's in-app runs) leave no memory
// behind: no session memory extracted after the run, and the memory tool can
// read but not write. Otherwise an admin's eval run would teach their own
// chats, and one case's notes would feed the next case's answer. Workflow
// prompts and app questions are editor-authored, not the viewer's authority
// to change memories carried into their other chats.
// Paper runs also consume other people's comments: never teach the user's other chats.
// Monitor runs act as their owner on a timer, with nobody watching: they neither.
export function surfaceWritesMemories(surface: string | null | undefined): boolean {
  return surface !== 'eval' && surface !== 'workflow' && surface !== 'paper' && surface !== 'monitor';
}

// Eval runs edit no paper: a case replayed from a chat that edited one would
// leave real suggestions, and an agent version, on it every run. They may still read it.
// Nor do monitor runs: they report into their chat and change nothing else.
export function surfaceEditsPapers(surface: string | null | undefined): boolean {
  return surface !== 'eval' && surface !== 'monitor';
}

// save_chat_as_paper is the web chat's, a dashboard chart's drill-down chat
// included: its user sees the paper's link in the reply, and it
// makes a real paper. Not MCP (create_paper takes from_session_id), Slack,
// evals, saved workflows or the dashboard, paper and builder chats.
const SAVES_CHAT_AS_PAPER: ReadonlySet<RunSurface> = new Set(['chat', 'drilldown']);

export function surfaceSavesChatAsPaper(surface: string | null | undefined): boolean {
  return surface != null && SAVES_CHAT_AS_PAPER.has(surface as RunSurface);
}

// The plan tools go where ask_user goes: someone is watching the
// plan panel. Never MCP, Slack, evals, saved workflows or certification runs.
export function surfaceAllowsPlanTools(surface: string | null | undefined): boolean {
  return surfaceAllowsAskUser(surface);
}
