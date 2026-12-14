// Keyset paging on (created_at, id), newest first, for the admin audit log and
// query history. The cursor is opaque to clients: the last row's
// created_at as UTC ISO text with microseconds (cursorTimestamp: the session's
// DateStyle and TimeZone don't change it) and its id.

import { sql, type SQL, type AnyColumn } from 'drizzle-orm';

export interface Page<T> {
  items: T[];
  /** Pass back as `cursor` for the next page; null on the last one. */
  nextCursor: string | null;
}

export interface Cursor {
  createdAt: string;
  id: string;
}

// cursorTimestamp's format: 2026-11-12T10:11:12.123456Z
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

/** `column` (timestamptz) as cursor text: UTC, microseconds kept, which a JS Date would drop. */
export function cursorTimestamp(column: AnyColumn): SQL<string> {
  return sql<string>`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function encodeCursor(cursor: Cursor): string {
  return Buffer.from(JSON.stringify([cursor.createdAt, cursor.id])).toString('base64url');
}

/** The cursor, or null when `raw` isn't one encodeCursor made. */
export function decodeCursor(raw: string): Cursor | null {
  try {
    const value: unknown = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (!Array.isArray(value) || value.length !== 2) return null;
    const [createdAt, id] = value;
    if (typeof createdAt !== 'string' || !TIMESTAMP.test(createdAt) || typeof id !== 'string' || !UUID.test(id)) return null;
    return { createdAt, id };
  } catch {
    return null;
  }
}

export const DEFAULT_PAGE_SIZE = 50;
export const MAX_PAGE_SIZE = 200;

export interface ListParams {
  limit: number;
  cursor: string | null;
  from?: Date;
  to?: Date;
}

/**
 * `limit`, `cursor`, `from` and `to` (ISO dates or timestamps; `to` exclusive)
 * from a list route's query string, or the reason they're invalid.
 */
export function parseListParams(params: URLSearchParams): ListParams | { error: string } {
  const rawLimit = params.get('limit');
  const limit = rawLimit === null ? DEFAULT_PAGE_SIZE : Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE) return { error: `limit must be 1 to ${MAX_PAGE_SIZE}` };
  const cursor = params.get('cursor') || null;
  if (cursor && !decodeCursor(cursor)) return { error: 'Invalid cursor' };
  const dates: { from?: Date; to?: Date } = {};
  for (const key of ['from', 'to'] as const) {
    const raw = params.get(key);
    if (!raw) continue;
    const date = new Date(raw);
    if (Number.isNaN(date.getTime())) return { error: `Invalid ${key} date` };
    dates[key] = date;
  }
  if (dates.from && dates.to && dates.from > dates.to) return { error: 'from must not be after to' };
  return { limit, cursor, ...dates };
}
