import { sql } from 'drizzle-orm';
import { isAdminRole } from '@/lib/admin';
import { db } from '@/lib/db';
import { runWithOrg } from '@/lib/db/org-context';
import { notifications } from '@/lib/db/schema';
import { emailNotifications } from '@/lib/notifications/email';
import { DATABASES_SETTINGS_PATH } from '@/lib/org-config/first-version';
import { listUsers } from '@/lib/roles/manage';
import { claimFailureNotice, failureNoticeDue } from './connection-state';
import { connectionFailureReason } from './failure-reason';
import { CONNECTION_SPECS, type ConnectionType } from './settings';

// The admins' notice that a connection started failing (W.12):
// once per failing episode (connection_state.failure_notified_at, claimed with
// the notices in one transaction), to the org's enabled admins, in the app (the
// bell, pushed live) and by email to those who turned it on. Sent by
// query-health.ts after a counted failure is recorded; Settings → Databases
// shows the same line as a banner. Every failure but the one that is due reads
// one row and stops; the connection and the admins are looked up before the
// transaction, which holds the row only for the claim and the inserts.

export const CONNECTION_FAILING_NOTIFICATION_TYPE = 'connection_failing';

const pad = (n: number) => String(n).padStart(2, '0');

/** "09:12 UTC", with the date ("Dec 1, 09:12 UTC") when it isn't `now`'s UTC day: a notice has no viewer's time zone. */
function utcTime(at: Date, now: Date): string {
  const time = `${pad(at.getUTCHours())}:${pad(at.getUTCMinutes())} UTC`;
  if (at.toISOString().slice(0, 10) === now.toISOString().slice(0, 10)) return time;
  return `${at.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })}, ${time}`;
}

/** The notice's title and body: "Marketing (BigQuery) failing since 09:12 UTC: credentials rejected (...)". */
export function failureNotice(connection: { label: string; type: ConnectionType }, failingSince: Date, code: string | null, now = new Date()): { title: string; body: string } {
  const engine = CONNECTION_SPECS[connection.type]?.label ?? connection.type;
  return {
    title: `Database failing: ${connection.label}`,
    body: `${connection.label} (${engine}) failing since ${utcTime(failingSince, now)}: ${connectionFailureReason(code)}. Queries on it fail until it answers again.`,
  };
}

/** The connection's label and engine, as Settings → Databases lists it; its id when the config can't be read. */
async function describeConnection(orgId: string, connectionId: string): Promise<{ label: string; type: ConnectionType } | null> {
  // Imported on use, as query-health.ts loads it: importing this module opens no LISTEN client.
  const { listPortableConnections } = await import('./connections');
  const connection = (await listPortableConnections(orgId)).find((c) => c.id === connectionId);
  return connection ? { label: connection.label, type: connection.type } : null;
}

/**
 * Notifies the org's admins that `connectionId` is failing, if its health,
 * recorded as `fingerprint`, is failing and its episode not yet notified.
 * Resolves how many admins were notified (0 when there was nothing to claim,
 * or no admin). Never throws: a failure is logged, and leaves the episode
 * unclaimed for the next counted failure.
 */
export function notifyConnectionFailing(orgId: string, connectionId: string, fingerprint: string): Promise<number> {
  return runWithOrg(orgId, () => notify(orgId, connectionId, fingerprint));
}

async function notify(orgId: string, connectionId: string, fingerprint: string): Promise<number> {
  try {
    if (!(await failureNoticeDue(orgId, connectionId, fingerprint))) return 0;
    const connection = await describeConnection(orgId, connectionId);
    // Removed from org.yaml since: no one to tell about it.
    if (!connection) return 0;
    const admins = (await listUsers(orgId)).filter((u) => isAdminRole(u.role) && !u.disabledAt);
    const inserted = await db.transaction(async (tx) => {
      // Claimed even with no admin to tell, so later failures don't look again.
      const claimed = await claimFailureNotice(tx, orgId, connectionId, fingerprint);
      if (!claimed || admins.length === 0) return [];
      const { title, body } = failureNotice(connection, claimed.failingSince, claimed.lastQueryError);
      return tx
        .insert(notifications)
        .values(admins.map((u) => ({ orgId, userId: u.id, type: CONNECTION_FAILING_NOTIFICATION_TYPE, title, body, link: DATABASES_SETTINGS_PATH })))
        .returning({ id: notifications.id, userId: notifications.userId });
    });
    // Same payload as the other notices: the bell's stream picks it up live.
    for (const n of inserted) {
      await db.execute(sql`SELECT pg_notify('user_notifications', ${`${n.userId}:${n.id}`})`).catch((err: unknown) => {
        console.error(`[failure-notice] could not push notice ${n.id}: ${err instanceof Error ? err.name : 'error'}`);
      });
    }
    await emailNotifications(orgId, inserted.map((n) => n.id));
    return inserted.length;
  } catch (error) {
    // The class only: a driver's message can name the database host.
    console.error(`[failure-notice] admins not notified that connection "${connectionId}" is failing: ${error instanceof Error ? error.name : 'error'}`);
    return 0;
  }
}
