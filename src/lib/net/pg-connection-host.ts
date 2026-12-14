import fs from 'node:fs';
import type pg from 'pg';
import { parse } from 'pg-connection-string';
import type { HostPolicy } from './host-policy';

/** The query parameters pg-connection-string reads as paths on this server (fs.readFileSync) for TLS. */
const FILE_PARAMS = ['sslcert', 'sslkey', 'sslrootcert'] as const;

/**
 * The keys of parse's output pgConfigFromUrl hands to pg, as parse left them.
 * pg lays any other key a URL sets (every query parameter is one) over its
 * config: `connectionString` is parsed again, so its host, password and TLS
 * files would replace the ones checked here, and others reach pg.Pool and
 * pg.Client options. `ssl` is kept in parse's form: pg maps the strings it
 * knows ('true', 'no-verify') itself, as it does for a connectionString, and
 * pgUnusable refuses the rest.
 */
const PASSED_KEYS = ['host', 'port', 'database', 'user', 'password', 'ssl', 'sslnegotiation', 'application_name', 'options'] as const;

/** Query parameters parse turns into `ssl` and that pg never reads itself. */
const SSL_PARAMS = ['sslmode', 'uselibpqcompat', ...FILE_PARAMS] as const;

const ALLOWED_KEYS: ReadonlySet<string> = new Set([...PASSED_KEYS, ...SSL_PARAMS]);

/**
 * What pg makes of `connectionString`: pg-connection-string's own parse, the
 * parser pg.Pool uses, so repeated, empty, percent-encoded and ?host= forms
 * give the host pg dials (the last `host` wins, as in pg). `host` is null when
 * the string names none: pg would then fall back to PGHOST or localhost, the
 * deployment's own database. `fileParams` are the FILE_PARAMS it sets, and
 * `otherParams` the keys pg would act on that pgConfigFromUrl doesn't pass,
 * and `missing` which of user and database it leaves for pg to fill in.
 *
 * parse itself reads those files, so it runs with fs.readFileSync stubbed: it
 * is synchronous, so nothing else runs while the stub is in place.
 * Throws when it isn't a URL at all.
 */
export function pgConnectionTarget(connectionString: string): { host: string | null; fileParams: string[]; otherParams: string[]; missing: string[]; unusable: string | null } {
  const readFileSync = fs.readFileSync;
  fs.readFileSync = (() => 'not read') as unknown as typeof fs.readFileSync;
  let config: ReturnType<typeof parse>;
  try {
    config = parseUrl(connectionString);
  } finally {
    fs.readFileSync = readFileSync;
  }
  return { host: config.host || null, fileParams: FILE_PARAMS.filter((p) => config[p]), otherParams: otherParams(config), missing: missingIdentity(config), unusable: pgUnusable(config) };
}

function parseUrl(connectionString: string): ReturnType<typeof parse> {
  try {
    return parse(connectionString);
  } catch (error) {
    if ((error as { code?: string }).code === 'ERR_INVALID_URL') throw new Error('is not a postgres:// URL');
    throw error;
  }
}

// null and undefined are what parse sets for an absent socket: encoding, which pg reads as unset.
function otherParams(config: ReturnType<typeof parse>): string[] {
  return Object.keys(config).filter((key) => !ALLOWED_KEYS.has(key) && config[key] !== undefined && config[key] !== null);
}

// pg reads '' as unset too (`config.user || process.env.PGUSER || ...`).
function missingIdentity(config: ReturnType<typeof parse>): string[] {
  return (['user', 'database'] as const).filter((key) => !config[key]);
}

/**
 * With no user or database, pg fills them from this server's
 * PGUSER / PGDATABASE (and the OS user name) and sends those to the host.
 */
function refuseMissingIdentity(missing: string[]): void {
  if (missing.length > 0) {
    const names = missing.join(' and ');
    throw new Error(`names no ${missing.join(' or ')}, so pg would fill ${missing.length > 1 ? 'them' : 'it'} from query.new's own server (PGUSER, PGDATABASE or its OS user). Name the ${names} in the URL.`);
  }
}

/** The string `ssl` values pg 8 maps; '' is falsy, so no TLS. */
const PG_SSL_STRINGS: ReadonlySet<string> = new Set(['', 'true', 'no-verify']);

