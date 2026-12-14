import { createHash, createPrivateKey } from 'node:crypto';
import { createAppAuth } from '@octokit/auth-app';
import { z } from 'zod';
import {
  MANIFEST_MAX_BYTES,
  MANIFEST_UPLOAD_MAX_BYTES,
  ManifestTooLargeError,
  manifestFromZip,
  parseDbtManifest,
  type DbtManifest,
} from '@/lib/onboarding/dbt-manifest';
import { dbtCredentials, dbtManifestSource, dbtRepo, dbtRootPrefix, dbtSection, type DbtConfig, type DbtCredentials, type DbtManifestSource } from '@/lib/org-config/dbt';
import type { OrgConfig } from '@/lib/org-config/schema';
import { readCapped } from '@/lib/read-capped';
import { runConnectionList } from '@/lib/warehouse/run-connections';
import { warehouseLabel } from '../prompts/dialect';
import { dbtContentsUrl, dbtFilePathRefusal, githubRepoUrlPath } from './dbt-path';
import { dbtSearchQuery, type SearchScope } from './dbt-search';
import { cappedFetch, MAX_RESPONSE_BYTES } from './mcp-tools';
import { scopeMetricsDocs } from './metrics-docs';

const GITHUB_API_BASE = 'https://api.github.com';

/** fetch for GitHub API calls whose answers are read whole: past MAX_RESPONSE_BYTES the read errors instead. */
const githubFetch: typeof fetch = (input, init) => cappedFetch(fetch)(input, init);

// Metrics docs per org, repo and path, so a config change to another dbt repo or doc
// fetches afresh instead of serving the old one until restart.
const metricsDocsCache = new Map<string, string>();

// Parsed manifests per org, repo and source. Unlike the metrics doc they expire:
// a CI artifact is replaced on every dbt deploy.
const MANIFEST_TTL_MS = 15 * 60 * 1000;
/** Per request of a manifest read, token exchange included, so a hung GitHub or storage host can't hold the cached in-flight read. */
const MANIFEST_FETCH_TIMEOUT_MS = 60_000;
/** Listing pages (100 artifacts each) read looking for a default-branch upload. */
const ARTIFACT_LIST_MAX_PAGES = 5;
const manifestCache = new Map<string, { loadedAt: number; manifest: Promise<LoadedDbtManifest> }>();

// createAppAuth caches installation tokens internally; we cache an auth
// instance per App and key, and the resolved installation id per app and repo
// owner (an installation belongs to an account, not a repo).
const appAuthInstances = new Map<string, ReturnType<typeof createAppAuth>>();
const resolvedInstallationIds = new Map<string, number>();

/**
 * A repo the GitHub tools read and the credentials they read it with;
 * `integration` is the org config section both come from, named in errors.
 * The dbt tools read the dbt repo, the github connector a listed repo
 * (tools/github-repos.ts).
 */
export interface RepoTarget {
  orgId: string;
  repo: string;
  credentials: DbtCredentials;
  integration: 'dbt' | 'github';
}

interface DbtTarget extends RepoTarget {
  /** The saved config's integrations, or undefined when none is saved. */
  saved: DbtConfig | undefined;
}

// The same repo the prompt names (dbtRepo), read per call: the prompt is fixed at
// run start, so they agree then, but a config save mid-run moves only the tools.
async function getTarget(orgId: string): Promise<DbtTarget> {
  // Imported lazily so this module doesn't pull in the DB/LISTEN client.
  const { getOrgSection } = await import('@/lib/org-config/current');
  const { usesDeploymentSettings } = await import('@/lib/orgs/platform');
  const integrations = await getOrgSection(orgId, 'integrations');
  const saved = integrations && { org: { integrations } };
  const deploymentEnv = usesDeploymentSettings(orgId);
  const repo = dbtRepo(saved, deploymentEnv);
  if (!repo) {
    throw new Error(
      'dbt repository is not configured: set integrations.dbt.repo in the org config (or GITHUB_DBT_REPO when no org config is saved)'
    );
  }
  return { orgId, repo, credentials: dbtCredentials(saved, deploymentEnv), saved, integration: 'dbt' };
}

