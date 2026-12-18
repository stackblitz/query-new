import { orgConnections } from '@/lib/org-config/connections';
import { CONNECTION_ID_PATTERN, type ConnectionCatalog } from '@/lib/org-config/connections-schema';
import type { OrgYaml } from '@/lib/org-config/schema';
import type { SnowflakeClient } from './adapters/snowflake';
import { connectionDialect } from './dialect-hints';
import type { ConnectionType, SqlDialect, WarehouseAdapter, WarehouseClient } from './types';
import type { WarehouseContext } from '@/lib/warehouse/adapters/snowflake/resolve';

// The connections an agent run's SQL tools reach (W.9): every enabled
// connection of the org, of any engine. Snowflake ones keep the pooled logins of
// snowflake/resolve.ts (the run's default client is reused); the others connect
// through their adapter under the org's host policy, once per run, and close
// when the run ends. The adapters' runQuery applies the read-only guard and the
// row cap; the tools add the org's query log and limits (withQueryLog).
//
// One connection failing never fails the others: client() rejects with a
// ConnectionToolError naming it, which the tool returns as its error. It never
// quotes the connect error, whose text can name hosts, ports and logins: the
// adapter's code is logged instead. A
// connection that fails to connect is tried once per run; the next run tries
// again. One that connected and later dropped is reopened on its next call.
//
// A conversation can be limited to the connections picked in the composer's
// Sources: the run's list holds only those, and a call naming
// another is refused with a ConnectionToolError saying so.

/** A connection as the run's tools and prompt see it: no settings, no secrets. */
export interface RunConnection {
  id: string;
  label: string;
  type: ConnectionType;
  dialect: SqlDialect;
  description?: string;
  default: boolean;
  /**
   * The schemas, datasets or databases the agent answers from: a connection other than the org's default lists its
   * catalog's answer surface when it has one, else, as the default always does, its settings' (empty when
   * the engine's default).
   */
  scope: string[];
}

/** A tool call that can't run on the connection it names. Plain words: the tool returns the message as its error. */
export class ConnectionToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConnectionToolError';
  }
}

type OrgConnectionsSection = Partial<Pick<OrgYaml, 'connections' | 'warehouse'>>;

/** More ids than any org has connections: /api/chat refuses a longer list. */
const MAX_PICKED_CONNECTIONS = 50;

/**
 * The connection ids a message picked in the composer's Sources, as
 * /api/chat receives them: undefined for none (the run gets every connection),
 * null when the value isn't a list of connection ids (the route answers 400).
 */
export function parsePickedConnectionIds(value: unknown): string[] | undefined | null {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length > MAX_PICKED_CONNECTIONS) return null;
  if (!value.every((id) => typeof id === 'string' && CONNECTION_ID_PATTERN.test(id))) return null;
  const ids = [...new Set(value as string[])];
  return ids.length > 0 ? ids : undefined;
}

/** The picks stored on a user message (`connection_ids`), for its queued or requeued run: its connection ids; none reads as every connection. */
export function pickedConnectionIdsFromMetadata(metadata: unknown): string[] | undefined {
  const stored = (metadata as { connection_ids?: unknown } | null)?.connection_ids;
  // The tool errors echo them: only what /api/chat would have taken.
  const ids = Array.isArray(stored) ? stored.filter((id): id is string => typeof id === 'string' && CONNECTION_ID_PATTERN.test(id)) : [];
  return ids.length > 0 ? ids : undefined;
}

/**
 * The picks that limit `org`'s run, or undefined when there is nothing to
 * limit: none picked, or every enabled connection picked (an org with one:
 * that one, the legacy `warehouse` section's included). A pick that isn't an
 * enabled connection (removed or disabled since) limits to nothing, even when
 * one connection is left or none is (the section goes with the last one, and
 * the run would get the SNOWFLAKE_* env): stale picks never widen the run.
 */
