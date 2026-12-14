'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

/** How often a visible tab says it is still there; the server forgets it after 45s. */
export const PRESENCE_BEAT_MS = 15_000;
/** Coalesces the nudges of one moment (several people arriving at once). */
export const PRESENCE_REFRESH_DEBOUNCE_MS = 250;

export interface PresenceViewer {
  id: string;
  email: string;
}

const isVisible = () => document.visibilityState === 'visible';

/**
 * Who else is viewing `sessionId` right now, and this tab's part in
 * it: it heartbeats while visible and leaves when hidden, closed or switched to
 * another session, so "viewing" means having it on screen. Hidden tabs leave
 * rather than beat because browsers throttle their timers past the server's TTL.
 * `refresh` is for the session stream's `presence_updated` nudge.
 */
export function useSessionPresence(sessionId: string | null | undefined) {
  const [viewers, setViewers] = useState<PresenceViewer[]>([]);
  const refreshRef = useRef<() => void>(() => {});

  useEffect(() => {
    if (!sessionId) return;
    const clientId = crypto.randomUUID();
    const url = `/api/sessions/${sessionId}/presence?clientId=${clientId}`;
    let interval: ReturnType<typeof setInterval> | null = null;
    let debounce: ReturnType<typeof setTimeout> | null = null;
    // Not signed in, or may not view the session: nothing to show or say.
    let denied = false;
    let disposed = false;
    // Present on the server as far as this tab knows; a leave is only sent then.
    let present = false;
    let leaves = 0;

    const beat = async () => {
      if (denied || disposed || !isVisible()) return;
      present = true;
      const leavesBefore = leaves;
      try {
        const res = await fetch(url, { method: 'POST' });
        if (res.status === 401 || res.status === 404) {
          denied = true;
          stopBeating();
        }
        if (disposed) return;
        if (!res.ok) {
          if (denied) setViewers([]);
          return;
        }
        const data = (await res.json()) as { viewers?: PresenceViewer[] };
        // A beat that lands after the tab was hidden, or after an overlapping
        // beat was denied, shows nothing stale later.
        if (!disposed && !denied && isVisible()) setViewers(data.viewers ?? []);
      } catch {
        // Best effort: the next beat retries.
      } finally {
        // The tab left while this beat was in flight, and the server may have
        // applied the beat after the leave: leave again, or the tab lingers
        // for the TTL.
        if (leaves !== leavesBefore && !present) sendLeave();
      }
    };

    // keepalive: also sent while the page is unloading.
    const sendLeave = () => void fetch(url, { method: 'DELETE', keepalive: true }).catch(() => {});

    const leave = () => {
      if (!present) return;
      present = false;
      leaves++;
      sendLeave();
    };

    function stopBeating() {
      if (interval) clearInterval(interval);
      interval = null;
    }

    const startBeating = () => {
      if (denied || interval) return;
      void beat();
      interval = setInterval(() => void beat(), PRESENCE_BEAT_MS);
    };

    const onVisibility = () => {
      if (isVisible()) {
        startBeating();
      } else {
        stopBeating();
        leave();
        setViewers([]);
      }
    };
    // Unloading, or entering the back/forward cache (pageshow brings it back).
    const onPageHide = () => {
      stopBeating();
      leave();
    };
    const onPageShow = () => {
      if (isVisible()) startBeating();
    };

    refreshRef.current = () => {
      if (denied || !isVisible() || debounce) return;
      debounce = setTimeout(() => {
        debounce = null;
        void beat();
      }, PRESENCE_REFRESH_DEBOUNCE_MS);
    };

    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('pageshow', onPageShow);
    if (isVisible()) startBeating();

    return () => {
      disposed = true;
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('pageshow', onPageShow);
      stopBeating();
      if (debounce) clearTimeout(debounce);
      refreshRef.current = () => {};
      leave();
      setViewers([]);
    };
  }, [sessionId]);

  const refresh = useCallback(() => refreshRef.current(), []);
  return { viewers, refresh };
}
