import { and, inArray, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { db, getPool } from '@/lib/db';
import { profiles } from '@/lib/db/schema';
import { SESSION_PRESENCE_CHANNEL, keepListening, subscribeToSessionPresence } from '@/lib/db/pg-notify';
import { PresenceStore, type PresenceClient, type PresenceKey } from './presence-store';

/**
 * Session presence across replicas. Every replica keeps the whole
 * picture in memory: a heartbeat is applied where it lands and broadcast on
 * SESSION_PRESENCE_CHANNEL, and every replica (that one included) applies what
 * it hears. Nothing is stored: a replica that starts listening late, or misses
 * messages while its LISTEN connection is down, is whole again after one
 * heartbeat interval. A change to who is viewing a session nudges its streams
 * on this replica (onPresenceChange), whose clients then re-read the list.
 */

/** How often expired tabs are dropped and their sessions' streams nudged. */
const SWEEP_MS = 10_000;

const store = new PresenceStore();
const listeners = new Map<string, Set<() => void>>();
let started = false;

const messageSchema = z.object({
  op: z.enum(['beat', 'leave']),
  orgId: z.string().min(1),
  sessionId: z.string().min(1),
  userId: z.string().min(1),
  clientId: z.string().min(1),
});
type PresenceMessage = z.infer<typeof messageSchema>;

function listenerKey({ orgId, sessionId }: PresenceKey): string {
  return `${orgId} ${sessionId}`;
}

function emit(key: PresenceKey): void {
  for (const cb of listeners.get(listenerKey(key)) ?? []) cb();
}

/** Applies a beat or leave here. True when it touched a tab this replica holds. */
function apply(message: PresenceMessage, now = Date.now()): boolean {
  const { op, ...client } = message;
  if (op === 'beat') {
    if (store.touch(client, now)) emit(client);
    return true;
  }
  const { removed, changed } = store.leave(client, now);
  if (changed) emit(client);
  return removed;
}

function start(): void {
  // Every beat, not only the first: a backstop in case the LISTEN connection
  // isn't up. pg-notify retries a lost one itself and ignores this while a
  // retry is pending, so it doesn't cut the backoff short.
  if (started) return keepListening();
  started = true;
  subscribeToSessionPresence((payload) => {
    let message: PresenceMessage;
    try {
      message = messageSchema.parse(JSON.parse(payload));
    } catch {
      return;
    }
    apply(message);
  });
  setInterval(() => {
    for (const key of store.sweep(Date.now())) emit(key);
  }, SWEEP_MS).unref();
}

async function broadcast(message: PresenceMessage): Promise<void> {
  try {
    const client = await getPool().connect();
    try {
      await client.query('SELECT pg_notify($1, $2)', [SESSION_PRESENCE_CHANNEL, JSON.stringify(message)]);
    } finally {
      client.release();
    }
  } catch (err) {
    // Cosmetic: other replicas catch up on the next heartbeat.
    console.error(`[presence] Failed to broadcast for session ${message.sessionId}:`, err);
  }
}

/** A tab is (still) viewing the session. The caller has checked it may. */
export async function recordPresence(client: PresenceClient): Promise<void> {
  start();
  apply({ op: 'beat', ...client });
  await broadcast({ op: 'beat', ...client });
}

/** A tab stopped viewing the session (closed, hidden, navigated away). */
export async function removePresence(client: PresenceClient): Promise<void> {
  start();
  // DELETE doesn't check view access, so any signed-in caller can send leaves
  // for made-up tabs; only a tab this replica holds is worth a NOTIFY. That
  // includes one of several tabs of a user who stays: the other replicas must
  // drop it too, or they show the user until it expires once the last tab
  // leaves. A replica holding a tab this one doesn't (it listened late) drops
  // it at the TTL instead.
  if (apply({ op: 'leave', ...client })) await broadcast({ op: 'leave', ...client });
}

export interface PresenceViewer {
  id: string;
  email: string;
}

/**
 * Who else is viewing the session: one entry per user however many tabs they
 * have, the caller left out. Disabled and removed users are left out too.
 */
export async function listViewers(key: PresenceKey, selfId: string): Promise<PresenceViewer[]> {
  const ids = store.viewers(key, Date.now()).filter((id) => id !== selfId);
  if (ids.length === 0) return [];
  const rows = await db
    .select({ id: profiles.id, email: profiles.email })
    .from(profiles)
    .where(and(inArray(profiles.id, ids), isNull(profiles.disabledAt), isNull(profiles.removedAt)));
  return rows
    .filter((r): r is PresenceViewer => !!r.email)
    .sort((a, b) => a.email.localeCompare(b.email));
}

/** Calls `cb` whenever who is viewing the session changes. Returns the unsubscribe. */
export function onPresenceChange(key: PresenceKey, cb: () => void): () => void {
  start();
  const k = listenerKey(key);
  let set = listeners.get(k);
  if (!set) {
    set = new Set();
    listeners.set(k, set);
  }
  set.add(cb);
  return () => {
    const cbs = listeners.get(k);
    if (!cbs) return;
    cbs.delete(cb);
    if (cbs.size === 0) listeners.delete(k);
  };
}