function effectivePicks(org: OrgConnectionsSection | undefined, picked: readonly string[] | undefined): ReadonlySet<string> | undefined {
  if (!picked || picked.length === 0) return undefined;
  const enabled = org ? orgConnections(org).filter((c) => c.enabled).map((c) => c.id) : [];
  if (enabled.length > 0 && enabled.every((id) => picked.includes(id))) return undefined;
  return new Set(picked);
}

// A narrowed org (withPickedConnections) → how many connections the org has enabled, for the prompt's wording.
const narrowedFrom = new WeakMap<object, number>();
// A narrowed org whose picks leave out the org's default, or whose org has none enabled.
const withoutOrgDefault = new WeakSet<object>();
// A narrowed org → the org's own section, for the prompt to place the catalog and the cubes on its connections.
const narrowedOrg = new WeakMap<object, OrgConnectionsSection>();

/**
 * `cfg` as a conversation limited to `picked` sees it, for the run's
 * prompt: only the picked connections, the first of them the default when the
 * org's default isn't picked (as it is the run's, RunConnections.defaultConnection),
 * so one picked connection reads like a single-connection org. `cfg` itself when
 * nothing limits it (effectivePicks). No connection when no pick is an enabled
 * connection, as the run's tools have none then.
 */
export function withPickedConnections<T extends { org: OrgConnectionsSection }>(cfg: T | undefined, picked: readonly string[] | undefined): T | undefined {
  const picks = effectivePicks(cfg?.org, picked);
  if (!cfg || !picks) return cfg;
  // An empty section, not none: orgConnections would read a legacy `warehouse` section as a connection.
  const kept = Object.entries(cfg.org.connections ?? {}).filter(([id, entry]) => entry.enabled && picks.has(id));
  const promote = !kept.some(([, entry]) => entry.default);
  const connections = Object.fromEntries(kept.map(([id, entry], i) => [id, promote && i === 0 ? { ...entry, default: true } : entry]));
  const org = { ...cfg.org, connections };
  narrowedFrom.set(org, orgConnections(cfg.org).filter((c) => c.enabled).length);
  if (promote) withoutOrgDefault.add(org);
  narrowedOrg.set(org, cfg.org);
  return { ...cfg, org };
}

/** For an org from withPickedConnections: how many connections the org has enabled. Undefined for any other. */
export function pickedFromCount(org: OrgConnectionsSection | undefined): number | undefined {
  return org ? narrowedFrom.get(org) : undefined;
}

/**
 * For an org from withPickedConnections: whether its picks leave out the org's default (the org may have none
 * enabled), so check_data_availability, which reads only that one, refuses (RunConnections.orgDefaultRefusal) unless
 * the promoted default has its own catalog (pickedDefaultCatalog).
 * Its promoted default is a pick, not the org's. False for any other org.
 */
export function pickedWithoutOrgDefault(org: OrgConnectionsSection | undefined): boolean {
  return org !== undefined && withoutOrgDefault.has(org);
}

/**
 * For an org from withPickedConnections whose picks leave out the org's default: its promoted default, the first
 * pick, with that connection's own catalog (connections.<id>.answerCatalog) when it sets an answer surface.
 * The prompt then describes that catalog, and check_data_availability checks it, as they do the top-level catalog for
 * the org's default. Undefined for any other org.
 */
export function pickedDefaultCatalog(org: OrgConnectionsSection | undefined): { id: string; catalog: ConnectionCatalog } | undefined {
  if (!pickedWithoutOrgDefault(org)) return undefined;
  const id = orgConnections(org!).find((c) => c.default)?.id;
  const catalog = id === undefined ? undefined : ownCatalog(orgBeforePicks(org!), id);
  return catalog && { id: id!, catalog };
}

/** Connection `id`'s own catalog in `org` when it sets an answer surface: without one, nothing on it is on the surface. */
function ownCatalog(org: OrgConnectionsSection, id: string): ConnectionCatalog | undefined {
  const catalog = orgConnections(org).find((c) => c.id === id)?.catalog;
  return catalog?.answerSurface ? catalog : undefined;
}

