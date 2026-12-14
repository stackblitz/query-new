import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { z } from 'zod';
import { resolveDbConnectionConfig } from '../../src/lib/db/connection-config';
import { OrgConfigError, readStoredOrgConfig } from '../../src/lib/org-config/loader';
import { isPackName, resolvePackLocation } from '../../src/lib/org-config/pack';

// Which eval pack `npm run eval` runs. The harness here is generic; an org's
// cases and fixtures live in its pack, <packs dir>/<name>/evals/{cases,fixtures}, next
// to the org config the pack seeds. Relative imports only (no "@/"): this module
// is loaded by vitest.eval.config.ts, which Vite bundles before any alias applies.

export type EvalPackSource = 'EVAL_PACK' | 'ORG_CONFIG_PACK' | 'stored org config';

type PackEnv = Record<string, string | undefined>;

export interface EvalPack {
  /** The pack's evals directory, absolute. */
  dir: string;
  /** How messages name it, e.g. "packs/acme/evals". */
  label: string;
  source: EvalPackSource;
  /** Vitest include glob for the pack's cases: relative to the app root, or absolute for a pack outside it. */
  include: string;
  /**
   * The pack's evals/pack.json says its cases run on the pack's own org config
   * and warehouse: global-setup checks the saved org config is the pack's and its
   * warehouse answers, the cases query that warehouse (snowflake.ts), and the run
   * is diffed against `baselinePath`. Otherwise the cases query the
   * SNOWFLAKE_* env.
   */
  selfContained: boolean;
  /** The pack's committed baseline, absolute: evals/baseline.json in the pack. */
  baselinePath: string;
  /** The pack's committed routing baseline: evals/routing-baseline.json in the pack. */
  routingBaselinePath: string;
}

declare module 'vitest' {
  // vitest.eval.config.ts provides the resolved pack to global-setup.ts.
  export interface ProvidedContext {
    evalPack: EvalPack;
  }
}

/** evals/pack.json: optional, and every key in it optional. */
const packManifestSchema = z.strictObject({ selfContained: z.boolean().optional() });

function readPackManifest(dir: string, label: string): z.infer<typeof packManifestSchema> {
  const file = path.join(dir, 'pack.json');
  if (!existsSync(file)) return {};
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`[eval] ${label}/pack.json is not JSON: ${(err as Error).message}`);
  }
  const parsed = packManifestSchema.safeParse(json);
  if (!parsed.success) {
    throw new Error(`[eval] ${label}/pack.json: ${parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')}`);
  }
  return parsed.data;
}

/**
 * The eval pack to run: EVAL_PACK (a pack name or path) wins, then the pack the
 * deployment declares with ORG_CONFIG_PACK, then <packs dir>/<org.id> of the stored
 * org config. Throws when none is set, or the chosen pack has no evals/ dir:
 * a run with no cases would pass while testing nothing. A pack name resolves
 * under the packs directory (QN_PACKS_DIR), wherever the deployment put it; a
 * path must stay inside the app.
 */
export function resolveEvalPack(env: PackEnv, storedOrgId: string | undefined, cwd = process.cwd()): EvalPack {
  const pick = pickSpec(env, storedOrgId);
  if (!pick) {
    throw new Error(
      '[eval] No eval pack: set EVAL_PACK=<name> (<name>/evals under the packs directory) or ORG_CONFIG_PACK, or save an org config whose org.id names a pack. See evals/README.md.',
    );
  }
  const { spec, source } = pick;
  const named = source === 'stored org config' ? `The stored org config's org.id "${spec}"` : `${source}=${spec}`;
  const pack = resolvePackLocation(spec, cwd, env);
  const dir = path.join(pack.dir, 'evals');
  const label = `${pack.label}/evals`;
  const relative = path.relative(cwd, dir);
  const outside = relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
  // The cases import evals/harness and run under this app's vitest config.
  if (outside && !isPackName(spec)) {
    throw new Error(`[eval] ${named}: an eval pack path must live inside the app (${cwd}), not at ${dir}; name a pack in the packs directory instead`);
  }
  if (!existsSync(dir)) throw new Error(`[eval] ${named}: no eval pack at ${label}`);
  const selfContained = readPackManifest(dir, label).selfContained ?? false;
  return {
    dir,
    label,
    source,
    include: `${(outside ? dir : relative).split(path.sep).join('/')}/cases/**/*.eval.ts`,
    selfContained,
    baselinePath: path.join(dir, 'baseline.json'),
    routingBaselinePath: path.join(dir, 'routing-baseline.json'),
  };
}

function pickSpec(env: PackEnv, storedOrgId: string | undefined): { spec: string; source: EvalPackSource } | undefined {
  const evalPack = env.EVAL_PACK?.trim();
  if (evalPack) return { spec: evalPack, source: 'EVAL_PACK' };
  const declared = env.ORG_CONFIG_PACK?.trim();
  if (declared) return { spec: declared, source: 'ORG_CONFIG_PACK' };
  if (storedOrgId) return { spec: storedOrgId, source: 'stored org config' };
  return undefined;
}

/** The latest stored org.yaml, enough to read org.id. */
export interface StoredOrgYaml {
  orgYaml: string;
  schemaVersion: number;
}

/** org.id of a stored version, or undefined when its org section doesn't validate. */
export function storedOrgId(row: StoredOrgYaml): string | undefined {
  // The org section is validated alone, so the other files can stay empty.
  const org = readStoredOrgConfig({ ...row, semanticYaml: '', knowledgeMd: '' }).sections.org;
  return org instanceof OrgConfigError ? undefined : org.id;
}

/**
 * The latest stored version's org.yaml, or undefined when nothing is saved.
 * The same query as store.ts getLatestOrgConfigVersion, over a bare pg client:
 * store.ts imports through "@/", which the config bundle can't resolve, and a
 * pool left open would keep the vitest main process alive after the suite.
 */
async function fetchLatestOrgYaml(): Promise<StoredOrgYaml | undefined> {
  const client = new pg.Client({ ...resolveDbConnectionConfig(), connectionTimeoutMillis: 10_000, query_timeout: 30_000 });
  await client.connect();
  try {
    const { rows } = await client.query<{ org_yaml: string; schema_version: number }>(
      'SELECT org_yaml, schema_version FROM app.org_config_versions ORDER BY version DESC LIMIT 1',
    );
    return rows[0] && { orgYaml: rows[0].org_yaml, schemaVersion: rows[0].schema_version };
  } finally {
    await client.end();
  }
}

/** resolveEvalPack, reading the stored org config only when no env var names a pack. */
export async function loadEvalPack(
  env: PackEnv = process.env,
  cwd = process.cwd(),
  fetchLatest: () => Promise<StoredOrgYaml | undefined> = fetchLatestOrgYaml,
): Promise<EvalPack> {
  if (env.EVAL_PACK?.trim() || env.ORG_CONFIG_PACK?.trim()) return resolveEvalPack(env, undefined, cwd);
  let row: StoredOrgYaml | undefined;
  try {
    row = await fetchLatest();
  } catch (err) {
    throw new Error(`[eval] No EVAL_PACK or ORG_CONFIG_PACK, and the stored org config could not be read: ${(err as Error).message}`);
  }
  return resolveEvalPack(env, row && storedOrgId(row), cwd);
}
