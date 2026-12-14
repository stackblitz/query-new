// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';

/**
 * A queued run that starts and finishes while the session stream is down gets
 * no run_started replay on reconnect, so nothing hands off. On
 * `connected` the hook asks for the queued run's status and, once it has
 * finished, leaves Queued and reloads the thread. A watched run (often a
 * collaborator's) is checked against the session's queue instead.
 */

vi.mock('@/hooks/useAuth', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('@/hooks/useModelMode', () => ({ useModelMode: () => ({ model: 'default' }) }));

const { useChat } = await import('./useChat');

/**
 * A stream that sends `events`, then `later` after `laterMs`, then stays open
 * until the hook aborts it (or ends, with `end`).
 */
function stream(
  events: unknown[],
  signal?: AbortSignal | null,
  { end = false, later = [] as unknown[], laterMs = 0 } = {},
): Response {
  const encode = (batch: unknown[]) => new TextEncoder().encode(batch.map((e) => JSON.stringify(e)).join('\n') + '\n');
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      if (events.length) controller.enqueue(encode(events));
      if (later.length) setTimeout(() => controller.enqueue(encode(later)), laterMs);
      if (end) controller.close();
      else signal?.addEventListener('abort', () => controller.error(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    },
  });
  return new Response(body);
}

type Answer = number | Response | ((signal?: AbortSignal | null) => Response | Promise<Response>);

/**
 * Answers each URL's requests in order (the last answer repeats). A key matches
 * the URL itself or the URL with a query string. Unlisted URLs hang.
 */
function stubFetch(routes: Record<string, Answer[]>) {
  const calls: Record<string, number> = {};
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init?: RequestInit) => {
      const key = Object.keys(routes).find((k) => url === k || url.startsWith(`${k}?`));
      if (!key) return new Promise(() => {});
      calls[key] = (calls[key] ?? 0) + 1;
      const answers = routes[key];
      const answer = answers[Math.min(calls[key] - 1, answers.length - 1)];
      if (typeof answer === 'number') return Promise.resolve(Response.json({ error: 'x' }, { status: answer }));
      if (typeof answer === 'function') return Promise.resolve(answer(init?.signal));
      return Promise.resolve(answer.clone());
    }),
  );
  return calls;
}

const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

const connected = { type: 'connected', sessionId: 's1', role: 'owner' };
const saved = [
  { id: 'm1', role: 'user', content: 'hello', created_at: '2026-12-01T00:00:00Z' },
  { id: 'm2', role: 'assistant', content: 'the answer', created_at: '2026-12-01T00:00:01Z' },
];

/**
 * The open session's stream, then the queued run's own connect (which also
 * sends `beforeOutage`) and drops (the outage starts), then a 503 while it
 * lasts, then `reopened` at 4s.
 */
function outage(
  reopened: (signal?: AbortSignal | null) => Response,
  runStatus: string,
  {
    error,
    sessionAnswer = Response.json({ messages: saved }) as Answer | Answer[],
    beforeOutage = [] as unknown[],
    routes = {} as Record<string, Answer[]>,
  }: { error?: string; sessionAnswer?: Answer | Answer[]; beforeOutage?: unknown[]; routes?: Record<string, Answer[]> } = {},
) {
  return stubFetch({
    '/api/chat': [Response.json({ runId: 'r2', sessionId: 's1', queued: true })],
    '/api/sessions/s1/stream': [
      (signal) => stream([connected], signal),
      () => stream([connected, ...beforeOutage], null, { end: true }),
      503,
      reopened,
    ],
    // Still queued when the queued run's own connect asks; `runStatus` after the outage.
    '/api/runs/r2': [Response.json({ id: 'r2', status: 'queued' }), Response.json({ id: 'r2', status: runStatus, error })],
    '/api/runs/r2/events': [() => stream([{ type: 'text', content: 'the answer' }, { type: 'done' }], null, { end: true })],
    '/api/sessions?id=s1': Array.isArray(sessionAnswer) ? sessionAnswer : [sessionAnswer],
    ...routes,
  });
}

