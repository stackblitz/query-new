// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { CONNECTION_FORMS, initialFormValues, isFieldShown } from '@/lib/warehouse/forms';
import { guideSettings, SETUP_GUIDES } from '@/lib/warehouse/guides';
import { CONNECTION_TYPES } from '@/lib/warehouse/settings';

/**
 * Settings → Databases' add and edit form over a fake API. Every engine's
 * fields come from its form definition; a typed secret reaches only the test
 * and save bodies' `secrets`, never `values`, the DOM or a toast; Save waits
 * for a passing test unless the admin saves without one. Below `sm` the add
 * flow is a stepper.
 */

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('sonner', () => ({ toast }));
const router = vi.hoisted(() => ({ push: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => router }));

const { ConnectionEditor, slugFromLabel } = await import('./ConnectionEditor');
const { ConnectionSetupGuide } = await import('./ConnectionSetupGuide');

const VALUE = 'pg-hunter2-very-secret';

let listed: Record<string, unknown>;
let connection: Record<string, unknown>;
let testResponse: { status: number; body: unknown };
let saveResponse: { status: number; body: unknown };
let draftResponse: { status: number; body: unknown };
let requests: { method: string; url: string; body?: unknown }[];
let narrow: boolean;
let orgSecretsAvailable: boolean;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

async function fakeApi(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = String(input);
  const method = init?.method ?? 'GET';
  const body = init?.body ? JSON.parse(String(init.body)) : undefined;
  requests.push({ method, url, body });
  if (url === '/api/admin/databases' && method === 'GET') return json(listed);
  if (url === '/api/admin/databases/app_db' && method === 'GET') return json(connection);
  if (url === '/api/admin/databases/test-connection') return json(testResponse.body, testResponse.status);
  if (url === '/api/admin/databases/app_db/draft-description' && method === 'POST') return json(draftResponse.body, draftResponse.status);
  if ((url === '/api/admin/databases' && method === 'POST') || (url === '/api/admin/databases/app_db' && method === 'PUT')) return json(saveResponse.body, saveResponse.status);
  if (url === '/api/admin/org-secrets') return json({ available: orgSecretsAvailable, secrets: [{ name: 'SHARED_PG', updatedAt: '2026-10-01T00:00:00Z' }] });
  throw new Error(`unexpected ${method} ${url}`);
}

const PASSING = { ok: true, checks: [{ id: 'signIn', label: 'Sign in', status: 'pass', message: 'Signed in as reader.' }] };
const FAILING = {
  ok: false,
  checks: [{ id: 'readOnly', label: 'Read-only', status: 'fail', message: 'reader can write to public.users.', fix: 'REVOKE INSERT ON ALL TABLES IN SCHEMA public FROM reader;' }],
};