// GITHUB_APP_PRIVATE_KEY is stored base64-encoded so multiline PEMs survive
// secret managers intact (no newlines/spaces to mangle); a key in the org
// secrets store may also be the PEM itself. Export PKCS#8 since GitHub issues
// PKCS#1 but octokit's JWT signer only accepts PKCS#8.
function normalizePrivateKey(key: string): string {
  const trimmed = key.trim();
  const pem = trimmed.startsWith('-----BEGIN') ? trimmed : Buffer.from(trimmed, 'base64').toString('utf8');
  return createPrivateKey(pem).export({ type: 'pkcs8', format: 'pem' }).toString();
}

function getAppAuth(appId: string, privateKey: string): ReturnType<typeof createAppAuth> {
  // Keyed by a digest, so a rotated key gets a new instance without the key itself becoming a map key.
  const key = `${appId}:${createHash('sha256').update(privateKey).digest('hex')}`;
  let auth = appAuthInstances.get(key);
  if (!auth) {
    auth = createAppAuth({ appId, privateKey: normalizePrivateKey(privateKey) });
    appAuthInstances.set(key, auth);
  }
  return auth;
}

async function getInstallationId(
  auth: ReturnType<typeof createAppAuth>,
  appId: string,
  repo: string,
  configured: string | undefined,
  integration: RepoTarget['integration']
): Promise<number> {
  if (configured) {
    // Checked here rather than in the org config schema: a stored config with a
    // non-numeric id must fail only that integration's tools, not the whole
    // integrations section (stored versions are re-validated on every read).
    if (!/^[1-9]\d*$/.test(configured.trim())) {
      const setting = integration === 'dbt' ? 'integrations.dbt.installationId or GITHUB_APP_INSTALLATION_ID' : `integrations.${integration}.installationId`;
      throw new Error(`The GitHub App installation id (${setting}) must be a positive integer`);
    }
    return Number(configured.trim());
  }

  // GitHub owner names are case-insensitive.
  const key = `${appId}:${repo.split('/')[0].toLowerCase()}`;
  const cached = resolvedInstallationIds.get(key);
  if (cached !== undefined) {
    return cached;
  }

  // Auto-resolve the installation covering the configured repo using an app JWT.
  const { token: jwt } = await auth({ type: 'app' });
  const response = await githubFetch(`${GITHUB_API_BASE}/repos/${githubRepoUrlPath(repo)}/installation`, {
    headers: {
      Authorization: `Bearer ${jwt}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
  });
  if (!response.ok) {
    const body = await response.text();
    throw new Error(
      `Failed to resolve GitHub App installation for ${repo} (${response.status}): ${body}`
    );
  }
  const data = (await response.json()) as { id: number };
  resolvedInstallationIds.set(key, data.id);
  return data.id;
}

async function getInstallationToken(
  repo: string,
  appId: string,
  privateKey: string,
  installationId: string | undefined,
  integration: RepoTarget['integration']
): Promise<string> {
  const auth = getAppAuth(appId, privateKey);
  const { token } = await auth({ type: 'installation', installationId: await getInstallationId(auth, appId, repo, installationId, integration) });
  return token;
}

// Prefer GitHub App (server-to-server) auth; fall back to a personal access token.
async function getAuthToken(orgId: string, repo: string, credentials: DbtCredentials, integration: RepoTarget['integration']): Promise<string> {
  if (credentials.source === 'env') {
    const { appId, privateKey, installationId, token } = credentials;
    if (appId && privateKey) {
      return getInstallationToken(repo, appId, privateKey, installationId, integration);
    }
    if (token) {
      return token;
    }
    throw new Error(
      'No GitHub credentials configured: set GITHUB_APP_ID + GITHUB_APP_PRIVATE_KEY (preferred) or GITHUB_PERSONAL_ACCESS_TOKEN'
    );
  }

  // Imported lazily, as in snowflake/resolve.ts, so importers don't pull in the DB client.
  const { OrgSecretError, resolveSecretRef } = await import('@/lib/org-config/secrets');
  const failures: string[] = [];
  const resolve = async (ref: string): Promise<string | undefined> => {
    try {
      return await resolveSecretRef(ref, orgId);
    } catch (error) {
      // OrgSecretError messages name the reference and never a value; anything
      // else (DB or decrypt failure) is summarised rather than echoed.
      failures.push(error instanceof OrgSecretError ? error.message : `secret reference "${ref}" could not be resolved`);
      return undefined;
    }
  };
  const { appId, privateKeyRef, installationId, tokenRef } = credentials;
  // As with the env pair it replaces, an App key that can't be read falls
  // through to the token rather than failing while one is configured.
  if (appId && privateKeyRef) {
    const privateKey = await resolve(privateKeyRef);
    if (privateKey) {
      return getInstallationToken(repo, appId, privateKey, installationId, integration);
    }
  }
  if (tokenRef) {
    const token = await resolve(tokenRef);
    if (token) {
      return token;
    }
  }
  throw new Error(
    `No usable GitHub credentials for the ${integration} integration: ${failures.length ? failures.join('; ') : `set integrations.${integration}.tokenRef, or appId and privateKeyRef`}`
  );
}

// Tool schemas
export const getDbtFileSchema = z.object({
  path: z.string().describe('Relative path within the repo (e.g., "dbt_project/models/intermediate/int_stripe__subscriptions.sql")'),
  offset: z.number().int().min(0).optional().describe('Character offset to start reading from, for files too long to return at once'),
});

export const searchDbtCodeSchema = z.object({
  query: z.string().describe('Search term (e.g., "int_stripe__subscriptions")'),
  path: z.string().optional().describe('Restrict search to a directory (e.g., "dbt_project/models")'),
});

export const getMetricsDocsSchema = z.object({
  topics: z
    .union([z.string().max(100), z.array(z.string().max(100)).max(20)])
    .optional()
    .transform((t) => (typeof t === 'string' ? [t] : t))
    .describe('Metrics or keywords the question is about'),
});

// Tool definitions for Claude API
export const githubTools = [
  {
    name: 'get_dbt_file',
    description: 'Read a file from the dbt project repository on GitHub. Use this to read model SQL files and schema.yml files.',
    input_schema: {
      type: 'object' as const,
      properties: {
        path: {
          type: 'string',
          description: 'Relative path within the repo (e.g., "dbt_project/models/intermediate/int_stripe__subscriptions.sql")',
        },
        offset: {
          type: 'integer',
          description: 'Character offset to start reading from. Only needed when a previous read said the file was cut and gave the next offset.',
        },
      },
      required: ['path'],
    },
  },
  {
    name: 'search_dbt_code',
    description: 'Search for code in the dbt project repository. Use this to find model files by name or search for references.',
    input_schema: {
      type: 'object' as const,
      properties: {
        query: {
          type: 'string',
          description: 'Search term (e.g., "int_stripe__subscriptions")',
        },
        path: {
          type: 'string',
          description: 'Restrict search to a directory (e.g., "dbt_project/models")',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'get_metrics_docs',
    description: metricsDocsDescription([]),
    input_schema: {
      type: 'object' as const,
      properties: {
        topics: {
          type: 'array',
          items: { type: 'string' },
          description: 'Metric names or keywords from the question, e.g. ["ARR", "token reload"] or ["DAU", "retention"]',
        },
      },
      required: [],
    },
  },
];

/** The get_metrics_docs description, listing `covers` (integrations.dbt.metricsDocCovers) when set; `tables`: what it names the doc's tables. */
function metricsDocsDescription(covers: readonly string[], tables = 'Snowflake tables'): string {
  const list = covers.length ? ` — ${new Intl.ListFormat('en', { type: 'conjunction' }).format(covers)}` : '';
  return `Fetch the official metrics reference guide for the dbt project. This is the single source of truth for ALL metrics${list}. It includes the correct ${tables}, ready-to-run SQL, available dimensions, and caveats for every metric. Call this before answering any question that involves querying or reporting a metric to ensure you use the right table, filters, and formula. Pass topics with the metrics the question is about: you get the core reference (how to read it, which table serves which metric, the cubes, common queries) plus the matching sections, and a list of the other sections to ask for if you need them. Omit topics only when you need the whole document; every call adds its text to the conversation.`;
}

/**
 * `tools` with get_metrics_docs described for `cfg` (the config the run's
 * prompt renders from): the static definition names no metrics, so an org's
 * metric families appear only when its dbt integration lists them, and the
 * tables it names are another engine's only when the default connection is.
 */
export function withMetricsDocsDescription<T extends { name: string; description?: string }>(
  tools: T[],
  cfg: OrgConfig | undefined
): T[] {
  const dbt = dbtSection(cfg);
  const covers = dbt?.metricsDocPath ? dbt.metricsDocCovers : [];
  // The tables it names are the default connection's. With two or
  // more, the doc's tables may be on any of them (no dbt setting says which), so
  // a default of another engine names none; a Snowflake default keeps the static text.
  const warehouse = warehouseLabel(cfg);
  const tables = warehouse !== 'Snowflake' && runConnectionList(cfg?.org).length > 1 ? 'tables' : `${warehouse} tables`;
  if (covers.length === 0 && tables === 'Snowflake tables') return tools;
  const description = metricsDocsDescription(covers, tables);
  return tools.map((t) => (t.name === 'get_metrics_docs' ? { ...t, description } : t));
}

// Model views for the dbt and github tools (see formatToolResult): the raw results stay
// whole in run_events; the agent reads a capped copy, with a note saying what
// was cut so it can narrow the next call instead of guessing.
const DBT_FILE_MAX_CHARS = 40_000;
const SEARCH_MAX_FILES = 10;
const SEARCH_MAX_FRAGMENTS = 3;
const SEARCH_MAX_FRAGMENT_CHARS = 500;

/** The tools a model view's note tells the agent to call next. */
export interface RepoToolNames {
  file: string;
  search: string;
}

const DBT_TOOL_NAMES: RepoToolNames = { file: 'get_dbt_file', search: 'search_dbt_code' };

export function dbtFileForModel(content: string, path: string, offset = 0, tools = DBT_TOOL_NAMES): string {
  if (offset === 0 && content.length <= DBT_FILE_MAX_CHARS) return content;
  if (offset >= content.length) {
    return `[${path} is ${content.length.toLocaleString()} chars; offset ${offset.toLocaleString()} is past the end.]`;
  }
  const end = Math.min(offset + DBT_FILE_MAX_CHARS, content.length);
  const next =
    end < content.length
      ? ` Call ${tools.file} with offset: ${end} for the next part, or use ${tools.search} to find a specific part.`
      : '';
  return (
    content.slice(offset, end) +
    `\n\n[TRUNCATED: ${path} is ${content.length.toLocaleString()} chars, showing ${offset.toLocaleString()}–${end.toLocaleString()}.${next}]`
  );
}

export function searchResultsForModel(result: CodeSearchResult, tools = DBT_TOOL_NAMES) {
  let cut = result.files.length > SEARCH_MAX_FILES;
  const files = result.files.slice(0, SEARCH_MAX_FILES).map((file) => {
    if (file.text_matches.length > SEARCH_MAX_FRAGMENTS) cut = true;
    return {
      path: file.path,
      text_matches: file.text_matches.slice(0, SEARCH_MAX_FRAGMENTS).map((fragment) => {
        if (fragment.length <= SEARCH_MAX_FRAGMENT_CHARS) return fragment;
        cut = true;
        return `${fragment.slice(0, SEARCH_MAX_FRAGMENT_CHARS)}…`;
      }),
    };
  });
  return {
    total_count: result.total_count,
    files,
    ...(cut && {
      note: `Showing ${files.length} of ${result.total_count} matching files, up to ${SEARCH_MAX_FRAGMENTS} matches each, fragments cut at ${SEARCH_MAX_FRAGMENT_CHARS} chars. Narrow the query or pass path, or read a file with ${tools.file}.`,
    }),
  };
}

// Tool execution functions
export async function executeGetDbtFile(
  orgId: string,
  args: z.infer<typeof getDbtFileSchema>
): Promise<string> {
  const refused = (refusal: string) => `get_dbt_file can't read ${JSON.stringify(args.path)}: ${refusal}.`;
  return (await fetchRepoFile(await getTarget(orgId), args.path, refused)).text();
}

/**
 * `promise`, or a rejection with the signal's reason once it aborts first:
 * for a step that takes no signal, such as the GitHub App token exchange.
 */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/**
 * A repo file's raw contents response, with its body unread; throws on a non-2xx status, or with
 * `refused(reason)` when dbtFilePathRefusal refuses `path`. `signal` also bounds the token lookup.
 * The body errors past `maxBytes`; null leaves it to a caller that reads it with its own cap.
 */
export async function fetchRepoFile(
  { orgId, repo, credentials, integration }: RepoTarget,
  path: string,
  refused: (refusal: string) => string,
  signal?: AbortSignal,
  maxBytes: number | null = MAX_RESPONSE_BYTES,
): Promise<Response> {
  // Before the token lookup: every contents read (get_dbt_file, the manifest path, get_github_file) goes through this check.
  const refusal = dbtFilePathRefusal(path);
  if (refusal) {
    throw new Error(refused(refusal));
  }
  const url = dbtContentsUrl(GITHUB_API_BASE, repo, path);
  const token = await untilAborted(getAuthToken(orgId, repo, credentials, integration), signal);

  const response = await (maxBytes === null ? fetch : cappedFetch(fetch, maxBytes))(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github.raw+json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
    ...(signal && { signal }),
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`GitHub API error ${response.status} for ${path}: ${body}`);
  }

  return response;
}

/** A code search's matching files, each with its matched fragments. */
export interface CodeSearchResult {
  total_count: number;
  files: { path: string; text_matches: string[] }[];
}

export async function executeSearchDbtCode(orgId: string, args: z.infer<typeof searchDbtCodeSchema>): Promise<CodeSearchResult> {
  return searchRepoCode(await getTarget(orgId), args.query, args.path);
}

/** GitHub code search in the target's repo only (dbtSearchQuery pins it); `scope` names the calling tool in refusals. */
export async function searchRepoCode(
  { orgId, repo, credentials, integration }: RepoTarget,
  query: string,
  path?: string,
  scope?: SearchScope,
): Promise<CodeSearchResult> {
  const q = dbtSearchQuery(repo, query, path, scope);
  const token = await getAuthToken(orgId, repo, credentials, integration);

  // q separates its qualifiers with spaces, which encodeURIComponent turns into
  // %20. A literal "+" would be encoded to %2B and GitHub would treat the whole
  // thing as one search term, matching nothing.
  const url = `${GITHUB_API_BASE}/search/code?q=${encodeURIComponent(q)}`;

  const response = await githubFetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github.text-match+json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`GitHub API error ${response.status} for search "${query}": ${body}`);
  }

  const data = await response.json();
  const items: { path: string; repository?: { full_name?: string }; text_matches?: { fragment: string }[] }[] = data.items || [];
  // The query is pinned to the repo; should GitHub still answer with another
  // repo's files (a query syntax it scopes differently), none reach the model.
  if (items.some((item) => item.repository?.full_name?.toLowerCase() !== repo.toLowerCase())) {
    throw new Error(`GitHub code search for "${query}" returned files outside ${repo}`);
  }

  return {
    total_count: data.total_count,
    files: items.map((item) => ({
      path: item.path,
      text_matches: (item.text_matches || []).map((m) => m.fragment),
    })),
  };
}

