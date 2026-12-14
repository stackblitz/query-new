// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { resetOrgConnectionsCache, type OrgConnectionInfo } from '@/hooks/useOrgConnections';

/** The composer's Sources picker over a fake GET /api/connections. */

vi.mock('@/hooks/useModelMode', () => ({
  useModelMode: () => ({ model: 'default', setModel: vi.fn(), available: ['default'] }),
}));
vi.mock('@/hooks/useSpeechInput', () => ({
  useSpeechInput: () => ({ isRecording: false, interimTranscript: '', toggleRecording: vi.fn(), browserSupportsSpeechRecognition: false }),
}));

const { SourcesPicker } = await import('./SourcesPicker');
const { InputArea, SOURCES_LOCKED_REASON } = await import('./InputArea');

const FINANCE: OrgConnectionInfo = { id: 'finance', label: 'Finance', type: 'snowflake', engine: 'Snowflake', description: 'Revenue and billing' };
const APP_DB: OrgConnectionInfo = { id: 'app_db', label: 'App database', type: 'postgres', engine: 'PostgreSQL' };

let listed: () => Response;
const fetchMock = vi.fn<(url: string) => Promise<Response>>();

beforeEach(() => {
  resetOrgConnectionsCache();
  listed = () => Response.json({ connections: [FINANCE, APP_DB] });
  fetchMock.mockReset().mockImplementation(async () => listed());
  vi.stubGlobal('fetch', fetchMock);
  window.matchMedia ??= ((query: string) => ({ matches: false, media: query })) as unknown as typeof window.matchMedia;
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

// Let the list land and render.
const settle = async () => {
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  await act(async () => {});
};

// From the keyboard: jsdom has no PointerEvent for Radix's pointerdown.
const openMenu = async () => {
  const trigger = await screen.findByRole('button', { name: /^Sources/ });
  fireEvent.keyDown(trigger, { key: 'Enter' });
  return screen.findByRole('menu');
};

function Controlled({ initial = [] as string[], onChange = vi.fn() }) {
  const [value, setValue] = useState(initial);
  return (
    <SourcesPicker
      value={value}
      onChange={(ids) => {
        onChange(ids);
        setValue(ids);
      }}
    />
  );
}

describe('SourcesPicker', () => {
  it('starts on Auto, all databases', async () => {
    render(<Controlled />);
    expect(await screen.findByRole('button', { name: 'Sources: Auto, all databases' })).toBeTruthy();
    expect(screen.queryByRole('list', { name: 'Picked sources' })).toBeNull();
  });

  it("lists each connection with its engine and description, and Auto checked", async () => {
    render(<Controlled />);
    const menu = await openMenu();
    expect(menu.textContent).toContain('Auto, all databases');
    expect(menu.textContent).toContain('Finance (Snowflake)Revenue and billing');
    expect(menu.textContent).toContain('App database (PostgreSQL)');
    const boxes = screen.getAllByRole('menuitemcheckbox');
    expect(boxes.map((b) => b.getAttribute('aria-checked'))).toEqual(['false', 'false']);
  });

  it('picks a database, shown as a chip, and keeps the menu open for another', async () => {
    const onChange = vi.fn();
    render(<Controlled onChange={onChange} />);
    await openMenu();
    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: /App database/ }));
    expect(onChange).toHaveBeenLastCalledWith(['app_db']);
    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: /Finance/ }));
    expect(onChange).toHaveBeenLastCalledWith(['app_db', 'finance']);
    // The open menu hides the rest of the page from the accessibility tree.
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    const chips = await screen.findByRole('list', { name: 'Picked sources' });
    expect(chips.textContent).toBe('App databaseFinance');
  });

  it('removes a pick from its chip', async () => {
    const onChange = vi.fn();
    render(<Controlled initial={['finance', 'app_db']} onChange={onChange} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove Finance' }));
    expect(onChange).toHaveBeenLastCalledWith(['app_db']);
    expect(screen.getByRole('list', { name: 'Picked sources' }).textContent).toBe('App database');
  });

  it('goes back to Auto from the menu', async () => {
    const onChange = vi.fn();
    render(<Controlled initial={['finance']} onChange={onChange} />);
    await openMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: /Auto, all databases/ }));
    expect(onChange).toHaveBeenLastCalledWith([]);
    expect(await screen.findByRole('button', { name: 'Sources: Auto, all databases' })).toBeTruthy();
  });

  it('shows no chip for a pick that is no longer an enabled connection', async () => {
    render(<Controlled initial={['gone', 'finance']} />);
    expect((await screen.findByRole('list', { name: 'Picked sources' })).textContent).toBe('Finance');
  });

  it('renders nothing in a single-connection org', async () => {
    listed = () => Response.json({ connections: [FINANCE] });
    const { container } = render(<Controlled />);
    await settle();
    expect(container.innerHTML).toBe('');
  });

  it('can be locked, saying why, with its menu and chip removal off', async () => {
    render(<SourcesPicker value={['finance']} onChange={vi.fn()} lockedReason="Busy" />);
    const trigger = await screen.findByRole('button', { name: 'Sources: 1 picked' });
    expect((trigger as HTMLButtonElement).disabled).toBe(true);
    expect(trigger.getAttribute('title')).toBe('Busy');
    expect(document.getElementById(trigger.getAttribute('aria-describedby') ?? '')?.textContent).toBe('Busy');
    expect((screen.getByRole('button', { name: 'Remove Finance' }) as HTMLButtonElement).disabled).toBe(true);
  });

  // A run can start with the menu open (another member's run, a server-started round).
  it('closes an open menu when locked, so its picks cannot change mid-run, and keeps it closed after', async () => {
    const onChange = vi.fn();
    const { rerender } = render(<SourcesPicker value={['finance']} onChange={onChange} />);
    await openMenu();
    const auto = screen.getByRole('menuitem', { name: /Auto, all databases/ });
    const appDb = screen.getByRole('menuitemcheckbox', { name: /App database/ });

    rerender(<SourcesPicker value={['finance']} onChange={onChange} lockedReason="Busy" />);
    expect(screen.queryByRole('menu')).toBeNull();
    fireEvent.click(auto);
    fireEvent.click(appDb);
    expect(onChange).not.toHaveBeenCalled();

    rerender(<SourcesPicker value={['finance']} onChange={onChange} />);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it("renders nothing when the list can't be read", async () => {
    listed = () => new Response('{}', { status: 503 });
    const { container } = render(<Controlled />);
    await settle();
    expect(container.innerHTML).toBe('');
  });
});

