import { and, eq, sql, type AnyColumn, type SQL } from 'drizzle-orm';
import { db } from '@/lib/db';
import { organizations } from '@/lib/db/schema';

// A suspended org stops working on every entry point: signed-in
// requests leave it in resolveOrgId (./context), the scheduler skips it, and
// what acts in an org without a session (API tokens, Slack replies, share
// links) checks it here. Work admitted before then stops too: a
// run's claim and its checkpoint (src/lib/agent/zidane/run.ts) and the
// org-wide jobs check it.

/** Whether the org exists and is active. */
export async function isOrgActive(orgId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: organizations.id })
    .from(organizations)
    .where(and(eq(organizations.id, orgId), eq(organizations.status, 'active')))
    .limit(1);
  return Boolean(row);
}

/** {@link isOrgActive} as a condition on a query's own org column, so the lookup needs no extra round trip. */
export function orgActiveCondition(orgId: AnyColumn): SQL {
  return sql`exists (select 1 from ${organizations} where ${organizations.id} = ${orgId} and ${organizations.status} = 'active')`;
}
