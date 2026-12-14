// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import type { PublicShareDTO } from '@/lib/sessions/public-share-dto';

/**
 * The share page renders from GET /api/share's public body alone:
 * the title, each message's text, story blocks under their reply and the other
 * artifacts in the panel, with no message metadata, comments or reactions in
 * the response. The collaboration widgets and chart renderers are stubbed:
 * they load their own data, through sign-in.
 */

const SHARE_ID = '55555555-5555-4555-8555-555555555555';

vi.mock('next/navigation', () => ({ useParams: () => ({ id: SHARE_ID }) }));
vi.mock('@/hooks/useAuth', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('@/components/document/ReactionBar', () => ({ ReactionBar: () => null }));
vi.mock('@/components/document/CommentsPanel', () => ({ CommentsPanel: () => null }));
vi.mock('@/components/chat/MessageCommentButton', () => ({ MessageCommentButton: () => null }));
vi.mock('@/components/chat/AskDataTeamButton', () => ({ AskDataTeamButton: () => null }));
vi.mock('@/components/document/ChartView', () => ({
  ChartView: ({ config }: { config: { title?: string } }) => <div data-testid="chart">{config.title}</div>,
}));
vi.mock('@/components/story/StoryBlockView', () => ({
  StoryBlockView: ({ block }: { block: { title?: string } }) => <div data-testid="block">{block.title}</div>,
}));

const { default: SharePage } = await import('./page');

const AT = '2026-12-01T10:00:00.000Z';
const BODY: PublicShareDTO = {
  session: { id: 's1', title: 'Signups review', created_at: new Date(AT) },
  messages: [
    { id: 'm1', role: 'user', content: 'Why did signups drop?', created_at: new Date(AT) },
    { id: 'm2', role: 'assistant', content: 'They fell by twelve percent.', created_at: new Date(AT) },
  ],
  artifacts: [
    { id: 'a1', message_id: 'm2', type: 'chart', title: 'Weekly signups', data: { type: 'line', title: 'Weekly signups', xAxis: 'week', yAxis: 'n', data: [] }, created_at: new Date(AT) },
    { id: 'b1', message_id: 'm2', type: 'block', title: null, data: { kind: 'callout', title: 'Drop started in week 3' } as never, created_at: new Date(AT) },
  ],
};

let fetched: string[] = [];

beforeEach(() => {
  fetched = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      fetched.push(url);
      return new Response(JSON.stringify(BODY), { status: 200, headers: { 'content-type': 'application/json' } });
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('/share/[id]', () => {
  it('renders the conversation and its artifacts from the public body', async () => {
    render(<SharePage />);
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Signups review'));
    expect(fetched).toEqual([`/api/share?id=${SHARE_ID}`]);
    expect(screen.getByText('Why did signups drop?')).toBeTruthy();
    expect(screen.getByText('They fell by twelve percent.')).toBeTruthy();
    // The story block under its reply; the chart in the panel, selected.
    expect(screen.getByTestId('block').textContent).toBe('Drop started in week 3');
    expect(screen.getByRole('heading', { level: 3 }).textContent).toBe('Weekly signups');
    expect(within(screen.getByRole('button', { name: /Weekly signups/ })).getByText('Weekly signups')).toBeTruthy();
    expect(screen.getAllByTestId('chart').map((c) => c.textContent)).toEqual(['Weekly signups']);
  });

  it("shows the API's error when the link is unknown or expired", async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'Share link has expired' }), { status: 410 })));
    render(<SharePage />);
    await waitFor(() => expect(screen.getByText('Share link has expired')).toBeTruthy());
  });
});
