import { eq, sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import { runCrossOrg } from '@/lib/db/org-context';
import { dataSteps } from '@/lib/db/schema';
import type { StoredOrgConfigFiles } from '@/lib/org-config/loader';
import {
  legacyUnsetSqlPinTarget,
  orgConfigHistory,
  SAVE_LOCK_KEY,
  unsetSqlConnection,
  unsetSqlStaysOnDefault,
  type LegacyPinTarget,
  type OrgConfigTx,
} from '@/lib/org-config/store';
import { pinUnsetSavedSql, type PinnedCounts } from './pin-unset-saved-sql';

// Server-only: saved SQL with no connection runs on the org's
// default. That used to be always Snowflake, and a save that moves the
// default pins that SQL to the outgoing one (store.ts). Defaults moved
// before then (main's import, file editor and restore never checked the engine)
// were never pinned: main refused their unset SQL, and now it would run on
// the new engine in its Snowflake dialect. So, once per database, before this
// build runs any of it, that SQL is pinned to where it came from: the org's
// newest Snowflake default, while that id is still a Snowflake connection.
// Otherwise to an `unbound:snowflake:<id>` id that never resolves, so it keeps
// failing loudly instead of running on a database it wasn't written for
// (legacyUnsetSqlPinTarget has each case). A save before this has committed
// pins its org the same way first (store.ts).
//
// Once, not at every start: from then on, a default that moves is pinned by
// its save, and SQL saved on a non-Snowflake default records it.

/** The data_steps row of this step. */
export const PIN_OFF_SNOWFLAKE_DEFAULTS_STEP = 'dat-1739-pin-unset-saved-sql-off-snowflake-defaults';

export type PinOffSnowflakeDefaultsResult =
  | { status: 'already-done' }
  | { status: 'pinned'; orgs: number; pinned: PinnedCounts };

type OrgPinned = { orgId: string; defaultConnection: string; target: LegacyPinTarget; counts: PinnedCounts };

const ZERO: PinnedCounts = { artifacts: 0, widgets: 0, scheduledQueries: 0, scheduledQueryRuns: 0, workflowApps: 0 };

let done = false;

/**
 * Pins, in every org whose current default connection is not Snowflake (none,
 * one of another engine, or a config this build can't read), the saved SQL that
 * records no connection to legacyUnsetSqlPinTarget's id; leaves orgs on a
 * Snowflake default or the env fallback alone. One transaction under the org
 * config save lock: serialized with every save (whose pin reads the same
 * state) and with other replicas, and the data_steps row commits with the pins
 * or not at all. A rerun after that is a no-op. Throws on failure: nothing is
 * pinned, and unsetSavedSqlFollowsDefault stays false.
 */
export async function pinUnsetSavedSqlOffSnowflakeDefaults(): Promise<PinOffSnowflakeDefaultsResult> {
  // Logged once the transaction commits: a rolled-back pin pinned nothing.
  let perOrg: OrgPinned[] = [];
  const result = await runCrossOrg('the one-time pin of unset saved SQL spans every org', () =>
    db.transaction(async (tx): Promise<PinOffSnowflakeDefaultsResult> => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${SAVE_LOCK_KEY}))`);
      const [ran] = await tx.select({ name: dataSteps.name }).from(dataSteps).where(eq(dataSteps.name, PIN_OFF_SNOWFLAKE_DEFAULTS_STEP));
      if (ran) return { status: 'already-done' };

      // org-scope: every org's latest org.yaml, to find the ones whose default isn't Snowflake.
      const { rows } = await tx.execute<{ org_id: string; org_yaml: string | null; schema_version: number | null }>(sql`
        SELECT o.id AS org_id, v.org_yaml, v.schema_version
          FROM app.organizations o
          LEFT JOIN LATERAL (
            SELECT org_yaml, schema_version FROM app.org_config_versions
             WHERE org_id = o.id ORDER BY version DESC LIMIT 1
          ) v ON true`);
      const pinned = { ...ZERO };
      perOrg = [];
      for (const { org_id: orgId, org_yaml: orgYaml, schema_version: schemaVersion } of rows) {
        const files: StoredOrgConfigFiles | null = orgYaml === null ? null : { orgYaml, semanticYaml: '', knowledgeMd: '', schemaVersion: schemaVersion ?? 0 };
        // Only these orgs need their older versions read.
        if (unsetSqlStaysOnDefault(orgId, files)) continue;
        const target = legacyUnsetSqlPinTarget(orgId, files ? await orgConfigHistory(tx, orgId) : []);
        if (target === undefined) continue;
        const current = files ? unsetSqlConnection(orgId, files) : undefined;
        const counts = await pinUnsetSavedSql(tx, orgId, target.id);
        const total = Object.values(counts).reduce((a, b) => a + b, 0);
        if (total === 0) continue;
        for (const key of Object.keys(pinned) as (keyof PinnedCounts)[]) pinned[key] += counts[key];
        perOrg.push({ orgId, defaultConnection: current ? `"${current.id}" (${current.type})` : 'none', target, counts });
      }
      await tx.insert(dataSteps).values({ name: PIN_OFF_SNOWFLAKE_DEFAULTS_STEP, result: { orgs: perOrg.length, pinned } });
      return { status: 'pinned', orgs: perOrg.length, pinned };
    }),
  );
  done = true;
  if (result.status === 'pinned') {
    for (const { orgId, defaultConnection, target, counts } of perOrg) {
      const why =
        target.id === target.ranOn
          ? 'its last Snowflake default'
          : target.ranOn
            ? `its last Snowflake default "${target.ranOn}" is not a Snowflake connection now, so it never resolves`
            : 'no Snowflake default it ran on is known, so it never resolves';
      console.log(`[saved-sql] Org ${orgId}, default ${defaultConnection}: pinned unset saved SQL to "${target.id}" (${why}):`, JSON.stringify(counts));
    }
    console.log(
      `[saved-sql] One-time pin of unset saved SQL in orgs whose default isn't Snowflake: ${result.orgs} org(s),`,
      JSON.stringify(result.pinned),
    );
  }
  return result;
}

/**
 * Whether saved SQL with no connection may run on a default of another engine
 * than Snowflake: only once the one-time pin has committed, in this process or
 * another. Until then (it is still running, or it failed) such SQL is refused,
 * as main refused it: a refusal can be retried, while Snowflake SQL run on
 * another engine can return a same-named table's rows with no error. False
 * when the check itself fails, for the same reason. With `tx` (a save's), read
 * in that transaction, and a failed read throws: there false would make the
 * save pin SQL that already follows the default.
 */
export async function unsetSavedSqlFollowsDefault(tx?: OrgConfigTx): Promise<boolean> {
  if (done) return true;
  const read = async () => {
    const [ran] = await runCrossOrg('data_steps is deployment-level', () =>
      (tx ?? db).select({ name: dataSteps.name }).from(dataSteps).where(eq(dataSteps.name, PIN_OFF_SNOWFLAKE_DEFAULTS_STEP)),
    );
    done = Boolean(ran);
  };
  if (tx) {
    await read();
    return done;
  }
  try {
    await read();
  } catch (error) {
    console.error('[saved-sql] Could not read whether the one-time pin has run:', error instanceof Error ? error.message : error);
  }
  return done;
}

/** Tests only: forget that the step was seen to have run. */
export function resetPinOffSnowflakeDefaultsForTests(): void {
  done = false;
}
