// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

/** Create paper: pick the questions, say what to stress, and open the paper query is drafting. */

const push = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const { CreatePaperDialog } = await import('./CreatePaperDialog');
const { toast } = await import('sonner');

const SESSION = '11111111-1111-4111-8111-111111111111';
const TURNS = [
  { id: 't1', question: 'What was revenue?', blocks: 1 },
  { id: 't2', question: 'Break it down by region', blocks: 2 },
  { id: 't3', question: 'And churn?', blocks: 0 },
];

let fetchMock: ReturnType<typeof vi.fn>;
function stub(turns: unknown, post: { status?: number; body: unknown } = { status: 201, body: { id: 'p1', url: '/paper/p1', draftRunId: 'r1', warnings: [] } }) {
  fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
    init?.method === 'POST' ? new Response(JSON.stringify(post.body), { status: post.status ?? 201 }) : new Response(JSON.stringify(turns), { status: 200 }),
  );
  vi.stubGlobal('fetch', fetchMock);
}
/** "Draft paper" once the questions are in: until then it is disabled, and a click on it does nothing. */
async function draftButton() {
  const button = (await screen.findByRole('button', { name: 'Draft paper' })) as HTMLButtonElement;
  await waitFor(() => expect(button.disabled).toBe(false));
  return button;
}
const posted = () => JSON.parse(fetchMock.mock.calls.find((c) => (c[1] as RequestInit | undefined)?.method === 'POST')![1].body as string);

beforeEach(() => {
  push.mockReset();
  stub({ turns: TURNS });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('CreatePaperDialog', () => {
  it('lists every question ticked, and sends no list when all stay picked, opening the paper on its draft', async () => {
    render(<CreatePaperDialog sessionId={SESSION} onClose={() => {}} />);
    expect(await screen.findByText('Break it down by region')).toBeTruthy();
    expect(screen.getAllByRole('checkbox').every((b) => (b as HTMLInputElement).checked)).toBe(true);
    expect(screen.getByText('3 of 3 questions')).toBeTruthy();
    expect(screen.getByText('2 charts')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Draft paper' }));
    await waitFor(() => expect(push).toHaveBeenCalledWith('/paper/p1?drafting=1'));
    expect(posted()).toEqual({});
    expect(fetchMock.mock.calls[0][0]).toBe(`/api/sessions/${SESSION}/paper`);
  });

  // Review of #941: re-enabled while the page navigated, a second click made a second paper.
  it('stays busy after a paper is made, so a second click makes no second one', async () => {
    render(<CreatePaperDialog sessionId={SESSION} onClose={() => {}} />);
    fireEvent.click(await draftButton());
    await waitFor(() => expect(push).toHaveBeenCalled());
    const busy = screen.getByRole('button', { name: 'Creating…' }) as HTMLButtonElement;
    expect(busy.disabled).toBe(true);
    fireEvent.click(busy);
    expect(fetchMock.mock.calls.filter((c) => (c[1] as RequestInit | undefined)?.method === 'POST')).toHaveLength(1);
  });

  it('can try again after a failure', async () => {
    stub({ turns: TURNS }, { status: 500, body: { error: 'Boom' } });
    render(<CreatePaperDialog sessionId={SESSION} onClose={() => {}} />);
    fireEvent.click(await draftButton());
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Boom'));
    expect((screen.getByRole('button', { name: 'Draft paper' }) as HTMLButtonElement).disabled).toBe(false);
    expect(push).not.toHaveBeenCalled();
  });

  it('sends only the questions left ticked, and the focus', async () => {
    render(<CreatePaperDialog sessionId={SESSION} onClose={() => {}} />);
    fireEvent.click(await screen.findByLabelText('Include question 2'));
    fireEvent.change(screen.getByLabelText('Anything to stress? (optional)'), { target: { value: ' churn, for execs ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Draft paper' }));
    await waitFor(() => expect(push).toHaveBeenCalled());
    expect(posted()).toEqual({ turns: ['t1', 't3'], focus: 'churn, for execs' });
  });

  it("can't draft with nothing ticked", async () => {
    render(<CreatePaperDialog sessionId={SESSION} onClose={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Clear all' }));
    expect(screen.getByText('0 of 3 questions')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Draft paper' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Select all' }));
    expect((screen.getByRole('button', { name: 'Draft paper' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('shows no list for a single question', async () => {
    stub({ turns: TURNS.slice(0, 1) });
    render(<CreatePaperDialog sessionId={SESSION} onClose={() => {}} />);
    await screen.findByLabelText('Anything to stress? (optional)');
    expect(screen.queryByRole('checkbox')).toBeNull();
  });

  it("opens the paper as it is when query isn't drafting, and shows a refusal", async () => {
    stub({ turns: TURNS }, { status: 201, body: { id: 'p1', url: '/paper/p1', draftRunId: null, warnings: ["query couldn't draft it"] } });
    render(<CreatePaperDialog sessionId={SESSION} onClose={() => {}} />);
    fireEvent.click(await draftButton());
    await waitFor(() => expect(push).toHaveBeenCalledWith('/paper/p1'));
    expect(toast.success).toHaveBeenCalledWith('Paper created', { description: "query couldn't draft it" });

    cleanup();
    stub({ error: 'Not yours' });
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'Not yours' }), { status: 404 }));
    render(<CreatePaperDialog sessionId={SESSION} onClose={() => {}} />);
    expect((await screen.findByRole('alert')).textContent).toBe('Not yours');
    expect((screen.getByRole('button', { name: 'Draft paper' }) as HTMLButtonElement).disabled).toBe(true);
  });
});
