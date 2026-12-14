import { db } from '@/lib/db';
import { sql } from 'drizzle-orm';
import { advisoryLockKey } from './advisory-lock';
import { scheduledQueries, scheduledQueryChecks } from '@/lib/db/schema';
import { jobMirrorOf, type CheckRow } from '@/lib/scheduler/check-config';
import { planCheckWrites, type CheckWrites } from '@/lib/scheduler/checks-input';
import { NEW_ITEM_CONFIG, normalizeReportConfig } from '@/lib/scheduler/report-mode';
import { CreateBodySchema, checkReportRule, type CheckInput } from '@/lib/scheduler/scheduled-query-body';
import { DIALECTS } from '@/lib/warehouse/dialects';
import { checkReadOnlySql } from '@/lib/warehouse/read-only';
import { savedSqlDialect } from '@/lib/warehouse/saved-sql';
import type { SqlDialect } from '@/lib/warehouse/types';

export type ScheduledQueryRow = typeof scheduledQueries.$inferSelect;

export type CreateScheduledQueryResult =
  | { ok: true; scheduledQuery: ScheduledQueryRow; checks: CheckRow[] }
  | { ok: false; error: string };

/**
 * The refusal for SQL the scheduler would refuse when it runs (its connection's
 * read-only guard), by that engine's rules: Snowflake's would refuse
 * valid Postgres. Null when it passes. `checkSql`: every check query the request
 * stores. `reportSqlQuery` as stored (normalizeReportConfig's: trimmed, blank or
 * report mode off: null).
 */
export function readOnlySqlError({ checkSql, reportSqlQuery }: { checkSql: readonly string[]; reportSqlQuery?: string | null }, dialect: SqlDialect): string | null {
  if (checkSql.some((q) => !checkReadOnlySql(q, DIALECTS[dialect]).ok)) return 'Only SELECT queries are allowed';
  if (reportSqlQuery && !checkReadOnlySql(reportSqlQuery, DIALECTS[dialect]).ok) return 'Only SELECT queries are allowed in the report query';
  return null;
}

/**
 * Validate a new scheduled query and save it, active, for `owner` in the
 * owner's org, with its checks; the job row mirrors check #1. POST
 * /api/scheduled-queries and the agent's create_scheduled_query tool both
 * create through here, so they refuse the same bodies with the same messages.
 * A flat body is one check, 'Check 1'. `connectionId`: the connection its SQL
 * runs on (the agent's run's, W.8); without one, the org's default. `dialect`:
 * that connection's, when the caller has it; else read from the org's config.
 */
export async function createScheduledQuery(
  raw: unknown,
  owner: { userId: string; orgId: string; connectionId?: string; dialect?: SqlDialect },
): Promise<CreateScheduledQueryResult> {
  const parsed = CreateBodySchema.safeParse(raw);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0].message };
  const body = parsed.data;

  const checks: CheckInput[] = body.checks
    ? body.checks
    : [
        {
          label: 'Check 1',
          sqlQuery: body.sqlQuery,
          thresholdEnabled: body.thresholdEnabled ?? false,
          thresholdMetric: body.thresholdMetric,
          thresholdColumn: body.thresholdColumn,
          thresholdOperator: body.thresholdOperator,
          thresholdValue: body.thresholdValue,
          alertMessage: body.alertMessage,
          cronExpression: body.cronExpression,
          scheduleLabel: body.scheduleLabel,
          timezone: body.timezone,
        },
      ];
  // A flat body's check fields stay in: the mirror of check #1 overwrites them.
  const { checks: _checks, ...jobFields } = body;

  const reportError = checkReportRule(checks, !!body.reportSqlQuery?.trim());
  if (reportError) return { ok: false, error: reportError };

  const now = new Date();
  let inserts: CheckWrites['inserts'];
  try {
    ({ inserts } = planCheckWrites([], checks, now));
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Invalid schedule' };
  }
  // normalizeReportConfig trims reportSqlQuery (blank: null).
  const cfg = normalizeReportConfig(NEW_ITEM_CONFIG, { ...jobFields, thresholdEnabled: checks.some((c) => c.thresholdEnabled) });

  const dialect = owner.dialect ?? (await savedSqlDialect(owner.orgId, owner.connectionId));
  const sqlError = readOnlySqlError({ checkSql: checks.map((c) => c.sqlQuery), reportSqlQuery: cfg.reportSqlQuery }, dialect);
  if (sqlError) return { ok: false, error: sqlError };

  return db.transaction(async (tx) => {
    // Serialize all creators (API and agent) in this org before counting.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${advisoryLockKey(`scheduler:create:${owner.orgId}`)}::bigint)`);
    const [usage] = (await tx.execute(sql`SELECT count(*)::int AS total,
      count(*) FILTER (WHERE user_id = ${owner.userId})::int AS owned
      FROM app.scheduled_queries WHERE org_id = ${owner.orgId}`)).rows;
    // Include paused schedules so reactivation cannot bypass the quota.
    if (Number(usage.total) >= 500 || Number(usage.owned) >= 100) {
      return { ok: false as const, error: 'Schedule limit reached (100 per user per organization, 500 per organization)' };
    }
    const [sq] = await tx
      .insert(scheduledQueries)
      .values({
        ...jobFields,
        ...cfg,
        orgId: owner.orgId,
        userId: owner.userId,
        ...(owner.connectionId !== undefined && { connectionId: owner.connectionId }),
        isActive: true,
        ...jobMirrorOf({ ...inserts[0], lastRunAt: null }),
      } satisfies typeof scheduledQueries.$inferInsert)
      .returning();
    const rows = await tx
      .insert(scheduledQueryChecks)
      .values(inserts.map(({ id: _id, ...check }) => ({ ...check, scheduledQueryId: sq.id, orgId: sq.orgId })))
      .returning();
    return { ok: true as const, scheduledQuery: sq, checks: rows.sort((a, b) => a.position - b.position) };
  });
}