/** For an org from withPickedConnections: the org's own, before the picks narrowed it. `org` itself for any other. */
export function orgBeforePicks<O extends OrgConnectionsSection>(org: O): O {
  // withPickedConnections narrows a copy of the org it stores, so the two have the same type.
  return (narrowedOrg.get(org) as O | undefined) ?? org;
}

function connectionScope(connection: ReturnType<typeof orgConnections>[number], orgDefault: string | undefined): string[] {
  const surface = connection.id !== orgDefault ? connection.catalog?.answerSurface : undefined;
  if (surface) {
    // Named as the connection's settings name them: database.schema where there is a level above the schema.
    const qualified = connection.type === 'snowflake' || connection.type === 'databricks' || connection.type === 'bigquery';
    return surface.schemas.map((s) => (qualified ? `${surface.database}.${s}` : s));
  }
  switch (connection.type) {
    case 'snowflake':
      return [`${connection.settings.database}.${connection.settings.schema}`];
    case 'bigquery':
      return connection.settings.datasets;
    case 'databricks':
      return (connection.settings.schemas ?? []).map((s) => `${connection.settings.catalog}.${s}`);
    case 'clickhouse':
    case 'mysql':
      return connection.settings.databases ?? [];
    case 'spreadsheet':
      return ['main'];
    case 'postgres':
    case 'redshift':
    case 'motherduck':
      return connection.settings.schemas ?? [];
  }
}

/**
 * The org's enabled connections, default first, as the run's tools, prompt and
 * tool schemas see them. Empty with nothing stored (the SNOWFLAKE_* env
 * fallback is then the only, Snowflake, connection).
 */
export function runConnectionList(org: OrgConnectionsSection | undefined): RunConnection[] {
  if (!org) return [];
  // The org's own default, not one withPickedConnections promoted: the top-level catalog is that one's.
  const orgDefault = orgConnections(orgBeforePicks(org)).find((c) => c.default)?.id;
  return orgConnections(org)
    .filter((c) => c.enabled)
    .sort((a, b) => Number(b.default) - Number(a.default))
    .map((c) => ({
      id: c.id,
      label: c.label,
      type: c.type,
      dialect: connectionDialect(c.type, c.type === 'mysql' ? c.settings : undefined),
      ...(c.description !== undefined && { description: c.description }),
      default: c.default,
      scope: connectionScope(c, orgDefault),
    }));
}

/**
 * The dialect saved SQL on connection `id` of `list` is written in: its connection's. None recorded: the
 * default's, except that until the one-time pin of such SQL has run (`unsetFollowsDefault` false) it is Snowflake SQL,
 * which a default of another engine refuses to run. Snowflake for an id `list` doesn't have.
 */
export function savedSqlDialectIn(
  list: readonly Pick<RunConnection, 'id' | 'dialect' | 'default'>[],
  id: string | null | undefined,
  unsetFollowsDefault = true,
): SqlDialect {
  if (!id && !unsetFollowsDefault) return 'snowflake';
  return (id ? list.find((c) => c.id === id) : list.find((c) => c.default))?.dialect ?? 'snowflake';
}

/**
 * Whether SQL on the run's connection `id` runs on another client than `runClient`, the run's Snowflake client (the
 * org default's, resolveRunClient): a non-default Snowflake connection, which a run limited to picks that leave the
 * org's default out has as its own. Its client is then RunConnections.client(id).
 */
export function runSnowflakeIsAnother(
  list: readonly Pick<RunConnection, 'id' | 'type' | 'default'>[],
  id: string | undefined,
  runClient: Pick<SnowflakeClient, 'connectionId'> | null | undefined,
): boolean {
  return id !== undefined && runClient?.connectionId !== id && list.some((c) => c.id === id && c.type === 'snowflake' && !c.default);
}

/** runConnectionList for `orgId`'s stored config. Throws OrgConfigError when the section holding them doesn't validate. */
export async function listRunConnections(orgId: string): Promise<RunConnection[]> {
  // Imported lazily, as in connections.ts, so importing this module doesn't open the DB/LISTEN client.
  const { getOrgSection } = await import('@/lib/org-config/current');
  const [connections, warehouse] = await Promise.all([getOrgSection(orgId, 'connections'), getOrgSection(orgId, 'warehouse')]);
  return runConnectionList({ connections, warehouse });
}

