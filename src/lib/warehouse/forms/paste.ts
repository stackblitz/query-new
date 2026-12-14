import type { FormValues, PastedConnection } from './form.ts';

// Paste parsers: Settings → Databases' "Paste a connection string,
// URL or key file" fills the form from what an engine's console hands out. A
// parser returns only what it read, for the form to merge over its values, and
// a password, token or key comes back as `secret`, never in `values`. Nothing
// here logs, and a paste that doesn't parse is null, not an error: Node's
// invalid-URL error and V8's JSON error both carry the input, password
// included. Same import rules as ./form.ts: the browser runs these.

/** A console's stand-in for a secret: <personal-access-token>, [YOUR-PASSWORD], {password}. */
const PLACEHOLDER = /^(?:<[^>]*>|\[[^\]]*\]|\{[^}]*\})$/;

/** The paste's secret: `value` when it is set and not a placeholder. */
export function withSecret(values: FormValues, value: string | undefined): PastedConnection {
  return { values: filled(values), ...(value && !PLACEHOLDER.test(value) && { secret: value }) };
}

/** `values` without the keys the paste left unset, so merging them keeps the form's. */
export function filled(values: FormValues): FormValues {
  return Object.fromEntries(Object.entries(values).filter(([, v]) => v !== undefined && v !== ''));
}

export interface PastedUrl {
  /** Lower case, without "jdbc:" and "://". */
  scheme: string;
  user?: string;
  password?: string;
  /** IPv6 in brackets, as the URL has it. */
  host: string;
  port?: number;
  /** The path's segments, decoded. */
  path: string[];
  /** The path and query as the URL serializes them, undecoded: where JDBC properties sit (/dev;UID=…;PWD=…). */
  tail: string;
  params: URLSearchParams;
}

export const decode = (part: string) => {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
};

// Query parameters whose value may hold an @: a user (me@corp) or a password.
const AT_PARAMS = new Set(['user', 'username', 'uid', 'password', 'pwd']);
// The same as JDBC properties after the path: /dev;UID=me@corp;PWD=p@ss.
const AT_PROPERTIES = new RegExp(`;(?:${[...AT_PARAMS].join('|')})=[^;]*`, 'gi');

/**
 * `pasted` as a URL with one of `schemes` (a "jdbc:" prefix allowed), or null.
 * Also null when an @ follows the authority: a password with an unescaped /, ?
 * or # ends the authority early (reader:12/pa@host reads as host "reader",
 * port 12 and path "/pa@host"), and no field may get part of a password.
 */
export function parseUrl(pasted: string, schemes: readonly string[]): PastedUrl | null {
  const text = pasted.trim().replace(/^jdbc:/i, '');
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(text)?.[1].toLowerCase();
  if (!scheme || !schemes.includes(scheme)) return null;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  // A libpq multi-host list (h1:5432,h2:5432) isn't one server.
  if (!url.hostname || url.hostname.includes(',')) return null;
  if (url.pathname.replace(AT_PROPERTIES, '').includes('@') || url.hash.includes('@')) return null;
  // ClickHouse's ?database= may carry them too (?database=analytics;password=p@ss).
  for (const [key, value] of url.searchParams) if (key.includes('@') || (value.replace(AT_PROPERTIES, '').includes('@') && !AT_PARAMS.has(key.toLowerCase()))) return null;
  return {
    scheme,
    ...(url.username && { user: decode(url.username) }),
    ...(url.password && { password: decode(url.password) }),
    host: url.hostname,
    ...(url.port && { port: Number(url.port) }),
    path: url.pathname.split('/').filter(Boolean).map(decode),
    tail: url.pathname + url.search,
    params: url.searchParams,
  };
}

/**
 * The one database a URL's path names (postgres://host/app), if it names exactly one.
 * A segment with ";" or "=" is JDBC properties (/dev;UID=…;PWD=…), not a name, and may hold the password.
 */
export const pathDatabase = ({ path }: Pick<PastedUrl, 'path'>) => (path.length === 1 && !/[;=]/.test(path[0]) ? path[0] : undefined);

const SSL_MODES: Record<string, string> = {
  disable: 'disable',
  disabled: 'disable',
  require: 'require',
  required: 'require',
  'verify-full': 'verify-full',
  'verify-identity': 'verify-full',
};

/**
 * The form's ssl.mode for a URL's sslmode (libpq) or ssl-mode (MySQL), when it
 * is one of `modes`. Others (prefer, verify-ca) keep the form's, verify-full by
 * default: never weaker than the paste asked for.
 */
export function sslModeOf(url: PastedUrl, modes: readonly string[]): string | undefined {
  // sslmode, ssl-mode, sslMode (MariaDB Connector/J), in any case.
  const raw = [...url.params].find(([key]) => /^ssl[-_]?mode$/i.test(key))?.[1];
  const mode = raw ? SSL_MODES[raw.trim().toLowerCase().replace(/_/g, '-')] : undefined;
  return mode && modes.includes(mode) ? mode : undefined;
}
