import type { OrgConnectionInfo } from '@/hooks/useOrgConnections';

// The composer's Sources: the databases a conversation's runs may
// use, picked per session and sent as /api/chat's `connectionIds` with every
// message. None picked is "Auto": every enabled connection.

/** The picker shows only for an org with two or more enabled connections. */
export function sourcesPickable(connections: OrgConnectionInfo[] | null): connections is OrgConnectionInfo[] {
  return !!connections && connections.length >= 2;
}

/** The picks that are enabled connections now, in pick order: what the picker shows. */
export function shownPicks(picked: string[], connections: OrgConnectionInfo[]): string[] {
  const ids = new Set(connections.map((c) => c.id));
  return picked.filter((id) => ids.has(id));
}

/**
 * The `connectionIds` to send with a message: what the picker shows, so a
 * message never goes out limited to something the user can't see. Undefined
 * (every connection) with none picked, or under two connections (no picker).
 * With the list unreadable the picks go as they are: the server keeps the
 * enabled ones and never widens a run past them.
 */
export function connectionIdsToSend(picked: string[], connections: OrgConnectionInfo[] | null): string[] | undefined {
  if (picked.length === 0) return undefined;
  if (connections === null) return picked;
  if (!sourcesPickable(connections)) return undefined;
  const shown = shownPicks(picked, connections);
  return shown.length > 0 ? shown : undefined;
}
