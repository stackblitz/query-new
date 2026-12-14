import { WarehouseLimitError } from '@/lib/warehouse/query-errors';
import { QueryTimeoutError } from './errors';
import type { ConnectionType } from './types';

/** A failure that isn't the SQL's: a login, the network, the warehouse. */
export const QUERY_FAILED_MESSAGE = 'The warehouse could not run the query. Try again later.';

/** The SQL's own error, to a caller who may not read the SQL (a workflow app's viewer). */
export const QUERY_INPUT_HIDDEN_MESSAGE = 'The query failed. Someone who can edit it can see why.';

export interface QueryFailureOptions {
  /**
   * The rule of the engine that ran the query (its adapter's isInputError):
   * whether a failure is the SQL's fault. No default: one engine's rule can
   * misread another's errors, so the caller must pick the one that fits.
   */
  isInputError: (error: unknown) => boolean;
  /** Whether the caller may read the SQL's own error. Default: yes. */
  showInputError?: boolean;
  /** The generic message for a failure that isn't the input's. Default: QUERY_FAILED_MESSAGE, the warehouse's. */
  failedMessage?: string;
}

/**
 * What a route answers a failed query with, as /api/download/query does:
 * a warehouse limit's message (429); a timeout's (504); the SQL's
 * own error, to a caller who may read it, with the accounts, hosts and paths
 * it names taken out (400, redactIdentifying); anything else, an error of a
 * shape the engine's rule doesn't know included, a generic 502. A driver's
 * text for a login, network or warehouse failure can name hosts and tables or
 * quote the SQL, so it never reaches the client. The caller logs the error
 * code (queryErrorCode or the adapter's errorCode), never the message.
 */
export function queryFailure(error: unknown, { isInputError, showInputError = true, failedMessage = QUERY_FAILED_MESSAGE }: QueryFailureOptions): { status: number; error: string } {
  if (error instanceof WarehouseLimitError) return { status: 429, error: error.message };
  if (error instanceof QueryTimeoutError) {
    // Only our own deadline's wording takes the advice: an engine's (a warehouse still starting, a statement
    // timeout parameter) has its own, and a cancel has nothing to narrow.
    const advice = error.reason === 'timeout' && !error.ownWording;
    return { status: 504, error: advice ? `${error.message}. Narrow the query and try again.` : error.message };
  }
  // A thrown value that isn't an Error is of no engine's shape.
  if (error instanceof Error && isInputError(error)) {
    return { status: 400, error: showInputError ? redactIdentifying(error.message) : QUERY_INPUT_HIDDEN_MESSAGE };
  }
  return { status: 502, error: failedMessage };
}

/**
 * A failed catalog lookup (a listing, a SHOW) as an agent tool returns it:
 * queryFailure's answer on engine `type`'s rule. The tool result
 * reaches the run's events, which every viewer of the session reads. Logs the
 * adapter's errorCode after `what`, never the message.
 */
export async function lookupFailure(error: unknown, type: ConnectionType, what: string): Promise<string> {
  // Imported on use, as connections.ts loads each driver: only the engine whose lookup failed.
  const adapter = await (await import('./connections')).ADAPTERS[type]();
  console.error(`${what}: ${adapter.errorCode(error)}`);
  return queryFailure(error, { isInputError: (e) => adapter.isInputError(e) }).error;
}

const REDACTED = '[redacted]';

// The registrable domains of the clouds and hosted engines. A dotted name with
// nothing around it to say it's a host (a URL, a port, 'user'@'host') is one
// only under these: by its last label it can't be told from the SQL's own
// alias.column or schema.table (o.net, public.example, ANALYTICS.DEV).
const CLOUD_DOMAINS = [
  'amazonaws.com',
  'amazonaws.com.cn',
  'snowflakecomputing.com',
  'snowflakecomputing.cn',
  'windows.net',
  'azure.com',
  'azuredatabricks.net',
  'databricks.com',
  'googleapis.com',
  'gserviceaccount.com',
  'clickhouse.cloud',
  'motherduck.com',
];

