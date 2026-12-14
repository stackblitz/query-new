import type { JsonValue } from './types';

// Turns driver values into JSON-safe ones, the shape every adapter returns in
// QueryResult.rows (charts, artifacts and run events store rows as JSON). The
// engine spikes found each driver breaks this differently: pg returns
// int8 and numeric as strings and dates as local-midnight Dates, BigQuery
// silently rounds INT64 above 2^53, ClickHouse 26.x sends unquoted 64-bit
// integers, DuckDB returns BigInt (JSON.stringify throws).
//
// Rule: a number when it round-trips exactly, otherwise the exact string.

/** Canonical text of a decimal string: no sign on zero, no leading zeros, no trailing fractional zeros. */
function canonicalDecimal(text: string): string | null {
  const m = /^([+-])?(\d*)(?:\.(\d*))?$/.exec(text.trim());
  if (!m || (m[2] === '' && (m[3] ?? '') === '')) return null;
  const int = m[2].replace(/^0+(?=\d)/, '') || '0';
  const frac = (m[3] ?? '').replace(/0+$/, '');
  const body = frac ? `${int}.${frac}` : int;
  return m[1] === '-' && body !== '0' ? `-${body}` : body;
}

/** A number's shortest text without an exponent, as canonicalDecimal writes it: 1e-7 → '0.0000001'. */
function plainNumberText(n: number): string {
  const text = String(n);
  const m = /^(-)?(\d)(?:\.(\d+))?e([+-]\d+)$/.exec(text);
  if (!m) return text;
  const digits = m[2] + (m[3] ?? '');
  const point = 1 + Number(m[4]);
  const body =
    point <= 0
      ? `0.${'0'.repeat(-point)}${digits}`
      : point >= digits.length
        ? digits + '0'.repeat(point - digits.length)
        : `${digits.slice(0, point)}.${digits.slice(point)}`;
  return canonicalDecimal(`${m[1] ?? ''}${body}`) ?? text;
}

/** An integer of any size (string, number or bigint): a number when it is a safe integer, else its exact decimal string. */
export function int64ToJson(value: string | number | bigint): number | string {
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
  const text = String(value).trim();
  const n = Number(text);
  return Number.isSafeInteger(n) && String(n) === canonicalDecimal(text) ? n : text;
}

/** A decimal (string or number): a number when it converts exactly, else its exact string. */
export function decimalToJson(value: string | number): number | string {
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
  const canonical = canonicalDecimal(value);
  if (canonical === null) return value;
  const n = Number(canonical);
  return Number.isFinite(n) && plainNumberText(n) === canonical ? n : value.trim();
}

/**
 * Column names made unique, for QueryResult (types.ts): the first occurrence
 * keeps its name, later ones become name_2, name_3, ... skipping any name the
 * result already has. `SELECT a.id, b.id` gives ['id', 'id_2'], so both
 * values survive as row keys. Adapters build each row positionally from these.
 */
export function dedupeColumnNames(columns: string[]): string[] {
  const taken = new Set(columns);
  const seen = new Set<string>();
  return columns.map((name) => {
    if (!seen.has(name)) {
      seen.add(name);
      return name;
    }
    let n = 2;
    while (taken.has(`${name}_${n}`)) n++;
    const unique = `${name}_${n}`;
    taken.add(unique);
    return unique;
  });
}

const pad = (n: number, width = 2) => String(n).padStart(width, '0');

/** A calendar date as YYYY-MM-DD: from a string's leading date, or a Date's UTC day. */
export function dateOnly(value: Date | string): string {
  if (typeof value === 'string') return /^\d{4}-\d{2}-\d{2}/.exec(value)?.[0] ?? value;
  return `${pad(value.getUTCFullYear(), 4)}-${pad(value.getUTCMonth() + 1)}-${pad(value.getUTCDate())}`;
}

function isBytes(value: unknown): value is Uint8Array {
  return value instanceof Uint8Array;
}

/**
 * Any driver value as JSON: bigint → int64ToJson, Date → ISO string (null if
 * invalid), bytes → base64, NaN and ±Infinity → null, Map → object, arrays and
 * plain objects recursively. Objects with a string `value` (BigQuery's date and
 * time wrappers) become that string; other class instances use their toString
 * when it says more than "[object ...]", else their own fields.
 */
export function toJsonSafe(value: unknown): JsonValue {
  if (value === null || value === undefined) return null;
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return value;
    case 'number':
      return Number.isFinite(value) ? value : null;
    case 'bigint':
      return int64ToJson(value);
    case 'function':
    case 'symbol':
      return null;
  }
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (isBytes(value)) return Buffer.from(value).toString('base64');
  if (Array.isArray(value)) return value.map(toJsonSafe);
  if (value instanceof Map) return Object.fromEntries([...value].map(([k, v]) => [String(k), toJsonSafe(v)]));
  const obj = value as Record<string, unknown>;
  const proto = Object.getPrototypeOf(obj);
  if (proto !== Object.prototype && proto !== null) {
    if (typeof obj.value === 'string') return obj.value;
    const text = String(obj);
    if (!/^\[object \w+\]$/.test(text)) return text;
  }
  return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, toJsonSafe(v)]));
}
