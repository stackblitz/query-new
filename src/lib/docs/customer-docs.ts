import { readFile } from 'node:fs/promises';
import path from 'node:path';

// The docs/ pages org admins may read in the app: the repo is
// internal, so a link to it is a 404 for a customer. Only these are served,
// by slug, so no request names a path. A page added here must hold nothing
// deployment-specific (internal hosts, ops runbooks, secrets) and be traced into
// the standalone build (next.config.ts outputFileTracingIncludes). Links name
// a doc by file name, so docs/customer/ORG_CONFIG.md (the generated copy
// without pack-only connectors) is what a link to ORG_CONFIG.md opens. A
// leading ../ is allowed, so docs/customer/ pages link correctly on GitHub too.

export const CUSTOMER_DOCS = {
  'evals-yaml': { file: 'EVALS_YAML.md', title: 'evals.yaml' },
  'org-config': { file: 'customer/ORG_CONFIG.md', title: 'Org configuration' },
  'bigquery-setup': { file: 'customer/BIGQUERY_SETUP.md', title: 'BigQuery setup' },
} as const satisfies Record<string, { file: string; title: string }>;

export type CustomerDocSlug = keyof typeof CUSTOMER_DOCS;

export function isCustomerDocSlug(slug: string): slug is CustomerDocSlug {
  return Object.hasOwn(CUSTOMER_DOCS, slug);
}

export function customerDocHref(slug: CustomerDocSlug): string {
  return `/settings/admin/docs/${slug}`;
}

const SLUG_BY_FILE = new Map<string, CustomerDocSlug>(
  (Object.entries(CUSTOMER_DOCS) as [CustomerDocSlug, { file: string }][]).map(([slug, doc]) => [path.basename(doc.file), slug]),
);

/**
 * Where a link in a served doc goes: absolute URLs and in-page anchors as
 * written, a sibling doc that is served to its page, and null for anything
 * else (a doc that isn't served, a repo path), which is then shown as text.
 */
export function docLinkTarget(href: string | undefined): { href: string; external: boolean } | null {
  if (!href) return null;
  if (href.startsWith('#')) return { href, external: false };
  if (/^(https?:|mailto:)/i.test(href)) return { href, external: true };
  const match = /^(?:\.\.?\/)?([A-Za-z0-9_-]+\.md)(#[^#]*)?$/.exec(href);
  const slug = match ? SLUG_BY_FILE.get(match[1]) : undefined;
  return slug ? { href: customerDocHref(slug) + (match?.[2] ?? ''), external: false } : null;
}

// The app root comes in as an argument: file tracing reads a path built from
// process.cwd() as a glob and would ship all of docs/, internal pages included.
function docPath(root: string, file: string): string {
  return path.join(root, 'docs', file);
}

/** The doc's markdown, or null when `slug` isn't a served doc. */
export async function readCustomerDoc(slug: string): Promise<string | null> {
  if (!isCustomerDocSlug(slug)) return null;
  return readFile(docPath(process.cwd(), CUSTOMER_DOCS[slug].file), 'utf8');
}
