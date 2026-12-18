// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { SetupState } from '@/app/api/admin/setup/route';
import type { SetupStepId } from '@/lib/setup/steps';

// The guided setup's shell: resuming, skipping and the branches of
// each question. The embedded settings forms are stand-ins that show the
// props they were given: they have their own tests.

const push = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }));
const askQuery = vi.hoisted(() => vi.fn());
vi.mock('@/hooks/useSidebar', () => ({ useSidebar: () => ({ askQuery }) }));
vi.mock('@/components/settings/CompanySignInSettings', () => ({ CompanySignInSettings: () => <div>company form</div> }));
vi.mock('@/components/settings/LlmSettings', async (importOriginal) => ({
  KeyHelp: (await importOriginal<typeof import('@/components/settings/LlmSettings')>()).KeyHelp,
  LlmSettings: (props: { initialProvider?: string; initialKeyRef?: string }) => <div data-testid="llm-settings">{JSON.stringify(props)}</div>,
}));
vi.mock('@/components/settings/OrgSecretInput', () => ({
  OrgSecretInput: (props: { name: string; onSaved: () => void; onStale?: () => void }) => (
    <>
      <button type="button" onClick={props.onStale}>
        already stored
      </button>
      <input aria-label="Unsaved key" type="password" />
      <div data-testid="secret-input">{props.name}</div>
      <button type="button" onClick={props.onSaved}>
        save key
      </button>
    </>
  ),
}));
vi.mock('@/components/settings/ConnectionEditor', () => ({
  ConnectionEditor: (props: { initialType: string; onSaved: () => void }) => (
    <button type="button" onClick={props.onSaved}>
      save {props.initialType}
    </button>
  ),
}));
vi.mock('@/components/settings/ConnectorSettings', () => ({ ConnectorSettings: (props: { only?: string }) => <div data-testid="connectors">{props.only}</div> }));
vi.mock('@/components/settings/OrgConfigDrafter', () => ({ OrgConfigDrafter: () => <div data-testid="drafter" /> }));
vi.mock('@/components/setup/SchemaPicker', () => ({ SchemaPicker: () => <div data-testid="schema-picker" /> }));
vi.mock('@/components/setup/BusinessFactsForm', () => ({ BusinessFactsForm: () => <div data-testid="facts" /> }));

const { GuidedSetup } = await import('./GuidedSetup');

const SERVER_IDS: SetupStepId[] = ['company', 'llm', 'warehouse', 'schemas', 'dbt', 'business', 'extras', 'first-question'];

function state(done: SetupStepId[], extra: Partial<SetupState> = {}): SetupState {
  return { steps: SERVER_IDS.map((id) => ({ id, done: done.includes(id) })), packManaged: false, starterQuestions: [], answer: null, ...extra };
}

/** Each GET /api/admin/setup answers the next of `states` (the last one again once they run out). */
function serve(...states: SetupState[]) {
  const queue = [...states];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url === '/api/admin/setup') return new Response(JSON.stringify(queue.length > 1 ? queue.shift() : queue[0]));
      if (url === '/api/admin/org-secrets') return new Response(JSON.stringify({ secrets: [] }));
      return new Response('{}');
    }),
  );
}

const panel = () => screen.getByRole('region');
const current = () => screen.getByRole('navigation', { name: 'Setup steps' }).querySelector('[aria-current="step"]')?.textContent;

beforeEach(() => {
  window.history.replaceState(null, '', '/get-started');
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  push.mockReset();
  askQuery.mockReset();
});

