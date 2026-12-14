'use client';

import { useEffect, useState } from 'react';
import type { FormatterLanguage } from '@/lib/warehouse/dialects';

/** A connection as GET /api/connections lists it. */
export interface OrgConnectionInfo {
  id: string;
  label: string;
  /** The engine's type, e.g. `snowflake`. */
  type: string;
  /** The engine's display name, e.g. "PostgreSQL". */
  engine: string;
  /** The org's default connection, which SQL recording no connection runs on. */
  default?: boolean;
  /** sql-formatter's name for the connection's dialect. */
  formatter?: FormatterLanguage;
  /** What the admin says it holds, shown in the composer's Sources picker. */
  description?: string;
}

// One request per page load, shared by every badge on the page: connections
// change only in Settings → Databases, and switching org reloads the page.
let connectionsRequest: Promise<OrgConnectionInfo[] | null> | null = null;
// The list once it has loaded, so a badge mounted after that draws at once:
// the Sources line renders its badges only once it has the list itself.
let loadedConnections: OrgConnectionInfo[] | null = null;

/** The org's enabled connections, from the page's one request; null when they can't be read. */
export function loadOrgConnections(): Promise<OrgConnectionInfo[] | null> {
  // A failed answer (network or non-ok) isn't kept, so the next badge asks again.
  connectionsRequest ??= fetch('/api/connections')
    .then((res) => {
      if (!res.ok) throw new Error(`status ${res.status}`);
      return res.json() as Promise<{ connections?: unknown }>;
    })
    .then((data) => (loadedConnections = Array.isArray(data?.connections) ? (data.connections as OrgConnectionInfo[]) : []))
    .catch(() => {
      connectionsRequest = null;
      return null;
    });
  return connectionsRequest;
}

/** Tests only: forget the cached list. */
export function resetOrgConnectionsCache(): void {
  connectionsRequest = null;
  loadedConnections = null;
}

/** The org's enabled connections; null until they load, or when they can't be read. */
export function useOrgConnections(): OrgConnectionInfo[] | null {
  const [connections, setConnections] = useState<OrgConnectionInfo[] | null>(() => loadedConnections);
  useEffect(() => {
    let live = true;
    void loadOrgConnections().then((list) => {
      if (live) setConnections(list);
    });
    return () => {
      live = false;
    };
  }, []);
  return connections;
}
