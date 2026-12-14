// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { PROMPT_NOTES_MAX_CHARS } from '@/lib/org-config/schema';

/**
 * Settings → Admin → Semantic layer over a fake /api/admin/semantic.
 * CodeMirror doesn't run in jsdom: ConfigCodeEditor and SqlEditor are
 * textareas, the former listing the diagnostics it is given.
 */

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }));
vi.mock('sonner', () => ({ toast }));
vi.mock('./ConfigCodeEditor', () => ({
  ConfigCodeEditor: (props: { value: string; ariaLabel: string; diagnostics?: { line: number; message: string }[]; onChange?: (v: string) => void }) => (
    <div>
      <textarea aria-label={props.ariaLabel} value={props.value} onChange={(e) => props.onChange?.(e.target.value)} />
      <ul aria-label="Diagnostics">
        {(props.diagnostics ?? []).map((d) => (
          <li key={`${d.line}:${d.message}`}>{`${d.line}: ${d.message}`}</li>
        ))}
      </ul>
    </div>
  ),
}));
vi.mock('@/components/sql/SqlEditor', () => ({
  SqlEditor: (props: { value: string; ariaLabel?: string; onChange?: (v: string) => void }) => (
    <textarea aria-label={props.ariaLabel} data-testid="sql-editor" value={props.value} onChange={(e) => props.onChange?.(e.target.value)} />
  ),
}));

const { SemanticLayerEditor } = await import('./SemanticLayerEditor');

const CUBE = { index: 0, line: 2, title: 'SV_REVENUE', description: 'Revenue', fields: { name: 'SV_REVENUE', description: 'Revenue', requiredFilters: [{ column: 'CURRENCY', values: ['USD'] }], inputTables: ['FCT_ORDERS'] }, yaml: 'name: SV_REVENUE # main\ndescription: Revenue\n' };
const METRIC = { index: 0, line: 9, title: 'GROSS_REVENUE', description: null, fields: { name: 'GROSS_REVENUE', description: '', kind: 'flow', cube: 'SV_REVENUE', composite: null }, yaml: 'name: GROSS_REVENUE\nkind: flow\n' };
const TERM = { index: 0, line: 14, title: 'ARR', description: 'Annual recurring revenue', fields: { term: 'ARR', definition: 'Annual recurring revenue' }, yaml: 'term: ARR\ndefinition: Annual recurring revenue\n' };
const QUERY = { index: 0, line: 18, title: 'Daily revenue', description: null, fields: { question: 'Daily revenue', sql: 'SELECT 1' }, yaml: 'question: Daily revenue\nsql: SELECT 1\n' };
const RETIRED = { index: 0, line: 34, title: 'fact_old', description: null, fields: { name: 'fact_old', replacement: 'fact_new' }, yaml: 'name: fact_old\nreplacement: fact_new\n' };
const unset = { set: false, yaml: '', line: null };
const SECTIONS = {
  compositeGuidance: { set: true, fields: { heading: 'Totals', body: 'Add them.' }, yaml: 'heading: Totals\nbody: Add them.\n', line: 22 },
  dashboardSourceNotes: { ...unset, fields: [] },
  siblingTables: { ...unset, fields: [] },
  metricExamples: { set: true, fields: ['tokens'], yaml: '[tokens]\n', line: 25 },
  metricsDocTopics: { set: true, fields: ['customers'], yaml: '- customers\n', line: 26 },
};
const ITEMS = { cubes: [CUBE], metrics: [METRIC], routingRules: [], glossary: [TERM], referenceQueries: [QUERY], retiredTables: [] as (typeof RETIRED)[], productTables: [], lengths: { cubes: 1, metrics: 1, routingRules: 0, glossary: 1, referenceQueries: 1, retiredTables: 0, productTables: 0 } };
const LOADED = { version: 3, packManaged: true, items: ITEMS, sections: SECTIONS, connections: [] as { id: string; label: string; type: string }[] };
const RULE = { index: 0, line: 30, title: 'Signups', description: null, fields: { when: 'Signups', prefer: 'public.users', avoid: [], note: '', connection: 'finance' }, yaml: 'when: Signups\nprefer: public.users\nconnection: finance\n' };
const FINANCE = { id: 'finance', label: 'Finance', type: 'snowflake' };
const APP_DB = { id: 'app_db', label: 'App', type: 'postgres' };
/** LOADED with a routing rule on the finance connection, and `connections` as org.yaml's. */
const withRule = (connections: typeof LOADED.connections) => ({ ...LOADED, connections, items: { ...ITEMS, routingRules: [RULE], lengths: { ...ITEMS.lengths, routingRules: 1 } } });

