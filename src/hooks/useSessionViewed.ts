'use client';

import { useEffect, useRef } from 'react';
import { useSidebar } from '@/hooks/useSidebar';

/** Coalesces the marks of one moment (load, a run ending, the tab returning). */
export const MARK_DEBOUNCE_MS = 500;
/**
 * After a run's stream ends, before marking. The run emits `done` before it
 * writes completed (or failed) with its completed_at, so a mark sent at once
 * can land first and leave the result looking unseen.
 */
export const AFTER_RUN_MS = 1500;

const isVisible = () => document.visibilityState === 'visible';

function postViewed(sessionId: string, keepalive = false): Promise<unknown> {
  return fetch(`/api/sessions/${sessionId}/viewed`, { method: 'POST', keepalive }).catch(() => {
    // Best effort: the worst case is a "new result" bar the next visit clears.
  });
}

/**
 * Records that the user has seen `sessionId`, which clears its
 * "new result" bar in their history list and mutes a failure: on load, when a
 * run ends while the tab is visible, when the tab comes back after a run ended
 * while it was hidden, and on leaving right after a run ended. A run that ends
 * while the tab is hidden stays unseen until the user looks.
 */
export function useSessionViewed(sessionId: string | null | undefined, isRunning: boolean) {
  const { notifySessionStatusChanged } = useSidebar();
  const notifyRef = useRef(notifySessionStatusChanged);
  useEffect(() => {
    notifyRef.current = notifySessionStatusChanged;
  }, [notifySessionStatusChanged]);

  const markRef = useRef<() => void>(() => {});
  /** A run ended while hidden: mark when the tab is visible again. */
  const unseenRef = useRef(false);
  /** A run ended and no mark has gone out since. */
  const endedSinceMarkRef = useRef(false);

  useEffect(() => {
    if (!sessionId) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const send = (keepalive = false) => {
      endedSinceMarkRef.current = false;
      void postViewed(sessionId, keepalive).then(() => notifyRef.current());
    };

    const mark = () => {
      if (!isVisible()) {
        unseenRef.current = true;
        return;
      }
      unseenRef.current = false;
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        // Hidden during the debounce: what lands now isn't seen yet.
        if (isVisible()) send();
        else unseenRef.current = true;
      }, MARK_DEBOUNCE_MS);
    };
    markRef.current = mark;

    const onVisibility = () => {
      if (isVisible() && unseenRef.current) mark();
    };
    document.addEventListener('visibilitychange', onVisibility);
    mark();

    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      markRef.current = () => {};
      const pending = timer !== null;
      if (timer) clearTimeout(timer);
      // Leaving while looking at it, before a mark went out for what's on screen.
      if (isVisible() && (pending || endedSinceMarkRef.current)) send(true);
      unseenRef.current = false;
      endedSinceMarkRef.current = false;
    };
  }, [sessionId]);

  // A run ending: mark once its terminal status is written, and have the
  // history list re-check right away, visible or not.
  const wasRunning = useRef(isRunning);
  useEffect(() => {
    const ended = wasRunning.current && !isRunning;
    wasRunning.current = isRunning;
    if (!ended || !sessionId) return;
    if (isVisible()) endedSinceMarkRef.current = true;
    const t = setTimeout(() => {
      if (isVisible()) markRef.current();
      else {
        unseenRef.current = true;
        endedSinceMarkRef.current = false;
        notifyRef.current();
      }
    }, AFTER_RUN_MS);
    return () => clearTimeout(t);
  }, [isRunning, sessionId]);
}