const isCloudHost = (name: string) => {
  const host = name.toLowerCase();
  return CLOUD_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`));
};

// A run of hex digits and colons is an IPv6 address (with Node's :port after it) only with a '::' or all eight
// groups, and a digit in the last: not a time (10:11:12), a MAC address (aa:bb:cc:dd:ee:ff) or a cast (b::dec).
const isIPv6 = (run: string) => {
  const groups = run.split(':');
  return (
    (run.includes('::') ? groups.length >= 3 : groups.length >= 8) && groups.length <= 9 && groups.every((group) => group.length <= 4) && /\d/.test(groups[groups.length - 1])
  );
};

// What follows Databricks' 'Path does not exist: ' or BigQuery's 'Not found: Uris ': paths, each to the next ', ',
// then the sentence's full stop and Databricks' SQLSTATE.
const redactPaths = (rest: string) => {
  const end = rest.search(/\.?(?: SQLSTATE: |$)/);
  return `${rest
    .slice(0, end)
    .split(', ')
    .map((path) => (path ? REDACTED : path))
    .join(', ')}${rest.slice(end)}`;
};

// The start of a path or URL, as the patterns below read one.
const PATH_START = String.raw`(?:[a-z][a-z0-9+.-]*:\/\/|dbfs:\/|~?\/[\w.~-]|[a-z]:\\)`;

// libpq's connection-string words, around a host=.
const CONNINFO_WORD = '(?:host|hostaddr|port|dbname|user|password|sslmode|connect_timeout|application_name)';

/**
 * In order: a URL is taken out before its host, an account before its email-like `user@host`.
 * A pattern that reads a run of name characters starts only where a name starts (a lookbehind,
 * not \b), so each run is read once and the time grows with the message's length, not its square.
 */
const IDENTIFYING: [RegExp, string | ((match: string, ...groups: string[]) => string)][] = [
  // An AWS ARN, which names the account and the role or bucket: arn:aws:sts::123456789012:assumed-role/x, arn:aws:s3:::bucket.
  [/\barn:[a-z0-9-]+:[^\s'"`<>()[\],;]*[^\s'"`<>()[\],;.]/g, REDACTED],
  // A path or URL in quotes, through the closing quote, as a name in it can have a space: "/srv/data exports/x.csv",
  // 's3://lake/Q3 report.csv', "C:\Program Files\x.csv". A quote cut off at the end (capped) counts.
  // Only an opening quote: after a name or a call it closes one, as in `amount`/100. A string's prefix opens one
  // (Postgres' E'…', Databricks' r'…') where the letter starts a word: not the end of a quoted name ("Plan B"/100).
  // The closing quote is left for the next start, so a quote misread as opening can't take a path's opening quote.
  ...["'", '"', '`'].map((quote): [RegExp, string] => [
    new RegExp(`(?:(?<![\\w)\\]])${quote === "'" ? `|(?<=(?<![\\w'"\`])[er])` : ''})${quote}${PATH_START}[^${quote}]*(?=${quote}|$)`, 'gi'),
    `${quote}${REDACTED}`,
  ]),
  // BigQuery's accessDenied names its object unquoted, and a name can have a space: … access to gs://b/Finance Team/x.csv.,
  // Please make sure gs://b/Finance Team/x.csv is accessible …, Access Denied: File gs://b/Finance Team/x.csv: Access Denied.
  // Each reads to its end words or the line's end, so a start is read once.
  [new RegExp(`\\b(does not have [\\w.]+ access to )${PATH_START}[^\\n]*?(\\.?)(?=\\n|$)`, 'gi'), `$1${REDACTED}$2`],
  [new RegExp(`\\b(Please make sure )${PATH_START}(?:(?! is accessible)[^\\n])*`, 'gi'), `$1${REDACTED}`],
  [new RegExp(`\\b(Access Denied: File )${PATH_START}(?:(?!: Access Denied)[^\\n])*`, 'gi'), `$1${REDACTED}`],
  // Unquoted, the paths of the wordings that end with them: Databricks' Path does not exist: dbfs:/mnt/Finance Team/x.csv.
  // and BigQuery's Not found: Uris gs://b/Finance Team/x.csv (Not found: Files /bigstore/...).
  [/\b(Path does not exist: |Not found: (?:Files|URIs?) )([^\n]*)/gi, (_, words: string, rest: string) => `${words}${redactPaths(rest)}`],
  // A URL or object-store path: s3://, gs://, abfss://, https://; and Databricks' dbfs:/. Not the sentence's full stop.
  [/(?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/[^\s'"`<>()[\],;]*[^\s'"`<>()[\],;.]/gi, REDACTED],
  [/\bdbfs:\/(?:[^\s'"`<>()[\],;]*[^\s'"`<>()[\],;.])?/gi, REDACTED],
  // MySQL's account: 'svc'@'10.4.1.7', 'report user'@'%'. Each start reads only to the next quote.
  [/(['"`])[^'"`]*\1@(['"`])[^'"`]*\2/g, `$1${REDACTED}$1@$2${REDACTED}$2`],
  // An email or a service account: svc@project.iam.gserviceaccount.com.
  [/(?<![\w.+-])[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, REDACTED],
  // A file path: /srv/exports/x.csv, ~/x.csv, C:\exports\x.csv. Not a division (a/b, sum(a)/2, xs[1]/2, `a`/2) or a comment (/*).
  [/(?<![\w/.:@~)\]-])(?<![\w)\]]['"`])~?\/[\w.~-](?:[^\s'"`,;()<>]*[^\s'"`,;()<>.])?/g, REDACTED],
  [/\b[A-Za-z]:\\(?:[^\s'"`,;()<>]*[^\s'"`,;()<>.])?/g, REDACTED],
  // An IPv4 address, with its port; a bare IPv6 address: Node's connect ECONNREFUSED fd00::1:5432, libpq's "h" (2600:1f18::17).
  [/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g, REDACTED],
  [/(?<![\w:.[])[\da-f:]+(?![\w:])/gi, (run) => (isIPv6(run) ? REDACTED : run)],
  // A host with its port: [::1]:9000; localhost:9000, db.internal:5432. The host starts with a letter,
  // and not inside a longer name or number, so a time (10:11:12.000-08:00) is kept. A single-label
  // name:port is a host only where the words name one (below): 'order:98765' and GMT-08:00 are kept.
  [/\[(?=[0-9a-f.]*:)[0-9a-f.:]+\]:\d{2,5}\b/gi, REDACTED],
  [/(?<![\w.:-])(?:localhost|[a-z][\w-]*(?:\.[\w-]+)+):\d{2,5}\b/gi, REDACTED],
  [/(?<![\w.-])[\w-]+(?:\.[\w-]+)+/g, (match) => (isCloudHost(match) ? REDACTED : match)],
  // ClickHouse's shard: "Received from chi-x-1-0:9000."
  [/\b(Received from )\S+?(?=[.,;]?(?:\s|$))/g, `$1${REDACTED}`],
  // A host the driver's words name, with no port or URL around it: libpq's connection to server at "h",
  // could not translate host name "h", on host "h" and host=h; MySQL's server on 'h', server host 'h'
  // and Host 'h' is not allowed (1130) or is blocked (1129); Node's getaddrinfo ENOTFOUND h. Not quoted, the name is a host here
  // if it has a dot or a port (host chi-x-1-0:9000). A quote cut off at the end (capped) counts.
  // Quoted, only in those words: the SQL an engine quotes back has host "Alias" and l.host=h.host.
  // server at and server on only quoted, as libpq and MySQL word them: unquoted they're SQL (join server on server.id)
  // or BigQuery's position (Unrecognized name: server at [1:8]). A host:port or an address after them is taken out above.
  [/\b(server at|server on|server host|translate host name|on host|entry for host)(\s+)(['"`])[^'"`]*(?:\3|$)/gi, `$1$2$3${REDACTED}$3`],
  // libpq's address after the host, whatever its shape: server at "h" (2600:1f18::beef), on host "h" (fe80::dead:beef).
  [/\b((?:server at|on host)\s+(['"`])[^'"`]*\2 \()[^()\n]*/gi, `$1${REDACTED}`],
  [/\b(Host)(\s+)(['"`])[^'"`]*(?:\3(?= is (?:not allowed|blocked))|$)/gi, `$1$2$3${REDACTED}$3`],
  [/\b(host name|hostname|host)(\s+)(?=[\w.:[\]-]*[.:])[\w.:[\]-]*[\w\]]/gi, `$1$2${REDACTED}`],
  // host=h among libpq's other words (host=h port=5432, dbname=d host=h). The lookbehind runs only after host=.
  // The value stops at a '=', so host=host=… doesn't read to the end from each start.
  [new RegExp(`(?<![\\w.])((?:host|hostaddr)=)[^\\s'"\`,;()=]+(?=\\s+${CONNINFO_WORD}=)`, 'gi'), `$1${REDACTED}`],
  [new RegExp(`(?<![\\w.])((?:host|hostaddr)=)(?<=(?<![\\w.])${CONNINFO_WORD}=\\S*\\s+(?:host|hostaddr)=)[^\\s'"\`,;()=]+`, 'gi'), `$1${REDACTED}`],
  [/\b(getaddrinfo [A-Z_]+ )[^\s'"`,;()]+/gi, `$1${REDACTED}`],
  // Node's certificate check, which every driver connects through: Host: h. is not in the cert's altnames: DNS:a, DNS:b
  // (or is not cert's CN: c), the names it lists to the line's end; ClickHouse's Not found address of host: h.
  // Only in those words: a struct's type has host: STRING.
  [/\b(Not found address of host: |altnames: Host: )[^\s'"`,;()]*[^\s'"`,;().]/g, `$1${REDACTED}`],
  [/\b(cert's (?:altnames|list|CN): )[^\n]+/g, `$1${REDACTED}`],
  // ClickHouse's socket errors, with a single-label host: Connection refused (chi-x-1-0:9000), (h:9000, 30000 ms).
  // The scan stops at the next exception, so each start reads only its own.
  [/(DB::NetException: (?:(?!DB::)[^()\n])*\()[a-z][\w-]*:\d{2,5}\b/gi, `$1${REDACTED}`],
  // A user named without quotes: MySQL's User svc already has more than 'max_user_connections' active connections;
  // ClickHouse's Too many simultaneous queries for user svc.
  [/\b(User )[^\s'"`]+(?= already has more than )/g, `$1${REDACTED}`],
  [/\b(simultaneous queries for user )[^\s'"`,;()]*[^\s'"`,;().]/gi, `$1${REDACTED}`],
  // Who or what the engine names: user 'svc', role "analyst", account 'XY12345', warehouse 'WH';
  // Postgres 15's user mapping not found for "svc".
  [/\b(user|role|account|warehouse|principal|grantee|mapping not found for)(\s+)(['"`])[^'"`]*(?:\3|$)/gi, `$1$2$3${REDACTED}$3`],
  // ClickHouse's access errors (497 ACCESS_DENIED, 164 READONLY, ...) begin with the user, whatever
  // the sentence: "DB::Exception: svc: Not enough privileges". Its client keeps only what follows
  // the last "Exception: ", so our wrapper's prefix can come right before the user too. A user with a space
  // only before the access errors' own words, not "DB::Exception: Syntax error: ".
  [
    /(DB::Exception: |Query execution failed: )(?!Code: \d)(?:`[^`]*`|[^\s:'"`]+|[^:'"`\n]+(?=: (?:Not enough privileges|Cannot execute query in readonly mode)))(?=: )/g,
    `$1${REDACTED}`,
  ],
];

/**
 * `message` without the accounts, users, hosts and file paths it names. The
 * SQL's own error is shown to who may edit the SQL, and an engine's error for
 * a grant, a file or an external table names them (MySQL's 1142, Postgres'
 * 42501 on a file, BigQuery's accessDenied, Databricks' PATH_NOT_FOUND,
 * Snowflake's stage failure with an AWS ARN). Objects the SQL names
 * (db.schema.table, alias.column) and the values it quotes (a timestamp) are kept.
 * Past `maxShown` characters (MAX_SHOWN) the message is cut, then `…`.
 */
export function redactIdentifying(message: string, { maxShown = MAX_SHOWN }: { maxShown?: number } = {}): string {
  const shown = capped(message, maxShown);
  const redacted = IDENTIFYING.reduce(
    (text, [pattern, replacement]) => (typeof replacement === 'string' ? text.replace(pattern, replacement) : text.replace(pattern, replacement)),
    shown,
  );
  // After the patterns, so one that reads to the end (a quote cut off) leaves the mark of the cut.
  return shown === message ? redacted : `${redacted}…`;
}

/** The most of a message shown. A driver can quote a whole value or query, up to MAX_SQL_LENGTH (100,000). */
const MAX_SHOWN = 2_000;

// Cut at a space: a host or a path cut short can lose the part that makes it one (its cloud's domain).
function capped(message: string, maxShown: number): string {
  if (message.length <= maxShown) return message;
  return message.slice(0, Math.max(message.lastIndexOf(' ', maxShown), 0));
}
