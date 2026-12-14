import { buildAnthropicClient, getLlmProviderConfig } from '@/lib/agent/provider-config';
import { recordClaudeCall } from '@/lib/db/usage-recorder';
import { dbtRepo, dbtRootPrefix, dbtSection } from '@/lib/org-config/dbt';
import { getLatestOrgConfigVersion } from '@/lib/org-config/store';
import { connectWarehouse, getConnectionCredentials, OtherEngineConnectionError } from '@/lib/warehouse/adapters/snowflake/resolve';
import { pooledSnowflakeClient } from '@/lib/warehouse/adapters/snowflake';
import { defaultSchemaRefreshTarget, recordSchemaRefresh, snowflakeAccount, snowflakeRedactions, type RedactionValues } from '@/lib/warehouse/connection-state';
import type { ConnectionType } from '@/lib/warehouse/settings/spec';
import type { WarehouseAdapter } from '@/lib/warehouse/types';
import { MANIFEST_MAX_BYTES, parseDbtManifest, type DbtManifest } from './dbt-manifest';
import { applySuggestions, draftFromMetadata, finishDraft, isReportingSchema, skipsColumns } from './draft';
import { buildDigest, requestSuggestions, type SuggestionsResult } from './llm';
import { finishRefresh } from './refresh';
import { completeDraft, failDraft, getRunningDraftId, insertRunningDraft, updateDraftProgress } from './store';
import type { DraftInputs, DraftKind, WarehouseMetadata } from './types';

// Runs the onboarding drafter: detached from the request that starts it, like
// an agent run, with progress in its row. It reads the warehouse and the dbt
// repo and writes only its own draft row, never the org config.

const LLM_TIMEOUT_MS = 180_000;

export interface DraftActor {
  email: string;
  profileId: string;
  /** The org the draft is for: its warehouse, dbt repo, LLM and config. */
  orgId: string;
}

export type StartDraftResult = { started: true; id: string } | { started: false; runningId: string | null };

/** A dbt manifest the admin uploaded: read in place of the repo's, held in memory for the run only. */
export interface UploadedManifest {
  manifest: DbtManifest;
  from: Extract<DraftInputs['manifest'], { from: 'upload' }>;
}

const describe = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 2_000);

/**
 * Starts a draft unless one is running; the draft runs on after this returns.
 * `prepare` (parsing an upload) runs once the draft is claimed, so two
 * uploads at once never both do that work. When it throws, the draft fails
 * with its message and the error is rethrown.
 */
export async function startOrgConfigDraft(actor: DraftActor, kind: DraftKind = 'onboarding', prepare?: () => Promise<UploadedManifest>): Promise<StartDraftResult> {
  const row = await insertRunningDraft(actor.orgId, actor.email, kind);
  if (!row) return { started: false, runningId: await getRunningDraftId(actor.orgId) };
  let upload: UploadedManifest | undefined;
  try {
    upload = await prepare?.();
  } catch (error) {
    await failDraft(actor.orgId, row.id, describe(error)).catch((e) => console.error(`[onboarding] draft ${row.id}: failure not saved: ${describe(e)}`));
    throw error;
  }
  void runOrgConfigDraft(row.id, actor, kind, upload);
  return { started: true, id: row.id };
}

const NOTHING_TO_REFRESH = 'Nothing is saved yet to refresh: draft the first org config instead.';

