// Org URL slugs, shared by the server (./create.ts) and the create
// form, which shows the default as a placeholder. Pure: safe in client code.

/** organizations_slug_check: DNS-label shaped, for routing by subdomain (11.23). */
export const ORG_SLUG_PATTERN = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** Slugs no org may take: they read as the product's own pages or hosts. */
export const RESERVED_SLUGS: ReadonlySet<string> = new Set([
  'default', 'admin', 'api', 'app', 'www', 'settings', 'login', 'signup', 'sign-in', 'sign-up', 'auth',
  'setup', 'mcp', 'help', 'support', 'status', 'billing', 'docs', 'new', 'org', 'orgs', 'organizations',
  'stackblitz', 'query', 'querynew',
  // App routes and common hosts, for routing by subdomain (11.23).
  'chat', 'dashboard', 'dashboards', 'share', 'workflows', 'usage', 'double-agent', 'brand-icon', 'decks',
  'mail', 'email', 'cdn', 'static', 'assets', 'public', 'files', 'staging', 'preview', 'dev', 'test',
]);

/** The default slug for an org name; '' when the name has no [a-z0-9] at all. */
export function slugifyOrgName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63)
    .replace(/-+$/, '');
}
