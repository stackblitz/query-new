import { ImageAttachment, FileAttachment } from '@/types';
import type { SnowflakeClient } from '@/lib/warehouse/adapters/snowflake';
import type { RunTranscript } from './zidane/run-transcript';
import { runInOrgScope } from '@/lib/db/org-context';

export interface RunContext {
  runId: string;
  sessionId: string;
  userId: string;
  message: string;
  history: Array<{ role: 'user' | 'assistant'; content: string }>;
  snowflakeConn: SnowflakeClient | null;
  images?: ImageAttachment[];
  files?: FileAttachment[];
  senderEmail?: string; // For multi-player: display name in messages[]
  sessionParticipants?: Array<{ email: string; role: string }>; // For system prompt preamble
  isBuilder?: boolean; // Use builder system prompt + builder tools
  workflowId?: string; // Use workflow system prompt + allowed tools
  dashboardId?: string; // Use dashboard system prompt + dashboard tools
  paperId?: string; // Chat tools + paper tools, with the paper's outline in the prompt
  isPaperDraft?: boolean; // With paperId: drafting a paper made from a chat; the history is that chat's picked turns, replayed whole rather than windowed
  appUrl?: string; // The host the run was started from (a preview's own), for links the tools write; unset: they write paths
  widgetId?: string; // Focused widget editing context
  isDashboardDrilldown?: boolean; // Use read-only drill-down chat behavior
  isCertificationReview?: boolean; // With dashboardId: certification reviewer prompt + read-only tools + submit_certification_review
  isCertificationFix?: boolean; // With dashboardId: a certification loop fix run — dashboard mode + apply_certification_proposal, no chat history
  monitor?: { monitorId: string; slotNumber: number }; // A monitor's scheduled update: monitor prompt + default-deny tools, no prompt freeze, no history or memory, not steerable
  storyBlocks?: boolean; // The sender's "Visual story" setting; undefined = on. Takes effect only where resolveStoryBlocks allows (plain web chat, evals).
  connectionIds?: string[]; // The connections picked in the composer's Sources; undefined = every one. Shape-checked by /api/chat; the run keeps the enabled ones, in chat, paper, dashboard and builder runs.
  model?: string; // Per-run model selection (an llm.models id); undefined = llm.defaultModel. Already authorized by the caller (/api/chat gates it) — the run layer trusts it.
  greenfield?: boolean; // run_analysis's greenfield: no memory tool, so nothing the user saved from earlier conversations reaches the run. Fresh sessions only, and run_analysis refuses one that would queue, so startNextQueuedRun's rebuilt context needs no copy of it.
  dryRunLinear?: boolean; // Set only by the eval harness's own RunContext construction (D9/D18/D29); never in production. Short-circuits create_data_team_request's real Linear call.
  onTranscript?: (transcript: RunTranscript) => void; // Set only by the eval harness (its trajectories); never in production. Called once the agent loop ends with what the run sent and the conversation it produced; observing only, it changes nothing the run does.
}

// Dynamic import keeps `zidane` out of the module graph for code paths (tests,
// tooling) that only need the RunContext type from this file.
// A run acts in its row's org, whoever started it: executeRunZidane binds it to
// this scope once it has claimed the row (DB_RLS, src/lib/db/org-context.ts).
export async function executeRun(ctx: RunContext): Promise<void> {
  return runInOrgScope(async () => {
    const { executeRunZidane } = await import('./zidane/run');
    return executeRunZidane(ctx);
  });
}
