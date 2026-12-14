// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { parseHashFragment, readPendingPrompt } from '@/lib/pending-prompt';
import { ChatModeIndicator } from './ChatModeIndicator';

const push = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }));
vi.mock('sonner', () => ({ toast: { error: vi.fn() } }));

afterEach(() => {
  cleanup();
  push.mockClear();
  localStorage.clear();
  sessionStorage.clear();
  vi.unstubAllGlobals();
});

// The dashboard's chat is its own useChat, so the picks go with the handoff.
describe('ChatModeIndicator switching a routed chat to a dashboard', () => {
  async function switchToDashboard(connectionIds?: string[]) {
    sessionStorage.setItem('query-new-routed-s1', 'chat');
    vi.stubGlobal('confirm', () => true);
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ id: 'd1' }) }) as Response));
    render(<ChatModeIndicator sessionId="s1" firstUserMessage="churn dashboard" connectionIds={connectionIds} />);
    fireEvent.click(await screen.findByRole('button', { name: /switch to dashboard/i }));
    await waitFor(() => expect(push).toHaveBeenCalledOnce());
    const nonce = parseHashFragment(String(push.mock.calls[0][0]).replace('/dashboard/d1', ''));
    return readPendingPrompt(nonce!);
  }

  it('carries the Sources picks', async () => {
    expect(await switchToDashboard(['finance'])).toMatchObject({
      prompt: 'churn dashboard',
      mode: 'dashboard',
      connectionIds: ['finance'],
    });
  });

  it('carries none without picks', async () => {
    expect(await switchToDashboard([])).not.toHaveProperty('connectionIds');
  });
});
