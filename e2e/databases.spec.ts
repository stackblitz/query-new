import { test, expect, type Page } from '@playwright/test';
import { login } from './auth';

// Settings → Databases (W.10): add a Postgres database, test it and
// save it, end to end through the real form and save route. The test route is
// mocked, so no database has to be reachable; the save is real (org config,
// a typed secret stored as DB_<ID>_PASSWORD), and the database and its secret
// are deleted afterwards. Local-only, like chat.spec: needs a running dev
// server with a database, a saved org config (Company & sign-in),
// ENCRYPTION_SECRET for the typed secret, and an admin dev login.

const PASSED = {
  ok: true,
  checks: [
    { id: 'signIn', label: 'Sign in', status: 'pass', message: 'Signed in as e2e_reader.' },
    { id: 'readOnly', label: 'Read-only', status: 'pass', message: 'e2e_reader can only read.' },
  ],
};

async function listed(page: Page) {
  const res = await page.request.get('/api/admin/databases');
  expect(res.ok(), 'GET /api/admin/databases (is the dev login an admin?)').toBe(true);
  return (await res.json()) as { version: number | null; envFallback: boolean; connections: { id: string }[] };
}

test.describe('Settings → Databases (full-stack)', () => {
  test('adds, tests and saves a database', async ({ page }) => {
    await login(page);
    const before = await listed(page);
    test.skip(before.version === null, 'No org config is saved yet: save Company & sign-in first.');
    test.skip(before.envFallback, 'This org queries the SNOWFLAKE_* env: its first database must be that Snowflake account.');

    const label = `E2E Postgres ${Date.now()}`;
    const id = label.toLowerCase().replace(/[^a-z0-9]+/g, '_');
    const password = `e2e-${crypto.randomUUID()}`;
    const tests: unknown[] = [];
    await page.route('**/api/admin/databases/test-connection', async (route) => {
      tests.push(route.request().postDataJSON());
      await route.fulfill({ json: PASSED });
    });

    try {
      await page.goto('/settings/admin/databases/add-database');
      await page.getByRole('searchbox', { name: 'Search engines' }).fill('Supabase');
      await page.getByRole('list', { name: 'Engines' }).getByRole('button', { name: /PostgreSQL/ }).click();

      await page.getByLabel('Host', { exact: true }).fill('db.example.com');
      await page.getByLabel('Database', { exact: true }).fill('app');
      await page.getByLabel('User', { exact: true }).fill('e2e_reader');
      await page.getByLabel('Schemas', { exact: true }).fill('public,');
      await page.getByLabel('Password', { exact: true }).fill(password);
      await page.getByLabel('Label', { exact: true }).fill(label);
      await page.getByLabel('Description', { exact: true }).fill('E2E: live app tables.');
      // A first database without a description: the add asks for it.
      for (const other of await page.getByLabel(/^Description of /).all()) await other.fill('Described by the databases e2e.');
      await expect(page.getByLabel('id', { exact: true })).toHaveValue(id);

      const add = page.getByRole('button', { name: 'Add database' });
      await expect(add).toBeDisabled();
      await page.getByRole('button', { name: /Test connection/ }).click();
      await expect(page.getByText('Connection works.')).toBeVisible();
      expect(tests).toEqual([expect.objectContaining({ type: 'postgres', values: expect.not.objectContaining({ 'auth.secretRef': expect.anything() }), secrets: { 'auth.secretRef': password } })]);

      await add.click();
      await page.waitForURL(/\/settings\/admin\/databases$/);
      await expect(page.getByText(`Added "${label}".`)).toBeVisible();
      await expect(page.getByText(`What's in ${label}?`, { exact: false })).toBeVisible();
      await expect(page.getByRole('list', { name: 'Databases' }).getByText(label, { exact: true })).toBeVisible();
      await expect(page.locator('body')).not.toContainText(password);
    } finally {
      const after = await listed(page);
      if (after.connections.some((c) => c.id === id)) {
        const res = await page.request.delete(`/api/admin/databases/${id}?expectedVersion=${after.version}&deleteSecrets=1`, { headers: { origin: new URL(page.url()).origin } });
        expect(res.ok(), 'clean-up delete').toBe(true);
      }
    }
  });
});
