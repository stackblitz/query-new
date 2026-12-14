// "Continue in chat" mode switch.
//
// Switching is navigation, not migration: dashboard chats live in regular
// sessions, and mode is decided per-message. This helper handles the parts
// that aren't navigation: cancelling the session's in-flight/queued runs
// (subscribing to the run-events stream BEFORE cancelling — the events route
// closes terminal-status streams during catch-up, so subscribe-after-cancel
// never sees `done`), and cleaning up a widget-free dashboard (retitle the
// backing session, then delete). Every step is best-effort: navigation must
// succeed even if the network doesn't.
//
// Deliberately NOT useChat.stopGeneration: that aborts the SSE stream before
// POSTing cancel, losing the terminal-event signal.

export interface SwitchToChatOptions {
  sessionId: string;
  dashboardId: string;
  /** Widget count from the dashboard page's local state. 0 ⇒ retitle + delete. */
  widgetCount: number;
  /** First user message of the session — becomes the session title on delete. */
  firstUserMessage: string | null;
  /** How long to wait for the cancelled run's terminal `done` event. */
  doneTimeoutMs?: number;
}

interface RunRow {
  id: string;
  status: string;
}

const CANCELLABLE = new Set(['pending', 'queued', 'running']);

export async function switchToChat(opts: SwitchToChatOptions): Promise<string> {
  const { sessionId, dashboardId, widgetCount, firstUserMessage, doneTimeoutMs = 10_000 } = opts;

  try {
    // 1. Find the caller's cancellable runs in this session.
    const runsRes = await fetch(`/api/runs?sessionId=${sessionId}`);
    const payload: unknown = runsRes.ok ? await runsRes.json() : [];
    // Defensive: a malformed payload degrades to "no cancellable runs" rather
    // than throwing into the outer catch and aborting the independent cleanup
    // steps below.
    const runRows: RunRow[] = Array.isArray(payload) ? payload : [];
    const targets = runRows.filter((r) => CANCELLABLE.has(r.status));
    const running = targets.find((r) => r.status === 'running');

    // 2. Subscribe to the running run's event stream BEFORE cancelling.
    let donePromise: Promise<void> | null = null;
    if (running) {
      donePromise = waitForDone(running.id, doneTimeoutMs);
    }

    // 3. Cancel everything cancellable (404 = already finished = success).
    await Promise.all(
      targets.map((r) =>
        fetch(`/api/runs/${r.id}/cancel`, { method: 'POST' }).catch(() => undefined),
      ),
    );

    // 4. Wait for the runner to actually halt (or time out and proceed —
    //    straggler widget writes degrade to caught tool errors server-side).
    if (donePromise) await donePromise;

    // 5. Cleanup: only a widget-free dashboard is deleted. Retitle first so a
    //    mid-sequence tab close can't strand an orphaned "Dashboard:" label.
    // A planned undo banner would extend this gate into a cleanup policy:
    // 'always' reuses the retitle block below with an unconditional (bare)
    // DELETE — the no-param route path that already exists.
    if (widgetCount === 0) {
      if (firstUserMessage) {
        await fetch('/api/sessions', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: sessionId, title: firstUserMessage.slice(0, 100) }),
        }).catch(() => undefined);
      }
      // Server re-checks the widget count (`if_empty=widgets`), so a widget
      // that landed since our local count just makes this a no-op.
      await fetch(`/api/dashboards/${dashboardId}?if_empty=widgets`, { method: 'DELETE' }).catch(
        () => undefined,
      );
    }
  } catch (err) {
    console.error('[switch-to-chat] best-effort cleanup failed:', err);
  }

  return `/chat/${sessionId}`;
}

/** Read the run's NDJSON event stream until a `done` event or the timeout. */
async function waitForDone(runId: string, timeoutMs: number): Promise<void> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timeoutId = setTimeout(resolve, timeoutMs);
  });
  const done = (async () => {
    try {
      const res = await fetch(`/api/runs/${runId}/events`);
      if (!res.ok || !res.body) return;
      reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      for (;;) {
        const { value, done: streamEnd } = await reader.read();
        if (streamEnd) return;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            if (JSON.parse(line).type === 'done') return;
          } catch {
            // partial/non-JSON line — keep reading
          }
        }
      }
    } catch {
      // stream error — fall through to timeout
    }
  })();
  try {
    await Promise.race([done, timeout]);
  } finally {
    // Release the stream if the timeout won (or we found `done` mid-stream) —
    // otherwise the connection stays open until the server closes it.
    (reader as ReadableStreamDefaultReader<Uint8Array> | null)?.cancel().catch(() => undefined);
    clearTimeout(timeoutId);
  }
}
