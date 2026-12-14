import { TransactionRollbackError } from 'drizzle-orm';
import { PACK_ACTOR } from './bootstrap';
import { CONFIG_FILE_KEYS } from './config-files';
import type { OrgConfigFileName } from './diff';
import { db } from '@/lib/db';
import { evalCaseConnectionIssues } from './eval-connections';
import { OrgConfigError, withIssueLines, type OrgConfigFiles, type OrgConfigIssue } from './loader';
import { changedSavedSqlConnections, savedSqlConnectionIssues } from './saved-sql-connections';
import { pinUnsetSavedSql } from '@/lib/warehouse/pin-unset-saved-sql';
import { ORG_CONFIG_SCHEMA_VERSION, type OrgConfig } from './schema';
import {
  getLatestOrgConfigVersion,
  getOrgConfigVersion,
  keptEvalsYaml,
  parseOrgConfigForSave,
  saveOrgConfigIfLatest,
  unsetSqlPinTarget,
  type OrgConfigTx,
  type OrgConfigVersionRow,
  type OrgConfigVersionSummary,
} from './store';

// Server-only: saves one org config file as the next version, keeping the
// others as the latest version has them (Settings → Admin → Config files).
//
// The editor loaded the file at `expectedVersion`. When another version landed
// since but left this file as it was (a branding or LLM save, say), the edit
// still applies as made, so it is saved over the latest version ("rebased")
// without asking. When this file changed too, that is a conflict for the admin
// to settle. Each attempt decides from one read of the latest version and saves
// only if that version is still the latest (checked under the save lock), so a
// save landing in between is never overwritten: the attempt starts over.

const ATTEMPTS = 3;

export const ORG_CONFIG_FILE_SAVE_ACTION = 'org_config.file_save';

export interface SaveOrgConfigFileInput {
  file: OrgConfigFileName;
  content: string;
  /** The version the edit was made on. */
  expectedVersion: number;
  /** Email of the admin saving. */
  actor: string;
  note?: string | null;
  /** Checks beyond validation, on the config as it would be saved over `latest`; a value refuses the save. */
  check?: (config: OrgConfig, latest: OrgConfigVersionRow) => Promise<unknown>;
  /** The audit row's action (default ORG_CONFIG_FILE_SAVE_ACTION) and metadata beyond the save's own. */
  audit?: { action: string; metadata?: Record<string, unknown> };
  /** More writes in the save's transaction (see SaveOrgConfigInput.inTransaction). */
  inTransaction?: (tx: OrgConfigTx, version: number) => Promise<void>;
}

export type SaveOrgConfigFileResult =
  | { kind: 'saved'; saved: OrgConfigVersionSummary; /** The version the edit was made on, when it was saved over a later one. */ rebasedFrom: number | null }
  | { kind: 'no-config' }
  | { kind: 'newer-schema'; version: number }
  /** The file changed since `expectedVersion`. `base` is the file at it; null when that version isn't the org's. */
  | { kind: 'conflict'; latest: OrgConfigVersionRow; base: string | null }
  | { kind: 'unchanged'; version: number }
  | { kind: 'invalid'; issues: OrgConfigIssue[] }
  | { kind: 'refused'; refusal: unknown }
  /** Other saves kept landing between the read and the save. */
  | { kind: 'busy'; version: number };

/** The latest version's files with `file` replaced by `content`. */
export function withFile(latest: OrgConfigFiles, file: OrgConfigFileName, content: string): Required<OrgConfigFiles> {
  return {
    orgYaml: latest.orgYaml ?? '',
    semanticYaml: latest.semanticYaml ?? '',
    knowledgeMd: latest.knowledgeMd ?? '',
    evalsYaml: latest.evalsYaml ?? '',
    [CONFIG_FILE_KEYS[file]]: content,
  };
}

