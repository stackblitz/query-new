import { randomBytes, timingSafeEqual } from 'node:crypto';
import { auth, type OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import { BOLT_OAUTH_SECRET_PREFIX } from '@/lib/org-config/secret-names';
import { agentToolName, cappedFetch, listAllTools, mcpToolDefinitions, mcpToolResult, type McpCallOptions, type McpTool, type McpToolDefinition, type OnToolCall } from './mcp-tools';

export { MAX_LIST_PAGES, MAX_RESPONSE_BYTES, MAX_RESULT_CHARS, MAX_TOOL_DEFINITIONS_BYTES } from './mcp-tools';

// Server-only: Bolt's MCP server (Streamable HTTP at BOLT_MCP_URL), reached
// with an org-level OAuth connection an admin makes under Settings → Admin →
// Connectors: discovery from the protected-resource metadata, dynamic client
// registration, PKCE S256, scopes projects:read + projects:write. No API key or
// cookie. The registered clients, the tokens and the authorizations in progress
// are one JSON value in the org secrets store (boltSecretName), encrypted at
// rest like every other connector credential, and every change to it is a
// read-modify-write under a per-org lock, so a run refreshing the token and an
// admin reconnecting never write over each other. The secret's name is
// reserved (RESERVED_ORG_SECRET_PREFIXES): no admin can set, delete or
// reference it, so the tokens can't be sent to another integration's apiUrl.

export const BOLT_MCP_URL = 'https://bolt.new/mcp';
export const BOLT_ISSUER = 'https://bolt.new';
export const BOLT_SCOPES = 'projects:read projects:write';
/** Prefix of the agent-facing names of Bolt's tools. */
export const BOLT_TOOL_PREFIX = 'bolt_';
/** How long a started authorization may take to come back. */
const PENDING_TTL_MS = 10 * 60_000;
/** The hosts Bolt's OAuth and MCP traffic may reach: its metadata names stackblitz.com for registration and tokens. */
const BOLT_HOSTS = new Set(['bolt.new', 'stackblitz.com']);
/** How long a refresh holds the org's lease before another replica may try with the same refresh token. */
const REFRESH_LEASE_MS = 15_000;
/** Longest a refresh's token request may take: it must end before its lease lapses, or another replica would send the same refresh token. */
export const REFRESH_SEND_TIMEOUT_MS = REFRESH_LEASE_MS - 3_000;
/** How often a refresh waiting on another replica's lease looks for its result. */
const REFRESH_POLL_MS = 250;
/** Longest a refresh waits on other replicas' leases before giving up for now (BoltUnavailableError). */
const REFRESH_WAIT_MS = 30_000;

/**
 * The org secret the connection lives in. Per org: org_secrets is still keyed
 * by name alone, so a shared name would let only one org connect.
 */
export function boltSecretName(orgId: string): string {
  return `${BOLT_OAUTH_SECRET_PREFIX}${orgId}`;
}

export interface PendingAuthorization {
  state: string;
  /** The redirect URI the authorization was started with: the callback must exchange the code with the same one. */
  redirectUri: string;
  codeVerifier?: string;
  startedAt: string;
}

/** The stored connection. */
export interface BoltOAuthState {
  /** The registered clients, by redirect URI: each host (local, a preview, prod) registers its own. */
  clients?: Record<string, OAuthClientInformationMixed>;
  /** The redirect URI `tokens` were issued under, which picks their client. */
  redirectUri?: string;
  tokens?: OAuthTokens;
  connectedBy?: string;
  connectedAt?: string;
  /** Authorizations waiting for their callback, by the admin who started each: two admins connecting at once don't clobber each other. */
  pending?: Record<string, PendingAuthorization>;
  /** The refresh of `tokens` in flight (coordinatedRefresh): other replicas wait for it rather than spend the same refresh token. */
  refreshLease?: { id: string; until: string };
}

export interface BoltStateStore {
  /** Names the connection (the org's): refreshes of the same connection in one process share one request. */
  readonly key: string;
  load(): Promise<BoltOAuthState>;
  /** Writes `change(latest)`, where latest is the stored state read under the org's lock. */
  update(change: (latest: BoltOAuthState) => BoltOAuthState): Promise<BoltOAuthState>;
  /** Deletes the connection. */
  clear(): Promise<void>;
}

class StaleBoltState extends Error {}

/**
 * The org's stored connection, in the org secrets store. `actor` is who its
 * writes are audited under. update() is a compare-and-swap on the row's
 * updated_at: the state is read and decrypted outside the transaction, which
 * then takes the org's lock, checks the row is still that version and writes,
 * or retries. So a transaction never holds one pool connection while waiting
 * for another (decrypting reads through the pool).
 */
export function orgBoltStateStore(orgId: string, actor: string): BoltStateStore {
  const name = boltSecretName(orgId);
  const deps = async () => {
    const [{ db }, { and, eq, sql }, schema, secrets] = await Promise.all([
      import('@/lib/db'),
      import('drizzle-orm'),
      import('@/lib/db/schema'),
      import('@/lib/org-config/secrets'),
    ]);
    return { db, and, eq, sql, orgSecrets: schema.orgSecrets, ...secrets };
  };
  const load = async (): Promise<BoltOAuthState> => {
    const { OrgSecretError, resolveSecretRef } = await deps();
    try {
      return parseState(await resolveSecretRef(`secret:${name}`, orgId));
    } catch (err) {
      if (err instanceof OrgSecretError) return {};
      throw err;
    }
  };
  return {
    key: name,
    load,
    async update(change) {
      const { db, and, eq, sql, orgSecrets, setInternalOrgSecret } = await deps();
      type Reader = Pick<typeof db, 'select'>;
      const versionOf = async (reader: Reader) =>
        (
          await reader
            .select({ v: sql<string>`${orgSecrets.updatedAt}::text` })
            .from(orgSecrets)
            .where(and(eq(orgSecrets.orgId, orgId), eq(orgSecrets.name, name)))
        )[0]?.v ?? null;
      for (let attempt = 0; ; attempt++) {
        // The version first: a write between the two reads makes it stale, never wrongly current.
        const version = await versionOf(db);
        const next = change(await load());
        try {
          return await db.transaction(async (tx) => {
            await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`query-new:bolt-oauth:${orgId}`}))`);
            if ((await versionOf(tx)) !== version) throw new StaleBoltState();
            await setInternalOrgSecret(orgId, name, JSON.stringify(next), actor, { tx });
            return next;
          });
        } catch (err) {
          if (!(err instanceof StaleBoltState) || attempt >= 15) throw err;
          // One writer wins each round; spread the others out.
          await new Promise((resolve) => setTimeout(resolve, 10 + Math.random() * 40 * (attempt + 1)));
        }
      }
    },
    // Under the same lock as every write, so a write in flight can't bring the connection back.
    async clear() {
      await this.update(() => ({}));
    },
  };
}

function parseState(value: string): BoltOAuthState {
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as BoltOAuthState) : {};
  } catch {
    return {};
  }
}

export class BoltNotConnectedError extends Error {
  constructor(message = 'Bolt is not connected, or its connection expired. An admin can reconnect it under Settings → Admin → Connectors.') {
    super(message);
    this.name = 'BoltNotConnectedError';
  }
}

/** Bolt's token endpoint failed (5xx, network) during a refresh: worth retrying, unlike BoltNotConnectedError. */
export class BoltUnavailableError extends Error {
  constructor(message = 'Bolt could not refresh its connection just now. Try again shortly.') {
    super(message);
    this.name = 'BoltUnavailableError';
  }
}

/**
 * fetch that reaches only Bolt's own hosts, over https: the OAuth endpoints
 * come from Bolt's metadata. It never follows a redirect: the host check sees
 * only the first hop, and a 307/308 would resend a token request's body (the
 * code, the refresh token) to wherever it points. Response bodies error past
 * MAX_RESPONSE_BYTES (cappedFetch): the SDK reads each one whole, tool results
 * before mcpToolResult cuts them to MAX_RESULT_CHARS.
 */
export const boltFetch: typeof fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.protocol !== 'https:' || !BOLT_HOSTS.has(url.hostname)) throw new Error(`Refusing a Bolt request to ${url.host}`);
  return cappedFetch(fetch)(input, { ...init, redirect: 'error' });
};

/** A token endpoint answer, read once so every run waiting on the same refresh gets its own copy. */
type BufferedResponse = { status: number; headers: [string, string][]; body: string };

const refreshesInFlight = new Map<string, Promise<BufferedResponse>>();

/** The refresh token a token request spends, or undefined for any other request. */
function refreshTokenOf(body: unknown): string | undefined {
  const params = body instanceof URLSearchParams ? body : typeof body === 'string' ? new URLSearchParams(body) : undefined;
  return params?.get('grant_type') === 'refresh_token' ? (params.get('refresh_token') ?? undefined) : undefined;
}

function tokenAnswer(status: number, body: unknown): BufferedResponse {
  return { status, headers: [['content-type', 'application/json']], body: JSON.stringify(body) };
}

/**
 * `fetch` for a run's connection: refreshes go through coordinatedRefresh,
 * everything else straight to `base`. The SDK refreshes only after a 401, so
 * when the access token expires every run of the org gets one at once; with
 * Bolt rotating refresh tokens, all but one would spend an already-spent
 * token (invalid_grant, and with reuse detection, a revoked connection).
 */
export function boltRunFetch(store: BoltStateStore, base: typeof fetch = boltFetch): typeof fetch {
  return async (input, init) => {
    const refreshToken = refreshTokenOf(init?.body);
    if (!refreshToken) return base(input, init);
    // Single-flight in this process: runs refreshing the same token share the one request.
    const key = `${store.key}\n${refreshToken}`;
    let flight = refreshesInFlight.get(key);
    if (!flight) {
      flight = coordinatedRefresh(store, refreshToken, async () => {
        // The SDK passes no signal of its own; the timeout also covers reading the body.
        const timeout = AbortSignal.timeout(REFRESH_SEND_TIMEOUT_MS);
        const res = await base(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout });
        return { status: res.status, headers: [...res.headers.entries()], body: await res.text() };
      }).finally(() => refreshesInFlight.delete(key));
      refreshesInFlight.set(key, flight);
    }
    const { status, headers, body } = await flight;
    return new Response(body, { status, headers });
  };
}

/**
 * One refresh of `refreshToken` across replicas: whoever writes the lease
 * (through the store's compare-and-swap) sends it; the others wait, and once
 * the stored tokens are no longer that refresh token's, answer with the stored
 * ones as if Bolt had, so the SDK goes on with them and never spends the old
 * token. A lease lapses after REFRESH_LEASE_MS (a replica that died
 * mid-refresh). saveTokens clears it with the new tokens.
 */
export async function coordinatedRefresh(store: BoltStateStore, refreshToken: string, send: () => Promise<BufferedResponse>, opts: { pollMs?: number; waitMs?: number } = {}): Promise<BufferedResponse> {
  const id = randomBytes(9).toString('base64url');
  const giveUpAt = Date.now() + (opts.waitMs ?? REFRESH_WAIT_MS);
  const heldByOther = (s: BoltOAuthState) => s.refreshLease !== undefined && s.refreshLease.id !== id && Date.parse(s.refreshLease.until) > Date.now();
  for (;;) {
    const latest = await store.load();
    if (latest.tokens?.refresh_token !== refreshToken) {
      // Refreshed elsewhere: those tokens. Gone (disconnected, or the refresh was refused): refused here too, without asking Bolt.
      if (latest.tokens) {
        const { issuer: _issuer, ...wire } = latest.tokens;
        return tokenAnswer(200, wire);
      }
      return tokenAnswer(400, { error: 'invalid_grant', error_description: 'The Bolt connection was dropped' });
    }
    if (heldByOther(latest)) {
      // The SDK turns this into TemporarilyUnavailableError, an OAuth error but not a ServerError, so auth() rethrows it:
      // the run's request fails with it as a temporary failure, never reaching state() or dropping the tokens.
      if (Date.now() > giveUpAt) return tokenAnswer(503, { error: 'temporarily_unavailable', error_description: 'Another refresh of this Bolt connection is taking too long' });
      await new Promise((resolve) => setTimeout(resolve, opts.pollMs ?? REFRESH_POLL_MS));
      continue;
    }
    const until = new Date(Date.now() + REFRESH_LEASE_MS).toISOString();
    const leased = await store.update((s) => (s.tokens?.refresh_token === refreshToken && !heldByOther(s) ? { ...s, refreshLease: { id, until } } : s));
    if (leased.refreshLease?.id !== id) continue;
    try {
      const answer = await send();
      if (answer.status >= 200 && answer.status < 300) return answer;
      await releaseLease(store, id);
      return answer;
    } catch (err) {
      await releaseLease(store, id);
      throw err;
    }
  }
}

/** Drops lease `id` after a refresh that stored nothing, so the next one needn't wait it out. Best effort: it lapses anyway. */
async function releaseLease(store: BoltStateStore, id: string): Promise<void> {
  await store.update((s) => (s.refreshLease?.id === id ? { ...s, refreshLease: undefined } : s)).catch(() => {});
}

function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * The SDK's OAuth client for one org's connection.
 *
 * Connect mode (`interactive` set, the admin's start and callback): the
 * stored tokens are hidden from the SDK, so it asks for consent rather than
 * refreshing, and kept until new ones arrive; a failed exchange never deletes them.
 *
 * Run mode: a token that can't be refreshed throws BoltNotConnectedError
 * instead of starting an authorization or registering a client. Tokens are
 * only dropped when the refresh token that failed is still the stored one,
 * so a run that lost a refresh race doesn't disconnect the org; it goes on
 * with the winner's tokens instead. Refreshes themselves are coordinated by
 * boltRunFetch, which withBoltClient gives the transport.
 */
export class BoltOAuthProvider implements OAuthClientProvider {
  /** Set when the SDK asks to send the admin to Bolt's consent page. */
  authorizationUrl?: URL;
  /** The refresh token last handed to the SDK. */
  private usedRefreshToken?: string;
  /** The client last handed to the SDK: the one a run's refresh is issued to. */
  private usedClient?: OAuthClientInformationMixed;

  constructor(
    private readonly store: BoltStateStore,
    private snapshot: BoltOAuthState,
    private readonly interactive?: { redirectUri: string; actor: string },
  ) {}

  // Never undefined while connected: the SDK reads no redirect URL as a client_credentials flow.
  get redirectUrl(): string | undefined {
    return this.interactive?.redirectUri ?? this.snapshot.redirectUri;
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: 'query.new',
      redirect_uris: this.redirectUrl ? [this.redirectUrl] : [],
      ...(this.redirectUrl ? { client_uri: new URL(this.redirectUrl).origin } : {}),
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope: BOLT_SCOPES,
    };
  }

  async state(): Promise<string> {
    const actor = this.interactive?.actor;
    // A run gets here when a refresh failed without an OAuth error (the SDK swallows 5xx and network errors): transient.
    // With no refresh token at all, the connection is simply over.
    if (!actor) throw this.usedRefreshToken ? new BoltUnavailableError() : new BoltNotConnectedError();
    const state = randomBytes(24).toString('base64url');
    const redirectUri = this.interactive!.redirectUri;
    await this.write((s) => withPending(s, actor, { state, redirectUri, startedAt: new Date().toISOString() }));
    return state;
  }

  async clientInformation(): Promise<OAuthClientInformationMixed | undefined> {
    const redirectUri = this.redirectUrl;
    const client = redirectUri ? (await this.read()).clients?.[redirectUri] : undefined;
    // Undefined would have the SDK register a client from inside a run.
    if (!client && !this.interactive) throw new BoltNotConnectedError();
    this.usedClient = client;
    return client;
  }

  async saveClientInformation(client: OAuthClientInformationMixed): Promise<void> {
    const redirectUri = this.redirectUrl;
    // A run never registers: its client is the one its tokens were issued to.
    if (!redirectUri || !this.interactive) throw new BoltNotConnectedError();
    await this.write((s) => ({ ...s, clients: { ...s.clients, [redirectUri]: client } }));
  }

  async tokens(): Promise<OAuthTokens | undefined> {
    if (this.interactive) return undefined;
    const tokens = (await this.read()).tokens;
    this.usedRefreshToken = tokens?.refresh_token;
    return tokens;
  }

  async saveTokens(tokens: OAuthTokens): Promise<void> {
    const redirectUri = this.redirectUrl;
    if (this.interactive) {
      // A lease on the old tokens' refresh would only hold up the first refresh of these.
      await this.write((s) => ({ ...s, tokens, redirectUri, refreshLease: undefined }));
      return;
    }
    // A run's refresh replaces only the tokens it refreshed: not an admin's reconnect or disconnect that landed meanwhile.
    const refreshed = this.usedRefreshToken;
    let disconnected = false;
    await this.write((s) => {
      if (s.tokens?.refresh_token === refreshed && s.redirectUri === redirectUri) {
        disconnected = false;
        return { ...s, tokens, refreshLease: undefined };
      }
      // Only with no tokens stored: stored ones may be these (another run saved them first) or share their grant.
      disconnected = !s.tokens;
      return s;
    });
    this.usedRefreshToken = tokens.refresh_token ?? refreshed;
    if (disconnected) {
      // Bolt answered after a Disconnect (or a failed refresh dropped the stored tokens): nothing stores these, so revoke
      // them rather than leave them valid at Bolt until they expire.
      // Off the run's path; it logs a failure without the tokens.
      const client = this.usedClient;
      void import('./bolt-revoke').then(({ revokeTokensIssuedTo }) => revokeTokensIssuedTo(tokens, client)).catch(() => {});
    }
  }

  redirectToAuthorization(url: URL): void {
    if (!this.interactive) throw this.usedRefreshToken ? new BoltUnavailableError() : new BoltNotConnectedError();
    this.authorizationUrl = url;
  }

  async saveCodeVerifier(codeVerifier: string): Promise<void> {
    const actor = this.interactive?.actor;
    if (!actor) throw new BoltNotConnectedError();
    await this.write((s) => {
      const pending = s.pending?.[actor];
      if (!pending) throw new Error('No Bolt authorization in progress');
      return withPending(s, actor, { ...pending, codeVerifier });
    });
  }

  async codeVerifier(): Promise<string> {
    const actor = this.interactive?.actor;
    const verifier = actor ? (await this.read()).pending?.[actor]?.codeVerifier : undefined;
    if (!verifier) throw new Error('No Bolt authorization in progress');
    return verifier;
  }

  async invalidateCredentials(scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery'): Promise<void> {
    if (scope === 'discovery') return;
    if (!this.interactive) {
      if (scope === 'tokens' || scope === 'all') {
        const failed = this.usedRefreshToken;
        const replaced = (s: BoltOAuthState) => s.tokens?.refresh_token !== undefined && s.tokens.refresh_token !== failed;
        // Another runner refreshed first (its new refresh token is stored): returning lets the SDK retry with those tokens.
        if (scope === 'tokens' && replaced(await this.read())) return;
        let replacedMeanwhile = false;
        await this.write((s) => {
          replacedMeanwhile = replaced(s);
          return s.tokens && s.tokens.refresh_token === failed ? { ...s, tokens: undefined, refreshLease: undefined } : s;
        });
        if (scope === 'tokens' && replacedMeanwhile) return;
      }
      // Throwing stops the SDK's retry, which would register a client or start an authorization.
      throw new BoltNotConnectedError();
    }
    const { redirectUri, actor } = this.interactive;
    await this.write((s) => {
      let next = s;
      if ((scope === 'all' || scope === 'client') && next.clients?.[redirectUri]) {
        const { [redirectUri]: _dropped, ...others } = next.clients;
        next = { ...next, clients: others };
      }
      if (scope === 'all' || scope === 'verifier') next = withPending(next, actor, undefined);
      // 'tokens': the stored ones are the working connection; a failed exchange leaves them.
      return next;
    });
  }

  private async read(): Promise<BoltOAuthState> {
    this.snapshot = await this.store.load();
    return this.snapshot;
  }

  private async write(change: (latest: BoltOAuthState) => BoltOAuthState): Promise<void> {
    this.snapshot = await this.store.update(change);
  }
}

/** `state` with `actor`'s pending authorization set (or dropped), and any past their TTL dropped. */
export function withPending(state: BoltOAuthState, actor: string, pending: PendingAuthorization | undefined, now = Date.now()): BoltOAuthState {
  const live = Object.entries(state.pending ?? {}).filter(([by, p]) => by !== actor && now - Date.parse(p.startedAt) <= PENDING_TTL_MS);
  const next: Record<string, PendingAuthorization> = Object.fromEntries(live);
  if (pending) next[actor] = pending;
  return { ...state, pending: Object.keys(next).length > 0 ? next : undefined };
}

/**
 * `state` without `email` (normalized) as one of its admins, for account
 * deletion: connectedBy becomes `pseudonym` and the authorizations they
 * started are dropped. `theirs` says whether what was done at a time
 * (connectedAt, startedAt; undefined if not recorded) was that account's, so a
 * new account of the same email keeps its own. `state` itself when it doesn't
 * name them.
 */
export function withoutBoltAdmin(state: BoltOAuthState, email: string, pseudonym: string, theirs: (at: string | undefined) => boolean): BoltOAuthState {
  const named = (by: unknown) => typeof by === 'string' && by.toLowerCase() === email;
  const connected = named(state.connectedBy) && theirs(state.connectedAt);
  const pending = Object.entries(state.pending ?? {});
  const kept = pending.filter(([by, p]) => !(named(by) && theirs(p?.startedAt)));
  if (!connected && kept.length === pending.length) return state;
  return { ...state, ...(connected && { connectedBy: pseudonym }), pending: kept.length > 0 ? Object.fromEntries(kept) : undefined };
}

/** withoutBoltAdmin on the stored connection, through the store's compare-and-swap; writes only when it names them. Returns whether it wrote. */
export async function forgetBoltAdmin(store: BoltStateStore, email: string, pseudonym: string, theirs: (at: string | undefined) => boolean): Promise<boolean> {
  const state = await store.load();
  if (withoutBoltAdmin(state, email, pseudonym, theirs) === state) return false;
  await store.update((latest) => withoutBoltAdmin(latest, email, pseudonym, theirs));
  return true;
}

/**
 * Starts the admin's authorization: discovery, client registration when this
 * host has none, and a PKCE challenge. Returns Bolt's consent URL.
 */
export async function startBoltAuthorization(store: BoltStateStore, redirectUri: string, actor: string): Promise<URL> {
  const provider = new BoltOAuthProvider(store, await store.load(), { redirectUri, actor });
  const result = await auth(provider, { serverUrl: BOLT_MCP_URL, scope: BOLT_SCOPES, fetchFn: boltFetch });
  if (result !== 'REDIRECT' || !provider.authorizationUrl) throw new Error('Bolt did not ask for authorization');
  return provider.authorizationUrl;
}

export type BoltCallback = { code: string; state: string; iss?: string | null };

/**
 * Finishes the authorization the same admin started: checks `state` (and the
 * issuer, which Bolt returns), exchanges the code with the PKCE verifier and
 * the redirect URI the start used, and stores the tokens. Throws on a callback
 * this admin didn't start.
 */
export async function completeBoltAuthorization(store: BoltStateStore, actor: string, callback: BoltCallback, now = Date.now()): Promise<void> {
  const state = await store.load();
  const pending = state.pending?.[actor];
  if (!pending || !sameSecret(pending.state, callback.state)) throw new Error('This Bolt authorization was not started here. Connect again.');
  // An entry stored before pending authorizations kept their redirect URI: start over rather than guess it.
  const { redirectUri } = pending;
  if (typeof redirectUri !== 'string' || !redirectUri) throw new Error('This Bolt authorization was not started here. Connect again.');
  if (now - Date.parse(pending.startedAt) > PENDING_TTL_MS) throw new Error('The Bolt authorization took too long. Connect again.');
  if (callback.iss && callback.iss.replace(/\/$/, '') !== BOLT_ISSUER) throw new Error('The authorization came back from an unexpected issuer.');
  const provider = new BoltOAuthProvider(store, state, { redirectUri, actor });
  const result = await auth(provider, { serverUrl: BOLT_MCP_URL, scope: BOLT_SCOPES, authorizationCode: callback.code, fetchFn: boltFetch });
  if (result !== 'AUTHORIZED') throw new Error('Bolt did not issue a token');
  // Only the clients still in use are worth keeping: this host's, which the tokens were issued to, and those of
  // other admins' authorizations still waiting on another host, whose callback exchanges its code with its own client.
  await store.update((s) => {
    const next = withPending(s, actor, undefined, now);
    const inUse = new Set([redirectUri, ...Object.values(next.pending ?? {}).map((p) => p.redirectUri)]);
    const clients = Object.fromEntries(Object.entries(s.clients ?? {}).filter(([uri]) => inUse.has(uri)));
    return { ...next, clients: Object.keys(clients).length > 0 ? clients : undefined, connectedBy: actor, connectedAt: new Date(now).toISOString() };
  });
}

/** Whether anything is stored (a connection, a client, an authorization in progress): what Disconnect clears. */
export function hasBoltState(state: BoltOAuthState): boolean {
  return Boolean(state.tokens || Object.keys(state.clients ?? {}).length > 0 || Object.keys(state.pending ?? {}).length > 0);
}

/** Whether the org has a usable connection stored (not whether Bolt still accepts it). */
export function isBoltConnected(state: BoltOAuthState): boolean {
  return Boolean(state.tokens?.access_token && state.redirectUri && state.clients?.[state.redirectUri]);
}

export type BoltCallOptions = McpCallOptions;

/** Runs `fn` with an MCP client connected to Bolt under the org's connection. */
export async function withBoltClient<T>(store: BoltStateStore, fn: (client: Client) => Promise<T>, opts: BoltCallOptions = {}): Promise<T> {
  const state = await store.load();
  if (!isBoltConnected(state)) throw new BoltNotConnectedError();
  const provider = new BoltOAuthProvider(store, state);
  const transport = new StreamableHTTPClientTransport(new URL(BOLT_MCP_URL), { authProvider: provider, fetch: boltRunFetch(store) });
  const client = new Client({ name: 'query.new', version: '1.0.0' });
  try {
    await client.connect(transport, { signal: opts.signal, timeout: opts.timeoutMs });
    return await fn(client);
  } finally {
    await transport.terminateSession().catch(() => {});
    await client.close().catch(() => {});
  }
}

/** A Bolt tool's name as the agent sees it: prefixed, [A-Za-z0-9_] only, within the 64 characters tool names may have. */
export function boltToolName(name: string): string {
  return agentToolName(BOLT_TOOL_PREFIX, name);
}

/**
 * Bolt tools that are read-only though Bolt's tools/list carries no
 * annotations for them, by MCP name. Only consulted when a tool sets no
 * readOnlyHint; empty until a recorded tools/list shows such a tool (none
 * was recorded when this went in), so an unannotated tool counts as a write.
 */
export const BOLT_READ_ONLY_TOOLS: ReadonlySet<string> = new Set<string>();

/** Whether a Bolt tool only reads: its readOnlyHint (MCP's default is false), else BOLT_READ_ONLY_TOOLS. */
export function isBoltReadOnly(tool: Pick<McpTool, 'name' | 'annotations'>): boolean {
  const hint = tool.annotations?.readOnlyHint;
  return hint === undefined ? BOLT_READ_ONLY_TOOLS.has(tool.name) : hint === true;
}

export type BoltToolDefinition = McpToolDefinition;

/**
 * Bolt's tools (tools/list) as the agent's tool definitions (mcpToolDefinitions):
 * read-only ones only (isBoltReadOnly) unless `writes` is set, since a write
 * tool (create a project from warehouse rows, publish it) would let an
 * injected instruction send data out.
 */
export function boltToolDefinitions(tools: readonly McpTool[], opts: { writes?: boolean } = {}): BoltToolDefinition[] {
  return mcpToolDefinitions(tools, {
    prefix: BOLT_TOOL_PREFIX,
    logTag: 'bolt',
    service: 'Bolt',
    descriptionPrefix: 'Bolt (bolt.new projects): ',
    isReadOnly: isBoltReadOnly,
    writes: opts.writes,
  });
}

/** tools/list, every page up to MAX_LIST_PAGES. */
export async function allTools(client: Pick<Client, 'listTools'>, opts: BoltCallOptions): Promise<McpTool[]> {
  return listAllTools(client, opts, 'bolt');
}

/** tools/list on the org's connection. */
export async function listBoltTools(store: BoltStateStore, opts: BoltCallOptions = {}): Promise<McpTool[]> {
  return withBoltClient(store, (client) => allTools(client, opts), opts);
}

/**
 * Calls the Bolt tool the agent knows as `agentName`, looked up in a fresh
 * tools/list under the same rules as the run's list: a write tool only with
 * `writes`, so one Bolt re-annotated since the list was cached is refused.
 * The result is boltToolResult's.
 */
export async function callBoltTool(
  store: BoltStateStore,
  agentName: string,
  args: Record<string, unknown>,
  opts: BoltCallOptions & { writes?: boolean; onCall?: OnToolCall } = {},
): Promise<{ ok: boolean; data: unknown }> {
  return withBoltClient(
    store,
    async (client) => {
      const target = boltToolDefinitions(await allTools(client, opts), { writes: opts.writes }).find((d) => d.tool.name === agentName);
      if (!target) throw new Error(`Bolt has no tool ${agentName} for this run`);
      opts.onCall?.(target);
      return boltToolResult(await client.callTool({ name: target.mcpName, arguments: args }, undefined, { signal: opts.signal, timeout: opts.timeoutMs }));
    },
    opts,
  );
}

/** A tools/call result as the run gets it (mcpToolResult). */
export function boltToolResult(result: Record<string, unknown>): { ok: boolean; data: unknown } {
  return mcpToolResult(result, 'Bolt');
}
