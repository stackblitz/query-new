import { db } from '@/lib/db';
import {
  claudeCalls,
  profiles,
  sessions,
  messages as messagesTable,
  runs,
  dashboards,
} from '@/lib/db/schema';
import { eq, inArray } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { loadEvalProfileEmailDomain } from './profile-domain';
import type { EvalMode } from './types';
import { resolveRunSurface } from '@/lib/agent/run-surface';

/**
 * Create a fresh throwaway profile for ONE case run. Every case gets its own
 * profile — never a shared one — because several things the agent touches are
 * keyed by user, not by session, and survive `cleanupSession`:
 *
 *   - `agent_memories` (the `memory` tool). The prompt tells the agent to read
 *     /memories at the start and to save durable facts at the end.
 *     With a shared profile, one run's saved answer ("Weekly Sign-Ups by Device
 *     Type", "Largest Paying Teams by Headcount", …) becomes the next run's
 *     memory, and the agent answers the same prompt from memory without
 *     querying anything — which grades as a routing miss (no tables referenced)
 *     even though the agent did nothing wrong. Memories also leak *between*
 *     concurrent cases in the same suite run.
 *   - `workflows` (builder mode) — no session/run FK to scope cleanup by.
 *   - pending data-team-request drafts (scoping tools).
 *
 * A unique profile makes `deleteProfile` scoped to exactly this case's rows.
 */
export async function createCaseProfile(): Promise<string> {
  const domain = await loadEvalProfileEmailDomain();
  const [created] = await db
    .insert(profiles)
    .values({ email: `eval+${randomUUID()}@${domain}` })
    .returning({ id: profiles.id });
  return created.id;
}

export interface SeededRun {
  sessionId: string;
  runId: string;
  messageId: string;
  dashboardId?: string;
}

/**
 * Seed the DB rows a run needs (session → message → run, plus a dashboard for
 * dashboard mode) and return their ids. The run is left in 'pending' so the
 * engine picks it up immediately when executeRun is called.
 */
export async function seedRun(opts: {
  profileId: string;
  mode: EvalMode;
  prompt: string;
}): Promise<SeededRun> {
  const { profileId, mode, prompt } = opts;

  const [session] = await db
    .insert(sessions)
    .values({
      userId: profileId,
      title: `[eval] ${prompt.slice(0, 80)}`,
      isBuilder: mode === 'builder',
    })
    .returning({ id: sessions.id });

  let dashboardId: string | undefined;
  if (mode === 'dashboard') {
    const [dashboard] = await db
      .insert(dashboards)
      .values({
        userId: profileId,
        sessionId: session.id,
        title: '[eval] dashboard',
      })
      .returning({ id: dashboards.id });
    dashboardId = dashboard.id;
  }

  const [message] = await db
    .insert(messagesTable)
    .values({
      sessionId: session.id,
      role: 'user',
      content: prompt,
      createdByUserId: profileId,
    })
    .returning({ id: messagesTable.id });

  const [run] = await db
    .insert(runs)
    .values({
      sessionId: session.id,
      userId: profileId,
      messageId: message.id,
      status: 'pending',
      surface: resolveRunSurface('eval'),
    })
    .returning({ id: runs.id });

  return { sessionId: session.id, runId: run.id, messageId: message.id, dashboardId };
}

/**
 * Delete a session; cascades to messages, runs, run_events, artifacts, dashboards.
 * Its runs' claude_calls outlive them, so they go first: without a
 * run or an eval profile, the Usage page could no longer tell them from real spend.
 */
export async function cleanupSession(sessionId: string): Promise<void> {
  await db.transaction(async (tx) => {
    await tx
      .delete(claudeCalls)
      .where(inArray(claudeCalls.runId, tx.select({ id: runs.id }).from(runs).where(eq(runs.sessionId, sessionId))));
    await tx.delete(sessions).where(eq(sessions.id, sessionId));
  });
}

/**
 * Delete a profile created by `createCaseProfile`. Cascades to everything the
 * profile owns that `cleanupSession` can't reach — agent memories, workflows,
 * pending drafts — so nothing from this run is visible to the next one. Its
 * claude_calls are deleted, not orphaned (cleanupSession).
 */
export async function deleteProfile(profileId: string): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.delete(claudeCalls).where(eq(claudeCalls.userId, profileId));
    await tx.delete(profiles).where(eq(profiles.id, profileId));
  });
}
