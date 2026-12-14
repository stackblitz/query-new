// @vitest-environment jsdom
import { forwardRef, useImperativeHandle } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

/**
 * Settings → Admin → Config files over a fake API. CodeMirror doesn't run in
 * jsdom, so ConfigCodeEditor is a textarea that lists the diagnostics it is
 * given and records the lines it is sent to; its own behavior is CodeMirror's.
 */

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }));
vi.mock('sonner', () => ({ toast }));

const editorCalls = vi.hoisted(() => ({ goToLine: [] as number[], search: 0 }));
vi.mock('./ConfigCodeEditor', () => ({
  ConfigCodeEditor: forwardRef(function FakeEditor(
    props: { value: string; readOnly?: boolean; ariaLabel: string; diagnostics?: { line: number; message: string }[]; onChange?: (v: string) => void; onSave?: () => void },
    ref,
  ) {
    useImperativeHandle(ref, () => ({ goToLine: (line: number) => editorCalls.goToLine.push(line), openSearch: () => editorCalls.search++ }));
    // Shaped like CodeMirror's DOM: its keymap listens on .cm-content only; the search panel sits beside it.
    return (
      <div className="cm-editor">
        <div className="cm-content">
          <textarea
            aria-label={props.ariaLabel}
            value={props.value}
            readOnly={props.readOnly}
            onChange={(e) => props.onChange?.(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 's' && (e.metaKey || e.ctrlKey)) props.onSave?.();
            }}
          />
        </div>
        <input aria-label={`Search ${props.ariaLabel}`} />
        <ul aria-label="Diagnostics">
          {(props.diagnostics ?? []).map((d) => (
            <li key={`${d.line}:${d.message}`}>{`${d.line}: ${d.message}`}</li>
          ))}
        </ul>
      </div>
    );
  }),
}));

const { ConfigFilesWorkspace } = await import('./ConfigFilesWorkspace');

const KNOWLEDGE = '<!-- for editors only -->\n# Acme\n\n## Fiscal year\n\nStarts in February.\n';
const SEMANTIC = 'cubes:\n  - name: SV_REVENUE\nglossary:\n  - term: ARR\n    definition: Annual recurring revenue\n';
const ORG = 'org:\n  id: acme\n  allowedEmailDomains: [acme.com]\n';

interface Loaded {
  orgId: string;
  userId: string;
  version: number | null;
  packManaged: boolean;
  newerSchema: boolean;
  files: Record<string, string>;
  maxChars: Record<string, number>;
}

let loaded: Loaded;
let gets: number;
let puts: { url: string; body: Record<string, unknown> }[];
let putReplies: { status: number; body: unknown }[];
let validations: Record<string, unknown>[];
let validateReply: { issues: unknown[] };

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

async function fakeApi(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = String(input);
  const method = init?.method ?? 'GET';
  if (url === '/api/admin/org-config/files' && method === 'GET') {
    gets++;
    return json(loaded);
  }
  if (url === '/api/admin/org-config/proposals' && method === 'GET') return json({ proposals: [], pending: 0 });
  if (url === '/api/admin/org-config/validate' && method === 'POST') {
    validations.push(JSON.parse(String(init!.body)));
    return json({ version: loaded.version, ...validateReply });
  }
  if (url.startsWith('/api/admin/org-config/files/') && method === 'PUT') {
    puts.push({ url, body: JSON.parse(String(init!.body)) });
    const reply = putReplies.shift() ?? { status: 200, body: { version: 4, rebasedFrom: null } };
    return json(reply.body, reply.status);
  }
  throw new Error(`unexpected ${method} ${url}`);
}