/** Runs draft `id` to ready or failed. Never throws. */
export async function runOrgConfigDraft(id: string, actor: DraftActor, kind: DraftKind = 'onboarding', upload?: UploadedManifest): Promise<void> {
  let metadata: WarehouseMetadata | undefined;
  const { orgId } = actor;
  const progress = (message: string) =>
    updateDraftProgress(orgId, id, message).catch((error) => console.warn(`[onboarding] draft ${id}: progress not saved: ${describe(error)}`));
  try {
    // Before any warehouse or LLM work, which a refresh of nothing would waste.
    if (kind === 'refresh' && !(await getLatestOrgConfigVersion(orgId))) throw new Error(NOTHING_TO_REFRESH);
    await progress('Connecting to the warehouse');
    metadata = await snapshotSchema(actor, (message) => void progress(message));

    await progress('Reading the dbt manifest');
    const { manifest, from } = upload ?? (await loadDbtManifest(orgId, metadata.notes));
    const draft = draftFromMetadata(metadata, manifest);

    await progress('Drafting descriptions, routing and knowledge');
    const suggestions = await suggest(buildDigest(draft), actor, metadata.engine);
    if (suggestions.suggestions) applySuggestions(draft, suggestions.suggestions);
    else draft.notes.push(`No LLM suggestions (${suggestions.error}): descriptions, required filters, routing rules, knowledge.md and starter questions were not drafted.`);
    if (suggestions.note) draft.notes.push(suggestions.note);

    await progress('Validating the draft');
    const base = await getLatestOrgConfigVersion(orgId);
    if (kind === 'refresh' && !base) throw new Error(NOTHING_TO_REFRESH);
    const result = kind === 'refresh' && base ? finishRefresh(draft, base, new Date(), manifest) : finishDraft(draft, base?.orgYaml ?? '', new Date());
    const source: DraftInputs = { warehouse: metadata.database, manifest: from };
    await completeDraft(orgId, id, { ...result, metadata, source, baseVersion: base?.version ?? null });
    console.log(
      `[onboarding] draft ${id} ready: ${metadata.tables.length} tables, ${metadata.semanticViews.length} semantic views, ` +
        `${result.annotations.items.length} annotated items, ${result.annotations.dropped.length} dropped, ${metadata.queries} queries`,
    );
  } catch (error) {
    console.error(`[onboarding] draft ${id} failed: ${describe(error)}`);
    await failDraft(orgId, id, describe(error), metadata).catch((e) => console.error(`[onboarding] draft ${id}: failure not saved: ${describe(e)}`));
  }
}

/**
 * The default connection's catalog snapshot, recorded (best-effort) as its last
 * schema refresh, at its start: failed when the login or the
 * snapshot fails, or another engine's snapshot reads nothing, and not at all
 * when no warehouse is configured. A default of another engine than Snowflake is snapshotted through
 * its adapter.
 */
async function snapshotSchema(actor: DraftActor, onProgress: (message: string) => void): Promise<WarehouseMetadata> {
  const { orgId } = actor;
  const startedAt = new Date();
  const target = await defaultSchemaRefreshTarget(orgId);
  // Snapshotted by id, not as the default again: a default that moves meanwhile
  // must not get its snapshot recorded under the target. Without a target
  // nothing is recorded, and the default is snapshotted.
  const connectionId = target?.connectionId;
  const record = async (outcome: { ok: boolean; error?: string }) => {
    if (target) await recordSchemaRefresh(orgId, target.connectionId, target.fingerprint, outcome, redact, startedAt);
  };
  // As the test route does: a secret that can't be read (often why it failed)
  // still leaves the configured account to redact. Without that either, the
  // throw stores a generic message in place of the error. Another engine's
  // snapshot sets its own (adapterSnapshot).
  let redact: RedactionValues = async () => {
    const credentials = await getConnectionCredentials(orgId, connectionId).catch(() => null);
    const account = credentials?.account ?? (await snowflakeAccount(orgId, connectionId));
    if (!account) throw new Error("the default connection's account could not be read");
    return snowflakeRedactions(credentials, account);
  };
  let metadata: WarehouseMetadata;
  let empty: string | null = null;
  try {
    const snapshot = await snapshotConnection(actor, connectionId, onProgress, (values) => (redact = values));
    metadata = snapshot.metadata;
    // Snowflake's is recorded ok, as it always was: its columns come in one statement, which throws when it fails.
    if (snapshot.viaAdapter) empty = emptySnapshot(metadata);
  } catch (error) {
    if (!(error instanceof NoWarehouseError)) await record({ ok: false, error: describe(error) });
    throw error;
  }
  await record(empty ? { ok: false, error: empty } : { ok: true });
  return metadata;
}