export interface RunConnectionsDeps {
  /** The run's client for the org's default connection when it is Snowflake (resolveRunClient); null otherwise. */
  defaultSnowflake: SnowflakeClient | null;
  /** A pooled client for the org's Snowflake connection `id`; null when it can't connect (the reason is logged). */
  connectSnowflake(id: string): Promise<SnowflakeClient | null>;
  /** An open client for another engine's connection `id`, through its adapter; rejects with the reason. */
  connectOther(id: string): Promise<WarehouseClient>;
}

export interface ConnectedClient {
  /** Undefined only for the SNOWFLAKE_* env fallback. */
  connection?: RunConnection;
  client: WarehouseClient;
}

const FIX_HINT = 'An org admin can fix it in Settings → Databases.';

/** A conversation limited to the connections picked in the composer. */
export interface RunConnectionsLimit {
  /** The ids the conversation picked, as sent. */
  picked: readonly string[];
  /** The org's enabled connections left out, so a call naming one is told why. */
  unpicked: readonly string[];
  /** The org's default connection, when it is enabled: check_data_availability reads only it. */
  orgDefault?: string;
  /** Picks that leave out the org's default: whether the first, the run's default then, has its own catalog, which check_data_availability checks instead. */
  pickedDefaultCatalog?: boolean;
}

export class RunConnections {
  private readonly others = new Map<string, Promise<WarehouseClient>>();
  private readonly snowflakes = new Map<string, Promise<SnowflakeClient | null>>();

  /**
   * `disabled`: the org's disabled connections' ids, so a call naming one is told so.
   * `limit`: set when `list` holds only the connections the conversation picked.
   */
  constructor(
    readonly list: readonly RunConnection[],
    private readonly deps: RunConnectionsDeps,
    private readonly disabled: readonly string[] = [],
    private readonly limit?: RunConnectionsLimit,
  ) {}

  /** Limited to the connections picked in the composer: a call naming another is refused, even with one picked. */
  get limited(): boolean {
    return this.limit !== undefined;
  }

  /** Two or more connections: the tools then take `connection`, and the prompt lists them. */
  get multi(): boolean {
    return this.list.length > 1;
  }

  /** The org's default; for a limited run that didn't pick it, the first picked (withPickedConnections promotes the same one). */
  get defaultConnection(): RunConnection | undefined {
    return this.list.find((c) => c.default) ?? (this.limit ? this.list[0] : undefined);
  }

  /**
   * Why a tool that reads only the org's default connection (check_data_availability) can't run, in the words
   * a call naming it gets: for a limited run that didn't pick it, unless the run's default, its first
   * pick, has its own catalog to check instead. Undefined when it may run.
   */
  get orgDefaultRefusal(): string | undefined {
    if (!this.limit || this.list.some((c) => c.default)) return undefined;
    if (this.list.length === 0) return this.noPickLeft(this.limit);
    if (this.limit.pickedDefaultCatalog) return undefined;
    // No enabled default to pick (a read can leave it out, connections-schema.ts): adding one in the composer can't help.
    if (this.limit.orgDefault === undefined) return 'The org has no default connection. An org admin can set one in Settings → Databases.';
    return this.notPicked(`"${this.limit.orgDefault}"`);
  }

  /** Picks that leave out the org's default, the first with its own catalog: check_data_availability checks that pick without `connection`. */
  get pickedDefaultCatalog(): boolean {
    return this.limit?.pickedDefaultCatalog === true;
  }

  /**
   * Why a tool that saves SQL on the run's connection (an alert, a paper block) can't, in the words the SQL tools
   * refuse with: a limited run none of whose picks is an enabled connection any more. The run's connection id then
   * falls back to the org's default client (run.ts), a database the user left out. Undefined otherwise.
   */
  get stalePicksRefusal(): string | undefined {
    return this.limit && this.list.length === 0 ? this.noPickLeft(this.limit) : undefined;
  }