export async function executeGetMetricsDocs(orgId: string, args: z.infer<typeof getMetricsDocsSchema>): Promise<string> {
  const target = await getTarget(orgId);
  // The doc's location and core sections come from the config the prompt
  // renders from: the saved one, else the pack the deployment declares (the
  // same fallback as getPromptConfig, so the deployment's own org only).
  // Credentials and repo stay on env then.
  const { getDeclaredPackConfig } = await import('@/lib/org-config/pack');
  const { usesDeploymentSettings } = await import('@/lib/orgs/platform');
  const dbt = dbtSection(target.saved ?? (usesDeploymentSettings(orgId) ? getDeclaredPackConfig() : undefined));
  if (!dbt?.metricsDocPath) {
    throw new Error('No metrics doc is configured: set integrations.dbt.metricsDocPath in the org config');
  }
  const doc = await fetchMetricsDocs(target, dbt.metricsDocPath);
  return args.topics?.length ? scopeMetricsDocs(doc, args.topics, dbt.metricsDocCoreSections) : doc;
}

async function fetchMetricsDocs({ orgId, repo, credentials, integration }: DbtTarget, path: string): Promise<string> {
  const cacheKey = `${orgId}:${repo}:${path}`;
  const cached = metricsDocsCache.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }
  // The saved metricsDocPath goes into the same contents URL as get_dbt_file's.
  const refusal = dbtFilePathRefusal(path);
  if (refusal) {
    throw new Error(`Invalid path ${JSON.stringify(path)} for the metrics doc: ${refusal}.`);
  }
  const token = await getAuthToken(orgId, repo, credentials, integration);
  const url = dbtContentsUrl(GITHUB_API_BASE, repo, path);
  const response = await githubFetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github.raw+json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
  });
  if (!response.ok) {
    const body = await response.text();
    throw new Error(`GitHub API error ${response.status} fetching metrics docs: ${body}`);
  }
  const content = await response.text();
  metricsDocsCache.set(cacheKey, content);
  return content;
}