/** A collaborator's run r3, going when our run queued behind it. */
const collaboratorRun = [
  { type: 'run_started', runId: 'r3', message: 'other q', senderEmail: 'pat@example.com' },
  { type: 'run_event', runId: 'r3', event: { type: 'text', content: 'partial' } },
];
const savedAfterBoth = [
  { id: 'm0', role: 'user', content: 'other q', created_at: '2026-11-30T23:59:58Z' },
  { id: 'm0a', role: 'assistant', content: 'their answer', created_at: '2026-11-30T23:59:59Z' },
  ...saved,
];
/**
 * r3 is pat's, so GET /api/runs/r3 answers 404 to us (src/app/api/runs/[runId]/route.ts);
 * the session's queue, which any viewer may read, lists the runs in `live`.
 */
const collaboratorRoutes = (live: string[] | number): Record<string, Answer[]> => ({
  '/api/runs/r3': [404],
  '/api/sessions/s1/queue': [
    typeof live === 'number' ? live : Response.json({ items: live.map((runId) => ({ runId, status: 'running' })) }),
  ],
});

async function queueThenWaitOutOutage() {
  const hook = renderHook(() => useChat({ initialSessionId: 's1' }));
  await advance(0);
  await act(async () => {
    void hook.result.current.sendMessage('hello');
  });
  await advance(0);
  expect(hook.result.current.isQueued).toBe(true);
  // Dropped at once → 2s → 503 → 2s → reopened.
  await advance(4000);
  return hook;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.setSystemTime(0);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  sessionStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('useChat queued run that finished during a session stream outage', () => {
  it('leaves Queued and shows the saved reply once the reconnect finds the run finished', async () => {
    const calls = outage((signal) => stream([connected, { type: 'queue_updated' }], signal), 'completed');
    const { result } = await queueThenWaitOutOutage();

    expect(calls['/api/sessions/s1/stream']).toBe(4);
    expect(result.current.isQueued).toBe(false);
    expect(result.current.isLoading).toBe(false);
    expect(result.current.activeRunId).toBeNull();
    expect(calls['/api/sessions?id=s1']).toBe(1);
    expect(result.current.messages.map((m) => [m.role, m.content])).toEqual([
      ['user', 'hello'],
      ['assistant', 'the answer'],
    ]);
  });

  it('stays Queued while the run is still waiting its turn', async () => {
    const calls = outage((signal) => stream([connected], signal), 'queued');
    const { result } = await queueThenWaitOutOutage();

    expect(calls['/api/runs/r2']).toBe(2);
    expect(result.current.isQueued).toBe(true);
    expect(calls['/api/sessions?id=s1']).toBeUndefined();
  });

  it('shows the error of a run that failed during the outage, which saved no reply', async () => {
    const calls = outage((signal) => stream([connected], signal), 'failed', {
      error: 'The model is overloaded',
      sessionAnswer: Response.json({ messages: [saved[0]] }),
    });
    const { result } = await queueThenWaitOutOutage();

    expect(calls['/api/sessions?id=s1']).toBe(1);
    expect(result.current.error).toBe('The model is overloaded');
    expect(result.current.isQueued).toBe(false);
    expect(result.current.messages.map((m) => [m.role, m.content])).toEqual([['user', 'hello']]);
  });

  it('falls back to a generic error when a failed run has none recorded', async () => {
    outage((signal) => stream([connected], signal), 'failed', {
      sessionAnswer: Response.json({ messages: [saved[0]] }),
    });
    const { result } = await queueThenWaitOutOutage();

    expect(result.current.error).toBe('An error occurred');
  });

  it('does not set an error for a run that completed', async () => {
    outage((signal) => stream([connected], signal), 'completed');
    const { result } = await queueThenWaitOutOutage();

    expect(result.current.error).toBeNull();
  });

  it('stops the thinking indicator even when the reload fails', async () => {
    const calls = outage((signal) => stream([connected], signal), 'completed', { sessionAnswer: 500 });
    const { result } = await queueThenWaitOutOutage();

    expect(calls['/api/sessions?id=s1']).toBe(1);
    expect(result.current.isQueued).toBe(false);
    expect(result.current.messages.map((m) => [m.role, m.isStreaming])).toEqual([
      ['user', undefined],
      ['assistant', false],
    ]);
  });

  it("stops only its own placeholder's indicator when a collaborator's run is live at reconnect", async () => {
    // The catch-up replays the collaborator's run before the status answer
    // lands, so their reply is the last message by then; the reload fails, so
    // the thread stays as the hook left it.
    outage(
      (signal) =>
        stream(
          [
            connected,
            { type: 'run_started', runId: 'r3', message: 'next q', senderEmail: 'pat@example.com' },
            { type: 'run_event', runId: 'r3', event: { type: 'text', content: 'partial' } },
          ],
          signal,
        ),
      'completed',
      { sessionAnswer: 500 },
    );
    const { result } = await queueThenWaitOutOutage();

    expect(result.current.isQueued).toBe(false);
    expect(result.current.messages.map((m) => [m.role, m.content, m.isStreaming])).toEqual([
      ['user', 'hello', undefined],
      ['assistant', '', false],
      ['user', 'next q', undefined],
      ['assistant', 'partial', true],
    ]);
  });

  it("keeps a collaborator's live reply and loading state when the reload succeeds", async () => {
    // As above, but the reload returns the saved rows (the collaborator's
    // message is saved before their run starts), and their run streams on.
    outage(
      (signal) =>
        stream(
          [
            connected,
            { type: 'run_started', runId: 'r3', message: 'next q', senderEmail: 'pat@example.com' },
            { type: 'run_event', runId: 'r3', event: { type: 'text', content: 'partial' } },
          ],
          signal,
          { later: [{ type: 'run_event', runId: 'r3', event: { type: 'thinking', content: 'checking' } }], laterMs: 100 },
        ),
      'completed',
      {
        sessionAnswer: Response.json({
          messages: [...saved, { id: 'm3', role: 'user', content: 'next q', created_at: '2026-12-01T00:00:02Z' }],
        }),
      },
    );
    const { result } = await queueThenWaitOutOutage();
    await advance(100);

    expect(result.current.isQueued).toBe(false);
    expect(result.current.isLoading).toBe(true);
    expect(result.current.messages.map((m) => [m.role, m.content, m.isStreaming])).toEqual([
      ['user', 'hello', undefined],
      ['assistant', 'the answer', undefined],
      ['user', 'next q', undefined],
      ['assistant', 'partial', true],
    ]);
    expect(result.current.messages.at(-1)?.thinking).toBe('checking');
  });

  it('does not replay a run it already reloaded when the catch-up relays it afterwards', async () => {
    // The run ended just after the reconnect opened, so the catch-up relays it
    // too, after the status answer came back.
    const calls = outage(
      (signal) =>
        stream([connected], signal, {
          later: [
            { type: 'run_started', runId: 'r2', message: 'hello' },
            { type: 'run_event', runId: 'r2', event: { type: 'text', content: 'the answer' } },
            { type: 'run_event', runId: 'r2', event: { type: 'done' } },
          ],
          laterMs: 100,
        }),
      'completed',
    );
    const { result } = await queueThenWaitOutOutage();
    await advance(100);

    expect(calls['/api/runs/r2/events']).toBeUndefined();
    expect(calls['/api/sessions?id=s1']).toBe(1);
    expect(result.current.isLoading).toBe(false);
    expect(result.current.isQueued).toBe(false);
    expect(result.current.messages.map((m) => [m.role, m.content])).toEqual([
      ['user', 'hello'],
      ['assistant', 'the answer'],
    ]);
  });

  it("drops a watched collaborator's run that also finished during the outage, and its unfinished reply", async () => {
    // We queued behind r3, which the queued connect replayed; r3 and then our
    // run both finished while the stream was down, so nothing replays r3.
    const calls = outage((signal) => stream([connected], signal), 'completed', {
      beforeOutage: collaboratorRun,
      sessionAnswer: Response.json({ messages: savedAfterBoth }),
      routes: collaboratorRoutes([]),
    });
    const { result } = await queueThenWaitOutOutage();

    expect(calls['/api/sessions/s1/queue']).toBe(1);
    expect(calls['/api/runs/r3']).toBeUndefined();
    expect(result.current.isQueued).toBe(false);
    expect(result.current.isLoading).toBe(false);
    expect(result.current.messages.map((m) => [m.role, m.content, m.isStreaming])).toEqual([
      ['user', 'other q', undefined],
      ['assistant', 'their answer', undefined],
      ['user', 'hello', undefined],
      ['assistant', 'the answer', undefined],
    ]);
  });

  it('keeps loading on a watched run that is still going at reconnect', async () => {
    outage((signal) => stream([connected, ...collaboratorRun], signal), 'queued', {
      beforeOutage: collaboratorRun,
      routes: collaboratorRoutes(['r3']),
    });
    const { result } = await queueThenWaitOutOutage();

    expect(result.current.isQueued).toBe(true);
    expect(result.current.isLoading).toBe(true);
    expect(result.current.messages.at(-1)).toMatchObject({ content: 'partial', isStreaming: true });
  });

  it('does not show a reply twice when a reload lands after its run saved it', async () => {
    // Our run finished during the outage; r3 is live at reconnect, then ends
    // (its done notes the saved reply's id) before our slow reload lands, and
    // the reload its done starts fails.
    const rows = [
      ...saved,
      { id: 'm3', role: 'user', content: 'next q', created_at: '2026-12-01T00:00:02Z' },
      { id: 'm4', role: 'assistant', content: 'partial', created_at: '2026-12-01T00:00:03Z' },
    ];
    outage(
      (signal) =>
        stream(
          [
            connected,
            { type: 'run_started', runId: 'r3', message: 'next q', senderEmail: 'pat@example.com' },
            { type: 'run_event', runId: 'r3', event: { type: 'text', content: 'partial' } },
          ],
          signal,
          { later: [{ type: 'run_event', runId: 'r3', event: { type: 'done', replyId: 'm4' } }], laterMs: 100 },
        ),
      'completed',
      {
        sessionAnswer: [
          () => new Promise<Response>((resolve) => setTimeout(() => resolve(Response.json({ messages: rows })), 200)),
          500,
        ],
      },
    );
    const { result } = await queueThenWaitOutOutage();
    await advance(200);

    expect(result.current.isLoading).toBe(false);
    expect(result.current.messages.map((m) => [m.role, m.content])).toEqual([
      ['user', 'hello'],
      ['assistant', 'the answer'],
      ['user', 'next q'],
      ['assistant', 'partial'],
    ]);
  });
});

describe('useChat watched run that finished during a session stream outage', () => {
  it('stops loading and drops its unfinished reply once the reconnect finds it over', async () => {
    const calls = stubFetch({
      '/api/sessions/s1/stream': [() => stream([connected, ...collaboratorRun], null, { end: true }), 503, (signal) => stream([connected], signal)],
      ...collaboratorRoutes([]),
      '/api/sessions?id=s1': [Response.json({ messages: savedAfterBoth.slice(0, 2) })],
    });
    const { result } = renderHook(() => useChat({ initialSessionId: 's1' }));
    await advance(0);
    expect(result.current.isLoading).toBe(true);
    // Dropped at once → 2s → 503 → 2s → reopened.
    await advance(4000);

    expect(calls['/api/sessions/s1/stream']).toBe(3);
    expect(calls['/api/runs/r3']).toBeUndefined();
    expect(result.current.isLoading).toBe(false);
    expect(result.current.messages.map((m) => [m.role, m.content, m.isStreaming])).toEqual([
      ['user', 'other q', undefined],
      ['assistant', 'their answer', undefined],
    ]);
  });

  it('keeps loading and the unfinished reply while the queue lists the run', async () => {
    stubFetch({
      '/api/sessions/s1/stream': [() => stream([connected, ...collaboratorRun], null, { end: true }), 503, (signal) => stream([connected], signal)],
      ...collaboratorRoutes(['r3']),
    });
    const { result } = renderHook(() => useChat({ initialSessionId: 's1' }));
    await advance(4000);

    expect(result.current.isLoading).toBe(true);
    expect(result.current.messages.at(-1)).toMatchObject({ content: 'partial', isStreaming: true });
  });

  it("keeps loading when the queue can't be read", async () => {
    const calls = stubFetch({
      '/api/sessions/s1/stream': [() => stream([connected, ...collaboratorRun], null, { end: true }), 503, (signal) => stream([connected], signal)],
      ...collaboratorRoutes(500),
    });
    const { result } = renderHook(() => useChat({ initialSessionId: 's1' }));
    await advance(4000);

    expect(calls['/api/sessions/s1/queue']).toBe(1);
    expect(calls['/api/sessions?id=s1']).toBeUndefined();
    expect(result.current.isLoading).toBe(true);
    expect(result.current.messages.at(-1)).toMatchObject({ content: 'partial', isStreaming: true });
  });

  it('does not append a catch-up replay of a run it already reloaded to the saved reply', async () => {
    // r3 ended just after the reconnect opened: the queue no longer lists it,
    // and the catch-up then relays it, done included.
    const calls = stubFetch({
      '/api/sessions/s1/stream': [
        () => stream([connected, ...collaboratorRun], null, { end: true }),
        503,
        (signal) =>
          stream([connected], signal, {
            later: [
              ...collaboratorRun,
              { type: 'run_event', runId: 'r3', event: { type: 'text', content: ' and the rest' } },
              { type: 'run_event', runId: 'r3', event: { type: 'done' } },
            ],
            laterMs: 100,
          }),
      ],
      ...collaboratorRoutes([]),
      '/api/sessions?id=s1': [Response.json({ messages: savedAfterBoth.slice(0, 2) })],
    });
    const { result } = renderHook(() => useChat({ initialSessionId: 's1' }));
    await advance(4000);
    await advance(100);

    expect(calls['/api/sessions?id=s1']).toBe(1);
    expect(result.current.isLoading).toBe(false);
    expect(result.current.messages.map((m) => [m.role, m.content, m.isStreaming])).toEqual([
      ['user', 'other q', undefined],
      ['assistant', 'their answer', undefined],
    ]);
  });
});

describe('useChat message sent while the settle reload is in flight', () => {
  const answered = [
    { id: 'm3', role: 'user', content: 'next q', created_at: '2026-12-01T00:00:02Z' },
    { id: 'm4', role: 'assistant', content: 'second answer', created_at: '2026-12-01T00:00:03Z' },
  ];

  /**
   * The settle's reload answers `first` after 200ms; meanwhile a new message
   * starts r4, which streams at once and ends at 300ms (its own reload then
   * returns everything).
   */
  async function sendDuringSettleReload(first: unknown[]) {
    const calls = outage((signal) => stream([connected], signal), 'completed', {
      sessionAnswer: [
        () => new Promise<Response>((resolve) => setTimeout(() => resolve(Response.json({ messages: first })), 200)),
        Response.json({ messages: [...saved, ...answered] }),
      ],
      routes: {
        '/api/chat': [
          Response.json({ runId: 'r2', sessionId: 's1', queued: true }),
          Response.json({ runId: 'r4', sessionId: 's1', queued: false }),
        ],
        '/api/runs/r4/events': [
          () => stream([{ type: 'text', content: 'second answer' }], null, { later: [{ type: 'done' }], laterMs: 300 }),
        ],
      },
    });
    const hook = await queueThenWaitOutOutage();
    // Settled: Queued and loading are off, so InputArea lets a send through.
    expect(calls['/api/sessions?id=s1']).toBe(1);
    expect(hook.result.current.isQueued).toBe(false);
    expect(hook.result.current.isLoading).toBe(false);
    await act(async () => {
      void hook.result.current.sendMessage('next q');
    });
    await advance(200);
    return { calls, result: hook.result };
  }

  it('keeps its placeholder through the reload, and gets its reply', async () => {
    const { calls, result } = await sendDuringSettleReload(saved);

    expect(result.current.isLoading).toBe(true);
    expect(result.current.messages.map((m) => [m.role, m.content, m.isStreaming])).toEqual([
      ['user', 'hello', undefined],
      ['assistant', 'the answer', undefined],
      ['user', 'next q', undefined],
      ['assistant', 'second answer', true],
    ]);

    await advance(100);
    expect(calls['/api/sessions?id=s1']).toBe(2);
    expect(result.current.isLoading).toBe(false);
    expect(result.current.messages.map((m) => [m.id, m.content])).toEqual([
      ['m1', 'hello'],
      ['m2', 'the answer'],
      ['m3', 'next q'],
      ['m4', 'second answer'],
    ]);
  });

  it('does not show the message twice when the reload read it after it was saved', async () => {
    const { result } = await sendDuringSettleReload([...saved, answered[0]]);

    expect(result.current.messages.map((m) => [m.role, m.content, m.isStreaming])).toEqual([
      ['user', 'hello', undefined],
      ['assistant', 'the answer', undefined],
      ['user', 'next q', undefined],
      ['assistant', 'second answer', true],
    ]);
    expect(result.current.messages[2].id).toBe('m3');
  });
});
