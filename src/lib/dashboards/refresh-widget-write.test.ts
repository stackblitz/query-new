import { describe, expect, it, vi } from 'vitest';

/**
 * A refresh's widget write (saveRefreshedWidget): dashboard_widgets has no org_id, so the write names the
 * widget's dashboard, and that dashboard only while it is in the dashboard's org. Runs drizzle's real query builder
 * against a client that records the statement; refresh-widget-write.db.test.ts runs it against Postgres.
 */

const sent = vi.hoisted(() => [] as { text: string; values: unknown[] }[]);
vi.mock('@/lib/db', async () => {
  const { drizzle } = await import('drizzle-orm/node-postgres');
  const client = {
    query: async (q: string | { text: string; values?: unknown[] }, values?: unknown[]) => {
      sent.push(typeof q === 'string' ? { text: q, values: values ?? [] } : { text: q.text, values: q.values ?? values ?? [] });
      return { rows: [], rowCount: 0, fields: [] };
    },
  };
  return { db: drizzle(client as never) };
});

const { saveRefreshedWidget } = await import('./refresh');

describe("a refresh's widget write", () => {
  it("names the widget, its dashboard, and that dashboard's org", async () => {
    sent.length = 0;
    await saveRefreshedWidget({ id: 'dash-a', orgId: 'org-a' }, 'widget-1', { config: { value: 1 } as never });
    expect(sent).toHaveLength(1);
    const [{ text, values }] = sent;
    expect(text).toMatch(/^update "app"\."dashboard_widgets" set /);
    const where = text.slice(text.indexOf(' where '));
    const param = (value: string) => `$${values.indexOf(value) + 1}`;
    expect(where).toContain(`"dashboard_widgets"."id" = ${param('widget-1')}`);
    expect(where).toContain(`"dashboard_widgets"."dashboard_id" = ${param('dash-a')}`);
    expect(where).toContain('"dashboard_widgets"."dashboard_id" in (select "id" from "app"."dashboards" where');
    expect(where).toContain(`"dashboards"."org_id" = ${param('org-a')}`);
  });
});