/** A parsed dbt manifest and where it came from, for the tool result. */
export interface LoadedDbtManifest {
  manifest: DbtManifest;
  /** e.g. 'artifact "dbt-prod-manifest" (created 2026-11-06T22:10:00Z)' or 'acme/dbt:target/manifest.json'. */
  source: string;
}

/**
 * The dbt manifest the dbt section names (dbtManifestSource), parsed and
 * cached for MANIFEST_TTL_MS. The source comes from the config the prompt
 * renders from, as for the metrics doc: the saved one, else the declared pack.
 */
export async function getDbtManifest(orgId: string): Promise<LoadedDbtManifest> {
  const target = await getTarget(orgId);
  const { getDeclaredPackConfig } = await import('@/lib/org-config/pack');
  const { usesDeploymentSettings } = await import('@/lib/orgs/platform');
  const dbt = dbtSection(target.saved ?? (usesDeploymentSettings(orgId) ? getDeclaredPackConfig() : undefined));
  const source = dbtManifestSource(dbt);
  if (!source) {
    throw new Error('No dbt manifest is configured: set integrations.dbt.manifestArtifact or manifestPath in the org config');
  }
  const root = dbtRootPrefix(dbt?.root);
  const key = `${orgId}:${target.repo}:${root}:${source.kind}:${source.kind === 'artifact' ? source.name : source.path}`;
  const cached = manifestCache.get(key);
  if (cached && Date.now() - cached.loadedAt < MANIFEST_TTL_MS) return cached.manifest;
  const manifest = fetchDbtManifest(target, source).then((loaded) => {
    // Model paths are relative to the dbt project; get_dbt_file takes repo paths.
    for (const model of loaded.manifest.models) if (model.path) model.path = root + model.path;
    return loaded;
  });
  manifestCache.set(key, { loadedAt: Date.now(), manifest });
  // A failure is not cached: the next call tries again.
  manifest.catch(() => {
    if (manifestCache.get(key)?.manifest === manifest) manifestCache.delete(key);
  });
  return manifest;
}

