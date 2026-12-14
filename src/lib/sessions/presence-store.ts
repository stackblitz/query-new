/**
 * Who is looking at which session right now, as one replica knows it.
 * Each open tab heartbeats; an entry not refreshed within the TTL is gone, so a
 * tab that crashed or lost its connection drops out without saying goodbye.
 * Pure and clock-injected: src/lib/sessions/presence.ts feeds it heartbeats
 * from every replica and owns the timers.
 */

/** A tab that hasn't heartbeat for this long has left. Clients beat every 15s. */
export const PRESENCE_TTL_MS = 45_000;

/**
 * Tabs kept per user per session. Client ids come from the browser, so without
 * a cap one user could fill every replica's memory with made-up ones.
 */
export const MAX_TABS_PER_USER = 10;

export interface PresenceKey {
  orgId: string;
  sessionId: string;
}

export interface PresenceClient extends PresenceKey {
  userId: string;
  /** One per tab, chosen by the client. */
  clientId: string;
}

export class PresenceStore {
  /** org + session -> user + client -> expiry (ms). */
  private readonly sessions = new Map<string, Map<string, number>>();

  constructor(private readonly ttlMs = PRESENCE_TTL_MS) {}

  /** Records a heartbeat. True when the session's set of viewers changed. */
  touch(client: PresenceClient, now: number): boolean {
    const key = sessionKey(client);
    const before = this.viewers(client, now);
    let clients = this.sessions.get(key);
    if (!clients) {
      clients = new Map();
      this.sessions.set(key, clients);
    }
    // Keyed by user as well as client id: client ids come from the browser, so
    // one user's id must not refresh or remove another user's entry.
    const id = clientKey(client);
    if (!clients.has(id)) evictOldestTabs(clients, `${client.userId} `, MAX_TABS_PER_USER - 1);
    clients.set(id, now + this.ttlMs);
    return !sameViewers(before, this.viewers(client, now));
  }

  /**
   * Removes one tab. `removed`: the tab was here. `changed`: the session's set
   * of viewers changed (not when the user has another tab open).
   */
  leave(client: PresenceClient, now: number): { removed: boolean; changed: boolean } {
    const key = sessionKey(client);
    const clients = this.sessions.get(key);
    if (!clients) return { removed: false, changed: false };
    const before = this.viewers(client, now);
    const removed = clients.delete(clientKey(client));
    if (clients.size === 0) this.sessions.delete(key);
    return { removed, changed: !sameViewers(before, this.viewers(client, now)) };
  }

  /** Distinct user ids with a live tab on the session, sorted. */
  viewers(key: PresenceKey, now: number): string[] {
    const clients = this.sessions.get(sessionKey(key));
    if (!clients) return [];
    const users = new Set<string>();
    for (const [id, expiresAt] of clients) {
      if (expiresAt > now) users.add(id.slice(0, id.indexOf(' ')));
    }
    return [...users].sort();
  }

  /** Drops expired tabs; returns the sessions whose set of viewers changed. */
  sweep(now: number): PresenceKey[] {
    const changed: PresenceKey[] = [];
    for (const [key, clients] of this.sessions) {
      const expiredUsers = new Set<string>();
      for (const [id, expiresAt] of clients) {
        if (expiresAt <= now) {
          clients.delete(id);
          expiredUsers.add(id.slice(0, id.indexOf(' ')));
        }
      }
      if (clients.size === 0) this.sessions.delete(key);
      if (expiredUsers.size === 0) continue;
      const [orgId, sessionId] = key.split(' ');
      // A user with another live tab is still there.
      const live = new Set(this.viewers({ orgId, sessionId }, now));
      if ([...expiredUsers].some((u) => !live.has(u))) changed.push({ orgId, sessionId });
    }
    return changed;
  }
}

function sessionKey({ orgId, sessionId }: PresenceKey): string {
  return `${orgId} ${sessionId}`;
}

function clientKey({ userId, clientId }: PresenceClient): string {
  return `${userId} ${clientId}`;
}

/** Drops the soonest-expiring of the user's tabs until at most `keep` remain. */
function evictOldestTabs(clients: Map<string, number>, userPrefix: string, keep: number): void {
  const mine = [...clients].filter(([id]) => id.startsWith(userPrefix)).sort((a, b) => a[1] - b[1]);
  for (const [id] of mine.slice(0, Math.max(0, mine.length - keep))) clients.delete(id);
}

function sameViewers(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((id, i) => id === b[i]);
}
