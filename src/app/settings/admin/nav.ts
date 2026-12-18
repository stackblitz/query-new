import type { ProfileRole } from '@/lib/db/schema';

// Settings → Admin's pages: one entry per page, in nav order. A page added to
// the admin area adds its entry here; its page.tsx calls requireAdminPage with
// the same href, so the nav and the server-side check can't disagree.

export type AdminRole = Exclude<ProfileRole, 'member'>;

export interface AdminNavItem {
  href: string;
  label: string;
  /** The least role that sees the entry and may open the page. */
  minRole: AdminRole;
}

export const ADMIN_NAV: readonly AdminNavItem[] = [
  { href: '/settings/admin/company', label: 'Company & sign-in', minRole: 'admin' },
  { href: '/settings/admin/branding', label: 'Branding', minRole: 'admin' },
  { href: '/settings/admin/users', label: 'Users', minRole: 'admin' },
  { href: '/settings/admin/secrets', label: 'Secrets', minRole: 'admin' },
  { href: '/settings/admin/email', label: 'Email', minRole: 'admin' },
  { href: '/settings/admin/connectors', label: 'Connectors', minRole: 'admin' },
  { href: '/settings/admin/databases', label: 'Databases', minRole: 'admin' },
  { href: '/settings/admin/llm', label: 'LLM', minRole: 'admin' },
  { href: '/settings/admin/semantic', label: 'Semantic layer', minRole: 'admin' },
  { href: '/settings/admin/files', label: 'Config files', minRole: 'admin' },
  { href: '/settings/admin/history', label: 'Config history', minRole: 'admin' },
  { href: '/settings/admin/evals', label: 'Evals', minRole: 'admin' },
  { href: '/settings/admin/audit', label: 'Audit log', minRole: 'admin' },
  { href: '/settings/admin/query-history', label: 'Query history', minRole: 'admin' },
  { href: '/settings/admin/delete', label: 'Delete organization', minRole: 'owner' },
  { href: '/settings/admin/export', label: 'Export data', minRole: 'owner' },
  // Their own pages outside the area, each with its own admin check.
  { href: '/get-started', label: 'Guided setup', minRole: 'admin' },
  { href: '/settings/onboarding', label: 'Draft config', minRole: 'admin' },
  { href: '/usage', label: 'Usage', minRole: 'admin' },
];

const RANK: Record<ProfileRole, number> = { member: 0, admin: 1, owner: 2 };

export function hasAdminRole(role: ProfileRole, minRole: AdminRole): boolean {
  return RANK[role] >= RANK[minRole];
}

/** The entries `role` sees; none for a member. */
export function adminNavFor(role: ProfileRole): AdminNavItem[] {
  return ADMIN_NAV.filter((item) => hasAdminRole(role, item.minRole));
}
