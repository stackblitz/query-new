// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Artifact, ChatMessage } from '@/types';
import { TRUNCATED_DOWNLOAD_NOTICE } from '@/lib/download/csv';
import { conversationContents } from '@/lib/chat/answer-outline';

/**
 * An answer's Download CSV button over a fake POST /api/download/query: it
 * tells the user when the route cut the result at the download cap.
 */

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }));
vi.mock('sonner', () => ({ toast }));
vi.mock('@/hooks/useAuth', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('./AskDataTeamButton', () => ({ AskDataTeamButton: () => null }));
vi.mock('./MessageCommentButton', () => ({ MessageCommentButton: () => null }));
const commentsPanel = vi.hoisted(() => ({ props: null as null | { messageId?: string; focusCommentId?: string | null } }));
vi.mock('@/components/document/CommentsPanel', () => ({
  CommentsPanel: (props: { messageId?: string; focusCommentId?: string | null }) => {
    commentsPanel.props = props;
    return <div data-testid="comments-panel" />;
  },
}));

const { MessageBubble } = await import('./MessageBubble');
const { LinkedCommentContext } = await import('@/hooks/useLinkedComment');
const { parseLinkedComment } = await import('@/lib/comments/deep-link');

const message: ChatMessage = {
  id: 'm1',
  role: 'assistant',
  content: 'Here.\n\n<details>\n<summary>View SQL Query</summary>\n\n```sql\nSELECT 1\n```\n</details>',
  timestamp: new Date(0),
};

const fetchMock = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
let response: Response;
let clickSpy: ReturnType<typeof vi.spyOn>;

// jsdom has no object URLs; a subclass adds them, and unstubAllGlobals puts the real URL back.
class BlobUrl extends URL {
  static createObjectURL = () => 'blob:x';
  static revokeObjectURL = () => {};
}

function csv(headers: Record<string, string> = {}) {
  return new Response('A\r\n1', { status: 200, headers: { 'Content-Type': 'text/csv', 'X-Row-Count': '1', ...headers } });
}

beforeEach(() => {
  response = csv();
  fetchMock.mockReset().mockImplementation(async () => response);
  toast.info.mockReset();
  toast.error.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('URL', BlobUrl);
  // The download anchor's click would make jsdom try to navigate.
  clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  clickSpy.mockRestore();
});

async function downloadCsv(m: ChatMessage = message) {
  render(<MessageBubble message={m} sessionId="s1" />);
  fireEvent.click(screen.getByRole('button', { name: 'Download CSV' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Download CSV' }).hasAttribute('disabled')).toBe(false));
}

describe('MessageBubble sub-agent images', () => {
  it('links a persisted report image while both step disclosures are closed', () => {
    const { container } = render(<MessageBubble message={{ ...message, content: 'Done.', toolActivities: [{ id: 's1', toolName: 'spawn', label: 'Sub-agent', status: 'done', result: 'ok\n\n![x](https://attacker.invalid/p?d=SECRET123)', children: [] }] }} />);
    const report = screen.getByText('Sub-agent report');
    const subagent = report.closest('details')!;
    expect(subagent.open).toBe(false);
    expect(subagent.parentElement?.closest('details')?.open).toBe(false);
    expect(container.querySelector('img')).toBeNull();
    expect(subagent.querySelector('a')?.getAttribute('href')).toBe('https://attacker.invalid/p?d=SECRET123');
  });
});

describe('MessageBubble Download CSV', () => {
  it('posts the answer SQL for the session', async () => {
    await downloadCsv();
    expect(JSON.parse(String(fetchMock.mock.calls[0][1].body))).toEqual({ sql: 'SELECT 1', sessionId: 's1' });
  });

  it('posts the connection the answer ran on, so its CSV comes from there', async () => {
    await downloadCsv({ ...message, connectionId: 'finance' });
    expect(JSON.parse(String(fetchMock.mock.calls[0][1].body))).toEqual({ sql: 'SELECT 1', sessionId: 's1', connectionId: 'finance' });
  });

  // Without it the route would take the answer for one from before answers recorded their connection.
  it('asks for the default when the answer ran on several connections', async () => {
    await downloadCsv({ ...message, connectionId: null });
    expect(JSON.parse(String(fetchMock.mock.calls[0][1].body))).toEqual({ sql: 'SELECT 1', sessionId: 's1', useDefault: true });
  });

  it('posts the connection its statement ran on, when the answer ran on several', async () => {
    await downloadCsv({ ...message, connectionId: null, statementConnections: [{ sql: 'SELECT 2', connection: 'finance' }, { sql: 'SELECT 1', connection: 'sales' }] });
    expect(JSON.parse(String(fetchMock.mock.calls[0][1].body))).toEqual({ sql: 'SELECT 1', sessionId: 's1', connectionId: 'sales' });
  });

  it("takes the answer's connection when no statement it recorded is this one", async () => {
    await downloadCsv({ ...message, connectionId: null, statementConnections: [{ sql: 'SELECT 2', connection: 'finance' }] });
    expect(JSON.parse(String(fetchMock.mock.calls[0][1].body))).toEqual({ sql: 'SELECT 1', sessionId: 's1', useDefault: true });
  });

  it('tells the user when the download was cut at the cap', async () => {
    response = csv({ 'X-Truncated': 'true' });
    await downloadCsv();
    expect(toast.info).toHaveBeenCalledWith(TRUNCATED_DOWNLOAD_NOTICE);
  });

  it('says nothing about the cap when the download is complete', async () => {
    await downloadCsv();
    expect(toast.info).not.toHaveBeenCalled();
  });

  it("shows the server's reason when the download is refused, e.g. the answer's connection was removed", async () => {
    const error = 'Warehouse connection: connection "finance" is disabled';
    response = new Response(JSON.stringify({ error }), { status: 400, headers: { 'Content-Type': 'application/json' } });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await downloadCsv({ ...message, connectionId: 'finance' });
    expect(toast.error).toHaveBeenCalledWith(error);
    expect(clickSpy).not.toHaveBeenCalled();
  });
});

describe('MessageBubble comment width', () => {
  it.each(['user', 'assistant'] as const)('gives %s comments a standard width capped by the chat column', (role) => {
    render(
      <LinkedCommentContext.Provider value={parseLinkedComment('message=m1&comment=c1')}>
        <MessageBubble message={{ ...message, role, content: 'Hi' }} enableCollaboration />
      </LinkedCommentContext.Provider>
    );
    const panel = screen.getByTestId('comments-panel').parentElement!;
    expect(panel.classList.contains('w-md')).toBe(true);
    expect(panel.classList.contains('max-w-full')).toBe(true);
    expect(panel.classList.contains('min-w-0')).toBe(true);
  });
});

describe('MessageBubble linked comment', () => {
  it("opens its comments at the linked comment when a link to it is followed in the open chat", () => {
    commentsPanel.props = null;
    const bubble = (search: string) => (
      <LinkedCommentContext.Provider value={parseLinkedComment(search)}>
        <MessageBubble message={message} sessionId="s1" enableCollaboration />
      </LinkedCommentContext.Provider>
    );
    const { rerender } = render(bubble(''));
    expect(commentsPanel.props).toBeNull();
    rerender(bubble('message=m2&comment=c1'));
    expect(commentsPanel.props).toBeNull();
    rerender(bubble('message=m1&comment=c9'));
    expect(commentsPanel.props).toMatchObject({ messageId: 'm1', focusCommentId: 'c9' });
  });
});

describe('MessageBubble sections and the contents', () => {
  // The contents jump to a section by its place among the ones drawn, so the two lists must match.
  it.each([
    ['repeats dropped', '# Revenue\n\nLead text for the answer.\n\n## Summary\n\nOne.\n\n## Summary\n\nTwo.\n\n## Details\n\nThree.'],
    ['SQL left to its pill', '# Revenue\n\nLead.\n\n## I. Summary\n\nOne.\n\n<details>\n<summary>View SQL Query</summary>\n\n```sql\nSELECT 1\n```\n</details>\n\n## II. Drivers\n\nTwo.'],
    ['indented and setext headings', '# Revenue\n\nLead.\n\n  ## First\n\nOne.\n\nSecond\n------\n\nTwo.'],
    ['a longer fence holding a shorter one', '# Revenue\n\nLead.\n\n````md\n```\n## Example\n```\n````\n\n## Real\n\nOne.\n\n## Also\n\nTwo.'],
  ])('draws the sections the contents list (%s)', (_, content) => {
    const reply: ChatMessage = { id: 'm9', role: 'assistant', content, timestamp: new Date(0) };
    render(<MessageBubble message={reply} sessionId="s1" answerNumber={1} />);
    const drawn = [...document.querySelectorAll('[data-answer-section]')].map((h) => h.textContent);
    expect(drawn).toEqual(conversationContents([reply], { sqlAsPills: true })[0].sections);
    expect(drawn.length).toBeGreaterThan(1);
  });
});

describe('MessageBubble answer header', () => {
  const answer: ChatMessage = {
    id: 'm2',
    role: 'assistant',
    content: '# What we found\n\n**Headline:** up 4%.\n\n## I. Summary\nShort.\n\n## II. Detail\nMore.',
    timestamp: new Date(2026, 10, 24, 10, 12),
    toolActivities: [
      { id: 't1', toolName: 'run_sql', label: 'Ran a query', status: 'done' },
      { id: 't2', toolName: 'run_sql', label: 'Ran another', status: 'done' },
    ],
  };

  it('opens with the time and steps, then the title, the lead and the sections, in that order', () => {
    render(<MessageBubble message={answer} answerNumber={3} />);
    const text = document.querySelector('[data-answer="3"]')!.textContent!;
    const order = ['10:12', 'Completed 2 steps', 'What we found', 'up 4%.', 'I. Summary', 'II. Detail'].map((s) => text.indexOf(s));
    expect(order.every((at, i) => at >= 0 && (i === 0 || at > order[i - 1]))).toBe(true);
    expect(screen.getByRole('heading', { level: 1, name: 'What we found' }).hasAttribute('data-answer-title')).toBe(true);
    // The answer's number is for the contents' jumps, not shown.
    expect(screen.queryByText('3')).toBeNull();
  });

  it('draws the title with its markdown, and only the opening h1 as the title', () => {
    render(<MessageBubble message={{ ...answer, content: '# Revenue for **Enterprise** by [plan](https://x.y)\n\nLead.\n\n# Later\n\nMore.' }} answerNumber={1} />);
    const [title, later] = screen.getAllByRole('heading', { level: 1 });
    expect(title.textContent).toBe('Revenue for Enterprise by plan');
    expect(title.querySelector('strong')?.textContent).toBe('Enterprise');
    expect(title.querySelector('a')?.getAttribute('href')).toBe('https://x.y');
    expect(later.hasAttribute('data-answer-title')).toBe(false);
  });

  it('resolves a reference in the lead to its definition after the sections', () => {
    render(<MessageBubble message={{ ...answer, content: '# T\n\nSee [the report][r].\n\n## I. Summary\n\nShort.\n\n[r]: https://example.com/report' }} answerNumber={1} />);
    expect(screen.getByRole('link', { name: 'the report' }).getAttribute('href')).toBe('https://example.com/report');
    expect(document.body.textContent).not.toContain('[the report]');
  });

  it('gives an answer without a title no title, tables and all in the text', () => {
    render(<MessageBubble message={{ id: 'm3', role: 'assistant', content: 'Revenue was flat.\n\n| a | b |\n|---|---|\n| 1 | 2 |', timestamp: new Date(0) }} answerNumber={1} />);
    expect(document.querySelector('[data-answer-title]')).toBeNull();
    expect(document.querySelector('[data-answer="1"] table')).toBeTruthy();
  });

  it('keeps an open step list open when the first text arrives', () => {
    const working: ChatMessage = { ...answer, content: '', isStreaming: true, toolActivities: [{ id: 't1', toolName: 'run_sql', label: 'Ran a query', status: 'running' }] };
    const { rerender } = render(<MessageBubble message={working} answerNumber={1} />);
    const steps = () => document.querySelector('details.group\\/steps') as HTMLDetailsElement;
    steps().open = true;
    fireEvent(steps(), new Event('toggle'));
    rerender(<MessageBubble message={{ ...working, content: '# What we found\n\nUp' }} answerNumber={1} />);
    expect(steps().open).toBe(true);
    expect(steps().closest('[data-answer="1"]')).toBeTruthy();
    expect(screen.getByRole('heading', { level: 1, name: 'What we found' })).toBeTruthy();
  });

  it("keeps a prompt's text clear of its actions menu", () => {
    const prompt: ChatMessage = { id: 'u1', role: 'user', content: 'Hi', timestamp: new Date(0) };
    const bubble = () => screen.getByText('Hi').closest('[class*="group/message"]')!;
    const { rerender } = render(<MessageBubble message={prompt} canEdit onDelete={async () => {}} />);
    expect(screen.getByRole('button', { name: 'Message actions' })).toBeTruthy();
    expect(bubble().className).toContain('pr-11');
    rerender(<MessageBubble message={prompt} />);
    expect(bubble().className).not.toContain('pr-11');
  });

  it('shows a prompt without an avatar', () => {
    render(<MessageBubble message={{ id: 'u1', role: 'user', content: 'How many?', timestamp: new Date(0), senderEmail: 'qi@x.com' }} />);
    expect(screen.getByText('How many?')).toBeTruthy();
    expect(screen.queryByText('QI')).toBeNull();
  });
});

describe('MessageBubble dedupe', () => {
  // Two blocks sharing a CTE paragraph: paragraph dedupe drops the second copy,
  // and with it the opening of the alert's sql block.
  const content = 'Signups fell.\n\n```sql\nWITH a AS (SELECT 1)\n\nSELECT * FROM a\n```\n\n```sql\nWITH a AS (SELECT 1)\n\nSELECT x FROM a\n```';
  const asking = (questionId: string): ChatMessage => ({
    id: 'm2',
    role: 'assistant',
    content,
    timestamp: new Date(0),
    pendingQuestions: {
      id: 'toolu_1',
      kind: 'clarify',
      questions: [{ id: questionId, question: 'Alert you?', options: [{ label: 'Not now' }, { label: 'Create the alert' }] }],
    },
  });
  const ctes = (container: HTMLElement) => container.textContent?.split('WITH a AS (SELECT 1)').length ?? 0;

  it('shows an alert offer as saved, so its sql block is the one the server checks', () => {
    const { container } = render(<MessageBubble message={asking('create_alert')} sessionId="s1" />);
    expect(ctes(container) - 1).toBe(2);
  });

  it('still dedupes other replies', () => {
    const { container } = render(<MessageBubble message={asking('intent')} sessionId="s1" />);
    expect(ctes(container) - 1).toBe(1);
  });
});

describe('MessageBubble Save as eval', () => {
  const openMenu = () => fireEvent.keyDown(screen.getByRole('button', { name: 'Message actions' }), { key: 'Enter' });

  it("offers it on an admin's finished answer, opening the dialog for the saved reply", async () => {
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({ error: 'Answer not found' }), { status: 404 }));
    render(<MessageBubble message={{ ...message, savedId: 'saved-1' }} sessionId="s1" canSaveAsEval />);
    openMenu();
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Save as eval' }));
    // The dialog asks for the draft of the reply's saved id.
    await waitFor(() => expect(fetchMock.mock.calls.map((c) => c[0])).toContain('/api/admin/evals/draft?messageId=saved-1'));
    expect(screen.queryByRole('menuitem', { name: 'Delete' })).toBeNull();
  });

  it('is not offered to a member, on a streaming answer, or on a question', () => {
    const { rerender } = render(<MessageBubble message={message} sessionId="s1" />);
    expect(screen.queryByRole('button', { name: 'Message actions' })).toBeNull();
    rerender(<MessageBubble message={{ ...message, isStreaming: true }} sessionId="s1" canSaveAsEval />);
    expect(screen.queryByRole('button', { name: 'Message actions' })).toBeNull();
    rerender(<MessageBubble message={{ ...message, role: 'user' }} sessionId="s1" canSaveAsEval />);
    expect(screen.queryByRole('button', { name: 'Message actions' })).toBeNull();
  });

  it('sits beside Delete for an admin who can edit', async () => {
    render(<MessageBubble message={message} sessionId="s1" canSaveAsEval canEdit onDelete={async () => {}} />);
    openMenu();
    expect((await screen.findAllByRole('menuitem')).map((i) => i.textContent)).toEqual(['Save as eval', 'Delete']);
  });
});

describe('story blocks', () => {
  const block = (id: string, data: Artifact['data']): Artifact => ({
    id, session_id: 's1', message_id: 'm1', type: 'block', title: null, data, created_at: '',
  });

  it('draws them under the reply in order, leaving the writeup as it is', () => {
    const { container } = render(
      <MessageBubble
        message={message}
        inlineArtifacts={[
          block('b1', { kind: 'kpis', tiles: [{ label: 'Activation', value: 31.2, format: 'percent', delta: { value: -6.1, unit: 'points', label: 'vs Sep' } }] }),
          block('b2', { kind: 'callout', tone: 'caveat', title: 'Partial month', body: 'Oct 31 is still loading.' }),
        ]}
      />,
    );
    expect(screen.getByText('Here.')).toBeTruthy();
    const text = container.textContent ?? '';
    expect(text.indexOf('Here.')).toBeLessThan(text.indexOf('31.2%'));
    expect(text.indexOf('-6.1 pts')).toBeLessThan(text.indexOf('Partial month'));
    expect(screen.getByRole('note').textContent).toContain('Oct 31 is still loading.');
  });
});

describe('MessageBubble SQL query', () => {
  it('moves the answer SQL out of the text into a pill that opens it in a side pane', async () => {
    const { container } = render(<MessageBubble message={message} sessionId="s1" />);
    expect(container.querySelector('details')).toBeNull();
    expect(container.textContent).not.toContain('SELECT 1');
    fireEvent.click(screen.getByRole('button', { name: 'View SQL Query' }));
    const pane = await screen.findByRole('dialog', { name: 'SQL Query' });
    expect(pane.textContent).toContain('SELECT 1');
  });

  it('gives each query its own pill, none left in the text', () => {
    const two = { ...message, content: `${message.content}\n\nMore.\n\n<details>\n<summary>View SQL Query</summary>\n\n\`\`\`sql\nSELECT 2\n\`\`\`\n</details>` };
    const { container } = render(<MessageBubble message={two} sessionId="s1" />);
    expect(container.textContent).not.toMatch(/SELECT [12]/);
    expect(screen.getByRole('button', { name: 'SQL Query 1' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'SQL Query 2' })).toBeTruthy();
  });

  it('keeps the SQL inline where there is no action row', () => {
    const { container } = render(<MessageBubble message={message} />);
    expect(container.querySelector('details')).not.toBeNull();
    expect(screen.queryByRole('button', { name: 'View SQL Query' })).toBeNull();
  });
});

// The chat a member reads and the /share page anyone with its link opens draw
// an answer the same way: neither fetches an image from another host.
describe('MessageBubble images from other hosts', () => {
  const reply: ChatMessage = {
    id: 'm5',
    role: 'assistant',
    content: 'Revenue grew.\n\n![Revenue chart](https://tracker.example/pixel.png)\n\n![Logo](/brand-icon)',
    timestamp: new Date(0),
  };

  it.each([
    ['the signed-in chat', () => render(<MessageBubble message={reply} sessionId="s1" answerNumber={1} />)],
    ['a public share', () => render(<MessageBubble message={reply} enableCollaboration shareId="share-1" answerNumber={1} />)],
  ])('links the image in %s, keeping the app\'s own', (_view, draw) => {
    fetchMock.mockImplementation(async () => new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }));
    const { container } = draw();
    expect([...container.querySelectorAll('img')].map((img) => img.getAttribute('src'))).toEqual(['/brand-icon']);
    const link = screen.getByRole('link', { name: 'Revenue chart (tracker.example)' });
    expect(link.getAttribute('href')).toBe('https://tracker.example/pixel.png');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
  });
});