let loaded: typeof LOADED | ReturnType<typeof withRule>;
let puts: unknown[];
let reply: { status: number; body: unknown };
let posts: string[];

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

async function fakeApi(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = String(input);
  if (init?.method === 'PUT') {
    puts.push(JSON.parse(String(init.body)));
    // As slow as CI can be: a test that acts before the save lands (its buttons disabled) fails every time, not now and then.
    await new Promise((resolve) => setTimeout(resolve, 30));
    return json(reply.body, reply.status);
  }
  if (init?.method === 'POST') {
    posts.push(url);
    return json({ id: 'd-1' }, 202);
  }
  return json(loaded);
}

beforeEach(() => {
  loaded = LOADED;
  puts = [];
  posts = [];
  reply = { status: 200, body: { version: 4, items: LOADED.items, sections: LOADED.sections } };
  vi.stubGlobal('fetch', vi.fn(fakeApi));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

/**
 * Clicks the Edit or Add button `name` once it is enabled (a save still in
 * flight disables it), and returns the editor it opens beside it.
 */
async function openEditor(name: string) {
  await waitFor(() => expect((screen.getByRole('button', { name }) as HTMLButtonElement).disabled).toBe(false));
  const button = screen.getByRole('button', { name });
  fireEvent.click(button);
  return waitFor(() => {
    const editor = screen.getByTestId('semantic-editor');
    expect(button.closest('li, section')!.contains(editor)).toBe(true);
    return editor;
  });
}

async function openItem(name: string) {
  render(<SemanticLayerEditor />);
  await screen.findByRole('button', { name });
  return openEditor(name);
}
const openCube = () => openItem('Edit SV_REVENUE');

/** Types `text` into a chip input and presses Enter. */
function addChip(input: HTMLElement, text: string) {
  fireEvent.change(input, { target: { value: text } });
  fireEvent.keyDown(input, { key: 'Enter' });
}

const chipsOf = (editor: HTMLElement, label: string) => within(within(editor).getByRole('list', { name: `${label} (entries)` })).getAllByRole('listitem').map((li) => li.textContent);

async function save(editor: HTMLElement) {
  fireEvent.click(within(editor).getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(puts).toHaveLength(1));
  return (puts[0] as { edit: unknown }).edit;
}

describe('SemanticLayerEditor', () => {
  it('lists every list and section, and warns a pack-installed config stops following the pack', async () => {
    render(<SemanticLayerEditor />);
    expect((await screen.findByTestId('semantic-cubes')).textContent).toContain('Cubes (1)');
    expect(screen.getByTestId('semantic-metrics').textContent).toContain('GROSS_REVENUE');
    expect(screen.getByTestId('semantic-routingRules').textContent).toContain('None yet.');
    expect(screen.getByTestId('semantic-glossary').textContent).toContain('Glossary (1)');
    expect(screen.getByTestId('semantic-glossary').textContent).toContain('Business terms and what they mean here.');
    expect(screen.getByTestId('semantic-referenceQueries').textContent).toContain('Daily revenue');
    expect(screen.getByTestId('semantic-retiredTables').textContent).toContain('None yet.');
    expect(screen.getByTestId('semantic-productTables').textContent).toContain('None yet.');
    expect(screen.getByTestId('semantic-compositeGuidance').textContent).toContain('Totals');
    expect(screen.getByTestId('semantic-siblingTables').textContent).toContain('Not set.');
    expect(screen.getByText(/installed from the deployment/)).toBeTruthy();
  });

  it('links each item and set section to its line in the Config files page', async () => {
    render(<SemanticLayerEditor />);
    const cube = await screen.findByRole('link', { name: 'View SV_REVENUE in semantic.yaml' });
    expect(cube.getAttribute('href')).toBe('/settings/admin/files?file=semantic.yaml&line=2');
    expect(screen.getByRole('link', { name: 'View ARR in semantic.yaml' }).getAttribute('href')).toBe('/settings/admin/files?file=semantic.yaml&line=14');
    expect(screen.getByRole('link', { name: 'View Composite guidance in semantic.yaml' }).getAttribute('href')).toBe('/settings/admin/files?file=semantic.yaml&line=22');
    expect(screen.queryByRole('link', { name: 'View Sibling tables in semantic.yaml' })).toBeNull();
  });

  it("saves a cube's form fields against the loaded version, filter values added as chips", async () => {
    const editor = await openCube();
    fireEvent.change(within(editor).getByLabelText('Description'), { target: { value: 'Order revenue' } });
    addChip(within(editor).getByLabelText('Filter 1 values'), 'EUR');
    fireEvent.click(within(editor).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Saved as org config version 4'));
    expect(puts).toEqual([
      { expectedVersion: 3, edit: { list: 'cubes', index: 0, fields: { name: 'SV_REVENUE', description: 'Order revenue', requiredFilters: [{ column: 'CURRENCY', values: ['USD', 'EUR'] }], inputTables: ['FCT_ORDERS'] } } },
    ]);
    expect(screen.queryByTestId('semantic-editor')).toBeNull();
  });

  it("keeps each filter's values with it when an earlier filter is removed", async () => {
    const fields = { ...CUBE.fields, requiredFilters: [{ column: 'CURRENCY', values: ['USD'] }, { column: 'REGION', values: ['EU', 'US'] }] };
    loaded = { ...LOADED, items: { ...ITEMS, cubes: [{ ...CUBE, fields }] } };
    const editor = await openCube();
    fireEvent.click(within(editor).getByRole('button', { name: 'Remove filter 1' }));
    expect(chipsOf(editor, 'Filter 1 values')).toEqual(['EU', 'US']);
    addChip(within(editor).getByLabelText('Filter 1 values'), 'APAC');
    expect(await save(editor)).toMatchObject({ fields: { requiredFilters: [{ column: 'REGION', values: ['EU', 'US', 'APAC'] }] } });
  });

  it("drops the text typed into a filter's values when the item is opened again", async () => {
    const editor = await openCube();
    fireEvent.change(within(editor).getByLabelText('Filter 1 values'), { target: { value: 'EUR' } });
    const reopened = await openEditor('Edit SV_REVENUE');
    expect((within(reopened).getByLabelText('Filter 1 values') as HTMLInputElement).value).toBe('');
    expect(chipsOf(reopened, 'Filter 1 values')).toEqual(['USD']);
  });

  it('keeps a filter value with a comma in it whole, typed or pasted', async () => {
    const editor = await openCube();
    const values = within(editor).getByLabelText('Filter 1 values');
    addChip(values, 'Acme, Inc.');
    fireEvent.paste(values, { clipboardData: { getData: () => 'Globex, LLC\nInitech' } });
    expect(await save(editor)).toMatchObject({ fields: { requiredFilters: [{ column: 'CURRENCY', values: ['USD', 'Acme, Inc.', 'Globex, LLC', 'Initech'] }] } });
  });

  it('edits input tables as chips: comma or Enter adds, Backspace and x remove, pasted lines add', async () => {
    const editor = await openCube();
    const tables = within(editor).getByLabelText('Input tables');
    fireEvent.change(tables, { target: { value: 'FCT_REFUNDS,' } });
    fireEvent.paste(tables, { clipboardData: { getData: () => 'FCT_A\nFCT_B' } });
    expect(chipsOf(editor, 'Input tables')).toEqual(['FCT_ORDERS', 'FCT_REFUNDS', 'FCT_A', 'FCT_B']);
    fireEvent.keyDown(tables, { key: 'Backspace' });
    fireEvent.click(within(editor).getByRole('button', { name: 'Remove FCT_ORDERS from Input tables' }));
    expect(await save(editor)).toMatchObject({ fields: { inputTables: ['FCT_REFUNDS', 'FCT_A'] } });
  });

  it('saves the YAML instead in the YAML tab', async () => {
    const editor = await openCube();
    fireEvent.click(within(editor).getByRole('button', { name: 'YAML' }));
    const text = within(editor).getByLabelText('cube YAML') as HTMLTextAreaElement;
    expect(text.value).toBe(CUBE.yaml);
    fireEvent.change(text, { target: { value: 'name: SV_REVENUE\nprimary: true\n' } });
    fireEvent.click(within(editor).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(puts).toEqual([{ expectedVersion: 3, edit: { list: 'cubes', index: 0, yaml: 'name: SV_REVENUE\nprimary: true\n' } }]));
  });

  it("shows the YAML's syntax errors, and the save's issues on the item's lines; the rest are listed", async () => {
    reply = {
      status: 400,
      body: {
        error: 'Invalid org config',
        issues: [
          { file: 'semantic.yaml', path: 'glossary[0].definition', line: 15, message: 'Too short' },
          { file: 'semantic.yaml', path: 'metrics[0].cube', line: 11, message: '"SV_REVENUE" is not a declared cube' },
        ],
      },
    };
    const editor = await openItem('Edit ARR');
    fireEvent.click(within(editor).getByRole('button', { name: 'YAML' }));
    fireEvent.change(within(editor).getByLabelText('glossary term YAML'), { target: { value: '# ours\nterm: ARR\ndefinition: x\n' } });
    fireEvent.click(within(editor).getByRole('button', { name: 'Save' }));
    const diagnostics = within(editor).getByRole('list', { name: 'Diagnostics' });
    await within(diagnostics).findByText('3: Too short');
    expect(within(editor).getByRole('list', { name: 'glossary term YAML problems' }).textContent).toBe('Line 3: Too short');
    const problem = screen.getByTestId('semantic-problem');
    expect(problem.textContent).toContain('metrics[0].cube, line 11: "SV_REVENUE" is not a declared cube');
    expect(problem.textContent).not.toContain('Too short');

    fireEvent.change(within(editor).getByLabelText('glossary term YAML'), { target: { value: 'term: [ARR\n' } });
    expect(within(diagnostics).getAllByRole('listitem').length).toBeGreaterThan(0);
    expect(within(diagnostics).queryByText('3: Too short')).toBeNull();
  });

  it("maps a new item's issues by the stored list's length, entries that aren't mappings counted", async () => {
    // The stored glossary has a stray non-mapping entry the page doesn't list: a new term goes in at [2].
    loaded = { ...LOADED, items: { ...ITEMS, lengths: { ...ITEMS.lengths, glossary: 2 } } };
    reply = { status: 400, body: { error: 'Invalid org config', issues: [{ file: 'semantic.yaml', path: 'glossary[2].definition', line: 30, message: 'Too short' }] } };
    render(<SemanticLayerEditor />);
    await screen.findByRole('button', { name: 'Add glossary term' });
    const editor = await openEditor('Add glossary term');
    fireEvent.click(within(editor).getByRole('button', { name: 'YAML' }));
    fireEvent.change(within(editor).getByLabelText('glossary term YAML'), { target: { value: 'term: GRR\ndefinition: x\n' } });
    fireEvent.click(within(editor).getByRole('button', { name: 'Save' }));
    await within(editor).findByText('2: Too short');
  });

  it('shows the issues a save is refused with, and offers a reload when the config moved on', async () => {
    reply = { status: 400, body: { error: 'Invalid org config', issues: [{ file: 'semantic.yaml', path: 'metrics[0].cube', message: '"SV_REVENUE" is not a declared cube' }] } };
    const editor = await openCube();
    fireEvent.click(within(editor).getByRole('button', { name: 'Save' }));
    expect((await screen.findByTestId('semantic-problem')).textContent).toContain('metrics[0].cube: "SV_REVENUE" is not a declared cube');
    expect(screen.getByTestId('semantic-editor')).toBeTruthy();

    reply = { status: 409, body: { error: 'Someone saved the org config since you opened it', version: 4 } };
    fireEvent.click(within(editor).getByRole('button', { name: 'Save' }));
    await screen.findByRole('button', { name: 'Reload' });
  });

  it('deletes only after a second click', async () => {
    const editor = await openCube();
    fireEvent.click(within(editor).getByRole('button', { name: 'Delete' }));
    expect(puts).toEqual([]);
    fireEvent.click(within(editor).getByRole('button', { name: 'Delete this cube' }));
    await waitFor(() => expect(puts).toEqual([{ expectedVersion: 3, edit: { list: 'cubes', index: 0, delete: true } }]));
  });

  it('adds a metric on a cube picked from the declared ones', async () => {
    render(<SemanticLayerEditor />);
    await screen.findByRole('button', { name: 'Add metric' });
    const editor = await openEditor('Add metric');
    fireEvent.change(within(editor).getByLabelText('Name'), { target: { value: 'NET_REVENUE' } });
    fireEvent.change(within(editor).getByLabelText('Kind'), { target: { value: 'flow' } });
    fireEvent.change(within(editor).getByLabelText('Cube'), { target: { value: 'SV_REVENUE' } });
    fireEvent.click(within(editor).getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(puts).toEqual([{ expectedVersion: 3, edit: { list: 'metrics', index: null, fields: { name: 'NET_REVENUE', description: '', kind: 'flow', cube: 'SV_REVENUE', composite: null } } }]),
    );
  });

  it('edits a glossary term with its form, as YAML, and deletes it', async () => {
    let editor = await openItem('Edit ARR');
    fireEvent.change(within(editor).getByLabelText('Definition'), { target: { value: 'Subscription ARR plus token reloads' } });
    expect(await save(editor)).toEqual({ list: 'glossary', index: 0, fields: { term: 'ARR', definition: 'Subscription ARR plus token reloads' } });

    puts = [];
    editor = await openEditor('Edit ARR');
    fireEvent.click(within(editor).getByRole('button', { name: 'YAML' }));
    fireEvent.change(within(editor).getByLabelText('glossary term YAML'), { target: { value: 'term: ARR # annual\ndefinition: x\n' } });
    expect(await save(editor)).toEqual({ list: 'glossary', index: 0, yaml: 'term: ARR # annual\ndefinition: x\n' });

    puts = [];
    editor = await openEditor('Edit ARR');
    fireEvent.click(within(editor).getByRole('button', { name: 'Delete' }));
    fireEvent.click(within(editor).getByRole('button', { name: 'Delete this glossary term' }));
    // Against the version the last save made.
    await waitFor(() => expect(puts).toEqual([{ expectedVersion: 4, edit: { list: 'glossary', index: 0, delete: true } }]));
  });

  it("edits a routing rule's connection, picked from org.yaml's, and lists only Snowflake ones for a cube", async () => {
    loaded = withRule([FINANCE, APP_DB]);
    const editor = await openItem('Edit Signups');
    const select = within(editor).getByLabelText('Connection') as HTMLSelectElement;
    expect(select.value).toBe('finance');
    expect([...select.options].map((o) => o.textContent)).toEqual(['Every connection (closed-book: the default; primary cube: its connection)', 'Finance (finance)', 'App (app_db)']);
    fireEvent.change(select, { target: { value: 'app_db' } });
    expect(await save(editor)).toEqual({ list: 'routingRules', index: 0, fields: { ...RULE.fields, connection: 'app_db' } });

    // A semantic view is Snowflake-only.
    await waitFor(() => expect(screen.queryByTestId('semantic-editor')).toBeNull());
    const cube = await openEditor('Edit SV_REVENUE');
    const cubeOptions = [...(within(cube).getByLabelText('Connection') as HTMLSelectElement).options];
    expect(cubeOptions.map((o) => o.value)).toEqual(['', 'finance']);
    expect(cubeOptions[0].textContent).toBe('The default if Snowflake, else the only Snowflake one');
  });

  it('labels each unset connection by what saving it does, as schema.ts describes it', async () => {
    loaded = { ...withRule([FINANCE, APP_DB]), items: { ...ITEMS, retiredTables: [RETIRED], lengths: { ...ITEMS.lengths, retiredTables: 1 } } };
    // An unset retired table is retired on every connection (widget-lint.ts).
    let editor = await openItem('Edit fact_old');
    expect((within(editor).getByLabelText('Connection') as HTMLSelectElement).options[0].textContent).toBe('Every connection');
    fireEvent.click(within(editor).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByTestId('semantic-editor')).toBeNull());
    // An unset reference query goes with the primary cube.
    editor = await openEditor('Edit Daily revenue');
    expect((within(editor).getByLabelText('Connection') as HTMLSelectElement).options[0].textContent).toBe("The primary cube's connection");
  });

  it('shows no connection field with one connection, saving the stored one unchanged', async () => {
    loaded = withRule([FINANCE]);
    const editor = await openItem('Edit Signups');
    expect(within(editor).queryByLabelText('Connection')).toBeNull();
    fireEvent.change(within(editor).getByLabelText('Note'), { target: { value: 'Signed-up users' } });
    expect(await save(editor)).toEqual({ list: 'routingRules', index: 0, fields: { ...RULE.fields, note: 'Signed-up users' } });
  });

  it("edits a reference query's SQL in the SQL editor", async () => {
    const editor = await openItem('Edit Daily revenue');
    const sql = within(editor).getByLabelText('Reference query SQL') as HTMLTextAreaElement;
    expect(sql.value).toBe('SELECT 1');
    fireEvent.change(sql, { target: { value: 'SELECT 2' } });
    expect(await save(editor)).toEqual({ list: 'referenceQueries', index: 0, fields: { question: 'Daily revenue', sql: 'SELECT 2' } });
  });

  it.each([
    ['Add retired table', { Table: 'fact_old', 'Use instead': 'fact_new' }, { list: 'retiredTables', index: null, fields: { name: 'fact_old', replacement: 'fact_new' } }],
    ['Add product table', { Table: 'fact_seats', Description: 'seat counts' }, { list: 'productTables', index: null, fields: { name: 'fact_seats', description: 'seat counts', shortDescription: '' } }],
    ['Add glossary term', { Term: 'GRR', Definition: 'Gross revenue retention' }, { list: 'glossary', index: null, fields: { term: 'GRR', definition: 'Gross revenue retention' } }],
  ])('%s with its form, its fields hinted from the schema', async (button, values, edit) => {
    render(<SemanticLayerEditor />);
    await screen.findByRole('button', { name: button });
    const editor = await openEditor(button);
    for (const [label, value] of Object.entries(values)) fireEvent.change(within(editor).getByLabelText(label), { target: { value } });
    if (button === 'Add product table') expect(within(editor).getByText('What it holds, e.g. "app session events".')).toBeTruthy();
    expect(await save(editor)).toEqual(edit);
  });

  it("edits composite guidance's heading and body, the body against its cap", async () => {
    render(<SemanticLayerEditor />);
    await screen.findByRole('button', { name: 'Edit composite guidance' });
    const editor = await openEditor('Edit composite guidance');
    fireEvent.change(within(editor).getByLabelText('Heading'), { target: { value: 'Token reloads' } });
    const body = within(editor).getByLabelText('Body');
    fireEvent.change(body, { target: { value: 'x'.repeat(PROMPT_NOTES_MAX_CHARS + 1) } });
    expect(within(editor).getByRole('meter', { name: 'Body size' }).getAttribute('aria-valuenow')).toBe(String(PROMPT_NOTES_MAX_CHARS + 1));
    expect(within(editor).getByText(/8,001 \/ 8,000 characters: shorten it to save/)).toBeTruthy();
    expect((within(editor).getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(body, { target: { value: 'Include them.' } });
    expect(await save(editor)).toEqual({ section: 'compositeGuidance', fields: { heading: 'Token reloads', body: 'Include them.' } });
  });

  it('adds dashboard source notes one textarea each, their total against the cap', async () => {
    render(<SemanticLayerEditor />);
    await screen.findByRole('button', { name: 'Edit dashboard source notes' });
    const editor = await openEditor('Edit dashboard source notes');
    expect(within(editor).queryByRole('button', { name: 'Remove' })).toBeNull();
    fireEvent.click(within(editor).getByRole('button', { name: 'Add note' }));
    fireEvent.click(within(editor).getByRole('button', { name: 'Add note' }));
    fireEvent.change(within(editor).getByLabelText('Note 1'), { target: { value: 'y'.repeat(PROMPT_NOTES_MAX_CHARS) } });
    fireEvent.change(within(editor).getByLabelText('Note 2'), { target: { value: 'Luma events are in Snowflake.' } });
    expect((within(editor).getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(editor).getByRole('button', { name: 'Remove note 1' }));
    expect((within(editor).getByLabelText('Note 1') as HTMLTextAreaElement).value).toBe('Luma events are in Snowflake.');
    expect(await save(editor)).toEqual({ section: 'dashboardSourceNotes', fields: ['Luma events are in Snowflake.'] });
  });

  it('keeps commas in metrics doc topics, and splits metric examples on them', async () => {
    render(<SemanticLayerEditor />);
    await screen.findByRole('button', { name: 'Edit metrics doc topics' });
    let editor = await openEditor('Edit metrics doc topics');
    addChip(within(editor).getByLabelText('Metrics doc topics'), 'revenue (ARR, MRR)');
    expect(await save(editor)).toEqual({ section: 'metricsDocTopics', fields: ['customers', 'revenue (ARR, MRR)'] });

    puts = [];
    editor = await openEditor('Edit metric examples');
    fireEvent.change(within(editor).getByLabelText('Metric examples'), { target: { value: 'seats, credits,' } });
    expect(await save(editor)).toEqual({ section: 'metricExamples', fields: ['tokens', 'seats', 'credits'] });
  });

  it("saves a section's YAML, maps its issues onto it, and removes it after a second click", async () => {
    reply = { status: 400, body: { error: 'Invalid org config', issues: [{ file: 'semantic.yaml', path: 'metricExamples[1]', line: 26, message: 'Too small: expected string to have >=1 characters' }] } };
    render(<SemanticLayerEditor />);
    await screen.findByRole('button', { name: 'Edit metric examples' });
    const editor = await openEditor('Edit metric examples');
    fireEvent.click(within(editor).getByRole('button', { name: 'YAML' }));
    const yaml = within(editor).getByLabelText('metric examples YAML') as HTMLTextAreaElement;
    expect(yaml.value).toBe('[tokens]\n');
    fireEvent.change(yaml, { target: { value: '- tokens\n- ""\n' } });
    fireEvent.click(within(editor).getByRole('button', { name: 'Save' }));
    await within(editor).findByText('2: Too small: expected string to have >=1 characters');
    expect(puts).toEqual([{ expectedVersion: 3, edit: { section: 'metricExamples', yaml: '- tokens\n- ""\n' } }]);

    puts = [];
    reply = { status: 200, body: { version: 4, items: ITEMS, sections: SECTIONS } };
    fireEvent.click(within(editor).getByRole('button', { name: 'Remove' }));
    fireEvent.click(within(editor).getByRole('button', { name: 'Remove metric examples' }));
    await waitFor(() => expect(puts).toEqual([{ expectedVersion: 3, edit: { section: 'metricExamples', delete: true } }]));
  });

  it('starts an unset section from a template', async () => {
    render(<SemanticLayerEditor />);
    await screen.findByRole('button', { name: 'Edit sibling tables' });
    const editor = await openEditor('Edit sibling tables');
    fireEvent.click(within(editor).getByRole('button', { name: 'YAML' }));
    expect((within(editor).getByLabelText('sibling tables YAML') as HTMLTextAreaElement).value).toBe('- \n');
  });

  it('starts a refresh, then links to its review', async () => {
    render(<SemanticLayerEditor />);
    fireEvent.click(await screen.findByRole('button', { name: /Check for new tables/ }));
    expect((await screen.findByRole('link', { name: 'Review it in Draft config' })).getAttribute('href')).toBe('/settings/onboarding');
    expect(posts).toEqual(['/api/admin/onboarding/drafts']);
  });
});