/**
 * Why pg would throw on parse's config, or null. Any other string `ssl` (require,
 * false, verify-full, ...) stays a string in pg, and `'key' in ssl` then throws
 * in a socket handler while TLS starts (connection.js upgradeToSSL), which
 * nothing catches: the process exits. pg does that with a plain connectionString
 * too. The sslnegotiation and port checks are ones pg throws for itself.
 */
function pgUnusable(config: ReturnType<typeof parse>): string | null {
  const { ssl, sslnegotiation, port } = config as { ssl?: unknown; sslnegotiation?: string; port?: string | null };
  if (typeof ssl === 'string' && !PG_SSL_STRINGS.has(ssl)) {
    return `sets ssl=${JSON.stringify(ssl)}, which pg can't use (it would throw while starting TLS). Use ssl=no-verify to encrypt without verifying the certificate, sslmode=verify-full to verify it (in node-postgres, sslmode=require verifies it too), or ssl=0 or sslmode=disable for no TLS.`;
  }
  if (sslnegotiation && sslnegotiation !== 'postgres' && sslnegotiation !== 'direct') {
    return `sets sslnegotiation=${JSON.stringify(sslnegotiation)}, which pg refuses. Use postgres or direct.`;
  }
  if (sslnegotiation === 'direct' && !ssl) {
    return 'sets sslnegotiation=direct with TLS turned off, which pg refuses. Drop one of them.';
  }
  if (port) {
    const n = parseInt(port, 10);
    if (!(n >= 1 && n <= 65535)) return `sets port ${JSON.stringify(port)}, which is not a TCP port (1-65535).`;
  }
  return null;
}

function refuseOtherParams(params: string[]): void {
  if (params.length > 0) {
    throw new Error(`sets ${params.join(', ')}, which query.new doesn't pass to pg. Use only host, port, user, password, database, ssl, sslmode, sslnegotiation, application_name and options.`);
  }
}

/**
 * The host to put through the host policy for `connectionString`, used both
 * when a connector connects and when its settings are saved. Throws when it
 * names no host, user or database, sets a parameter pgConfigFromUrl doesn't pass on (for every
 * org: `connectionString` would replace the host checked), or, unless `policy`
 * allows private networks (the admin there is the operator), when it makes pg
 * read a file from query.new's own disk.
 */
export function pgHostToCheck(connectionString: string, policy: HostPolicy): string {
  const { host, fileParams, otherParams, missing, unusable } = pgConnectionTarget(connectionString);
  if (host === null) throw new Error("names no host, so pg would connect to the deployment's own database. Name the host in the URL.");
  refuseMissingIdentity(missing);
  refuseOtherParams(otherParams);
  if (unusable) throw new Error(unusable);
  if (!policy.allowPrivate && fileParams.length > 0) {
    throw new Error(`sets ${fileParams.join(', ')}, which pg reads as a file on query.new's server. Use sslmode only.`);
  }
  return host;
}

/**
 * The pg `password` for a host the config chose. pg treats an empty
 * or missing password as unset: it then sends PGPASSWORD, or failing that a
 * match from ~/.pgpass, from query.new's own server. A function is the one
 * value pg takes as is and calls instead of looking at either.
 */
export function explicitPgPassword(password: string | null | undefined): string | (() => string) {
  return password || (() => '');
}

/**
 * pg's config for a connection string the config chose, after pgHostToCheck:
 * the PASSED_KEYS of pg-connection-string's parse, the one pg runs on a
 * connectionString, with the password explicit. Passing `connectionString` to
 * pg itself can't do that: pg lays the parsed string, password '' included,
 * over the config it was given. Throws for any other key, a missing user or
 * database, and a value pg would throw on, as pgHostToCheck does.
 */
export function pgConfigFromUrl(connectionString: string): pg.ClientConfig {
  const parsed = parseUrl(connectionString);
  refuseMissingIdentity(missingIdentity(parsed));
  refuseOtherParams(otherParams(parsed));
  const unusable = pgUnusable(parsed);
  if (unusable) throw new Error(unusable);
  const config: Record<string, unknown> = {};
  for (const key of PASSED_KEYS) {
    if (parsed[key] !== undefined) config[key] = parsed[key];
  }
  config.password = explicitPgPassword(parsed.password);
  return config as pg.ClientConfig;
}
