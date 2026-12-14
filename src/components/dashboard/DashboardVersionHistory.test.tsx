// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { DashboardVersionListItem } from '@/lib/dashboard/version-author';

function version(id: string, versionNumber: number): DashboardVersionListItem {
  return {
    id, dashboard_id: 'd1', version_number: versionNumber, created_at: '2026-11-07T11:00:00.000Z',
    author_kind: 'agent', author_user_id: null, change_summary: null, thumbnail: null,
    restored_from_version_id: null, certified: false, author_email: null, author_is_viewer: false,
  };
}

const VERSIONS = [
  version('v5', 5),
  version('v3', 3),
  { ...version('v2', 2), author_kind: 'user', author_user_id: 'u2', author_email: 'sam@example.com' },
] satisfies DashboardVersionListItem[];
const restore = vi.hoisted(() => ({ result: [] as { widget: string; kind: string; detail: string }[] | { error: string } }));
vi.mock('@/hooks/useDashboardVersions', () => ({
  useDashboardVersions: () => ({ versions: VERSIONS, loading: false, error: null, restore: async () => restore.result }),
}));
const toast = vi.hoisted(() => ({ success: vi.fn(), warning: vi.fn(), error: vi.fn() }));
vi.mock('sonner', () => ({ toast }));
vi.mock('./DashboardVersionChanges', () => ({
  DashboardVersionChanges: ({ versionId }: { versionId: string }) => <p>changes of {versionId}</p>,
}));

const { DashboardVersionHistory } = await import('./DashboardVersionHistory');

beforeEach(() => {
  // The rows show relative times; pin "now" so they never depend on the clock.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-07T12:00:00.000Z'));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.clearAllMocks();
  restore.result = [];
});

function renderHistory() {
  return render(
    <DashboardVersionHistory dashboardId="d1" activeVersionId="v5" open onOpenChange={() => {}} onRestored={() => {}} />,
  );
}

const showButtons = () => screen.getAllByRole('button', { name: /changes$/ });

describe('DashboardVersionHistory', () => {
  it('shows no version changes until asked', () => {
    renderHistory();
    expect(screen.queryByText(/^changes of/)).toBeNull();
  });

  it("shows a version's changes when its Show changes is clicked", () => {
    renderHistory();
    fireEvent.click(showButtons()[1]);
    expect(screen.getByText('changes of v3')).toBeTruthy();
    expect(showButtons()[1].getAttribute('aria-expanded')).toBe('true');
  });

  it('hides the changes again on a second click', () => {
    renderHistory();
    fireEvent.click(showButtons()[1]);
    fireEvent.click(screen.getByRole('button', { name: 'Hide changes' }));
    expect(screen.queryByText(/^changes of/)).toBeNull();
  });

  it("names a version another user saved by their email's local part", () => {
    renderHistory();
    expect(screen.getByText('sam')).toBeTruthy();
  });

  async function restoreVersion3() {
    renderHistory();
    fireEvent.click(screen.getAllByRole('button', { name: 'Restore' })[0]);
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Restore' }));
  }

  it('confirms a restore that left every widget bound', async () => {
    await restoreVersion3();
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Restored to version 3'));
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it('names each widget a restore left unbound instead of a plain success', async () => {
    restore.result = [{ widget: 'Foreign', kind: 'connection-unbound', detail: 'left unbound' }];
    await restoreVersion3();
    await waitFor(() => expect(toast.warning).toHaveBeenCalled());
    expect(toast.warning.mock.calls[0][0]).toBe('Restored to version 3 with 1 note(s): Foreign — left unbound');
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("reports a failed restore with the server's message", async () => {
    // The 409 for a widget another dashboard holds, which retrying never fixes.
    const error = 'Version 3 can\'t be restored: its widget "Users" is now on another dashboard. Restore a different version.';
    restore.result = { error };
    await restoreVersion3();
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(error));
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('shows one version at a time', () => {
    renderHistory();
    fireEvent.click(showButtons()[1]);
    fireEvent.click(showButtons()[0]);
    expect(screen.getByText('changes of v5')).toBeTruthy();
    expect(screen.queryByText('changes of v3')).toBeNull();
  });
});
