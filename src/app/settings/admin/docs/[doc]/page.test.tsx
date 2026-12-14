// @vitest-environment jsdom
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { PACK_INTEGRATIONS } from '@/lib/org-config/schema';

// Settings → Admin's docs pages: the admin gate first, then only
// an allowlisted doc, rendered with its links kept inside the app.

const requireAdminPage = vi.hoisted(() => vi.fn(async () => ({ email: 'admin@acme.com', orgId: 'o1', role: 'admin' })));
vi.mock('../../access', () => ({ requireAdminPage }));
vi.mock('next/navigation', () => ({
  notFound: vi.fn(() => {
    throw new Error('NEXT_NOT_FOUND');
  }),
}));

const { default: CustomerDocPage } = await import('./page');
const page = (doc: string) => CustomerDocPage({ params: Promise.resolve({ doc }) });

beforeEach(() => {
  requireAdminPage.mockClear();
});

describe('/settings/admin/docs/[doc]', () => {
  afterEach(() => {
    cleanup();
  });

  it('renders the evals.yaml docs, with a link to a doc that is not served as plain text', async () => {
    render(await page('evals-yaml'));
    expect(requireAdminPage).toHaveBeenCalled();
    expect(screen.getByRole('heading', { level: 1, name: /evals\.yaml/ })).toBeTruthy();
    expect(screen.getAllByRole('table').length).toBeGreaterThan(0);
    // EVALS.md is the repo's own harness doc, not served here: named, not linked.
    expect(document.body.textContent).toContain('(see EVALS.md)');
    expect(screen.queryByRole('link', { name: 'EVALS.md' })).toBeNull();
    expect(document.querySelector('a[href*="github.com"]')).toBeNull();
  });

  it('is not found for a doc outside the allowlist or a path', async () => {
    for (const doc of ['security', '..%2F..%2Fpackage.json', '../../../package.json']) {
      await expect(page(doc)).rejects.toThrow('NEXT_NOT_FOUND');
    }
  });

  it("doesn't read the doc for someone the admin gate turns away", async () => {
    requireAdminPage.mockRejectedValueOnce(new Error('NEXT_REDIRECT'));
    await expect(page('evals-yaml')).rejects.toThrow('NEXT_REDIRECT');
  });
});

// The org config reference is large and growing: render it once for
// these read-only tests, and find a cell by its exact text (what a cell's
// accessible name is) rather than getByRole, which computes the name of every
// cell in the doc per query.
describe('/settings/admin/docs/org-config', () => {
  beforeAll(async () => {
    render(await page('org-config'));
  });

  afterAll(() => {
    cleanup();
  });

  const cell = (field: string) => screen.getByText((_, el) => el?.textContent?.trim() === field, { selector: 'td' });

  it("links the org config docs' evals.yaml section to the served evals.yaml page", () => {
    expect(screen.getByRole('link', { name: 'EVALS_YAML.md' }).getAttribute('href')).toBe('/settings/admin/docs/evals-yaml');
    // The generated file's leading HTML comment isn't shown.
    expect(document.body.textContent).not.toContain('GENERATED');
  });

  it("keeps the org config docs' <placeholder> text", () => {
    const row = (field: string) => cell(field).closest('tr')?.textContent;
    expect(row('integrations.slack.signingSecretRef')).toContain('set the Request URL to <app URL>/api/slack/webhook/<org id> (shown on Settings');
    expect(row('org.displayName')).toContain('("Enter your <displayName> email")');
    expect(row('llm.baseUrl')).toContain('bedrock-runtime.<region>.amazonaws.com or bedrock-mantle.<region>.api.aws');
    expect(row('routingRules[].prefer')).toContain('"For <when>, use <cube> (<dimensions> × <metrics>), NOT <avoid> — <note>"');
    expect(document.body.textContent).toContain('"Reference Query — <question>"');
  });

  it("leaves a pack's own connectors out of the org config docs", () => {
    expect(cell('integrations.slack')).toBeTruthy();
    for (const text of [...Object.keys(PACK_INTEGRATIONS).map((key) => `integrations.${key}`), 'packs/']) {
      expect(document.body.textContent?.toLowerCase()).not.toContain(text.toLowerCase());
    }
  });
});
