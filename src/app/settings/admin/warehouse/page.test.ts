import { describe, expect, it, vi } from 'vitest';

// Settings → Warehouse became Settings → Databases; both old paths land there.
const redirect = vi.hoisted(() => vi.fn((to: string) => { throw new Error(`NEXT_REDIRECT ${to}`); }));
vi.mock('next/navigation', () => ({ redirect }));

describe('the old Warehouse pages', () => {
  it.each([
    ['/settings/admin/warehouse', () => import('./page')],
    ['/settings/warehouse', () => import('../../warehouse/page')],
  ])('%s redirects to /settings/admin/databases', async (_path, load) => {
    const { default: Page } = await load();
    expect(() => Page()).toThrow('NEXT_REDIRECT /settings/admin/databases');
  });
});