  /** The client for connection `id`, else the default's. Rejects with a ConnectionToolError naming the connection. */
  async client(id?: string): Promise<ConnectedClient> {
    const connection = id === undefined ? this.defaultConnection : this.list.find((c) => c.id === id);
    if (!connection) {
      if (id !== undefined) {
        if (this.disabled.includes(id)) throw new ConnectionToolError(`Connection "${id}" is disabled. An org admin can enable it in Settings → Databases.`);
        if (this.limit && this.list.length === 0) throw new ConnectionToolError(this.noPickLeft(this.limit));
        if (this.limit?.unpicked.includes(id)) throw new ConnectionToolError(this.notPicked(`"${id}"`));
        throw new ConnectionToolError(`No connection "${id}". Use one of: ${this.list.map((c) => c.id).join(', ')}.`);
      }
      // Picks that are no longer connections: never the env fallback below.
      if (this.limit) throw new ConnectionToolError(this.noPickLeft(this.limit));
      // Nothing stored: the env fallback, as before connections.
      if (this.deps.defaultSnowflake && this.list.length === 0) return { client: this.deps.defaultSnowflake };
      throw new ConnectionToolError(this.list.length === 0 ? 'No Snowflake connection available' : `No default connection. ${FIX_HINT}`);
    }
    if (connection.type === 'snowflake') {
      if (connection.default) {
        // The run's own login for it (resolveRunClient) already failed if there is none: no second attempt.
        if (!this.deps.defaultSnowflake) throw new ConnectionToolError(`${name(connection)} is unavailable: it could not connect. ${FIX_HINT}`);
        return { connection, client: this.deps.defaultSnowflake };
      }
      const client = await this.cached(this.snowflakes, connection.id, () => this.deps.connectSnowflake(connection.id));
      if (!client) throw new ConnectionToolError(`${name(connection)} is unavailable: it could not connect. ${FIX_HINT}`);
      return { connection, client };
    }
    try {
      return { connection, client: await this.other(connection) };
    } catch {
      // Not the connect error's text: the tools hand this message to the agent and the run's transcript.
      // Its code was logged when the connect failed (connectOther).
      throw new ConnectionToolError(`${name(connection)} is unavailable: it could not connect. ${FIX_HINT}`);
    }
  }

  private notPicked(subject: string): string {
    return `This conversation is limited to the databases picked in the composer (${this.list.map((c) => c.id).join(', ')}): ${subject} isn't one of them. The user can add it in the composer's Sources.`;
  }

  private noPickLeft(limit: RunConnectionsLimit): string {
    return `None of the databases picked for this conversation (${limit.picked.join(', ')}) is available: they were removed or disabled. The user can pick others in the composer's Sources.`;
  }

  /** Closes the clients this run opened; the pooled Snowflake logins stay open. */
  async close(): Promise<void> {
    const opened = [...this.others.values()];
    this.others.clear();
    await Promise.allSettled(opened.map(async (p) => (await p).close()));
  }

  // A session that connected and then dropped (a server idle timeout, a pooler
  // disconnect) is reopened: its login worked, so this can't lock the user out.
  // The reopen is cached like the first connect, so a failing one isn't retried.
  private async other(connection: RunConnection): Promise<WarehouseClient> {
    const { id } = connection;
    const pending = this.cached(this.others, id, () => this.connectOther(connection));
    const client = await pending;
    if (client.isOpen?.() !== false) return client;
    if (this.others.get(id) === pending) {
      this.others.delete(id);
      void client.close().catch(() => {});
    }
    return this.cached(this.others, id, () => this.connectOther(connection));
  }

  // A failed attempt is logged once, by its code: later calls get the cached rejection.
  private async connectOther(connection: RunConnection): Promise<WarehouseClient> {
    try {
      return await this.deps.connectOther(connection.id);
    } catch (error) {
      console.error(`[run-connections] Connection "${connection.id}" could not connect: ${await connectErrorCode(connection.type, error)}`);
      throw error;
    }
  }

