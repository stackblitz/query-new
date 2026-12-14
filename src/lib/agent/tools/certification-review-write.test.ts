import { describe, expect, it, vi } from 'vitest';

/**
 * The certification review's pre-audit write (updateReviewOnRunDashboard): dashboard_certification_reviews
 * has no org_id, so the write names the run's dashboard, and that dashboard only while it is in the run's org. Runs
 * drizzle's real query builder against a client that records the statement and answers `rows`;
 * certification-widget-write.db.test.ts runs it against Postgres.
 */

const state = vi.hoisted(() => ({ sent: [] as { text: string; values: unknown[] }[], rows: [] as unknown[] }));
vi.mock('@/lib/db', async () => {
  const { drizzle } = await import('drizzle-orm/node-postgres');
  const client = {
    query: async (q: string | { text: string; values?: unknown[] }, values?: unknown[]) => {
      state.sent.push(typeof q === 'string' ? { text: q, values: values ?? [] } : { text: q.text, values: q.values ?? values ?? [] });
      return { rows: state.rows, rowCount: state.rows.length, fields: [] };
    },
  };
  return { db: drizzle(client as never) };
});

const { updateReviewOnRunDashboard } = await import('./certification');

describe("a certification review's write", () => {
  it("names the review, the run's dashboard, and the run's org", async () => {
    state.sent.length = 0;
    state.rows = [];
    await updateReviewOnRunDashboard('review-1', 'dash-a', 'org-a', { dashboardTitle: 'Revenue' });
    expect(state.sent).toHaveLength(1);
    const [{ text, values }] = state.sent;
    expect(text).toMatch(/^update "app"\."dashboard_certification_reviews" set /);
    const where = text.slice(text.indexOf(' where '));
    const param = (value: string) => `$${values.indexOf(value) + 1}`;
    expect(where).toContain(`"dashboard_certification_reviews"."id" = ${param('review-1')}`);
    expect(where).toContain(`"dashboard_certification_reviews"."dashboard_id" = ${param('dash-a')}`);
    expect(where).toContain('"dashboard_certification_reviews"."dashboard_id" in (select "id" from "app"."dashboards" where');
    expect(where).toContain(`"dashboards"."org_id" = ${param('org-a')}`);
  });

  it('says whether it wrote the review', async () => {
    state.rows = [];
    expect(await updateReviewOnRunDashboard('review-1', 'dash-a', 'org-a', { dashboardTitle: 'Revenue' })).toBe(false);
    state.rows = [{ id: 'review-1' }];
    expect(await updateReviewOnRunDashboard('review-1', 'dash-a', 'org-a', { dashboardTitle: 'Revenue' })).toBe(true);
  });
});
