import { z } from 'zod';

// A DNS name or IPv4 address: dot-separated labels of letters, digits and inner hyphens.
export const HOST_NAME = /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;

// HOST_NAME, plus underscores in labels (Docker Compose service names) and the trailing dot of a fully
// qualified name: neither can carry a scheme, credential, port or path.
const SERVER_HOST_NAME = /^(?=.{1,253}\.?$)[A-Za-z0-9_](?:[A-Za-z0-9_-]{0,61}[A-Za-z0-9_])?(?:\.[A-Za-z0-9_](?:[A-Za-z0-9_-]{0,61}[A-Za-z0-9_])?)*\.?$/;

const IPV6 = z.ipv6();

const unbracket = (host: string) => (host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host);

// The drivers take `host` bare, and as the TLS server name, which has no trailing dot (RFC 6066 §3) and some
// SNI-routing proxies match exactly. mysql2 has no separate servername option, so the dot comes off here.
const forDriver = (host: string) => {
  const bare = unbracket(host);
  return bare.length > 1 && bare.endsWith('.') ? bare.slice(0, -1) : bare;
};

/**
 * A server's `host`: a host name, an IPv4 address or an IPv6 one, bare or in
 * brackets (brackets and a trailing dot come off, see forDriver). No scheme,
 * user:password@, port or path: a pasted connection string would keep its
 * password in org.yaml, outside the secrets store.
 */
export const ServerHostSchema = serverHostSchema('A host name or IP address only, without a scheme, user:password@, port or path: use Port, Database and a secret for the password');

/** ServerHostSchema with `error` as its message, for a server other than a database's (email.smtp.host). */
export function serverHostSchema(error: string) {
  return z
    .string()
    .trim()
    .min(1)
    // An empty host is min(1)'s issue alone.
    .refine((host) => !host || SERVER_HOST_NAME.test(host) || IPV6.safeParse(unbracket(host)).success, { error })
    .transform(forDriver);
}

/**
 * `host` as saved before ServerHostSchema: what a read of a stored version still takes (loader.ts). Saving takes
 * ServerHostSchema. forDriver applies here too: stored YAML keeps the host as typed, and the live config is this read.
 */
export const StoredServerHostSchema = z.string().trim().min(1).transform(forDriver);
