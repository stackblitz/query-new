// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

/** An account in no org: its invitations and "Create organization", over a fake /api/orgs. */

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('sonner', () => ({ toast }));
vi.mock('next-auth/react', () => ({ useSession: () => ({ data: { user: { email: 'new@gmail.com' } } }) }));
vi.mock('@/hooks/useAuth', () => ({ useAuth: () => ({ signOut: vi.fn() }) }));

const { NoOrgHome } = await import('./NoOrgHome');

const INVITE = { id: '6f1c2d3e-0000-4000-8000-000000000001', orgId: 'o-acme', orgName: 'Acme', role: 'member', expiresAt: null };

let invites: (typeof INVITE)[];
let requests: { method: string; url: string }[];
const assign = vi.fn();

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

async function fakeApi(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = String(input);
  const method = init?.method ?? 'GET';
  requests.push({ method, url });
  if (url === '/api/orgs' && method === 'GET') return json({ orgs: [], activeOrgId: null, canSwitch: true, invites });
  if (url === `/api/orgs/invites/${INVITE.id}/accept`) return json({ joined: { orgId: INVITE.orgId, role: 'member' } });
  if (url === `/api/orgs/invites/${INVITE.id}/decline`) return json({ declined: true });
  throw new Error('unexpected ' + method + ' ' + url);
}

beforeEach(() => {
  invites = [INVITE];
  requests = [];
  assign.mockReset();
  vi.stubGlobal('fetch', vi.fn(fakeApi));
  vi.stubGlobal('location', { ...window.location, assign });
  toast.error.mockClear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('NoOrgHome', () => {
  it('shows who is signed in, their invitations and Create organization, and no org list', async () => {
    render(<NoOrgHome />);
    expect(await screen.findByRole('group', { name: 'Acme' })).toBeTruthy();
    expect(screen.getByText(/signed in as new@gmail\.com/)).toBeTruthy();
    expect(await screen.findByRole('button', { name: 'Create organization' })).toBeTruthy();
    expect(screen.queryByText('Current')).toBeNull();
    expect(screen.getByRole('button', { name: 'Sign Out' })).toBeTruthy();
  });

  it('accepting an invitation joins it and reloads into it', async () => {
    render(<NoOrgHome />);
    fireEvent.click(await screen.findByRole('button', { name: 'Accept invitation to Acme' }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith('/'));
    expect(requests).toContainEqual({ method: 'POST', url: `/api/orgs/invites/${INVITE.id}/accept` });
  });

  it('declining removes it, staying here', async () => {
    render(<NoOrgHome />);
    fireEvent.click(await screen.findByRole('button', { name: 'Decline invitation to Acme' }));
    await waitFor(() => expect(screen.queryByRole('group', { name: 'Acme' })).toBeNull());
    expect(assign).not.toHaveBeenCalled();
  });

  it('shows no invitations section without any', async () => {
    invites = [];
    render(<NoOrgHome />);
    expect(await screen.findByRole('button', { name: 'Create organization' })).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Invitations' })).toBeNull();
  });
});
