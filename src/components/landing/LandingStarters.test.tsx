// @vitest-environment jsdom
import { Profiler } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const { LandingStarters } = await import('./LandingStarters');

function serve(response: Response | Error) {
  vi.stubGlobal('fetch', vi.fn(async () => {
    if (response instanceof Error) throw response;
    return response;
  }));
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('LandingStarters', () => {
  it('shows the starter questions, and clicking one asks it', async () => {
    serve(json({ starterQuestions: ['What was revenue last month?', 'How many orders this week?'], hints: [], setup: [] }));
    const onAsk = vi.fn();
    render(<LandingStarters onAsk={onAsk} />);
    fireEvent.click(await screen.findByRole('button', { name: 'How many orders this week?' }));
    expect(onAsk).toHaveBeenCalledExactlyOnceWith('How many orders this week?');
    expect(screen.getAllByRole('button')).toHaveLength(2);
    expect(screen.queryByRole('note')).toBeNull();
    expect(fetch).toHaveBeenCalledWith('/api/landing', expect.anything());
  });

  it('disables the questions while a prompt is being sent', async () => {
    serve(json({ starterQuestions: ['Orders by week?'], hints: [], setup: [] }));
    const onAsk = vi.fn();
    render(<LandingStarters onAsk={onAsk} disabled />);
    const button = await screen.findByRole('button', { name: 'Orders by week?' });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(button);
    expect(onAsk).not.toHaveBeenCalled();
  });

  const SETUP = [
    { id: 'company', done: true },
    { id: 'llm', done: false },
    { id: 'warehouse', done: false },
    { id: 'first-question', done: false },
  ];

  // Each step opens in the guided setup, and Continue setup at its next open step.
  it("shows a new install's setup checklist, each step linking into the guided setup", async () => {
    serve(json({ starterQuestions: [], hints: [], setup: SETUP }));
    render(<LandingStarters onAsk={vi.fn()} />);
    const checklist = await screen.findByRole('region', { name: 'Finish setup' });
    const links = Array.from(checklist.querySelectorAll('a')).map((a) => [a.textContent, a.getAttribute('href')]);
    expect(links).toEqual([
      ['Continue setup', '/get-started'],
      ['Name your company and choose who can sign in', '/get-started?step=company'],
      ['Choose the AI provider', '/get-started?step=llm'],
      ['Connect your data', '/get-started?step=warehouse'],
      ['Ask your first question', '/get-started?step=first-question'],
    ]);
    expect(screen.getAllByLabelText('Done')).toHaveLength(1);
    expect(screen.getAllByLabelText('To do')).toHaveLength(3);
  });

  it('shows the no-semantic-layer hint with a link to onboarding', async () => {
    serve(json({ starterQuestions: [], hints: ['no-semantic-layer'], setup: [] }));
    render(<LandingStarters onAsk={vi.fn()} />);
    expect((await screen.findByRole('note')).textContent).toContain('answers rely on table and column docs');
    expect(screen.getByRole('link', { name: 'Draft one from the warehouse' }).getAttribute('href')).toBe('/settings/onboarding');
  });

  it('shows the no-dbt hint without a link, next to the questions', async () => {
    serve(json({ starterQuestions: ['Orders by week?'], hints: ['no-dbt'], setup: [] }));
    render(<LandingStarters onAsk={vi.fn()} />);
    expect((await screen.findByRole('note')).textContent).toContain('No dbt project connected');
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.getByRole('button', { name: 'Orders by week?' })).toBeTruthy();
  });

  it('renders nothing when nothing is configured for a member (no questions, no hints)', async () => {
    serve(json({ starterQuestions: [], hints: [], setup: [] }));
    const onRender = vi.fn();
    const { container } = render(
      <Profiler id="starters" onRender={onRender}>
        <LandingStarters onAsk={vi.fn()} />
      </Profiler>,
    );
    // Rendered again with the fetched (empty) info, not just still loading.
    await waitFor(() => expect(onRender.mock.calls.map(([, phase]) => phase)).toContain('update'));
    expect(container.innerHTML).toBe('');
  });

  it.each([
    ['the request fails', () => serve(json({ error: 'Unauthorized' }, 401))],
    ['the network fails', () => serve(new Error('offline'))],
  ])('renders nothing when %s', async (_case, setup) => {
    setup();
    const { container } = render(<LandingStarters onAsk={vi.fn()} />);
    expect(fetch).toHaveBeenCalled();
    // The failure is handled in promise callbacks only (no body is read): act
    // waits until they have run and renders anything they set.
    await act(async () => {});
    expect(container.innerHTML).toBe('');
  });
});
