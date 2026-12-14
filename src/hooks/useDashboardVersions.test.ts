// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, renderHook } from '@testing-library/react';
import { useDashboardVersions } from './useDashboardVersions';

/**
 * restore hands back the warnings the restore route returns (each widget left
 * unbound from its connection), so the version history can show them
 * instead of a plain success; a failed restore hands back the server's error text
 * (the 409 that names a widget another dashboard holds, the 503 "try again").
 */

const UNBOUND = { widget: 'Foreign', kind: 'connection-unbound', detail: 'left unbound' };

function stubRestore(res: () => Response) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) =>
      url.endsWith('/restore') && init?.method === 'POST' ? res() : new Response('[]', { status: 200 }),
    ),
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('useDashboardVersions restore', () => {
  it("returns the restore's warnings", async () => {
    stubRestore(() => new Response(JSON.stringify({ success: true, warnings: [UNBOUND] }), { status: 200 }));
    const { result } = renderHook(() => useDashboardVersions('d1', false));
    expect(await result.current.restore('v2')).toEqual([UNBOUND]);
  });

  it('returns no warnings for a restore that sent none', async () => {
    stubRestore(() => new Response(JSON.stringify({ success: true }), { status: 200 }));
    const { result } = renderHook(() => useDashboardVersions('d1', false));
    expect(await result.current.restore('v2')).toEqual([]);
  });

  it("returns the server's error text for a failed restore", async () => {
    stubRestore(() => new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403 }));
    const { result } = renderHook(() => useDashboardVersions('d1', false));
    expect(await result.current.restore('v2')).toEqual({ error: 'Forbidden' });
  });

  it('returns the 409 message that names the widget another dashboard holds', async () => {
    const error = 'Version 2 can\'t be restored: its widget "Users" is now on another dashboard. Restore a different version.';
    stubRestore(() => new Response(JSON.stringify({ error }), { status: 409 }));
    const { result } = renderHook(() => useDashboardVersions('d1', false));
    expect(await result.current.restore('v2')).toEqual({ error });
  });

  it('falls back to a generic message when the failure has no error text', async () => {
    stubRestore(() => new Response('<html>Bad gateway</html>', { status: 502 }));
    const { result } = renderHook(() => useDashboardVersions('d1', false));
    expect(await result.current.restore('v2')).toEqual({ error: 'Could not restore version' });
  });
});