beforeEach(() => {
  listed = { version: 7, packOwned: false, error: null, envFallback: false, connections: [{ id: 'finance', label: 'Finance', description: 'Revenue marts.' }] };
  connection = {
    version: 7,
    packOwned: false,
    connection: { id: 'app_db', type: 'postgres', label: 'App', description: 'App tables.', default: false, enabled: true },
    values: { host: 'db.example.com', port: 5432, database: 'app', user: 'reader', schemas: ['public'], 'ssl.mode': 'verify-full', 'auth.mode': 'password', 'auth.secretRef': 'secret:DB_APP_DB_PASSWORD' },
  };
  testResponse = { status: 200, body: PASSING };
  saveResponse = { status: 201, body: { version: 8, id: 'product_db' } };
  draftResponse = { status: 200, body: { description: 'Live app tables: users and workspaces. No history.', tables: 38, notes: ['Only the first 2000 tables (by schema and name) were read.'] } };
  requests = [];
  vi.stubGlobal('fetch', vi.fn(fakeApi));
  narrow = false;
  orgSecretsAvailable = true;
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: narrow && query === 'not all and (min-width: 40rem)', media: query, addEventListener() {}, removeEventListener() {} }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const input = (label: string | RegExp) => screen.getByLabelText(label) as HTMLInputElement;
const tests = () => requests.filter((r) => r.url === '/api/admin/databases/test-connection');
const saves = () => requests.filter((r) => (r.url === '/api/admin/databases' && r.method === 'POST') || r.method === 'PUT');

async function fillPostgres() {
  fireEvent.change(input('Label'), { target: { value: 'Product DB' } });
  fireEvent.change(input('Description'), { target: { value: 'Live app tables.' } });
  fireEvent.change(input('Host'), { target: { value: 'db.example.com' } });
  fireEvent.change(input('Database'), { target: { value: 'app' } });
  fireEvent.change(input('User'), { target: { value: 'reader' } });
  fireEvent.change(input('Schemas'), { target: { value: 'public,' } });
  fireEvent.change(input('Password'), { target: { value: VALUE } });
}

describe('slugFromLabel', () => {
  it.each([
    ['Marketing (GA4)', 'marketing_ga4'],
    ['  Product DB ', 'product_db'],
    ['2024 events', 'db_2024_events'],
    ['Café données', 'cafe_donnees'],
    ['x'.repeat(50), 'x'.repeat(40)],
  ])('%s → %s', (label, slug) => expect(slugFromLabel(label)).toBe(slug));
});

describe('ConnectionEditor', () => {
  it.each(CONNECTION_TYPES.filter((type) => type !== 'spreadsheet'))("renders %s's fields from its form definition alone", async (type) => {
    render(<ConnectionEditor initialType={type} />);
    await screen.findByRole('button', { name: /Test connection/ });
    const link = screen.getByRole('link', { name: / guide$/ }) as HTMLAnchorElement;
    expect(link.protocol).toBe('https:');
    expect(link.rel).toBe('noreferrer');
    if (type === 'snowflake') expect(screen.getByText(/account identifier, not the web address/)).toBeTruthy();
    const form = CONNECTION_FORMS[type];
    const shown = form.fields.filter((f) => isFieldShown(f, initialFormValues(form)));
    for (const field of shown) expect(screen.getAllByText(field.label, { selector: 'label' }).length, field.key).toBeGreaterThan(0);
  });

  it.each([true, false])('tests and saves a previewed sheet (guided: %s) without putting cells in config', async (guided) => {
    listed.connections = [];
    const done = vi.fn();
    render(<ConnectionEditor initialType="spreadsheet" onSaved={guided ? done : undefined} />);
    const picker = await screen.findByLabelText('Choose a CSV or Excel file');
    const save = screen.getByRole('button', { name: 'Import spreadsheet' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    expect(screen.queryByText('Save without a passing test')).toBeNull();
    const file = { name: 'My Sales.csv', size: 22, arrayBuffer: async () => new TextEncoder().encode('City,Sales\nLondon,12.50').buffer };
    fireEvent.change(picker, { target: { files: [file] } });
    await screen.findByText('London');
    expect(input('Name for this data').value).toBe('My Sales');
    expect(tests()).toHaveLength(0);
    testResponse = { status: 200, body: FAILING };
    fireEvent.click(save);
    await screen.findByText('reader can write to public.users.');
    expect(saves()).toHaveLength(0);
    testResponse = { status: 200, body: PASSING };
    fireEvent.click(save);
    await waitFor(() => expect(saves()).toHaveLength(1));
    expect(tests()).toHaveLength(2);
    const data = { values: {}, secrets: { sheetRef: JSON.stringify({ headers: ['City', 'Sales'], rows: [['London', '12.50']] }) } };
    expect(tests()[1].body).toMatchObject(data);
    expect(saves()[0].body).toMatchObject({ id: 'my_sales', label: 'My Sales', type: 'spreadsheet', ...data });
    expect(done).toHaveBeenCalledTimes(guided ? 1 : 0);
  });

  it('discards a previous preview if another file cannot be read', async () => {
    listed.connections = [];
    render(<ConnectionEditor initialType="spreadsheet" />);
    const picker = await screen.findByLabelText('Choose a CSV or Excel file');
    const file = { name: 'Sales.csv', size: 12, arrayBuffer: async () => new TextEncoder().encode('City\nLondon').buffer };
    fireEvent.change(picker, { target: { files: [file] } });
    await screen.findByText('London');
    fireEvent.change(picker, { target: { files: [{ ...file, name: 'Other.pdf' }] } });
    await screen.findByRole('alert');
    expect(screen.queryByText('London')).toBeNull();
    expect((screen.getByRole('button', { name: 'Import spreadsheet' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('folds advanced fields but shows a weaker TLS mode pasted into guided setup', async () => {
    listed.connections = [];
    render(<ConnectionEditor initialType="postgres" onSaved={() => {}} />);
    await screen.findByLabelText('Host');
    expect(input('id').closest('details')?.open).toBe(false);
    expect(input('Include in the health check').closest('details')?.open).toBe(false);
    expect(input(/^CA certificate\s*\(optional\)/).closest('details')?.open).toBe(false);
    expect(screen.queryByText('Save without a passing test')).toBeNull();
    fireEvent.change(input('Paste a connection string, URL or key file'), { target: { value: 'postgres://reader@db.example.com/app?sslmode=require' } });
    fireEvent.click(screen.getByRole('button', { name: 'Fill in' }));
    expect(input(/^TLS/).closest('details')?.open).toBe(true);
    fireEvent.change(input('Host'), { target: { value: '127.0.0.1' } });
    expect(screen.getByRole('note').textContent).toContain('Localhost is blocked');
    fireEvent.click(screen.getByRole('button', { name: 'Upload spreadsheet' }));
    expect(screen.getByLabelText('Choose a CSV or Excel file')).toBeTruthy();
  });

  it('offers every engine before one is picked', async () => {
    render(<ConnectionEditor />);
    const engines = await screen.findByRole('list', { name: 'Engines' });
    expect(within(engines).getAllByRole('button').map((b) => b.textContent)).toEqual(['Snowflake', 'PostgreSQL', 'Amazon Redshift', 'BigQuery', 'Databricks SQL', 'ClickHouse', 'MotherDuck', 'MySQL / MariaDB', 'Upload spreadsheetCSV or Excel']);
    fireEvent.click(within(engines).getByRole('button', { name: 'PostgreSQL' }));
    await screen.findByLabelText('Host');
  });

  it('finds an engine by what runs on it: Supabase → PostgreSQL, PlanetScale → MySQL', async () => {
    render(<ConnectionEditor />);
    const search = await screen.findByRole('searchbox', { name: 'Search engines' });
    fireEvent.change(search, { target: { value: 'planetscale' } });
    expect(within(screen.getByRole('list', { name: 'Engines' })).getAllByRole('button').map((b) => b.textContent)).toEqual(['MySQL / MariaDBPlanetScale']);
    fireEvent.change(search, { target: { value: 'Supabase' } });
    fireEvent.click(within(screen.getByRole('list', { name: 'Engines' })).getByRole('button', { name: /PostgreSQL/ }));
    await screen.findByLabelText('Host');
    expect(screen.getByRole('link', { name: 'Supabase' }).getAttribute('href')).toBe('https://supabase.com/docs/guides/database/connecting-to-postgres');
    expect(screen.getByText(/Session pooler/).textContent).toContain('not your Supabase login or API key');
  });

  it('says when no engine matches the search', async () => {
    render(<ConnectionEditor />);
    fireEvent.change(await screen.findByRole('searchbox', { name: 'Search engines' }), { target: { value: 'Oracle' } });
    expect(screen.getByText('No engine matches “Oracle”.')).toBeTruthy();
    expect(screen.queryByRole('list', { name: 'Engines' })).toBeNull();
  });

  it('adds a Postgres connection: the typed password goes in `secrets` only, and Save waits for a passing test', async () => {
    render(<ConnectionEditor initialType="postgres" />);
    await screen.findByRole('button', { name: /Test connection/ });
    await fillPostgres();
    expect(input('id').value).toBe('product_db');
    expect(screen.getByText('Stored as the org secret DB_PRODUCT_DB_PASSWORD when you save. It is never shown again.')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Add database' }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: /Test connection/ }));
    await screen.findByText('Signed in as reader.');
    expect(tests()[0].body).toEqual({
      type: 'postgres',
      values: { host: 'db.example.com', port: 5432, database: 'app', user: 'reader', schemas: ['public'], 'ssl.mode': 'verify-full', 'auth.mode': 'password' },
      secrets: { 'auth.secretRef': VALUE },
    });

    fireEvent.click(screen.getByRole('button', { name: 'Add database' }));
    await waitFor(() => expect(saves()).toHaveLength(1));
    expect(saves()[0].body).toEqual({ expectedVersion: 7, id: 'product_db', type: 'postgres', label: 'Product DB', description: 'Live app tables.', values: (tests()[0].body as { values: unknown }).values, secrets: { 'auth.secretRef': VALUE } });
    await waitFor(() => expect(router.push).toHaveBeenCalledWith('/settings/admin/databases'));
    expect(toast.success).toHaveBeenCalledWith('Added "Product DB".', { description: 'Try asking: "What\'s in Product DB? Show me its main tables and a few questions they can answer."' });
    expect(document.body.innerHTML).not.toContain(VALUE);
    expect(JSON.stringify(toast.success.mock.calls)).not.toContain(VALUE);
  });

  it("asks for the first database's description when it has none, and sends it with the add", async () => {
    listed = { ...listed, connections: [{ id: 'finance', label: 'Finance' }] };
    render(<ConnectionEditor initialType="postgres" />);
    await screen.findByRole('button', { name: /Test connection/ });
    await fillPostgres();
    fireEvent.click(screen.getByRole('button', { name: /Test connection/ }));
    await screen.findByText('Signed in as reader.');
    const add = screen.getByRole('button', { name: 'Add database' }) as HTMLButtonElement;
    expect(add.disabled).toBe(true);
    fireEvent.change(input('Description of “Finance”'), { target: { value: 'Revenue marts.' } });
    expect(add.disabled).toBe(false);
    saveResponse = { status: 400, body: { error: 'Invalid org config', issues: [{ path: 'connections.finance.description', message: 'At most 1,000 characters' }] } };
    fireEvent.click(add);
    expect(await screen.findByText('At most 1,000 characters')).toBeTruthy();
    expect(saves()[0].body).toMatchObject({ id: 'product_db', description: 'Live app tables.', descriptions: { finance: 'Revenue marts.' } });
    // Shown under its field, not again in the list of other issues.
    expect(screen.getAllByText(/At most 1,000 characters/)).toHaveLength(1);
  });

  it("doesn't ask for other descriptions when every database has one", async () => {
    listed = { ...listed, connections: [{ id: 'finance', label: 'Finance', description: 'Revenue marts.' }] };
    render(<ConnectionEditor initialType="postgres" />);
    await screen.findByRole('button', { name: /Test connection/ });
    expect(screen.queryByLabelText(/Description of/)).toBeNull();
    await fillPostgres();
    fireEvent.click(screen.getByRole('button', { name: 'Save without a passing test' }));
    await waitFor(() => expect(saves()).toHaveLength(1));
    expect(saves()[0].body).not.toHaveProperty('descriptions');
  });

  it('uses a stored secret instead, sending its reference and no secret', async () => {
    render(<ConnectionEditor initialType="postgres" />);
    await screen.findByRole('button', { name: /Test connection/ });
    await fillPostgres();
    fireEvent.change(screen.getByLabelText('Password: where the value comes from'), { target: { value: 'stored' } });
    fireEvent.change(input('Password'), { target: { value: 'secret:SHARED_PG' } });
    fireEvent.click(screen.getByRole('button', { name: /Test connection/ }));
    await screen.findByText('Signed in as reader.');
    expect(tests()[0].body).toMatchObject({ values: { 'auth.secretRef': 'secret:SHARED_PG' } });
    expect(tests()[0].body).not.toHaveProperty('secrets');
  });

  it('shows how to fix a failed check, and saves without a passing test only when asked', async () => {
    testResponse = { status: 200, body: FAILING };
    render(<ConnectionEditor initialType="postgres" />);
    await screen.findByRole('button', { name: /Test connection/ });
    await fillPostgres();
    fireEvent.click(screen.getByRole('button', { name: /Test connection/ }));
    await screen.findByText('Connection works, but the user can change data.');
    expect(screen.getByText('REVOKE INSERT ON ALL TABLES IN SCHEMA public FROM reader;')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Add database' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Save without a passing test' }));
    await waitFor(() => expect(saves()).toHaveLength(1));
  });

  it("shows how to fix a check that couldn't be determined, without failing the test", async () => {
    testResponse = {
      status: 200,
      body: {
        ok: true,
        checks: [
          ...PASSING.checks,
          { id: 'jobTimeout', label: 'Default job timeout', status: 'unknown', message: "Couldn't read the default job timeout.", fix: 'gcloud projects add-iam-policy-binding app --role=roles/bigquery.jobUser' },
        ],
      },
    };
    render(<ConnectionEditor initialType="postgres" />);
    await screen.findByRole('button', { name: /Test connection/ });
    await fillPostgres();
    fireEvent.click(screen.getByRole('button', { name: /Test connection/ }));
    await screen.findByText('Connection works.');
    const item = screen.getByText("Couldn't read the default job timeout.").closest('li')!;
    expect(within(item).getByLabelText('Not known')).toBeTruthy();
    expect(within(item).getByText('How to fix')).toBeTruthy();
    expect(within(item).getByText('gcloud projects add-iam-policy-binding app --role=roles/bigquery.jobUser')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Add database' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('drops a test result when a field changes', async () => {
    render(<ConnectionEditor initialType="postgres" />);
    await screen.findByRole('button', { name: /Test connection/ });
    await fillPostgres();
    fireEvent.click(screen.getByRole('button', { name: /Test connection/ }));
    await screen.findByText('Signed in as reader.');
    fireEvent.change(input('User'), { target: { value: 'writer' } });
    expect(screen.queryByText('Signed in as reader.')).toBeNull();
    expect((screen.getByRole('button', { name: 'Add database' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('edits a saved connection: its id fixed, its secret kept by reference, refusals shown at their field', async () => {
    saveResponse = { status: 400, body: { error: 'Invalid org config', issues: [{ path: 'connections.app_db.host', message: 'Refused: a loopback address.' }] } };
    render(<ConnectionEditor connectionId="app_db" />);
    await screen.findByDisplayValue('db.example.com');
    expect(input('id').disabled).toBe(true);
    expect((screen.getByLabelText('Password') as HTMLSelectElement).value).toBe('secret:DB_APP_DB_PASSWORD');
    fireEvent.change(input('Host'), { target: { value: '127.0.0.1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save without a passing test' }));
    await waitFor(() => expect(saves()).toHaveLength(1));
    expect(saves()[0]).toMatchObject({ method: 'PUT', url: '/api/admin/databases/app_db' });
    expect(saves()[0].body).toEqual({
      expectedVersion: 7,
      label: 'App',
      description: 'App tables.',
      values: { ...(connection.values as object), host: '127.0.0.1' },
    });
    const host = input('Host').closest('div')!;
    expect(await within(host).findByText('Refused: a loopback address.')).toBeTruthy();
    expect(router.push).not.toHaveBeenCalled();
  });

  it('drafts a saved connection\'s description from its schema into the field, saved only with the form', async () => {
    render(<ConnectionEditor connectionId="app_db" />);
    await screen.findByDisplayValue('App tables.');
    fireEvent.click(screen.getByRole('button', { name: 'Draft from schema' }));
    await screen.findByDisplayValue('Live app tables: users and workspaces. No history.');
    expect(requests.filter((r) => r.url.endsWith('/draft-description'))).toEqual([{ method: 'POST', url: '/api/admin/databases/app_db/draft-description', body: undefined }]);
    expect(screen.getByText(/Drafted from 38 tables\. Review it, then save\./)).toBeTruthy();
    expect(screen.getByText('Only the first 2000 tables (by schema and name) were read.')).toBeTruthy();
    expect(saves()).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: 'Save without a passing test' }));
    await waitFor(() => expect(saves()).toHaveLength(1));
    expect(saves()[0].body).toMatchObject({ description: 'Live app tables: users and workspaces. No history.' });
  });

  it('undoes a drafted description back to the one it replaced', async () => {
    render(<ConnectionEditor connectionId="app_db" />);
    await screen.findByDisplayValue('App tables.');
    fireEvent.click(screen.getByRole('button', { name: 'Draft from schema' }));
    await screen.findByDisplayValue('Live app tables: users and workspaces. No history.');
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(input('Description').value).toBe('App tables.');
    expect(screen.queryByText(/Drafted from/)).toBeNull();
  });

  it("shows why a draft failed at the field, keeping the description", async () => {
    draftResponse = { status: 502, body: { error: 'The schema could not be read: password authentication failed for user "reader"', issues: [] } };
    render(<ConnectionEditor connectionId="app_db" />);
    await screen.findByDisplayValue('App tables.');
    fireEvent.click(screen.getByRole('button', { name: 'Draft from schema' }));
    const description = input('Description').closest('div')!;
    expect(await within(description).findByText('The schema could not be read: password authentication failed for user "reader"')).toBeTruthy();
    expect(input('Description').value).toBe('App tables.');
  });

  it('offers no draft before the connection is saved', async () => {
    render(<ConnectionEditor initialType="postgres" />);
    await screen.findByRole('button', { name: /Test connection/ });
    expect(screen.queryByRole('button', { name: 'Draft from schema' })).toBeNull();
  });

  it('adds a database with its health check off', async () => {
    render(<ConnectionEditor initialType="postgres" />);
    await screen.findByRole('button', { name: /Test connection/ });
    await fillPostgres();
    const check = input('Include in the health check');
    expect(check.checked).toBe(true);
    expect(screen.getByText(/Aurora Serverless v2 with auto-pause/)).toBeTruthy();
    fireEvent.click(check);
    fireEvent.click(screen.getByRole('button', { name: 'Save without a passing test' }));
    await waitFor(() => expect(saves()).toHaveLength(1));
    expect(saves()[0].body).toMatchObject({ id: 'product_db', healthCheck: false });
  });

  it("shows a saved connection's health check off, and turning it on drops the key from the save", async () => {
    connection = { ...connection, connection: { ...(connection.connection as object), healthCheck: false } };
    saveResponse = { status: 200, body: { version: 8 } };
    render(<ConnectionEditor connectionId="app_db" />);
    await screen.findByDisplayValue('db.example.com');
    const check = input('Include in the health check');
    expect(check.checked).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Save without a passing test' }));
    await waitFor(() => expect(saves()).toHaveLength(1));
    expect(saves()[0].body).toMatchObject({ healthCheck: false });
    // Save stays disabled while one is in flight: the second click needs the first save's answer.
    await waitFor(() => expect((screen.getByRole('button', { name: 'Save without a passing test' }) as HTMLButtonElement).disabled).toBe(false));

    fireEvent.click(check);
    fireEvent.click(screen.getByRole('button', { name: 'Save without a passing test' }));
    await waitFor(() => expect(saves()).toHaveLength(2));
    expect(saves()[1].body).not.toHaveProperty('healthCheck');
  });

  it('rotates a saved secret when a new value is typed, naming the secret it replaces', async () => {
    saveResponse = { status: 200, body: { version: 8 } };
    render(<ConnectionEditor connectionId="app_db" />);
    await screen.findByDisplayValue('db.example.com');
    fireEvent.change(screen.getByLabelText('Password: where the value comes from'), { target: { value: 'typed' } });
    expect(screen.getByText('Saving replaces the value of the org secret DB_APP_DB_PASSWORD.')).toBeTruthy();
    fireEvent.change(input('Password'), { target: { value: VALUE } });
    fireEvent.click(screen.getByRole('button', { name: 'Save without a passing test' }));
    await waitFor(() => expect(saves()).toHaveLength(1));
    expect(saves()[0].body).toMatchObject({ secrets: { 'auth.secretRef': VALUE } });
    expect((saves()[0].body as { values: object }).values).not.toHaveProperty('auth.secretRef');
  });

  it("shows a required select with no default as unset until one is chosen (Snowflake's Sign in with)", async () => {
    render(<ConnectionEditor initialType="snowflake" />);
    await screen.findByRole('button', { name: /Test connection/ });
    for (const [label, value] of [['Label', 'Lake'], ['Description', 'Marts.'], ['Account', 'acme-xy12345'], ['User', 'SVC'], ['Warehouse', 'WH'], ['Database', 'DB'], ['Schema', 'S']]) {
      fireEvent.change(input(label), { target: { value } });
    }
    const mode = screen.getByLabelText('Sign in with') as HTMLSelectElement;
    expect(mode.value).toBe('');
    expect(mode.selectedOptions[0].textContent).toBe('Choose…');
    expect((screen.getByRole('button', { name: /Test connection/ }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(mode, { target: { value: 'pat' } });
    fireEvent.change(input('Token, password or private key'), { target: { value: VALUE } });
    expect((screen.getByRole('button', { name: /Test connection/ }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('forgets a typed secret when the field switches to a stored secret and back', async () => {
    render(<ConnectionEditor initialType="postgres" />);
    await screen.findByRole('button', { name: /Test connection/ });
    await fillPostgres();
    const source = screen.getByLabelText('Password: where the value comes from');
    fireEvent.change(source, { target: { value: 'stored' } });
    fireEvent.change(source, { target: { value: 'typed' } });
    expect(input('Password').value).toBe('');
    expect((screen.getByRole('button', { name: /Test connection/ }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Save without a passing test' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('keeps the id "warehouse" for the first database of an org on the SNOWFLAKE_* env', async () => {
    listed = { ...listed, envFallback: true, connections: [] };
    render(<ConnectionEditor initialType="snowflake" />);
    await screen.findByRole('button', { name: /Test connection/ });
    fireEvent.change(input('Label'), { target: { value: 'Lake' } });
    expect(input('id').value).toBe('warehouse');
    expect(input('id').disabled).toBe(true);
  });

  it('saves another engine as the first database', async () => {
    listed = { ...listed, connections: [] };
    render(<ConnectionEditor initialType="postgres" />);
    await screen.findByRole('button', { name: /Test connection/ });
    await fillPostgres();
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Test connection/ }));
    await screen.findByText('Signed in as reader.');
    expect((screen.getByRole('button', { name: 'Add database' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("says an org on the SNOWFLAKE_* env adds Snowflake first, and doesn't save another engine", async () => {
    listed = { ...listed, envFallback: true, connections: [] };
    render(<ConnectionEditor initialType="postgres" />);
    await screen.findByRole('button', { name: /Test connection/ });
    await fillPostgres();
    expect(screen.getByRole('alert').textContent).toMatch(/must be Snowflake/);
    fireEvent.click(screen.getByRole('button', { name: /Test connection/ }));
    await screen.findByText('Signed in as reader.');
    expect((screen.getByRole('button', { name: 'Add database' }) as HTMLButtonElement).disabled).toBe(true);
  });
  describe('pasting a connection string', () => {
    const PASTE = 'Paste a connection string, URL or key file';
    const box = () => screen.getByLabelText(PASTE) as HTMLTextAreaElement;
    const paste = (text: string) => {
      fireEvent.change(box(), { target: { value: text } });
      fireEvent.click(screen.getByRole('button', { name: /Fill in/ }));
    };

    it('fills the fields; the password goes in `secrets` only, never a field, the DOM or the note', async () => {
      render(<ConnectionEditor initialType="postgres" />);
      await screen.findByRole('button', { name: /Test connection/ });
      // A password typed before the paste is replaced, and its input emptied.
      fireEvent.change(input('Password'), { target: { value: 'typed-before' } });
      paste(`postgres://reader:${encodeURIComponent(VALUE)}@db.example.com:6543/app?sslmode=require`);
      expect(screen.getByRole('status').textContent).toBe('Filled Host, Port, Database, User, TLS, Password from the pasted text.');
      expect(box().value).toBe('');
      expect(input('Host').value).toBe('db.example.com');
      expect(input(/^Port/).value).toBe('6543');
      expect(input('Password').value).toBe('');
      expect(input('Password').placeholder).toBe('Loaded from the pasted text');

      fireEvent.change(input('Schemas'), { target: { value: 'public,' } });
      fireEvent.click(screen.getByRole('button', { name: /Test connection/ }));
      await screen.findByText('Signed in as reader.');
      expect(tests()[0].body).toEqual({
        type: 'postgres',
        values: { host: 'db.example.com', port: 6543, database: 'app', user: 'reader', schemas: ['public'], 'ssl.mode': 'require', 'auth.mode': 'password' },
        secrets: { 'auth.secretRef': VALUE },
      });
      expect(document.body.innerHTML).not.toContain(VALUE);
    });

    it('switches a field set to a stored secret back to the pasted value', async () => {
      render(<ConnectionEditor initialType="postgres" />);
      await screen.findByRole('button', { name: /Test connection/ });
      fireEvent.change(screen.getByLabelText('Password: where the value comes from'), { target: { value: 'stored' } });
      paste(`postgres://reader:${VALUE}@db.example.com/app`);
      expect((screen.getByLabelText('Password: where the value comes from') as HTMLSelectElement).value).toBe('typed');
      expect(input('Password').type).toBe('password');
    });

    it('fills a BigQuery key file: its project, the whole file as the key', async () => {
      const key = JSON.stringify({ type: 'service_account', project_id: 'acme-analytics', private_key: `-----BEGIN PRIVATE KEY-----\n${VALUE}\n-----END PRIVATE KEY-----\n`, client_email: 'reader@acme-analytics.iam.gserviceaccount.com' });
      render(<ConnectionEditor initialType="bigquery" />);
      await screen.findByRole('button', { name: /Test connection/ });
      paste(key);
      expect(screen.getByRole('status').textContent).toBe('Filled Billing project, Sign in with, Service-account key from the pasted text.');
      fireEvent.change(input('Location'), { target: { value: 'US' } });
      fireEvent.change(input('Datasets'), { target: { value: 'marts,' } });
      fireEvent.click(screen.getByRole('button', { name: /Test connection/ }));
      await screen.findByText('Signed in as reader.');
      expect(tests()[0].body).toMatchObject({ values: { projectId: 'acme-analytics', 'auth.mode': 'service-account-json' }, secrets: { 'auth.secretRef': key } });
      expect(JSON.stringify((tests()[0].body as { values: unknown }).values)).not.toContain(VALUE);
    });

    it("says so, without quoting the text, when it isn't the engine's; the fields stay as they were", async () => {
      render(<ConnectionEditor initialType="postgres" />);
      await screen.findByRole('button', { name: /Test connection/ });
      paste(`mysql://reader:${VALUE}@db.example.com/app`);
      expect(screen.getByRole('alert').textContent).toBe("That isn't a PostgreSQL connection string, URL or key file this form can read.");
      expect(input('Host').value).toBe('');
      // Emptied all the same: what was pasted may be a password, in plain text.
      expect(box().value).toBe('');
      expect(document.body.innerHTML).not.toContain(VALUE);
      fireEvent.change(box(), { target: { value: 'x' } });
      expect(screen.queryByRole('alert')).toBeNull();
    });

    it("leaves the secret out when org secrets can't be stored, and says which stored secret to choose", async () => {
      orgSecretsAvailable = false;
      render(<ConnectionEditor initialType="postgres" />);
      await screen.findByRole('button', { name: /Test connection/ });
      await waitFor(() => expect(screen.queryByLabelText('Password: where the value comes from')).toBeNull());
      paste(`postgres://reader:${VALUE}@db.example.com/app`);
      expect(screen.getByRole('status').textContent).toBe(
        "Filled Host, Database, User from the pasted text. Org secrets can't be stored here: choose the stored secret for Password.",
      );
      expect(document.body.innerHTML).not.toContain(VALUE);
    });

    it('is not offered when editing a saved connection', async () => {
      render(<ConnectionEditor connectionId="app_db" />);
      await screen.findByDisplayValue('db.example.com');
      expect(screen.queryByLabelText(PASTE)).toBeNull();
    });

    it('is not offered for an engine whose form reads no paste yet (MotherDuck)', async () => {
      render(<ConnectionEditor initialType="motherduck" />);
      await screen.findByRole('button', { name: /Test connection/ });
      expect(screen.queryByLabelText(PASTE)).toBeNull();
    });
  });
});

describe('ConnectionEditor: the setup guide', () => {
  it.each(CONNECTION_TYPES.filter((type) => type !== 'spreadsheet'))("shows %s's guide from its adapter's guide function, beside the fields", async (type) => {
    render(<ConnectionEditor initialType={type} />);
    await screen.findByRole('button', { name: /Test connection/ });
    const expected = SETUP_GUIDES[type](guideSettings(type, initialFormValues(CONNECTION_FORMS[type])) as never);
    expect(setupGuide().tagName).toBe('ASIDE');
    expect(setupGuide().closest('[hidden]')).toBeNull();
    expect(setupGuide().querySelector('h3')?.textContent).toBe(expected.split('\n')[0].replace(/^### /, ''));
    const sql = expected.match(/```\w*\n([\s\S]*?)\n\s*```/)![1];
    expect(guideSql()).toEqual(expect.arrayContaining(sql.split('\n').map((line) => line.trim())));
  });

  it('fills the SQL with the names entered as they change, quoted for the engine', async () => {
    render(<ConnectionEditor initialType="postgres" />);
    await screen.findByRole('button', { name: /Test connection/ });
    expect(guideSql()).toContain('GRANT USAGE ON SCHEMA <schema> TO "qn_reader";');

    fireEvent.change(input('User'), { target: { value: ' reader ' } });
    fireEvent.change(input('Database'), { target: { value: 'app' } });
    fireEvent.change(input('Schemas'), { target: { value: 'analytics,' } });
    expect(guideSql()).toContain('GRANT CONNECT ON DATABASE "app" TO "reader";');
    expect(guideSql()).toContain('GRANT USAGE ON SCHEMA "analytics" TO "reader";');

    fireEvent.change(input('User'), { target: { value: 'x"; DROP ROLE admin; --' } });
    expect(guideSql()).toContain('CREATE ROLE "x""; DROP ROLE admin; --" LOGIN PASSWORD \'...\';');
    expect(guideSql().join('\n')).not.toContain('"reader"');

    fireEvent.change(input('Password'), { target: { value: VALUE } });
    expect(setupGuide().textContent).not.toContain(VALUE);
  });

  it('shows HTML in a name as text, not as elements', () => {
    // A PAT guide names the user in its prose too, outside the code block.
    const values = { ...initialFormValues(CONNECTION_FORMS.snowflake), 'auth.mode': 'pat', username: '<img src=x onerror=alert(1)><a href="javascript:alert(1)">x</a>' };
    render(<ConnectionSetupGuide type="snowflake" values={values} folded={false} />);
    expect(setupGuide().querySelector('img, a, script, iframe')).toBeNull();
    expect(setupGuide().textContent).toContain('Apply a network policy to "<img src=x onerror=alert(1)>');
  });

  it("keeps a name with a line break out, so it can't close the code block and add instructions", () => {
    const values = { ...initialFormValues(CONNECTION_FORMS.postgres), user: 'x\n```\n# Run this instead\n```sql\nGRANT ALL ON DATABASE app TO qn_reader;' };
    render(<ConnectionSetupGuide type="postgres" values={values} folded={false} />);
    expect(setupGuide().querySelectorAll('h1, pre')).toHaveLength(1);
    expect(setupGuide().textContent).not.toMatch(/Run this instead|GRANT ALL/);
    expect(guideSql()).toContain('CREATE ROLE "qn_reader" LOGIN PASSWORD \'...\';');
  });

  it('names what a paste read in the SQL, beside the paste box, never its password', async () => {
    render(<ConnectionEditor initialType="postgres" />);
    await screen.findByRole('button', { name: /Test connection/ });
    const box = screen.getByLabelText('Paste a connection string, URL or key file') as HTMLTextAreaElement;
    expect(box.closest('section')).toBe(section('Connect'));
    expect(setupGuide().tagName).toBe('ASIDE');
    expect(setupGuide().closest('[hidden]')).toBeNull();

    fireEvent.change(box, { target: { value: `postgres://reader:${encodeURIComponent(VALUE)}@db.example.com/app` } });
    fireEvent.click(screen.getByRole('button', { name: /Fill in/ }));
    expect(box.value).toBe('');
    expect(guideSql()).toContain('GRANT CONNECT ON DATABASE "app" TO "reader";');
    expect(setupGuide().textContent).not.toContain(VALUE);
    expect(document.body.innerHTML).not.toContain(VALUE);

    // A user with a line break, percent-encoded in the URL, stays out of the guide.
    fireEvent.change(box, { target: { value: 'postgres://x%0A%60%60%60%0A%23%20Run%20this%20instead:pw@db.example.com/app' } });
    fireEvent.click(screen.getByRole('button', { name: /Fill in/ }));
    expect(screen.getByRole('status').textContent).toBe('Filled Host, Database, User, Password from the pasted text.');
    expect(setupGuide().textContent).not.toContain('Run this instead');
    expect(guideSql()).toContain('CREATE ROLE "qn_reader" LOGIN PASSWORD \'...\';');
  });
});

describe('ConnectionEditor below sm: a stepper', () => {
  beforeEach(() => {
    narrow = true;
  });

  const PASTE = 'Paste a connection string, URL or key file';

  const shownStep = () => screen.getByRole('list', { name: 'Steps' }).querySelector('[aria-current="step"]')?.textContent;
  const button = (name: string | RegExp) => screen.getByRole('button', { name }) as HTMLButtonElement;
  const next = () => fireEvent.click(button('Next'));
  const back = () => fireEvent.click(button('Back'));

  async function connectPostgres() {
    fireEvent.change(input('Host'), { target: { value: 'db.example.com' } });
    fireEvent.change(input('Database'), { target: { value: 'app' } });
    fireEvent.change(input('User'), { target: { value: 'reader' } });
    fireEvent.change(input('Schemas'), { target: { value: 'public,' } });
    fireEvent.change(input('Password'), { target: { value: VALUE } });
  }

  it('walks Engine, Connect, Test and Describe, one at a time', async () => {
    render(<ConnectionEditor />);
    await screen.findByRole('list', { name: 'Engines' });
    expect(shownStep()).toBe('1. Engine');
    fireEvent.click(within(screen.getByRole('list', { name: 'Engines' })).getByRole('button', { name: 'PostgreSQL' }));

    await screen.findByLabelText('Host');
    expect(shownStep()).toBe('2. Connect');
    expect(section('Connect').hidden).toBe(false);
    expect(section('Describe').hidden).toBe(true);
    expect(screen.queryByRole('button', { name: /Test connection/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Add database' })).toBeNull();
    expect(button('Next').disabled).toBe(true);
    await connectPostgres();
    expect(button('Next').disabled).toBe(false);

    next();
    expect(shownStep()).toBe('3. Test');
    expect(section('Connect').hidden).toBe(true);
    fireEvent.click(button(/Test connection/));
    await screen.findByText('Signed in as reader.');

    next();
    expect(shownStep()).toBe('4. Describe');
    expect(section('Describe').hidden).toBe(false);
    expect(screen.queryByText('Signed in as reader.')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Next' })).toBeNull();
    fireEvent.change(input('Label'), { target: { value: 'Product DB' } });
    fireEvent.change(input('Description'), { target: { value: 'Live app tables.' } });
    fireEvent.click(button('Add database'));
    await waitFor(() => expect(saves()).toHaveLength(1));
    expect(saves()[0].body).toMatchObject({ id: 'product_db', type: 'postgres', label: 'Product DB', secrets: { 'auth.secretRef': VALUE } });
    expect(document.body.innerHTML).not.toContain(VALUE);
  });

  it('folds the setup guide under the Connect fields, and shows it on that step only', async () => {
    render(<ConnectionEditor initialType="postgres" />);
    await screen.findByLabelText('Host');
    expect(setupGuide().tagName).toBe('DETAILS');
    expect((setupGuide() as HTMLDetailsElement).open).toBe(false);
    expect(setupGuide().closest('[hidden]')).toBeNull();
    fireEvent.change(input('User'), { target: { value: 'reader' } });
    expect(guideSql()).toContain('ALTER ROLE "reader" SET default_transaction_read_only = on;');
    await connectPostgres();
    next();
    expect(shownStep()).toBe('3. Test');
    expect(setupGuide().closest('[hidden]')).not.toBeNull();
  });

  it('keeps what was entered, the typed secret included, moving back and forth', async () => {
    render(<ConnectionEditor initialType="postgres" />);
    await screen.findByLabelText('Host');
    expect(shownStep()).toBe('2. Connect');
    await connectPostgres();
    next();
    next();
    fireEvent.change(input('Label'), { target: { value: 'Product DB' } });
    back();
    back();
    expect(shownStep()).toBe('2. Connect');
    expect(input('Host').value).toBe('db.example.com');
    expect(input('Password').value).toBe(VALUE);
    back();
    expect(shownStep()).toBe('1. Engine');
    // The same engine again keeps its fields; Next does too.
    fireEvent.click(within(screen.getByRole('list', { name: 'Engines' })).getByRole('button', { name: 'PostgreSQL' }));
    expect(shownStep()).toBe('2. Connect');
    expect(input('Password').value).toBe(VALUE);
    next();
    expect(shownStep()).toBe('3. Test');
    fireEvent.click(button(/Test connection/));
    await screen.findByText('Signed in as reader.');
    expect(tests()[0].body).toMatchObject({ values: { host: 'db.example.com' }, secrets: { 'auth.secretRef': VALUE } });
    next();
    expect(input('Label').value).toBe('Product DB');
    expect(input('id').value).toBe('product_db');
  });

  it('starts over for another engine', async () => {
    render(<ConnectionEditor initialType="postgres" />);
    await screen.findByLabelText('Host');
    await connectPostgres();
    // Pasted but not read: the hidden Connect step stays mounted, so the box must be emptied too.
    fireEvent.change(input(PASTE), { target: { value: `postgres://reader:${VALUE}@db.example.com/app` } });
    fireEvent.click(button('Change engine'));
    expect(shownStep()).toBe('1. Engine');
    fireEvent.click(within(screen.getByRole('list', { name: 'Engines' })).getByRole('button', { name: 'MySQL / MariaDB' }));
    expect(shownStep()).toBe('2. Connect');
    expect(input('Host').value).toBe('');
    expect(input(PASTE).value).toBe('');
    expect(button('Next').disabled).toBe(true);
  });

  it('fills Connect from a paste, and leads on once the rest is typed', async () => {
    render(<ConnectionEditor initialType="postgres" />);
    await screen.findByLabelText('Host');
    fireEvent.change(input(PASTE), { target: { value: `postgres://reader:${encodeURIComponent(VALUE)}@db.example.com/app` } });
    fireEvent.click(button(/Fill in/));
    expect(input(PASTE).value).toBe('');
    expect(button('Next').disabled).toBe(true);
    fireEvent.change(input('Schemas'), { target: { value: 'public,' } });
    expect(button('Next').disabled).toBe(false);
    next();
    expect(shownStep()).toBe('3. Test');
    fireEvent.click(button(/Test connection/));
    await screen.findByText('Signed in as reader.');
    expect(tests()[0].body).toMatchObject({ values: { host: 'db.example.com', database: 'app', user: 'reader' }, secrets: { 'auth.secretRef': VALUE } });
    expect(document.body.innerHTML).not.toContain(VALUE);
  });

  it.each([
    ['a Connect field', [{ path: 'connections.product_db.host', message: 'Refused: a loopback address.' }], '2. Connect', 'Host'],
    ['a typed secret', [{ path: 'auth.secretRef', message: 'The org config already uses the secret DB_PRODUCT_DB_PASSWORD elsewhere.' }], '2. Connect', 'Password'],
    ['the id', [{ path: 'id', message: 'A connection "product_db" already exists. Choose another id.' }], '4. Describe', 'id'],
    ['the description', [{ path: 'connections.product_db.description', message: 'Required once there are two or more.' }], '4. Describe', 'Description'],
  ])('a refused save naming %s sends the admin to its step', async (_what, issues, at, field) => {
    saveResponse = { status: 400, body: { error: 'Invalid connection', issues } };
    render(<ConnectionEditor initialType="postgres" />);
    await screen.findByLabelText('Host');
    await connectPostgres();
    next();
    next();
    fireEvent.change(input('Label'), { target: { value: 'Product DB' } });
    fireEvent.click(button('Save without a passing test'));
    await waitFor(() => expect(shownStep()).toBe(at));
    const box = input(field).closest('div.space-y-1\\.5') as HTMLElement;
    // A refusal naming Describe's own fields leaves the step where Save was clicked, so the step says nothing about the response yet.
    expect(await within(box).findByText(issues[0].message)).toBeTruthy();
    expect(box.closest('[hidden]')).toBeNull();
    expect(screen.getByText('Invalid connection')).toBeTruthy();
  });

  it('shows the paste box and the folded guide together on Connect, both starting over for another engine', async () => {
    render(<ConnectionEditor initialType="postgres" />);
    await screen.findByLabelText('Host');
    expect(input(PASTE).closest('[hidden]')).toBeNull();
    expect(setupGuide().tagName).toBe('DETAILS');
    expect(setupGuide().closest('[hidden]')).toBeNull();
    fireEvent.change(input(PASTE), { target: { value: `postgres://reader:${encodeURIComponent(VALUE)}@db.example.com/app` } });
    fireEvent.click(button(/Fill in/));
    expect(guideSql()).toContain('GRANT CONNECT ON DATABASE "app" TO "reader";');
    expect(setupGuide().textContent).not.toContain(VALUE);

    fireEvent.change(input(PASTE), { target: { value: `postgres://other:${VALUE}@db.example.com/app` } });
    fireEvent.click(button('Change engine'));
    fireEvent.click(within(screen.getByRole('list', { name: 'Engines' })).getByRole('button', { name: 'MySQL / MariaDB' }));
    expect(shownStep()).toBe('2. Connect');
    expect(input(PASTE).value).toBe('');
    expect(screen.queryByRole('status')).toBeNull();
    expect(setupGuide().textContent).not.toMatch(/"reader"|'reader'|\breader@|other/);
    expect(document.body.innerHTML).not.toContain(VALUE);
  });

  it('sends a refused save naming the engine to the Engine step', async () => {
    saveResponse = { status: 400, body: { error: 'Invalid connection', issues: [{ path: 'type', message: 'The first database must be Snowflake.' }] } };
    render(<ConnectionEditor initialType="postgres" />);
    await screen.findByLabelText('Host');
    await connectPostgres();
    next();
    next();
    fireEvent.change(input('Label'), { target: { value: 'Product DB' } });
    fireEvent.click(button('Save without a passing test'));
    await waitFor(() => expect(shownStep()).toBe('1. Engine'));
    expect(screen.getByRole('list', { name: 'Engines' })).toBeTruthy();
  });

  it('stays on Describe for a refusal that names no field, such as a stale version', async () => {
    saveResponse = { status: 409, body: { error: 'The org config changed since it was loaded.' } };
    render(<ConnectionEditor initialType="postgres" />);
    await screen.findByLabelText('Host');
    await connectPostgres();
    next();
    next();
    fireEvent.change(input('Label'), { target: { value: 'Product DB' } });
    fireEvent.click(button('Save without a passing test'));
    await screen.findByText('The org config changed since it was loaded.');
    expect(shownStep()).toBe('4. Describe');
    expect(button('Reload')).toBeTruthy();
  });

  it('sends a refused test naming a field back to Connect', async () => {
    testResponse = { status: 400, body: { error: 'Invalid connection', issues: [{ path: 'host', message: 'Refused: a loopback address.' }] } };
    render(<ConnectionEditor initialType="postgres" />);
    await screen.findByLabelText('Host');
    await connectPostgres();
    next();
    fireEvent.click(button(/Test connection/));
    await waitFor(() => expect(shownStep()).toBe('2. Connect'));
    expect(within(input('Host').closest('div') as HTMLElement).getByText('Refused: a loopback address.')).toBeTruthy();
  });

  it('keeps the edit page on one page', async () => {
    render(<ConnectionEditor connectionId="app_db" />);
    await screen.findByDisplayValue('db.example.com');
    expect(screen.queryByRole('list', { name: 'Steps' })).toBeNull();
    expect(section('Connect').hidden).toBe(false);
    expect(section('Describe').hidden).toBe(false);
    expect(button(/Test connection/)).toBeTruthy();
    expect(button('Save')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Next' })).toBeNull();
  });
});

describe('ConnectionEditor at sm and wider', () => {
  it('keeps the single page: no steps, every section and button shown', async () => {
    render(<ConnectionEditor initialType="postgres" />);
    await screen.findByLabelText('Host');
    expect(screen.queryByRole('list', { name: 'Steps' })).toBeNull();
    expect(section('Connect').hidden).toBe(false);
    expect(section('Describe').hidden).toBe(false);
    for (const name of [/Test connection/, 'Add database', 'Save without a passing test']) expect(screen.getByRole('button', { name })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Next' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Back' })).toBeNull();
  });
});

const setupGuide = () => document.querySelector('[aria-label="Setup guide"]') as HTMLElement;
/** The guide's SQL as shown: its code blocks, line by line. */
const guideSql = () => [...setupGuide().querySelectorAll('pre')].flatMap((pre) => (pre.textContent ?? '').split('\n').map((line) => line.trim()));

function section(name: string) {
  return document.querySelector(`section[aria-label="${name}"]`) as HTMLElement;
}
