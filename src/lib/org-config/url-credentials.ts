import { z } from 'zod';

// Credentials in a URL's userinfo (https://user:pass@host, https://user@host)
// or before a host name (user:pass@smtp.example.com) would sit in clear text in
// org.yaml, outside the secrets store, and show wherever the config does
// (Settings, Config history diffs, exports, logs). So saving refuses
// them (refuseUrlCredentials); a read of a stored version, which may predate
// the rule, drops them (withoutStoredCredentials); routes that send stored
// org.yaml text out redact it (redactUrlCredentials, redact-url-credentials.ts). Same import rules as
// schema.ts, which imports this: zod and .ts siblings only.

export const URL_CREDENTIALS_MESSAGE =
  'Must not contain a username or password (user:password@ or user@): save the credential as an org secret and reference it as "secret:NAME" instead';

/** Whether `value` parses as a URL with a user name or password. */
export function hasUrlCredentials(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return url.username !== '' || url.password !== '';
}

/** `schema` refusing a URL with credentials in it, with {@link URL_CREDENTIALS_MESSAGE}. */
export function refuseUrlCredentials<T extends z.ZodType<string, string>>(schema: T): T {
  return schema.refine((value) => !hasUrlCredentials(value), { error: URL_CREDENTIALS_MESSAGE });
}

function removeUrlCredentials(value: string): string {
  const url = new URL(value);
  url.username = '';
  url.password = '';
  // As normalizeHttpsUrl (schema.ts): no slash the parser adds to a bare origin.
  const bare = url.pathname === '/' && !url.search && !url.hash && !value.trim().endsWith('/');
  return bare && url.href.endsWith('/') ? url.href.slice(0, -1) : url.href;
}

// Keys naming a server, whose value never holds an "@": a host name, or a Snowflake account identifier.
const SERVER_KEYS = new Set<PropertyKey>(['host', 'account']);

/** A stored string under `key` without its credentials, or undefined when it has none: the rule of a read. */
export function storedStringWithout(value: string, key: PropertyKey | undefined): string | undefined {
  if (hasUrlCredentials(value)) return removeUrlCredentials(value);
  if (SERVER_KEYS.has(key ?? '') && value.includes('@')) return value.slice(value.lastIndexOf('@') + 1);
  return undefined;
}

/**
 * `value` (a parsed stored org.yaml) without credentials: in every string that
 * is a URL, and in a `host` or `account` before its last "@".
 * `onRemoved` gets each path; values are never passed on. Returns `value`
 * itself when there is nothing to remove.
 */
export function withoutStoredCredentials(value: unknown, onRemoved: (path: PropertyKey[]) => void, path: PropertyKey[] = []): unknown {
  if (typeof value === 'string') {
    const without = storedStringWithout(value, path.at(-1));
    if (without === undefined) return value;
    onRemoved(path);
    return without;
  }
  if (Array.isArray(value)) {
    const out = value.map((item, i) => withoutStoredCredentials(item, onRemoved, [...path, i]));
    return out.every((item, i) => item === value[i]) ? value : out;
  }
  if (value && typeof value === 'object') {
    let changed = false;
    const out = Object.fromEntries(
      Object.entries(value).map(([key, item]) => {
        const next = withoutStoredCredentials(item, onRemoved, [...path, key]);
        changed ||= next !== item;
        return [key, next];
      }),
    );
    return changed ? out : value;
  }
  return value;
}