/**
 * The catalog snapshot of the org's connection `connectionId` (default: its
 * default connection), as the drafter reads it: Snowflake's over its pooled
 * login, another engine's through its adapter (`viaAdapter`), which hands
 * `setRedact` the values its errors must not carry. Throws NoWarehouseError
 * when nothing is configured, and what the login or the snapshot throws.
 */
export async function snapshotConnection(
  actor: DraftActor,
  connectionId: string | undefined,
  onProgress: (message: string) => void,
  setRedact: (values: RedactionValues) => void = () => {},
): Promise<{ metadata: WarehouseMetadata; viaAdapter: boolean }> {
  const { orgId } = actor;
  const ctx = { purpose: 'onboarding' as const, orgId, requesterId: actor.profileId, ownerId: actor.profileId };
  const connection = await connectWarehouse(ctx, connectionId).catch((error: unknown) => {
    if (error instanceof OtherEngineConnectionError) return OTHER_ENGINE;
    throw error;
  });
  if (!connection) throw new NoWarehouseError();
  if (connection === OTHER_ENGINE) return { metadata: await adapterSnapshot(orgId, connectionId, onProgress, setRedact), viaAdapter: true };
  return { metadata: await pooledSnowflakeClient(connection).snapshot({ skipColumnsOf: skipsColumns, onProgress }), viaAdapter: false };
}

/**
 * Why another engine's `metadata` gives the draft nothing to work from, or
 * null. Tables of schemas it skips by name (skipsColumns) were never to be
 * described, so they don't count. The draft still goes on, saying so in its notes.
 */
function emptySnapshot(metadata: WarehouseMetadata): string | null {
  if (metadata.semanticViews.length > 0) return null;
  if (metadata.tables.length === 0) return "The schema refresh found no tables: check the connection's schemas and the role's grants.";
  const toDescribe = metadata.tables.filter((t) => !skipsColumns(t.schema, metadata.engine));
  if (toDescribe.length > 0 && !toDescribe.some((t) => t.columns.length > 0)) {
    return `The schema refresh read no columns of the ${toDescribe.length} table(s) it was to describe: see the draft's notes.`;
  }
  return null;
}

const OTHER_ENGINE = 'other-engine' as const;

/**
 * The org's connection `connectionId` (default: its default connection), of
 * another engine than Snowflake, snapshotted through its adapter under the
 * org's host policy, and closed after. `setRedact` gets the values its errors
 * must not carry: its secrets and host.
 */
async function adapterSnapshot(
  orgId: string,
  connectionId: string | undefined,
  onProgress: (message: string) => void,
  setRedact: (values: RedactionValues) => void,
): Promise<WarehouseMetadata> {
  // Imported on use, as in run-connections.ts: a Snowflake org's draft loads no other driver.
  const [{ ConnectionUnavailableError, getConnection, getDefaultConnection }, { connectionHost }, { hostPolicyForOrg }] = await Promise.all([
    import('@/lib/warehouse/connections'),
    import('@/lib/warehouse/settings'),
    import('@/lib/orgs/platform'),
  ]);
  let resolved: Awaited<ReturnType<typeof getDefaultConnection>>;
  try {
    resolved = connectionId === undefined ? await getDefaultConnection(orgId) : await getConnection(orgId, connectionId);
    // Removed since connectWarehouse found it: a failure of that connection, not a missing warehouse.
    if (!resolved && connectionId !== undefined) throw new ConnectionUnavailableError(`Connection "${connectionId}" is no longer configured`);
  } catch (error) {
    // It names the connection and the secret reference, never a value or the host.
    if (error instanceof ConnectionUnavailableError) setRedact(async () => []);
    throw error;
  }
  if (!resolved) throw new NoWarehouseError();
  const { type, settings, secrets } = resolved;
  setRedact(async () => [...Object.values(secrets), connectionHost(type, settings).host ?? undefined]);
  const client = await (resolved.adapter as WarehouseAdapter<typeof settings>).connect(settings, secrets, { hostPolicy: hostPolicyForOrg(orgId) });
  try {
    return await client.snapshot({ skipColumnsOf: (schema) => skipsColumns(schema, type), describeFirst: isReportingSchema, onProgress });
  } finally {
    await client.close().catch((error: unknown) => console.warn(`[onboarding] the ${type} connection did not close: ${describe(error)}`));
  }
}

