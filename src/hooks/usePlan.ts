'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { PlanStepStatus, SessionPlan } from '@/lib/plans/types';

/**
 * A user's edit as PlanPanel sends it. `version` is the plan the edit form was
 * opened on, not the one on screen now (agent updates keep arriving while the
 * form is open), so an edit made against an older plan is refused. A step
 * carries `status` only when the user changed it.
 */
export interface PlanEditInput {
  version: number;
  purpose?: string;
  steps?: Array<{ id?: string; title: string; status?: PlanStepStatus }>;
}

/** `latest`: on a conflict, the plan as it is now, for the form to restart from. */
export type PlanSaveResult = { ok: true } | { ok: false; error: string; latest?: SessionPlan };

interface State {
  sessionId: string | null;
  plan: SessionPlan | null;
  canEdit: boolean;
}

/**
 * The session's working plan: loaded from GET /api/sessions/[id]/plan,
 * then kept live by `applyPlan` (the `plan` events useChat hands over) and
 * `reload` (a user's edit elsewhere). Older copies never replace newer ones:
 * a reconnecting session stream replays a run's events from the start.
 */
export function usePlan(sessionId: string | null | undefined) {
  const sid = sessionId ?? null;
  const [state, setState] = useState<State>({ sessionId: sid, plan: null, canEdit: false });
  const sidRef = useRef(sid);
  useEffect(() => {
    sidRef.current = sid;
  }, [sid]);

  const reload = useCallback(async () => {
    const target = sidRef.current;
    if (!target) return;
    try {
      const res = await fetch(`/api/sessions/${target}/plan`);
      if (!res.ok) return;
      const data = (await res.json()) as { plan: SessionPlan | null; canEdit: boolean };
      if (sidRef.current !== target) return;
      setState((prev) => {
        // A `plan` event may have landed while this was in flight; plans are
        // never deleted, so an older (or missing) copy never wins.
        const live = prev.sessionId === target ? prev.plan : null;
        const plan = live && (!data.plan || live.version > data.plan.version) ? live : data.plan;
        return { sessionId: target, plan, canEdit: data.canEdit };
      });
    } catch {
      // Keep what we have; the next event or reconnect reloads.
    }
  }, []);

  useEffect(() => {
    if (sid) void reload();
  }, [sid, reload]);

  const applyPlan = useCallback((next: SessionPlan) => {
    setState((prev) => {
      if (next.sessionId !== sidRef.current) return prev;
      const current = prev.sessionId === next.sessionId ? prev.plan : null;
      if (current && current.version > next.version) return prev;
      return { sessionId: next.sessionId, plan: next, canEdit: prev.sessionId === next.sessionId && prev.canEdit };
    });
  }, []);

  const save = useCallback(
    async (edit: PlanEditInput): Promise<PlanSaveResult> => {
      const target = sidRef.current;
      if (!target) return { ok: false, error: 'There is no plan to edit.' };
      try {
        const res = await fetch(`/api/sessions/${target}/plan`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(edit),
        });
        const data = (await res.json().catch(() => ({}))) as { plan?: SessionPlan | null; error?: string };
        if (res.ok && data.plan) {
          applyPlan(data.plan);
          return { ok: true };
        }
        if (res.status === 409 && data.plan) {
          applyPlan(data.plan);
          return {
            ok: false,
            error: 'The plan changed while you were editing, so your edit was not saved. The form now shows the latest plan: make your changes again and save.',
            latest: data.plan,
          };
        }
        return { ok: false, error: data.error ?? 'Could not save the plan.' };
      } catch {
        return { ok: false, error: 'Could not save the plan.' };
      }
    },
    [applyPlan],
  );

  const own = state.sessionId === sid;
  return {
    plan: own ? state.plan : null,
    canEdit: own && state.canEdit,
    applyPlan,
    reload,
    save,
  };
}