async function fetchDbtManifest(target: DbtTarget, source: DbtManifestSource): Promise<LoadedDbtManifest> {
  if (source.kind === 'path') {
    // fetchRepoFile refuses a path that would leave the repo, before the token lookup.
    // GitHub serves raw files up to 100 MB; stop reading at the cap.
    const bytes = await readCapped(await fetchRepoFile(
      target,
      source.path,
      (refusal) => `Invalid path ${JSON.stringify(source.path)} for the dbt manifest: ${refusal}.`,
      AbortSignal.timeout(MANIFEST_FETCH_TIMEOUT_MS),
      // Capped here instead, with the error the manifest tools give for a manifest over it.
      null,
    ), MANIFEST_MAX_BYTES);
    if (!bytes) throw new ManifestTooLargeError();
    const raw = Buffer.from(bytes).toString('utf8');
    return { manifest: parseDbtManifest(raw), source: `${target.repo}:${source.path}` };
  }
  const { zip, createdAt } = await downloadArtifact(target, source.name);
  return {
    manifest: parseDbtManifest(await manifestFromZip(zip)),
    source: `artifact "${source.name}"${createdAt ? ` (created ${createdAt})` : ''}`,
  };
}

interface GitHubArtifact {
  name: string;
  size_in_bytes: number;
  archive_download_url: string;
  expired: boolean;
  created_at: string | null;
  workflow_run?: { head_branch?: string | null; head_repository_id?: number } | null;
}

