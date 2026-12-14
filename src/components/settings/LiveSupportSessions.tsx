'use client';

import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

// Settings → Admin → Audit log, for owners: the platform support
// sessions live in the org, over /api/admin/support-sessions, each with an End
// that refuses every request under it from then on.

interface LiveSession {
  sessionId: string;
  adminEmail: string;
  target: string;
  reason: string | null;
  expiresAt: string;
}

const time = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

async function fetchSessions(): Promise<{ sessions: LiveSession[] } | { error: string }> {
  try {
    const res = await fetch('/api/admin/support-sessions', { cache: 'no-store' });
    const data = await res.json();
    if (!res.ok) return { error: data.error ?? 'Could not load support sessions' };
    return { sessions: data.sessions };
  } catch {
    return { error: 'Could not load support sessions' };
  }
}

export function LiveSupportSessions() {
  const [sessions, setSessions] = useState<LiveSession[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reasons, setReasons] = useState<Record<string, string>>({});
  const [ending, setEnding] = useState<string | null>(null);
  const loads = useRef(0);

  const apply = (result: Awaited<ReturnType<typeof fetchSessions>>) => {
    if ('error' in result) {
      setError(result.error);
    } else {
      setSessions(result.sessions);
      setError(null);
    }
  };

  // Only the latest load applies: a focus load read before an End can answer
  // after the End's reload and would list the ended session again.
  const load = async () => {
    const n = ++loads.current;
    const result = await fetchSessions();
    return n === loads.current ? result : null;
  };

  // Again on focus: a session may start, or expire, while the page is open.
  useEffect(() => {
    let cancelled = false;
    const sync = () => {
      load().then((result) => {
        if (!cancelled && result) apply(result);
      });
    };
    sync();
    window.addEventListener('focus', sync);
    return () => {
      cancelled = true;
      window.removeEventListener('focus', sync);
    };
  }, []);

  const end = async (sessionId: string) => {
    setEnding(sessionId);
    setError(null);
    try {
      const res = await fetch(`/api/admin/support-sessions/${sessionId}`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: reasons[sessionId] ?? '' }),
      });
      const data = await res.json().catch(() => ({}));
      // 404: it ended or expired meanwhile; the reload drops it either way.
      if (!res.ok && res.status !== 404) throw new Error(data.error ?? 'Could not end the support session');
      const result = await load();
      if (result) apply(result);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not end the support session');
    } finally {
      setEnding(null);
    }
  };

  if (!sessions && !error) return null;
  return (
    <section className="space-y-2 rounded-md border p-3" aria-label="Live support sessions">
      <h3 className="text-sm font-medium">Live support sessions</h3>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {sessions?.length === 0 && <p className="text-sm text-muted-foreground">Platform support isn&apos;t acting in this organization.</p>}
      {sessions?.map((session) => (
        <div key={session.sessionId} className="space-y-2 text-sm">
          <p>
            <span className="font-medium">{session.adminEmail}</span> is acting as <span className="font-medium">{session.target}</span> until{' '}
            {time(session.expiresAt)}
            {session.reason && <span className="text-muted-foreground"> ({session.reason})</span>}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Input
              className="h-8 max-w-xs"
              maxLength={500}
              placeholder="Reason (optional)"
              aria-label={`Reason for ending ${session.adminEmail}'s session`}
              value={reasons[session.sessionId] ?? ''}
              onChange={(e) => setReasons((r) => ({ ...r, [session.sessionId]: e.target.value }))}
            />
            <Button size="sm" variant="destructive" disabled={ending !== null} onClick={() => end(session.sessionId)}>
              {ending === session.sessionId ? 'Ending…' : 'End session'}
            </Button>
          </div>
        </div>
      ))}
    </section>
  );
}