export class NoWarehouseError extends Error {
  constructor() {
    super('No warehouse is configured: set one up in Settings → Databases first.');
  }
}

/**
 * The dbt manifest (integrations.dbt.manifestPath, else target/manifest.json
 * under the dbt project root) when a dbt repo is configured, as the dbt tools
 * resolve it; null, with a note saying why, otherwise. Best effort: most
 * repos don't commit target/, hence the upload (POST /api/admin/onboarding/manifest).
 */
async function loadDbtManifest(orgId: string, notes: string[]): Promise<{ manifest: DbtManifest | null; from: DraftInputs['manifest'] }> {
  const none = { manifest: null, from: null };
  let path: string;
  try {
    const { getOrgSection } = await import('@/lib/org-config/current');
    const { usesDeploymentSettings } = await import('@/lib/orgs/platform');
    const integrations = await getOrgSection(orgId, 'integrations');
    const saved = integrations && { org: { integrations } };
    if (!dbtRepo(saved, usesDeploymentSettings(orgId))) {
      notes.push('No dbt integration is configured, so no dbt manifest was read.');
      return none;
    }
    // Saved config, else the declared pack: the config the dbt tools and prompt use.
    const { getDeclaredPackConfig } = await import('@/lib/org-config/pack');
    const dbt = dbtSection(saved ?? (usesDeploymentSettings(orgId) ? getDeclaredPackConfig() : undefined));
    path = dbt?.manifestPath?.replace(/^(\.\/|\/)+/, '') ?? `${dbtRootPrefix(dbt?.root)}target/manifest.json`;
  } catch (error) {
    notes.push(`The dbt integration settings could not be read (${describe(error).slice(0, 200)}), so no dbt manifest was read.`);
    return none;
  }
  // The path goes into a GitHub API URL, where ".." would reach other endpoints with the installation token.
  if (path.split('/').includes('..')) {
    notes.push(`The dbt manifest path ${path} leaves the repository (".." segment), so no dbt manifest was read.`);
    return none;
  }
  try {
    const { executeGetDbtFile } = await import('@/lib/agent/tools/github');
    const raw = await executeGetDbtFile(orgId, { path });
    if (Buffer.byteLength(raw) > MANIFEST_MAX_BYTES) {
      notes.push(`The dbt manifest at ${path} is over ${MANIFEST_MAX_BYTES / 1_000_000}MB and was skipped.`);
      return none;
    }
    return { manifest: parseDbtManifest(raw), from: { from: 'repo', path } };
  } catch (error) {
    notes.push(`The dbt manifest at ${path} could not be read (${describe(error).slice(0, 200)}).`);
    return none;
  }
}

async function suggest(digest: string, actor: DraftActor, engine: ConnectionType | undefined): Promise<SuggestionsResult> {
  try {
    const llm = await getLlmProviderConfig(actor.orgId);
    const client = await buildAnthropicClient(llm, { timeout: LLM_TIMEOUT_MS }, llm.judgeModel);
    const result = await requestSuggestions(client, llm, digest, engine);
    if (result.response) {
      await recordClaudeCall({ userId: actor.profileId, orgId: actor.orgId, source: 'onboarding_drafter', model: result.response.model, usage: result.response.usage });
    }
    return result;
  } catch (error) {
    return { suggestions: null, error: `the LLM is not configured (${describe(error).slice(0, 200)})` };
  }
}
