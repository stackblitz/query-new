// A connection's status line in Settings → Databases (W.10), from
// its connection_state row as GET /api/admin/databases sends it (dates as ISO
// strings): text plus a kind the list draws an icon for, never colour alone.

import { connectionFailureReason } from '@/lib/warehouse/failure-reason';

export interface ConnectionStateJson {
  lastTest: { at: string; ok: boolean; latencyMs: number | null; error: string | null } | null;
  /** tableCount: how many tables the last refresh listed; null when it didn't count them. */
  lastSchemaRefresh?: { at: string; ok: boolean; error: string | null; tableCount?: number | null } | null;
  health: { failingSince: string | null; lastQueryError: string | null };
}

export type ConnectionStatusKind = 'connected' | 'failing' | 'test-failed' | 'untested' | 'disabled' | 'unknown';

export interface ConnectionStatus {
  kind: ConnectionStatusKind;
  text: string;
  /** Why, when it fails: the stored error, already redacted. */
  detail?: string;
}

const time = (iso: string) => {
  const at = new Date(iso);
  const sameDay = at.toDateString() === new Date().toDateString();
  return sameDay ? at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : at.toLocaleDateString([], { month: 'short', day: 'numeric' });
};

/**
 * A failing connection's line in the list's banner (W.12), as the
 * admins' notification words it: "Marketing (BigQuery) failing since 09:12:
 * credentials rejected (SQLSTATE 28P01)", in the viewer's time.
 */
export function failingLine(label: string, engine: string, failingSince: string, lastQueryError: string | null): string {
  return `${label} (${engine}) failing since ${time(failingSince)}: ${connectionFailureReason(lastQueryError)}`;
}

/**
 * Disabled first; then failing queries (health), unless a test passed since
 * they started failing; then the last test. Null state: not read.
 */
export function connectionStatus(enabled: boolean, state: ConnectionStateJson | null): ConnectionStatus {
  if (!enabled) return { kind: 'disabled', text: 'Disabled' };
  if (!state) return { kind: 'unknown', text: 'Status unknown' };
  const { lastTest, health } = state;
  const passedSince = lastTest?.ok && health.failingSince && Date.parse(lastTest.at) > Date.parse(health.failingSince);
  if (health.failingSince && !passedSince) {
    return { kind: 'failing', text: `Failing since ${time(health.failingSince)}`, ...(health.lastQueryError && { detail: health.lastQueryError }) };
  }
  if (!lastTest) return { kind: 'untested', text: 'Not tested' };
  if (lastTest.ok) return { kind: 'connected', text: 'Connected' };
  return { kind: 'test-failed', text: `Last test failed ${time(lastTest.at)}`, ...(lastTest.error && { detail: lastTest.error }) };
}
