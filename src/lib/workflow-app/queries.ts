import { parameterizeQuery } from '@/lib/warehouse/parameterize';
import { validateReadOnlyQuery } from '@/lib/warehouse/adapters/snowflake/queries';
import { DIALECTS } from '@/lib/warehouse/dialects';
import { checkReadOnlySql } from '@/lib/warehouse/read-only';
import type { QueryParams, SqlDialect } from '@/lib/warehouse/types';
import type { AppQueries, AppQuery, AppQueryParam } from './types';

export const APP_QUERY_ROW_LIMIT = 5000;
export const MAX_APP_QUERIES = 40;

type Bind = string | number | boolean | null;

const QUERY_NAME = /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/;
const PARAM_NAME = /^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/;
const PARAM_TYPES = new Set(['string', 'number', 'boolean', 'date', 'string[]']);

/** Validates a query definition before it is stored, read-only by the rules of `dialect`, the connection's it runs on. */
export function validateAppQueryDefinition(name: string, query: AppQuery, dialect: SqlDialect = 'snowflake'): string | null {
  if (!QUERY_NAME.test(name)) return `Query name "${name}" must be an identifier (letters, digits, _; starting with a letter)`;
  if (!query.sql?.trim()) return 'sql is required';
  // SHOW / DESCRIBE pass the shared validator but aren't data an app should
  // render, so app queries are narrower: SELECT or WITH only.
  const firstKeyword = query.sql.replace(/^(\s*(--[^\n]*\n|\/\*[\s\S]*?\*\/))*\s*/, '').slice(0, 6).toUpperCase();
  if (!checkReadOnlySql(query.sql, DIALECTS[dialect]).ok || !(firstKeyword.startsWith('SELECT') || firstKeyword.startsWith('WITH'))) {
    return 'Only read-only SELECT / WITH queries are allowed';
  }
  for (const [p, def] of Object.entries(query.params ?? {})) {
    if (!PARAM_NAME.test(p)) return `Param name "${p}" must be an identifier`;
    if (!PARAM_TYPES.has(def.type)) return `Param "${p}" has unsupported type "${def.type}"`;
  }
  return null;
}

/**
 * Coerces one incoming value to its declared type. Values come from sandboxed
 * app code, so nothing is trusted: wrong shapes are errors, not casts.
 */
export function coerceParam(name: string, def: AppQueryParam, value: unknown): Bind | Bind[] | { error: string } {
  const v = value === undefined ? def.default ?? null : value;
  if (v === null) return null;
  switch (def.type) {
    case 'string':
      if (typeof v === 'string' || typeof v === 'number') return String(v).slice(0, 2000);
      return { error: `Param "${name}" must be a string` };
    case 'number': {
      const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
      if (!Number.isFinite(n)) return { error: `Param "${name}" must be a number` };
      return n;
    }
    case 'boolean':
      if (typeof v === 'boolean') return v;
      if (v === 'true' || v === 'false') return v === 'true';
      return { error: `Param "${name}" must be a boolean` };
    case 'date':
      if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}([T ][\d:.]+Z?)?$/.test(v)) return v;
      return { error: `Param "${name}" must be an ISO date (YYYY-MM-DD)` };
    case 'string[]':
      if (Array.isArray(v) && v.length <= 1000 && v.every((x) => typeof x === 'string' || typeof x === 'number')) {
        return v.map((x) => String(x).slice(0, 2000));
      }
      return { error: `Param "${name}" must be an array of strings (max 1000)` };
  }
}

/**
 * Binds a stored query with caller params. Unknown params are rejected so a
 * typo surfaces instead of silently using the default. With a `dialect` (the
 * connection's, when it isn't Snowflake), its placeholders and its
 * read-only guard.
 */
export function bindAppQuery(query: AppQuery, params?: Record<string, unknown>): { sql: string; binds: Bind[] } | { error: string };
export function bindAppQuery(query: AppQuery, params: Record<string, unknown>, dialect: SqlDialect): { sql: string; binds: QueryParams } | { error: string };
export function bindAppQuery(
  query: AppQuery,
  params: Record<string, unknown> = {},
  dialect?: SqlDialect,
): { sql: string; binds: QueryParams } | { error: string } {
  const defs = query.params ?? {};
  for (const key of Object.keys(params)) {
    if (!(key in defs)) return { error: `Unknown param "${key}". Declared params: ${Object.keys(defs).join(', ') || '(none)'}` };
  }

  const values: Record<string, unknown> = {};
  const declared: Record<string, string> = {};
  for (const [name, def] of Object.entries(defs)) {
    const coerced = coerceParam(name, def, params[name]);
    if (coerced && typeof coerced === 'object' && !Array.isArray(coerced)) return coerced;
    values[name] = coerced;
    declared[name] = name;
  }

  if (dialect) {
    const bound = parameterizeQuery(query.sql, declared, values, dialect);
    if (!checkReadOnlySql(bound.sql, DIALECTS[dialect]).ok) return { error: 'Only read-only queries are allowed' };
    return bound;
  }
  const bound = parameterizeQuery(query.sql, declared, values);
  if (!validateReadOnlyQuery(bound.sql)) return { error: 'Only read-only queries are allowed' };
  return bound;
}

/** Strips SQL for viewers who may run an app but not read its queries; they still see the connection it runs on. */
export function publicQueryView(queries: AppQueries): AppQueries {
  const out: AppQueries = {};
  for (const [name, q] of Object.entries(queries)) {
    out[name] = { description: q.description, params: q.params, columns: q.columns, sql: '', ...(q.connectionId !== undefined && { connectionId: q.connectionId }) };
  }
  return out;
}