describe('GuidedSetup', () => {
  it('resumes at the first step still open, skipping the ones done, and names it in the URL on the way on', async () => {
    serve(state(['company', 'llm']));
    render(<GuidedSetup requestedStep={null} extras={[]} />);
    expect(await screen.findByRole('heading', { name: 'Where does your data live?' })).toBeTruthy();
    expect(current()).toBe('Connect your data');
    expect(screen.getAllByLabelText('Done')).toHaveLength(2);
  });

  it('opens the step a link asks for, and shows the finish once every required step is done', async () => {
    serve(state(['company']));
    render(<GuidedSetup requestedStep="business" extras={[]} />);
    expect(await screen.findByTestId('facts')).toBeTruthy();
    cleanup();
    serve(state(['company', 'llm', 'warehouse', 'schemas', 'dbt', 'business', 'first-question']));
    render(<GuidedSetup requestedStep={null} extras={[]} />);
    expect(await screen.findByRole('heading', { name: "You're set up" })).toBeTruthy();
  });

  it('moves on only once the step is done, past the steps done meanwhile', async () => {
    serve(state(['company']), state(['company']), state(['company', 'llm', 'warehouse']));
    render(<GuidedSetup requestedStep={null} extras={[]} />);
    await screen.findByRole('heading', { name: 'Which AI provider can you use?' });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect((await screen.findByRole('status')).textContent).toContain('Not done yet');
    expect(current()).toBe('Choose the AI provider');
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByTestId('schema-picker')).toBeTruthy();
    expect(current()).toBe('Pick your reporting schemas');
    expect(window.location.search).toBe('?step=schemas');
  });

  it('skips a step for now, which stays open', async () => {
    serve(state(['company']));
    render(<GuidedSetup requestedStep={null} extras={[]} />);
    await screen.findByRole('heading', { name: 'Which AI provider can you use?' });
    fireEvent.click(screen.getByRole('button', { name: 'Skip for now' }));
    await screen.findByRole('heading', { name: 'Where does your data live?' });
    expect(screen.getAllByLabelText('To do').length).toBeGreaterThan(0);
  });

  it('holds the schemas until a database is connected', async () => {
    serve(state(['company', 'llm']));
    render(<GuidedSetup requestedStep="schemas" extras={[]} />);
    expect((await screen.findByText(/needs “Connect your data” done first/)).textContent).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Go to “Connect your data”' }));
    expect(await screen.findByRole('heading', { name: 'Where does your data live?' })).toBeTruthy();
  });

  it('LLM: marks Anthropic recommended; no key links to getting one, then enters and tests it', async () => {
    serve(state(['company']));
    render(<GuidedSetup requestedStep={null} extras={[]} />);
    const choices = await screen.findByRole('radiogroup', { name: 'AI provider' });
    expect(within(choices).getByRole('radio', { name: /Anthropic API key.*Recommended/ })).toBeTruthy();
    fireEvent.click(within(choices).getByRole('radio', { name: /I don't have one/ }));
    expect(screen.getByRole('link', { name: 'Get an Anthropic key' }).getAttribute('href')).toBe('https://console.anthropic.com/settings/keys');
    expect(screen.queryByTestId('llm-settings')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'I have a key now' }));
    expect(screen.getByTestId('secret-input').textContent).toBe('ANTHROPIC_API_KEY');
    expect(JSON.parse(screen.getByTestId('llm-settings').textContent!)).toEqual({ initialProvider: 'anthropic' });
    fireEvent.change(screen.getByLabelText('Unsaved key'), { target: { value: 'not-a-real-key' } });
    fireEvent.click(within(choices).getByRole('radio', { name: /Amazon Bedrock/ }));
    expect((screen.getByLabelText('Unsaved key') as HTMLInputElement).value).toBe('');
    expect(screen.getByTestId('secret-input').textContent).toBe('BEDROCK_API_KEY');
    expect(JSON.parse(screen.getByTestId('llm-settings').textContent!)).toEqual({ initialProvider: 'bedrock' });
  });

  it.each([
    [/Anthropic API key/, 'console.anthropic.com', null],
    [/Amazon Bedrock/, 'docs.aws.amazon.com', null],
    [/OpenAI-compatible/, 'platform.openai.com', 'OpenAI models'],
    [/OpenRouter/, 'openrouter.ai', 'OpenRouter models'],
  ] as const)('LLM: shows where to get the key before entering it for %s', async (name, host, models) => {
    serve(state(['company']));
    render(<GuidedSetup requestedStep="llm" extras={[]} />);
    fireEvent.click(await screen.findByRole('radio', { name }));
    const help = screen.getByText(/Never put a key in chat/);
    const link = within(help).getByRole('link') as HTMLAnchorElement;
    expect(link.origin).toBe('https://' + host);
    expect(link.rel).toBe('noreferrer');
    if (models) expect(screen.getByRole('link', { name: models })).toBeTruthy();
  });

  it('LLM: a key the list did not show, stored meanwhile, is read again and shown as saved', async () => {
    let stored: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url === '/api/admin/setup' ? new Response(JSON.stringify(state(['company']))) : new Response(JSON.stringify(url === '/api/admin/org-secrets' ? { secrets: stored.map((name) => ({ name })) } : {})),
      ),
    );
    render(<GuidedSetup requestedStep="llm" extras={[]} />);
    fireEvent.click(await screen.findByRole('radio', { name: /Anthropic API key/ }));
    await screen.findByRole('heading', { name: '1. Enter the key' });
    // The server refused the save: the key is there already.
    stored = ['ANTHROPIC_API_KEY'];
    fireEvent.click(screen.getByRole('button', { name: 'already stored' }));
    expect(await screen.findByRole('heading', { name: '1. Key saved' })).toBeTruthy();
    expect(JSON.parse(screen.getByTestId('llm-settings').textContent!)).toEqual({ initialProvider: 'anthropic', initialKeyRef: 'secret:ANTHROPIC_API_KEY' });
  });

  it('LLM: asks for no key until the stored ones are known: a form shown before would be replaced, with what was typed', async () => {
    let answer: (res: Response) => void = () => {};
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) =>
        url === '/api/admin/org-secrets' ? new Promise<Response>((resolve) => void (answer = resolve)) : Promise.resolve(new Response(JSON.stringify(url === '/api/admin/setup' ? state(['company']) : {}))),
      ),
    );
    render(<GuidedSetup requestedStep="llm" extras={[]} />);
    fireEvent.click(await screen.findByRole('radio', { name: /Anthropic API key/ }));
    expect(screen.queryByTestId('secret-input')).toBeNull();
    expect(screen.queryByTestId('llm-settings')).toBeNull();
    answer(new Response(JSON.stringify({ secrets: [{ name: 'ANTHROPIC_API_KEY' }] })));
    expect(await screen.findByRole('heading', { name: '1. Key saved' })).toBeTruthy();
  });

  it('says so when Continue or Skip cannot read where the setup stands, and stays on the step', async () => {
    serve(state(['company']));
    render(<GuidedSetup requestedStep={null} extras={[]} />);
    await screen.findByRole('heading', { name: 'Which AI provider can you use?' });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'The database is not answering' }), { status: 503 })));
    fireEvent.click(screen.getByRole('button', { name: 'Skip for now' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Try again.');
    expect(screen.getByRole('heading', { name: 'Which AI provider can you use?' })).toBeTruthy();
  });

  it('LLM: a key saved here is stored for its own provider only', async () => {
    serve(state(['company']));
    render(<GuidedSetup requestedStep={null} extras={[]} />);
    const choices = await screen.findByRole('radiogroup', { name: 'AI provider' });
    fireEvent.click(within(choices).getByRole('radio', { name: /Anthropic API key/ }));
    fireEvent.click(screen.getByRole('button', { name: 'save key' }));
    expect(screen.getByRole('heading', { name: '1. Key saved' })).toBeTruthy();
    expect(screen.getByText('Replace the saved key').closest('details')?.open).toBe(false);
    expect(screen.queryByText(/Paste it below/)).toBeNull();
    expect(JSON.parse(screen.getByTestId('llm-settings').textContent!)).toEqual({ initialProvider: 'anthropic', initialKeyRef: 'secret:ANTHROPIC_API_KEY' });
    fireEvent.click(within(choices).getByRole('radio', { name: /Amazon Bedrock/ }));
    expect(JSON.parse(screen.getByTestId('llm-settings').textContent!)).toEqual({ initialProvider: 'bedrock' });
  });

  it('database: picking an engine opens its form with the read-only advice, and saving moves on', async () => {
    serve(state(['company', 'llm']), state(['company', 'llm', 'warehouse']));
    render(<GuidedSetup requestedStep={null} extras={[]} />);
    await screen.findByRole('heading', { name: 'Where does your data live?' });
    fireEvent.click(screen.getByRole('button', { name: 'Not sure' }));
    expect(screen.getByRole('note').textContent).toContain('Supabase and Neon use PostgreSQL');
    fireEvent.click(screen.getByRole('button', { name: /^PostgreSQL/ }));
    expect(panel().textContent).toContain('Recommended: connect as a read-only user or role.');
    fireEvent.click(screen.getByRole('button', { name: 'save postgres' }));
    expect(await screen.findByTestId('schema-picker')).toBeTruthy();
  });

  it('dbt: Yes connects the repo with the dbt connector, No drafts descriptions from the catalog', async () => {
    serve(state(['company', 'llm', 'warehouse', 'schemas']));
    render(<GuidedSetup requestedStep={null} extras={[]} />);
    const choices = await screen.findByRole('radiogroup', { name: 'Do you use dbt?' });
    expect(within(choices).getByRole('radio', { name: /^No/ }).getAttribute('aria-checked')).toBe('true');
    expect(within(choices).queryByText('Recommended')).toBeNull();
    expect(screen.getByTestId('drafter')).toBeTruthy();
    expect(screen.queryByTestId('connectors')).toBeNull();
    fireEvent.click(within(choices).getByRole('radio', { name: /^Yes/ }));
    expect(screen.getByTestId('connectors').textContent).toBe('dbt');
    expect(screen.getByRole('link', { name: 'dbt_project.yml' }).getAttribute('href')).toBe('https://docs.getdbt.com/reference/dbt_project.yml');
    expect(screen.queryByTestId('drafter')).toBeNull();
  });

  it("extras: shows this server's own, marking the recommended ones, and moves on without a check", async () => {
    serve(state(['company', 'llm', 'warehouse', 'schemas', 'dbt', 'business']));
    const extras = [
      { id: 'invite', title: 'Invite your teammates', why: 'Share with them.', recommended: true, content: <button type="button">Invite</button> },
      { id: 'mcp', title: 'Connect Claude', why: 'Ask from Claude.', content: <span>mcp</span> },
    ];
    render(<GuidedSetup requestedStep="extras" extras={extras} />);
    const invite = await screen.findByRole('region', { name: 'Invite your teammates' });
    expect(invite.textContent).toContain('Recommended');
    expect(screen.getByRole('region', { name: 'Connect Claude' }).textContent).not.toContain('Recommended');
    expect(screen.queryByRole('button', { name: 'Skip for now' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByRole('heading', { name: 'Ask your first question' })).toBeTruthy();
  });

  it('first question: asks a suggested one in the chat, then asks whether the answer looked right', async () => {
    const before = state(['company', 'llm', 'warehouse', 'schemas', 'dbt', 'business'], { starterQuestions: ['Q1?', 'Q2?', 'Q3?', 'Q4?'] });
    serve(before);
    render(<GuidedSetup requestedStep={null} extras={[]} />);
    const list = await screen.findByRole('list', { name: 'Suggested questions' });
    expect(within(list).getAllByRole('button').map((b) => b.textContent)).toEqual(['Q1?Recommended', 'Q2?', 'Q3?']);
    fireEvent.click(within(list).getByRole('button', { name: /Q2\?/ }));
    expect(askQuery).toHaveBeenCalledExactlyOnceWith('Q2?');
    expect(push).toHaveBeenCalledWith('/');
    cleanup();

    serve({ ...before, answer: { sessionId: 's-1', messageId: 'm-1', title: 'Orders' } });
    render(<GuidedSetup requestedStep={null} extras={[]} />);
    const ask = await screen.findByRole('group', { name: 'Did this look right?' });
    expect(within(ask).getByRole('link', { name: 'Orders' }).getAttribute('href')).toBe('/chat/s-1');
    fireEvent.click(within(ask).getByRole('button', { name: 'No' }));
    await waitFor(() =>
      expect(fetch).toHaveBeenCalledWith('/api/message-feedback', expect.objectContaining({ method: 'POST', body: JSON.stringify({ messageId: 'm-1', sessionId: 's-1', rating: 'negative' }) })),
    );
    const fixes = await screen.findByText(/Most wrong answers come from one of these/);
    expect(fixes).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Pick your reporting schemas' }));
    expect(await screen.findByTestId('schema-picker')).toBeTruthy();
  });

  it('has nothing to walk on a pack install', async () => {
    serve({ steps: [], packManaged: true, starterQuestions: [], answer: null });
    render(<GuidedSetup requestedStep={null} extras={[]} />);
    expect((await screen.findByText(/comes from its pack/)).textContent).toBeTruthy();
  });
});