export async function saveOrgConfigFile(orgId: string, input: SaveOrgConfigFileInput): Promise<SaveOrgConfigFileResult> {
  const key = CONFIG_FILE_KEYS[input.file];
  let latestVersion = input.expectedVersion;
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const latest = await getLatestOrgConfigVersion(orgId);
    // One file alone isn't a config: saving it as the first version would
    // replace the declared pack (or the env fallbacks) with an otherwise empty one.
    if (!latest) return { kind: 'no-config' };
    latestVersion = latest.version;
    // Its other files are in a shape this build may not know; re-saving them
    // would stamp them with this build's (older) schema version.
    if (latest.schemaVersion > ORG_CONFIG_SCHEMA_VERSION) return { kind: 'newer-schema', version: latest.version };

    let rebasedFrom: number | null = null;
    if (latest.version !== input.expectedVersion) {
      const base = await getOrgConfigVersion(orgId, input.expectedVersion);
      if (!base || base[key] !== latest[key]) return { kind: 'conflict', latest, base: base?.[key] ?? null };
      rebasedFrom = input.expectedVersion;
    }
    if (latest[key] === input.content) return { kind: 'unchanged', version: latest.version };

    const files = withFile(latest, input.file, input.content);
    let config: OrgConfig;
    try {
      config = parseOrgConfigForSave(orgId, files);
    } catch (err) {
      if (err instanceof OrgConfigError) return { kind: 'invalid', issues: err.issues };
      throw err;
    }
    const evalIssues = evalsYamlIssues(orgId, files, config, latest);
    if (evalIssues.length > 0) return { kind: 'invalid', issues: evalIssues };
    const refusal = await input.check?.(config, latest);
    if (refusal) return { kind: 'refused', refusal };

    let saved: OrgConfigVersionSummary | null;
    try {
      saved = await saveOrgConfigIfLatest(
        orgId,
        {
          ...files,
          actor: input.actor,
          note: input.note ?? `Edited ${input.file} in Settings`,
          audit: { action: input.audit?.action ?? ORG_CONFIG_FILE_SAVE_ACTION, target: input.file, metadata: {
            ...input.audit?.metadata,
            expectedVersion: input.expectedVersion,
            rebasedFrom,
            chars: input.content.length,
            // Saving over the pack's version takes the config over: later deploys no longer update it.
            fromPack: latest.createdBy === PACK_ACTOR,
          },
        },
          inTransaction: input.inTransaction,
        },
        latest.version,
      );
    } catch (err) {
      // The checks only the save makes, under its lock (a connection saved SQL still runs on).
      if (err instanceof OrgConfigError) return { kind: 'invalid', issues: err.issues };
      throw err;
    }
    if (saved) return { kind: 'saved', saved, rebasedFrom };
  }
  return { kind: 'busy', version: latestVersion };
}

/**
 * A changed evals.yaml's cases on a connection org.yaml doesn't have or has disabled.
 * Read from `latest`, whose org.yaml the save stores: a save landing meanwhile fails it and the attempt starts over.
 */
function evalsYamlIssues(orgId: string, files: Required<OrgConfigFiles>, config: OrgConfig, latest: OrgConfigVersionRow): OrgConfigIssue[] {
  if (files.evalsYaml === latest.evalsYaml) return [];
  return evalCaseConnectionIssues(orgId, config.org, files.evalsYaml, latest.evalsYaml);
}

/**
 * The issues saving `content` as `file` over the latest version would raise,
 * without saving: the editor's live check. Null when nothing is saved yet.
 */
export async function orgConfigFileIssues(orgId: string, file: OrgConfigFileName, content: string): Promise<{ version: number; issues: OrgConfigIssue[] } | null> {
  const latest = await getLatestOrgConfigVersion(orgId);
  if (!latest) return null;
  const files = withFile(latest, file, content);
  let config: OrgConfig;
  try {
    config = parseOrgConfigForSave(orgId, files);
  } catch (err) {
    if (err instanceof OrgConfigError) return { version: latest.version, issues: err.issues };
    throw err;
  }
  const evalIssues = evalsYamlIssues(orgId, files, config, latest);
  if (evalIssues.length > 0) return { version: latest.version, issues: evalIssues };
  // What the save checks under its lock, read here without it: a connection saved SQL still runs on.
  if (files.orgYaml === latest.orgYaml) return { version: latest.version, issues: [] };
  const pinTo = unsetSqlPinTarget(orgId, latest, files);
  // The save checks the evals.yaml it stores: with eval KPIs that name no connection pinned to the
  // outgoing default when it moves a Snowflake one, so this does too.
  const evalsYaml = keptEvalsYaml(orgId, latest, files);
  let issues: OrgConfigIssue[] = [];
  // The pin only changes the counts when the edit drops or retypes the outgoing default; otherwise its
  // row locks would only make concurrent refreshes and saves wait on a check that runs on every keystroke.
  if (pinTo === undefined || !changedSavedSqlConnections(orgId, config.org, latest).some(([id]) => id === pinTo)) {
    issues = await savedSqlConnectionIssues(db, orgId, config.org, latest, evalsYaml);
  } else {
    // The save pins saved SQL with no connection to the outgoing default before it checks: so does this,
    // in a transaction that is always rolled back, so the counts are the save's.
    try {
      await db.transaction(async (tx) => {
        await pinUnsetSavedSql(tx, orgId, pinTo);
        issues = await savedSqlConnectionIssues(tx, orgId, config.org, latest, evalsYaml);
        tx.rollback();
      });
    } catch (err) {
      if (!(err instanceof TransactionRollbackError)) throw err;
    }
  }
  return { version: latest.version, issues: withIssueLines(files.orgYaml, issues) };
}
