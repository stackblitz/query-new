import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ADMIN_NAV, adminNavFor, hasAdminRole } from './nav';

describe('admin nav', () => {
  it('shows members nothing, and admins and owners every admin entry', () => {
    expect(adminNavFor('member')).toEqual([]);
    expect(adminNavFor('admin')).toEqual(ADMIN_NAV.filter((i) => i.minRole === 'admin'));
    expect(adminNavFor('owner')).toEqual([...ADMIN_NAV]);
  });

  it('shows admins the semantic layer editor', () => {
    expect(adminNavFor('admin').map((i) => i.href)).toContain('/settings/admin/semantic');
  });

  it('shows admins the config files, between the semantic layer and the history', () => {
    const hrefs = adminNavFor('admin').map((i) => i.href);
    expect(hrefs.indexOf('/settings/admin/files')).toBe(hrefs.indexOf('/settings/admin/semantic') + 1);
    expect(hrefs.indexOf('/settings/admin/history')).toBe(hrefs.indexOf('/settings/admin/files') + 1);
    expect(ADMIN_NAV.find((i) => i.href === '/settings/admin/files')?.label).toBe('Config files');
  });

  // Runs the cases of evals.yaml, so it follows the config files' pages.
  it('shows admins the Evals page, after Config history, and members nothing', () => {
    const hrefs = adminNavFor('admin').map((i) => i.href);
    expect(hrefs.indexOf('/settings/admin/evals')).toBe(hrefs.indexOf('/settings/admin/history') + 1);
    expect(ADMIN_NAV.find((i) => i.href === '/settings/admin/evals')).toEqual({ href: '/settings/admin/evals', label: 'Evals', minRole: 'admin' });
    expect(adminNavFor('member').map((i) => i.href)).not.toContain('/settings/admin/evals');
  });

  // Every org but the deployment's sets its sender up here.
  it('shows admins the Email page, after Secrets, whose keys it picks', () => {
    const hrefs = adminNavFor('admin').map((i) => i.href);
    expect(hrefs.indexOf('/settings/admin/email')).toBe(hrefs.indexOf('/settings/admin/secrets') + 1);
    expect(ADMIN_NAV.find((i) => i.href === '/settings/admin/email')).toEqual({ href: '/settings/admin/email', label: 'Email', minRole: 'admin' });
    expect(adminNavFor('member').map((i) => i.href)).not.toContain('/settings/admin/email');
  });

  // Warehouse became Databases, in its place; the old paths redirect.
  it('shows admins Databases where Warehouse was, and members nothing', async () => {
    const hrefs = adminNavFor('admin').map((i) => i.href);
    expect(hrefs.indexOf('/settings/admin/databases')).toBe(hrefs.indexOf('/settings/admin/connectors') + 1);
    expect(hrefs).not.toContain('/settings/admin/warehouse');
    expect(ADMIN_NAV.find((i) => i.href === '/settings/admin/databases')).toEqual({ href: '/settings/admin/databases', label: 'Databases', minRole: 'admin' });
    expect(adminNavFor('member')).toEqual([]);
  });

  // Deleting the org is the owners' alone.
  it('shows only owners the org deletion', () => {
    expect(adminNavFor('owner').map((i) => i.href)).toContain('/settings/admin/delete');
    expect(adminNavFor('admin').map((i) => i.href)).not.toContain('/settings/admin/delete');
  });

  // The whole org's data, so owners only.
  it('shows only owners the org export', () => {
    expect(adminNavFor('owner').map((i) => i.href)).toContain('/settings/admin/export');
    expect(adminNavFor('admin').map((i) => i.href)).not.toContain('/settings/admin/export');
  });

  it('ranks roles member < admin < owner', () => {
    expect(hasAdminRole('member', 'admin')).toBe(false);
    expect(hasAdminRole('admin', 'admin')).toBe(true);
    expect(hasAdminRole('admin', 'owner')).toBe(false);
    expect(hasAdminRole('owner', 'owner')).toBe(true);
    expect(hasAdminRole('owner', 'admin')).toBe(true);
  });

  it('has unique entries, and every page checks its own entry', () => {
    expect(new Set(ADMIN_NAV.map((i) => i.href)).size).toBe(ADMIN_NAV.length);
    for (const { href } of ADMIN_NAV) {
      const page = join(process.cwd(), 'src/app', href, 'page.tsx');
      expect(existsSync(page), page).toBe(true);
      expect(readFileSync(page, 'utf8')).toContain(`requireAdminPage('${href}')`);
    }
  });
});
