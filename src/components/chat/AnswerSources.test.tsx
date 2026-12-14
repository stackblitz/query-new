// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { resetOrgConnectionsCache, type OrgConnectionInfo } from '@/hooks/useOrgConnections';
import type { ChatMessage } from '@/types';

/** An answer's Sources line (W.11) over a fake GET /api/connections. */

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock('@/hooks/useAuth', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('./AskDataTeamButton', () => ({ AskDataTeamButton: () => null }));

const { AnswerSources } = await import('./AnswerSources');
const { MessageBubble } = await import('./MessageBubble');

const FINANCE: OrgConnectionInfo = { id: 'finance', label: 'Finance', type: 'snowflake', engine: 'Snowflake' };
const MARKETING: OrgConnectionInfo = { id: 'marketing', label: 'Marketing', type: 'bigquery', engine: 'BigQuery' };
const SOURCES = [{ connection: 'finance', queries: 2 }, { connection: 'marketing', queries: 1 }];

let listed: () => Response;
const fetchMock = vi.fn<(url: string) => Promise<Response>>();

beforeEach(() => {
  resetOrgConnectionsCache();
  listed = () => Response.json({ connections: [FINANCE, MARKETING] });
  fetchMock.mockReset().mockImplementation(async () => listed());
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

// Let the list land and render.
const settle = async () => {
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  await new Promise((r) => setTimeout(r, 0));
};

describe('AnswerSources', () => {
  it('names each connection with its engine and how many queries ran there', async () => {
    render(<AnswerSources sources={SOURCES} />);
    const line = await screen.findByLabelText('Sources');
    await screen.findByTitle('Ran on Marketing (BigQuery)');
    expect(line.textContent).toBe('Sources:Finance (Snowflake)· 2 queries—Marketing (BigQuery)· 1 query');
  });

  it('renders nothing in a single-connection org', async () => {
    listed = () => Response.json({ connections: [FINANCE] });
    const { container } = render(<AnswerSources sources={SOURCES} />);
    await settle();
    expect(container.innerHTML).toBe('');
  });

  it("renders nothing when the list can't be read", async () => {
    listed = () => new Response('{}', { status: 503 });
    const { container } = render(<AnswerSources sources={SOURCES} />);
    await settle();
    expect(container.innerHTML).toBe('');
  });

  it('renders nothing, and asks for nothing, with fewer than two sources', () => {
    const { container } = render(<><AnswerSources /><AnswerSources sources={[{ connection: 'finance', queries: 3 }]} /></>);
    expect(container.innerHTML).toBe('');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('MessageBubble Sources line', () => {
  const message: ChatMessage = { id: 'm1', role: 'assistant', content: 'ARR is up 12%.', timestamp: new Date(0), connectionId: null };

  it('ends an answer that ran on two connections, without changing its text', async () => {
    render(<MessageBubble message={{ ...message, querySources: SOURCES }} sessionId="s1" />);
    expect((await screen.findByLabelText('Sources')).textContent).toContain('Finance (Snowflake)· 2 queries');
    expect(screen.getByText('ARR is up 12%.')).toBeTruthy();
  });

  it('shows none on an answer that recorded no sources (one connection, or from before)', () => {
    render(<MessageBubble message={{ ...message, connectionId: 'finance' }} sessionId="s1" />);
    expect(screen.queryByLabelText('Sources')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalledWith('/api/connections');
  });

  it('shows none while the answer streams', () => {
    render(<MessageBubble message={{ ...message, querySources: SOURCES, isStreaming: true }} sessionId="s1" />);
    expect(screen.queryByLabelText('Sources')).toBeNull();
  });
});
