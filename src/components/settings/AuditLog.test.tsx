// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

/** The audit log's Export CSV link over a fake /api/admin/audit-events. */

const { AuditLog } = await import('./AuditLog');

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(
    JSON.stringify({ items: [{ id: 'e1', createdAt: '2026-11-12T10:00:00Z', actorEmail: 'ann@acme.com', action: 'user.add', target: null, metadata: null }], nextCursor: null }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  )));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('AuditLog', () => {
  it('exports the rows the list shows: its applied filters', async () => {
    render(<AuditLog />);
    await screen.findByText('user.add');
    const link = () => screen.getByRole('link', { name: 'Export CSV' });
    expect(link().getAttribute('href')).toBe('/api/admin/audit-events/export');
    expect(link().hasAttribute('download')).toBe(true);
    fireEvent.change(screen.getByLabelText('Action'), { target: { value: 'user.add' } });
    fireEvent.change(screen.getByLabelText('To'), { target: { value: '2026-11-12' } });
    expect(link().getAttribute('href')).toBe('/api/admin/audit-events/export');
    fireEvent.click(screen.getByRole('button', { name: 'Filter' }));
    const params = new URL(link().getAttribute('href')!, 'http://localhost').searchParams;
    expect(params.get('action')).toBe('user.add');
    // The day after, exclusive, as the list asks for.
    expect(params.get('to')).toBe(new Date('2026-11-13T00:00:00').toISOString());
  });

  it("starts filtered to initialAction, a support-access notification's link", async () => {
    render(<AuditLog initialAction="support.start" />);
    await screen.findByText('user.add');
    expect((screen.getByLabelText('Action') as HTMLInputElement).value).toBe('support.start');
    expect(new URL(String(vi.mocked(fetch).mock.calls[0][0]), 'http://localhost').searchParams.get('action')).toBe('support.start');
  });
});