/**
 * The newest unexpired artifact called `name` that a workflow run on the
 * repo's default branch uploaded, as zip bytes. A run on another branch, or on
 * a fork's pull request, can upload the same name; its manifest is not prod's.
 */
async function downloadArtifact({ orgId, repo, credentials, integration }: DbtTarget, name: string): Promise<{ zip: Buffer; createdAt: string | null }> {
  const token = await untilAborted(getAuthToken(orgId, repo, credentials, integration), AbortSignal.timeout(MANIFEST_FETCH_TIMEOUT_MS));
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  const listPage = async (url: string) => {
    const list = await githubFetch(url, { headers, signal: AbortSignal.timeout(MANIFEST_FETCH_TIMEOUT_MS) });
    if (!list.ok) {
      const body = await list.text();
      const hint = list.status === 403 || list.status === 404 ? ' (the GitHub App or token needs Actions: read on the repo)' : '';
      throw new Error(`GitHub API error ${list.status} listing artifacts "${name}"${hint}: ${body}`);
    }
    // The next page's URL gets the token, so only one on the GitHub API is followed.
    const next = /<([^>]+)>;\s*rel="next"/.exec(list.headers.get('link') ?? '')?.[1];
    const { artifacts = [] } = (await list.json()) as { artifacts?: GitHubArtifact[] };
    return { artifacts, next: next?.startsWith(`${GITHUB_API_BASE}/`) ? next : undefined };
  };
  let page = await listPage(`${GITHUB_API_BASE}/repos/${githubRepoUrlPath(repo)}/actions/artifacts?name=${encodeURIComponent(name)}&per_page=100`);
  // After the listing, not alongside it: a failed lookup would hide the
  // listing's permission hint, and a failed listing would leave its body unread.
  const repository = await githubFetch(`${GITHUB_API_BASE}/repos/${githubRepoUrlPath(repo)}`, { headers, signal: AbortSignal.timeout(MANIFEST_FETCH_TIMEOUT_MS) });
  if (!repository.ok) {
    const body = await repository.text();
    throw new Error(`GitHub API error ${repository.status} reading ${repo}: ${body}`);
  }
  const { id: repoId, default_branch: branch } = (await repository.json()) as { id: number; default_branch: string };
  const newestFromDefaultBranch = (artifacts: GitHubArtifact[]) =>
    artifacts
      .filter((a) => a.name === name && !a.expired && a.workflow_run?.head_branch === branch && a.workflow_run.head_repository_id === repoId)
      .sort((a, b) => (b.created_at ?? '').localeCompare(a.created_at ?? ''))[0];
  // GitHub lists newest first, so the first page with a match holds the newest
  // one. Branch and PR runs uploading the same name can fill whole pages.
  let artifact = newestFromDefaultBranch(page.artifacts);
  for (let read = 1; !artifact && page.next && read < ARTIFACT_LIST_MAX_PAGES; read++) {
    page = await listPage(page.next);
    artifact = newestFromDefaultBranch(page.artifacts);
  }
  if (!artifact) {
    const scope = page.next ? ` in its newest ${ARTIFACT_LIST_MAX_PAGES} listing pages` : '';
    throw new Error(`No unexpired artifact named "${name}" from a run on ${repo}'s default branch (${branch})${scope}`);
  }
  if (artifact.size_in_bytes > MANIFEST_UPLOAD_MAX_BYTES) throw new ManifestTooLargeError();
  // GitHub answers with a redirect to a signed storage URL. Followed by hand,
  // so the token is never sent to the storage host.
  const redirect = await githubFetch(artifact.archive_download_url, { headers, redirect: 'manual', signal: AbortSignal.timeout(MANIFEST_FETCH_TIMEOUT_MS) });
  const location = redirect.headers.get('location');
  if (redirect.status < 300 || redirect.status >= 400 || !location) {
    const body = await redirect.text();
    throw new Error(`GitHub API error ${redirect.status} downloading artifact "${name}": ${body}`);
  }
  const download = await fetch(location, { signal: AbortSignal.timeout(MANIFEST_FETCH_TIMEOUT_MS) });
  if (!download.ok) throw new Error(`Artifact "${name}" download failed (${download.status})`);
  // size_in_bytes is GitHub's listing metadata; the body itself is capped too.
  const zip = await readCapped(download, MANIFEST_UPLOAD_MAX_BYTES);
  if (!zip) throw new ManifestTooLargeError();
  return { zip: Buffer.from(zip.buffer, zip.byteOffset, zip.byteLength), createdAt: artifact.created_at };
}