describe('InputArea Sources', () => {
  it('shows the picker in the composer when given the session\'s Sources', async () => {
    render(<InputArea onSend={vi.fn()} sources={{ value: [], onChange: vi.fn() }} />);
    expect(await screen.findByRole('button', { name: 'Sources: Auto, all databases' })).toBeTruthy();
  });

  // A message sent mid-run steers it, and a steer keeps the run's Sources (steer/route.ts).
  it('locks the picker while a run is going, saying why, and unlocks it after', async () => {
    const props = { onSend: vi.fn(), onSteer: vi.fn(), canSteer: true, sources: { value: ['finance'], onChange: vi.fn() } };
    const { rerender } = render(<InputArea {...props} isLoading />);
    const trigger = await screen.findByRole('button', { name: 'Sources: 1 picked' });
    expect((trigger as HTMLButtonElement).disabled).toBe(true);
    expect(trigger.getAttribute('title')).toBe(SOURCES_LOCKED_REASON);
    expect(document.getElementById(trigger.getAttribute('aria-describedby') ?? '')?.textContent).toBe(SOURCES_LOCKED_REASON);
    expect((screen.getByRole('button', { name: 'Remove Finance' }) as HTMLButtonElement).disabled).toBe(true);

    rerender(<InputArea {...props} isLoading={false} />);
    const unlocked = screen.getByRole('button', { name: 'Sources: 1 picked' });
    expect((unlocked as HTMLButtonElement).disabled).toBe(false);
    expect(unlocked.getAttribute('aria-describedby')).toBeNull();
    expect((screen.getByRole('button', { name: 'Remove Finance' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('has no picker, and asks for no connections, without Sources', async () => {
    render(<InputArea onSend={vi.fn()} />);
    await act(async () => {});
    expect(screen.queryByRole('button', { name: /^Sources/ })).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