beforeEach(() => {
  loaded = {
    orgId: 'org-a',
    userId: 'u-1',
    version: 3,
    packManaged: false,
    newerSchema: false,
    files: { 'knowledge.md': KNOWLEDGE, 'semantic.yaml': SEMANTIC, 'org.yaml': ORG, 'evals.yaml': '' },
    maxChars: { 'knowledge.md': 20_000, 'semantic.yaml': 200_000, 'org.yaml': 200_000, 'evals.yaml': 200_000 },
  };
  gets = 0;
  puts = [];
  putReplies = [];
  validations = [];
  validateReply = { issues: [] };
  editorCalls.goToLine = [];
  editorCalls.search = 0;
  window.localStorage.clear();
  vi.stubGlobal('fetch', vi.fn(fakeApi));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function renderPage() {
  render(<ConfigFilesWorkspace />);
  await screen.findByRole('tab', { name: 'knowledge.md' });
}

/** The file's tab panel; its name gains "(unsaved changes)" once edited. */
function panel(file: string) {
  return screen.getByRole('tabpanel', { name: (name) => name === file || name === `${file}(unsaved changes)` || name === `${file} (unsaved changes)` });
}

async function startEditing(file = 'knowledge.md') {
  fireEvent.click(within(panel(file)).getByRole('button', { name: 'Edit' }));
  return (await within(panel(file)).findByLabelText(`Edit ${file}`)) as HTMLTextAreaElement;
}

function type(textarea: HTMLTextAreaElement, value: string) {
  fireEvent.change(textarea, { target: { value } });
}

describe('ConfigFilesWorkspace', () => {
  it('links remote images in rendered knowledge.md and keeps app-served ones', async () => {
    loaded.files['knowledge.md'] = '# Acme\n\n![x](https://attacker.invalid/p?d=SECRET123)\n\n![Logo](/brand-icon)';
    await renderPage();
    const knowledge = panel('knowledge.md');
    expect([...knowledge.querySelectorAll('img')].map((img) => img.getAttribute('src'))).toEqual(['/brand-icon']);
    expect(knowledge.querySelector('a')?.getAttribute('href')).toBe('https://attacker.invalid/p?d=SECRET123');
  });

  it('has a tab per file; knowledge.md renders with an outline of its headings', async () => {
    await renderPage();
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['knowledge.md', 'semantic.yaml', 'org.yaml', 'evals.yaml']);
    const knowledge = panel('knowledge.md');
    expect(within(knowledge).getByRole('heading', { level: 2, name: 'Fiscal year' })).toBeTruthy();
    // HTML comments aren't sent to the agent, so they aren't shown either.
    expect(within(knowledge).queryByText(/for editors only/)).toBeNull();
    const outline = within(knowledge).getByRole('navigation', { name: 'Outline' });
    expect(within(outline).getAllByRole('button').map((b) => b.textContent)).toEqual(['Acme', 'Fiscal year']);

    // Clicking a heading scrolls the rendered file to it.
    const scrolled = vi.fn();
    within(knowledge).getByRole('heading', { name: 'Fiscal year' }).scrollIntoView = scrolled;
    fireEvent.click(within(outline).getByRole('button', { name: 'Fiscal year' }));
    expect(scrolled).toHaveBeenCalled();
  });

  it('shows an empty evals.yaml as an example with the docs, and starts an edit from the example', async () => {
    await renderPage();
    fireEvent.mouseDown(screen.getByRole('tab', { name: 'evals.yaml' }));
    const evals = panel('evals.yaml');
    const empty = within(evals).getByRole('region', { name: 'evals.yaml is empty' });
    expect(within(empty).getByText(/id: revenue-last-month/)).toBeTruthy();
    expect(within(empty).getByRole('link', { name: /evals\.yaml format/ }).getAttribute('href')).toBe('/settings/admin/docs/evals-yaml');

    fireEvent.click(within(empty).getByRole('button', { name: 'Start from this example' }));
    const editor = within(evals).getByLabelText('Edit evals.yaml') as HTMLTextAreaElement;
    expect(editor.value).toMatch(/^# Questions your team asks/);
    // The example is an edit: checked like any other, and reviewed before it is saved.
    await waitFor(() => expect(validations).toContainEqual({ file: 'evals.yaml', content: editor.value }));
    expect(within(evals).getByRole('button', { name: /Review changes/ }).hasAttribute('disabled')).toBe(false);
  });

  // The Evals page links to ?file=evals.yaml.
  it('opens on the file it is asked for', async () => {
    render(<ConfigFilesWorkspace initialFile="evals.yaml" />);
    expect(await screen.findByRole('tab', { name: 'evals.yaml', selected: true })).toBeTruthy();
    expect(within(panel('evals.yaml')).getByRole('region', { name: 'evals.yaml is empty' })).toBeTruthy();
  });

  it('offers no example edit on an empty evals.yaml while the config is view-only', async () => {
    loaded = { ...loaded, packManaged: true };
    await renderPage();
    fireEvent.mouseDown(screen.getByRole('tab', { name: 'evals.yaml' }));
    const empty = within(panel('evals.yaml')).getByRole('region', { name: 'evals.yaml is empty' });
    expect(within(empty).queryByRole('button', { name: 'Start from this example' })).toBeNull();
  });

  it('shows a YAML file read-only, outlined by keys and named items that jump to their line', async () => {
    await renderPage();
    fireEvent.mouseDown(screen.getByRole('tab', { name: 'semantic.yaml' }));
    const semantic = panel('semantic.yaml');
    const viewer = within(semantic).getByLabelText('semantic.yaml') as HTMLTextAreaElement;
    expect(viewer.value).toBe(SEMANTIC);
    expect(viewer.readOnly).toBe(true);
    const outline = within(semantic).getByRole('navigation', { name: 'Outline' });
    expect(within(outline).getAllByRole('button').map((b) => b.textContent)).toEqual(['cubes', 'SV_REVENUE', 'glossary', 'ARR']);
    fireEvent.click(within(outline).getByRole('button', { name: 'ARR' }));
    expect(editorCalls.goToLine).toEqual([4]);
  });

  it('searches rendered knowledge in its source', async () => {
    await renderPage();
    fireEvent.click(within(panel('knowledge.md')).getByRole('button', { name: 'Search knowledge.md' }));
    expect((within(panel('knowledge.md')).getByLabelText('knowledge.md') as HTMLTextAreaElement).value).toBe(KNOWLEDGE);
  });

  it('edits a file, checks it as typed and shows the issues by line', async () => {
    validateReply = {
      issues: [
        { file: 'semantic.yaml', path: 'cubez', line: 3, message: 'Unknown key "cubez"; did you mean cubes?' },
        { file: 'org.yaml', path: 'org', message: 'Required' },
      ],
    };
    await renderPage();
    fireEvent.mouseDown(screen.getByRole('tab', { name: 'semantic.yaml' }));
    const editor = await startEditing('semantic.yaml');
    expect(editor.readOnly).toBe(false);
    type(editor, `${SEMANTIC}cubez: []\n`);

    await waitFor(() => expect(validations).toEqual([{ file: 'semantic.yaml', content: `${SEMANTIC}cubez: []\n` }]));
    const semantic = panel('semantic.yaml');
    // The file's own issues are lint at their line; every issue is listed.
    await within(semantic).findByText('3: Unknown key "cubez"; did you mean cubes?');
    expect(within(semantic).getByText('1 issue')).toBeTruthy();
    const issues = within(semantic).getByRole('region', { name: 'Issues' });
    expect(within(issues).getByText('org.yaml (stored)')).toBeTruthy();
    fireEvent.click(within(issues).getByRole('button', { name: 'Line 3' }));
    expect(editorCalls.goToLine).toEqual([3]);
    // The tab says it has unsaved changes.
    expect(screen.getByRole('tab', { name: /semantic\.yaml/ }).textContent).toContain('●');
  });

  it('shows knowledge.md\'s size against its cap', async () => {
    await renderPage();
    const editor = await startEditing();
    type(editor, 'x'.repeat(20_001));
    const meter = within(panel('knowledge.md')).getByRole('meter', { name: 'Size' });
    expect(meter.getAttribute('aria-valuenow')).toBe('20001');
    expect(within(panel('knowledge.md')).getByText('20,001 / 20,000 characters')).toBeTruthy();
  });

  it('reviews the diff before saving the file against its version, then reloads', async () => {
    await renderPage();
    const editor = await startEditing();
    type(editor, `${KNOWLEDGE}\n## Glossary\n`);
    fireEvent.click(screen.getByRole('button', { name: 'Review changes' }));

    const dialog = await screen.findByRole('dialog');
    const diff = within(dialog).getByRole('group', { name: 'Your changes' });
    expect(diff.textContent).toContain('+## Glossary');
    expect(puts).toEqual([]);

    fireEvent.change(within(dialog).getByLabelText('Note (optional)'), { target: { value: 'Added a glossary' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save new version' }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Saved as org config version 4'));
    expect(puts).toEqual([
      { url: '/api/admin/org-config/files/knowledge.md', body: { content: `${KNOWLEDGE}\n## Glossary\n`, expectedVersion: 3, note: 'Added a glossary' } },
    ]);
    expect(gets).toBe(2);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(within(panel('knowledge.md')).getByRole('button', { name: 'Edit' })).toBeTruthy();
  });

  it('opens the review with Cmd/Ctrl+S, and keeps saving off while the file has issues', async () => {
    validateReply = { issues: [{ file: 'knowledge.md', path: '', message: '20,001 characters; the limit is 20,000' }] };
    await renderPage();
    const editor = await startEditing();
    type(editor, 'Changed.\n');
    await within(panel('knowledge.md')).findByText('1 issue');
    fireEvent.keyDown(window, { key: 's', metaKey: true });
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Fix the issue in knowledge.md before saving.')).toBeTruthy();
    expect((within(dialog).getByRole('button', { name: 'Save new version' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('opens the review with Cmd/Ctrl+S from the editor\'s search panel, which the editor keymap misses', async () => {
    await renderPage();
    const editor = await startEditing();
    type(editor, 'Changed.\n');
    const search = within(panel('knowledge.md')).getByLabelText(`Search ${editor.getAttribute('aria-label')}`);
    const event = new KeyboardEvent('keydown', { key: 's', metaKey: true, bubbles: true, cancelable: true });
    search.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(await screen.findByRole('dialog')).toBeTruthy();
  });

  it('says when a save went over other files\' later changes', async () => {
    putReplies = [{ status: 200, body: { version: 6, rebasedFrom: 3 } }];
    await renderPage();
    type(await startEditing(), 'Changed.\n');
    fireEvent.click(screen.getByRole('button', { name: 'Review changes' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Save new version' }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Saved as org config version 6, over the other files' changes since version 3"));
  });

  it('on a conflict, shows their change, and keeps mine over theirs after showing that diff', async () => {
    putReplies = [{ status: 409, body: { reason: 'conflict', version: 5, createdBy: 'bo@acme.com', theirs: `${KNOWLEDGE}Theirs.\n`, base: KNOWLEDGE } }];
    await renderPage();
    type(await startEditing(), `${KNOWLEDGE}Mine.\n`);
    fireEvent.click(screen.getByRole('button', { name: 'Review changes' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Save new version' }));

    const dialog = await screen.findByRole('heading', { name: 'knowledge.md changed while you were editing' }).then(() => screen.getByRole('dialog'));
    expect(within(dialog).getByText(/bo@acme\.com saved version 5/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'View their change' }));
    expect(within(dialog).getByRole('group', { name: 'Their change (version 3 to 5)' }).textContent).toContain('+Theirs.');

    fireEvent.click(within(dialog).getByRole('button', { name: 'Keep mine' }));
    const review = within(screen.getByRole('dialog')).getByRole('group', { name: 'Your changes' });
    expect(review.textContent).toContain('-Theirs.');
    expect(review.textContent).toContain('+Mine.');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Save new version' }));
    await waitFor(() => expect(puts).toHaveLength(2));
    expect(puts[1].body).toMatchObject({ content: `${KNOWLEDGE}Mine.\n`, expectedVersion: 5 });
    // The save's answer reloads the files: let that start here rather than in the next test.
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(expect.stringMatching(/^Saved as org config version/)));
  });

  it('on a conflict, discarding mine drops the edit and its draft and reloads', async () => {
    putReplies = [{ status: 409, body: { reason: 'conflict', version: 5, createdBy: null, theirs: 'Theirs.\n', base: KNOWLEDGE } }];
    await renderPage();
    type(await startEditing(), 'Mine.\n');
    await waitFor(() => expect(window.localStorage.length).toBe(1));
    fireEvent.click(screen.getByRole('button', { name: 'Review changes' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Save new version' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Discard mine' }));
    await waitFor(() => expect(gets).toBe(2));
    expect(window.localStorage.length).toBe(0);
    expect(within(panel('knowledge.md')).getByRole('button', { name: 'Edit' })).toBeTruthy();
  });

  it('keeps an unsaved edit as a draft per org, file and version, and offers to restore it', async () => {
    await renderPage();
    type(await startEditing(), 'Draft text.\n');
    await waitFor(() => expect(window.localStorage.getItem('query-new:config-file-draft:org-a:u-1:knowledge.md:3')).toContain('Draft text.'));
    cleanup();

    // A reload, after someone else saved version 4.
    loaded = { ...loaded, version: 4 };
    await renderPage();
    const knowledge = panel('knowledge.md');
    expect(within(knowledge).getByText(/You have an unsaved draft of knowledge\.md .*started on version 3/)).toBeTruthy();
    fireEvent.click(within(knowledge).getByRole('button', { name: 'Restore draft' }));
    const editor = (await within(knowledge).findByLabelText('Edit knowledge.md')) as HTMLTextAreaElement;
    expect(editor.value).toBe('Draft text.\n');
    expect(within(knowledge).getByText('Editing from version 3')).toBeTruthy();

    // Saved against the version the draft started from: the server decides whether that's a conflict.
    fireEvent.click(screen.getByRole('button', { name: 'Review changes' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Save new version' }));
    await waitFor(() => expect(puts[0]?.body).toMatchObject({ expectedVersion: 3 }));
    await waitFor(() => expect(window.localStorage.length).toBe(0));
  });

  it("doesn't offer another org's draft, or another admin's in a shared browser", async () => {
    for (const owner of ['org-b:u-1', 'org-a:u-2']) {
      window.localStorage.setItem(
        `query-new:config-file-draft:${owner}:knowledge.md:3`,
        JSON.stringify({ file: 'knowledge.md', baseVersion: 3, baseContent: KNOWLEDGE, content: 'Not yours.\n', savedAt: 1 }),
      );
    }
    await renderPage();
    expect(screen.queryByRole('button', { name: 'Restore draft' })).toBeNull();
  });

  it('is view-only while the pack manages the config, saying why, until the admin takes it over', async () => {
    loaded = { ...loaded, packManaged: true };
    await renderPage();
    expect(screen.getByText(/managed by the deployment's pack, so it is view-only here/)).toBeTruthy();
    const edit = within(panel('knowledge.md')).getByRole('button', { name: 'Edit' }) as HTMLButtonElement;
    expect(edit.disabled).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Take over from pack' }));
    expect(screen.getByText(/Editing is on\. Saving any file makes the config admin-owned/)).toBeTruthy();
    type(await startEditing(), 'Ours now.\n');
    fireEvent.click(screen.getByRole('button', { name: 'Review changes' }));
    expect(within(await screen.findByRole('dialog')).getByText(/After this save it is admin-owned/)).toBeTruthy();
  });

  it('is view-only for a version a newer build saved', async () => {
    loaded = { ...loaded, newerSchema: true };
    await renderPage();
    expect(screen.getByText(/saved by a newer version of the app, so it is view-only here/)).toBeTruthy();
    expect((within(panel('knowledge.md')).getByRole('button', { name: 'Edit' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByRole('button', { name: 'Take over from pack' })).toBeNull();
  });

  it('shows the org.yaml refusals the admin may confirm, and sends the confirmation', async () => {
    putReplies = [{ status: 400, body: { error: 'Your email (a@b.com) is not on org.allowedEmailDomains (acme.com), so you could not sign in after saving. Add your domain, or confirm to save it anyway.', confirm: 'allowSelfLockout' } }];
    await renderPage();
    fireEvent.mouseDown(screen.getByRole('tab', { name: 'org.yaml' }));
    type(await startEditing('org.yaml'), `${ORG}# changed\n`);
    fireEvent.click(within(panel('org.yaml')).getByRole('button', { name: 'Review changes' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save new version' }));
    await within(dialog).findByText(/could not sign in after saving/);
    const save = within(dialog).getByRole('button', { name: 'Save new version' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.click(within(dialog).getByRole('checkbox', { name: 'I understand: save it anyway' }));
    fireEvent.click(save);
    await waitFor(() => expect(puts[1]?.body).toMatchObject({ allowSelfLockout: true }));
  });

  it('sends every refusal confirmed in the review, each new refusal starting unticked', async () => {
    putReplies = [
      { status: 400, body: { error: 'gmail.com is a consumer email domain: anyone with an address on gmail.com could sign in. Confirm to allow it.', consumerDomains: ['gmail.com'], confirm: 'allowConsumerDomain' } },
      { status: 400, body: { error: 'Invalid org config', issues: [{ file: 'org.yaml', path: 'llm.baseUrl', message: 'gateway.acme.com is not api.anthropic.com or a Bedrock endpoint. Check the base URL and key, then confirm to save them' }], confirm: 'allowOffHostKey' } },
    ];
    await renderPage();
    fireEvent.mouseDown(screen.getByRole('tab', { name: 'org.yaml' }));
    type(await startEditing('org.yaml'), `${ORG}# changed\n`);
    fireEvent.click(within(panel('org.yaml')).getByRole('button', { name: 'Review changes' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save new version' }));

    // The consumer domain, confirmed.
    await within(dialog).findByText(/gmail\.com is a consumer email domain/);
    fireEvent.click(within(dialog).getByRole('checkbox', { name: 'Allow anyone with an address on these domains to sign in' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save new version' }));
    await waitFor(() => expect(puts).toHaveLength(2));
    expect(puts[1].body).toMatchObject({ allowConsumerDomain: true });

    // The off-host key: its own checkbox, unticked, and Save waits for it.
    const offHost = (await within(dialog).findByRole('checkbox', { name: 'Send the API key to this base URL' })) as HTMLInputElement;
    expect(offHost.checked).toBe(false);
    const save = within(dialog).getByRole('button', { name: 'Save new version' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.click(offHost);
    fireEvent.click(save);
    await waitFor(() => expect(puts).toHaveLength(3));
    expect(puts[2].body).toMatchObject({ allowConsumerDomain: true, allowOffHostKey: true });
    expect(puts[2].body).not.toHaveProperty('allowSelfLockout');
  });

  it("doesn't reopen an open review with Cmd/Ctrl+S, which would clear its refusal", async () => {
    putReplies = [{ status: 400, body: { error: 'Your email is not on org.allowedEmailDomains. Add your domain, or confirm to save it anyway.', confirm: 'allowSelfLockout' } }];
    await renderPage();
    fireEvent.mouseDown(screen.getByRole('tab', { name: 'org.yaml' }));
    type(await startEditing('org.yaml'), `${ORG}# changed\n`);
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save new version' }));
    await within(dialog).findByText(/not on org\.allowedEmailDomains/);
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    expect(within(dialog).getByText(/not on org\.allowedEmailDomains/)).toBeTruthy();
  });

  it('opens on the tab and line a deep link asks for, and links semantic.yaml to its forms', async () => {
    render(<ConfigFilesWorkspace initialFile="semantic.yaml" initialLine={4} />);
    const tab = await screen.findByRole('tab', { name: 'semantic.yaml' });
    expect(tab.getAttribute('aria-selected')).toBe('true');
    expect(editorCalls.goToLine).toEqual([4]);
    const back = within(panel('semantic.yaml')).getByRole('link', { name: 'Edit it item by item on the Semantic layer page' });
    expect(back.getAttribute('href')).toBe('/settings/admin/semantic');
    expect(within(panel('org.yaml')).queryByRole('link', { name: /Semantic layer/ })).toBeNull();
  });

  it('shows knowledge.md at a deep-linked line in its source, not rendered', async () => {
    render(<ConfigFilesWorkspace initialFile="knowledge.md" initialLine={4} />);
    await screen.findByRole('tab', { name: 'knowledge.md' });
    expect((within(panel('knowledge.md')).getByLabelText('knowledge.md') as HTMLTextAreaElement).value).toBe(KNOWLEDGE);
    expect(editorCalls.goToLine).toEqual([4]);
  });

  it('asks for Company & sign-in first when nothing is saved', async () => {
    loaded = { ...loaded, version: null };
    render(<ConfigFilesWorkspace />);
    expect(await screen.findByText(/No org config is saved yet/)).toBeTruthy();
  });

  it('shows the error and a Retry button when loading fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ error: 'Boom' }, 500)));
    render(<ConfigFilesWorkspace />);
    expect((await screen.findByRole('alert')).textContent).toBe('Boom');
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
  });
});
