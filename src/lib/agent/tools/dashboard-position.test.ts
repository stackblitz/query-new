import { describe, expect, it, vi } from 'vitest';

// dashboard.ts imports the db client; nothing here touches it.
vi.mock('@/lib/db', () => ({ db: {} }));

const { addDashboardWidgetSchema, dashboardTools, updateDashboardWidgetSchema } = await import('./dashboard');

// A fractional position was stored, and PATCH then refused every resize of the widget.
describe('a widget position given to the agent tools', () => {
  const add = (position: unknown) => addDashboardWidgetSchema.safeParse({ dashboard_id: 'd', type: 'kpi', title: 't', config: {}, position });
  const update = (position: unknown) => updateDashboardWidgetSchema.safeParse({ widget_id: 'w', position });

  it('is refused off the integer grid, on add and update', () => {
    for (const position of [{ x: 0.5, y: 0, w: 6, h: 4 }, { x: 0, y: 0, w: 6.5, h: 4 }, { x: 0, y: 0, w: 6, h: 3.2 }]) {
      for (const result of [add(position), update(position)]) {
        expect(result.success, JSON.stringify(position)).toBe(false);
        expect(result.error?.issues[0].path[0]).toBe('position');
      }
    }
  });

  it('is taken in grid cells', () => {
    const position = { x: 0, y: 2, w: 6, h: 4 };
    expect(add(position).data?.position).toEqual(position);
    expect(update(position).data?.position).toEqual(position);
  });

  it('is described to the model as integers', () => {
    for (const name of ['add_dashboard_widget', 'update_dashboard_widget']) {
      const tool = dashboardTools.find((t) => t.name === name)!;
      const position = (tool.input_schema.properties as unknown as Record<string, { properties: Record<string, { type: string }> }>).position;
      expect(Object.values(position.properties).map((p) => p.type)).toEqual(['integer', 'integer', 'integer', 'integer']);
    }
  });
});