  // One attempt per connection per run, failed ones included: retrying a bad
  // password on every call can lock the database user (Snowflake locks after a few).
  private cached<T>(map: Map<string, Promise<T>>, id: string, open: () => Promise<T>): Promise<T> {
    let pending = map.get(id);
    if (!pending) {
      pending = open();
      map.set(id, pending);
    }
    return pending;
  }
}

function name(connection: RunConnection): string {
  return `Connection "${connection.id}" (${connection.label})`;
}

/**
 * A failed connect as it is logged: its engine's adapter's errorCode and the error's class, never its message. A
 * ConnectionUnavailableError's message is logged: it names the connection and a secret reference, never a value or
 * the host, and it is the only reason there is (a disabled connection, a secret that won't resolve).
 */
async function connectErrorCode(type: ConnectionType, error: unknown): Promise<string> {
  const kind = error instanceof Error ? error.name : typeof error;
  try {
    // Imported on use, as saved-sql.ts loads it: the drivers load only for an engine that needs them.
    const { ADAPTERS, ConnectionUnavailableError } = await import('./connections');
    if (error instanceof ConnectionUnavailableError) return `${error.message} (${kind})`;
    return `${(await ADAPTERS[type]()).errorCode(error)} (${kind})`;
  } catch {
    return `no code (${kind})`;
  }
}

export interface LoadRunConnectionsOptions {
  /** Stand-ins for an engine's adapter (tests: a local server the host policy would refuse). */
  adapters?: Partial<Record<ConnectionType, WarehouseAdapter<never>>>;
  /** The connection ids the conversation picked in the composer; none: every enabled connection. */
  picked?: readonly string[];
  /** The run's: a Snowflake login the run waits on stops being waited on when the run stops. */
  signal?: AbortSignal;
}

/**
 * The run's connections for `org` (the org config the run's prompt and tools
 * are built from), connecting as `ctx` under the org's host policy. With
 * `options.picked`, only those (effectivePicks decides whether they limit).
 */
export function loadRunConnections(
  ctx: WarehouseContext,
  org: OrgConnectionsSection | undefined,
  defaultSnowflake: SnowflakeClient | null,
  options: LoadRunConnectionsOptions = {},
): RunConnections {
  const disabled = org ? orgConnections(org).filter((c) => !c.enabled).map((c) => c.id) : [];
  const all = runConnectionList(org);
  const picks = effectivePicks(org, options.picked);
  const list = picks ? all.filter((c) => picks.has(c.id)) : all;
  const orgDefault = all.find((c) => c.default)?.id;
  // The run's default when the picks leave out the org's (defaultConnection): the same one withPickedConnections promotes.
  const pickedDefault = picks && !list.some((c) => c.default) ? list[0] : undefined;
  const limit = picks && {
    picked: [...picks],
    unpicked: all.filter((c) => !picks.has(c.id)).map((c) => c.id),
    ...(orgDefault !== undefined && { orgDefault }),
    ...(pickedDefault && ownCatalog(org!, pickedDefault.id) && { pickedDefaultCatalog: true }),
  };
  return new RunConnections(list, {
    defaultSnowflake,
    async connectSnowflake(id) {
      // Imported on use, as in connections.ts: the Snowflake SDK only loads for a run that needs it.
      const [{ resolveWarehouse }, { SnowflakeClient }] = await Promise.all([import('@/lib/warehouse/adapters/snowflake/resolve'), import('./adapters/snowflake')]);
      const connection = await resolveWarehouse(ctx, id, undefined, { deadline: { signal: options.signal } });
      return connection && new SnowflakeClient(connection, true, id);
    },
    async connectOther(id) {
      // Saved SQL on these connections connects the same way.
      const { connectOtherEngine } = await import('./saved-sql');
      return (await connectOtherEngine(ctx.orgId, id, options.adapters)).client;
    },
  }, disabled, limit);
}
