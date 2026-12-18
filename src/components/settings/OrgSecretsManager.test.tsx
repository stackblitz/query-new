// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

/**
 * Secrets card over a fake /api/admin/org-secrets. Besides the flows, every
 * test checks the value never lingers in the DOM, a toast or the console.
 */

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('sonner', () => ({ toast }));

const { OrgSecretsManager } = await import('./OrgSecretsManager');
const { OrgSecretInput } = await import('./OrgSecretInput');

const VALUE = 'hunter2-very-secret';
const PEM_BODY = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7';
const PEM = ['-----BEGIN PRIVATE KEY-----', PEM_BODY, 'aGVsbG8gd29ybGQ=', '-----END PRIVATE KEY-----', ''].join('\n');

let stored: Map<string, string>;
let referencedNames: string[] | null;
let available: boolean;
let putError: { status: number; error: string } | null;
let listError: string | null;
let requests: { method: string; url: string; body?: unknown }[];

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

async function fakeApi(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const full = String(input);
  const url = full.split('?')[0];
  const force = full.includes('force=1');
  const method = init?.method ?? 'GET';
  const body = init?.body ? JSON.parse(String(init.body)) : undefined;
  requests.push({ method, url: full, body });
  if (url === '/api/admin/org-secrets' && method === 'GET') {
    if (listError) return json({ error: listError }, 500);
    const secrets = [...stored.entries()].map(([name, updatedAt]) => ({ name, updatedAt }));
    return json({ available, secrets, referencedNames });
  }
  const name = decodeURIComponent(url.replace('/api/admin/org-secrets/', ''));
  if (method === 'PUT') {
    if (putError) return json({ error: putError.error }, putError.status);
    if (body?.create && stored.has(name)) return json({ error: 'A secret with that name already exists. Rotate it from the list to replace its value.' }, 409);
    stored.set(name, '2026-10-30T12:00:00.000Z');
    return json({ name, updatedAt: '2026-10-30T12:00:00.000Z' });
  }
  if (method === 'DELETE') {
    if (!force && (referencedNames === null || referencedNames.includes(name))) {
      return json({ error: 'Not deleted: the org config uses it. Confirm to delete anyway.', inUse: true }, 409);
    }
    if (!stored.delete(name)) return json({ error: 'Not found' }, 404);
    return json({ success: true });
  }
  throw new Error(`unexpected ${method} ${url}`);
}

// jsdom's Blob has no text(); browsers' does, and the component reads files with it.
function file(content: string, name: string) {
  const f = new File([content], name);
  return Object.assign(f, { text: vi.fn(async () => content) });
}

const consoleSpies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
  vi.spyOn(console, level).mockImplementation(() => {}),
);

function expectValueNowhere(value = VALUE) {
  expect(document.body.innerHTML).not.toContain(value);
  for (const input of document.querySelectorAll('input')) expect(input.value).not.toContain(value);
  const seen = JSON.stringify([toast.success.mock.calls, toast.error.mock.calls, ...consoleSpies.map((s) => s.mock.calls)]);
  expect(seen).not.toContain(value);
}

beforeEach(() => {
  stored = new Map([['SF_TOKEN', '2026-10-01T09:00:00.000Z']]);
  referencedNames = [];
  available = true;
  putError = null;
  listError = null;
  requests = [];
  vi.stubGlobal('fetch', vi.fn(fakeApi));
  vi.stubGlobal('confirm', vi.fn(() => true));
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn(async () => {}) }, configurable: true });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function renderManager() {
  render(<OrgSecretsManager />);
  await screen.findByText('SF_TOKEN');
}

function row(name: string) {
  return screen.getByText(name).closest('li') as HTMLElement;
}

describe('OrgSecretsManager', () => {
  it('lists names with their secret: reference, never values', async () => {
    referencedNames = ['SF_TOKEN'];
    await renderManager();
    expect(within(row('SF_TOKEN')).getByText('secret:SF_TOKEN')).toBeTruthy();
    expect(within(row('SF_TOKEN')).getByText(/used by the org config/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Copy secret:SF_TOKEN' }));
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith('secret:SF_TOKEN');
  });

  it('reports a clipboard failure instead of throwing', async () => {
    vi.mocked(navigator.clipboard.writeText).mockRejectedValueOnce(new Error('denied'));
    await renderManager();
    fireEvent.click(screen.getByRole('button', { name: 'Copy secret:SF_TOKEN' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Failed to copy to clipboard'));
  });

  it('clears the copied-indicator timer on unmount', async () => {
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
    await renderManager();
    fireEvent.click(screen.getByRole('button', { name: 'Copy secret:SF_TOKEN' }));
    await waitFor(() => expect(setTimeoutSpy.mock.calls.some(([, ms]) => ms === 2000)).toBe(true));
    const timer = setTimeoutSpy.mock.results[setTimeoutSpy.mock.calls.findIndex(([, ms]) => ms === 2000)].value;
    cleanup();
    expect(clearTimeoutSpy).toHaveBeenCalledWith(timer);
    setTimeoutSpy.mockRestore();
    clearTimeoutSpy.mockRestore();
  });

  it('explains instead of showing the form when ENCRYPTION_SECRET is unset', async () => {
    available = false;
    render(<OrgSecretsManager />);
    expect(await screen.findByText(/ENCRYPTION_SECRET, the key they are encrypted with, isn.t set/)).toBeTruthy();
    expect(screen.queryByLabelText('Secret name')).toBeNull();
    expect(screen.queryByLabelText('Secret value')).toBeNull();
    expect(screen.queryByText('SF_TOKEN')).toBeNull();
  });

  it('shows an empty state', async () => {
    stored.clear();
    render(<OrgSecretsManager />);
    expect(await screen.findByText('No secrets yet.')).toBeTruthy();
  });

  it('adds a secret, clears the value and refreshes the list', async () => {
    await renderManager();
    fireEvent.change(screen.getByLabelText('Secret name'), { target: { value: 'OPENAI_KEY' } });
    fireEvent.change(screen.getByLabelText('Secret value'), { target: { value: VALUE } });
    expect((screen.getByLabelText('Secret value') as HTMLInputElement).type).toBe('password');
    expect(document.body.innerHTML).not.toContain(VALUE);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect(await screen.findByText('OPENAI_KEY')).toBeTruthy();
    expect(requests).toContainEqual({ method: 'PUT', url: '/api/admin/org-secrets/OPENAI_KEY', body: { value: VALUE, create: true } });
    expect(confirm).not.toHaveBeenCalled();
    expect(toast.success).toHaveBeenCalledWith('Saved "OPENAI_KEY"');
    expect((screen.getByLabelText('Secret name') as HTMLInputElement).value).toBe('');
    expectValueNowhere();
  });

  it('rotates an existing secret only after confirmation', async () => {
    await renderManager();
    fireEvent.click(screen.getByRole('button', { name: 'Rotate SF_TOKEN' }));
    const input = screen.getByLabelText('New value for SF_TOKEN');
    fireEvent.change(input, { target: { value: VALUE } });

    vi.mocked(confirm).mockReturnValueOnce(false);
    fireEvent.click(within(row('SF_TOKEN')).getByRole('button', { name: 'Rotate' }));
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('Replace the value of "SF_TOKEN"'));
    expect(requests.filter((r) => r.method === 'PUT')).toHaveLength(0);

    fireEvent.click(within(row('SF_TOKEN')).getByRole('button', { name: 'Rotate' }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Rotated "SF_TOKEN"'));
    expect(requests).toContainEqual({ method: 'PUT', url: '/api/admin/org-secrets/SF_TOKEN', body: { value: VALUE } });
    await waitFor(() => expect(screen.queryByLabelText('New value for SF_TOKEN')).toBeNull());
    expectValueNowhere();
  });

  it('treats typing an existing name in the add form as a rotation', async () => {
    await renderManager();
    fireEvent.change(screen.getByLabelText('Secret name'), { target: { value: 'SF_TOKEN' } });
    fireEvent.change(screen.getByLabelText('Secret value'), { target: { value: VALUE } });
    fireEvent.click(screen.getByRole('button', { name: 'Rotate' }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Rotated "SF_TOKEN"'));
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it('deletes after confirmation and warns when the config uses it', async () => {
    referencedNames = ['SF_TOKEN'];
    await renderManager();

    vi.mocked(confirm).mockReturnValueOnce(false);
    fireEvent.click(screen.getByRole('button', { name: 'Delete SF_TOKEN' }));
    expect(confirm).toHaveBeenLastCalledWith(expect.stringContaining('The current org config uses secret:SF_TOKEN'));
    expect(requests.filter((r) => r.method === 'DELETE')).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: 'Delete SF_TOKEN' }));
    expect(await screen.findByText('No secrets yet.')).toBeTruthy();
    // Warned, so it sends force: the server refuses a secret in use without it.
    expect(requests).toContainEqual({ method: 'DELETE', url: '/api/admin/org-secrets/SF_TOKEN?force=1', body: undefined });
    expect(toast.success).toHaveBeenCalledWith('Deleted "SF_TOKEN"');
  });

  it('does not send force when the list said the secret is unused, and reloads when the server refuses', async () => {
    await renderManager();
    // The config started using it after the list loaded.
    referencedNames = ['SF_TOKEN'];
    fireEvent.click(screen.getByRole('button', { name: 'Delete SF_TOKEN' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Not deleted: the org config uses it. Confirm to delete anyway.'));
    expect(requests).toContainEqual({ method: 'DELETE', url: '/api/admin/org-secrets/SF_TOKEN', body: undefined });
    expect(stored.has('SF_TOKEN')).toBe(true);
    await waitFor(() => expect(screen.getByText('used by the org config', { exact: false })).toBeTruthy());
  });

  it('shows no form until the list has loaded', async () => {
    render(<OrgSecretsManager />);
    expect(screen.getByText('Loading…')).toBeTruthy();
    expect(screen.queryByLabelText('Secret name')).toBeNull();
    expect(await screen.findByLabelText('Secret name')).toBeTruthy();
  });

  it('shows the error and a retry, not an empty list or the form, when loading fails', async () => {
    listError = 'Could not load secrets';
    render(<OrgSecretsManager />);
    expect((await screen.findByRole('alert')).textContent).toBe('Could not load secrets');
    expect(screen.queryByText('No secrets yet.')).toBeNull();
    expect(screen.queryByLabelText('Secret name')).toBeNull();

    listError = null;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('SF_TOKEN')).toBeTruthy();
    expect(screen.getByLabelText('Secret name')).toBeTruthy();
  });

  it('refuses to overwrite a secret added elsewhere meanwhile, and refreshes the list', async () => {
    await renderManager();
    stored.set('OPENAI_KEY', '2026-10-30T09:00:00.000Z');
    fireEvent.change(screen.getByLabelText('Secret name'), { target: { value: 'OPENAI_KEY' } });
    fireEvent.change(screen.getByLabelText('Secret value'), { target: { value: VALUE } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/already exists/);
    expect(await screen.findByText('OPENAI_KEY')).toBeTruthy();
    expect(stored.get('OPENAI_KEY')).toBe('2026-10-30T09:00:00.000Z');
    // The refreshed list makes it a rotation; the value stays in the field for
    // that, only as the input's live value, never in the markup or a toast.
    expect(await screen.findByRole('button', { name: 'Rotate' })).toBeTruthy();
    expect(document.body.innerHTML).not.toContain(VALUE);
    expect(JSON.stringify([toast.success.mock.calls, toast.error.mock.calls])).not.toContain(VALUE);
  });

  it.each([
    [[], 'Delete "SF_TOKEN"? This can\'t be undone.'],
    [null, "The org config couldn't be checked"],
  ])('delete confirmation with referencedNames=%j', async (refs, message) => {
    referencedNames = refs;
    await renderManager();
    vi.mocked(confirm).mockReturnValueOnce(false);
    fireEvent.click(screen.getByRole('button', { name: 'Delete SF_TOKEN' }));
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining(message));
    expect(confirm).not.toHaveBeenCalledWith(expect.stringContaining('The current org config uses'));
  });

  it('shows the API error on delete, and refreshes the list after a 404', async () => {
    stored.set('OTHER', '2026-10-01T09:00:00.000Z');
    await renderManager();
    // Deleted elsewhere meanwhile, and another one added.
    stored.clear();
    stored.set('NEW_ONE', '2026-10-30T09:00:00.000Z');
    fireEvent.click(screen.getByRole('button', { name: 'Delete SF_TOKEN' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Not found'));
    expect(await screen.findByText('NEW_ONE')).toBeTruthy();
    expect(screen.queryByText('SF_TOKEN')).toBeNull();
    expect(screen.queryByText('OTHER')).toBeNull();
  });
});

describe('OrgSecretInput', () => {
  function fill(name: string, value: string) {
    fireEvent.change(screen.getByLabelText('Secret name'), { target: { value: name } });
    fireEvent.change(screen.getByLabelText('Secret value'), { target: { value } });
  }

  it.each(['has space', 'a/b', 'émoji', '..'])('rejects the name %j client-side', (name) => {
    render(<OrgSecretInput />);
    fill(name, VALUE);
    expect(screen.getByRole('alert').textContent).toBe('Invalid secret name: use letters, digits, "_", "." or "-", starting with a letter, digit or "_"');
    expect(screen.getByLabelText('Secret name').getAttribute('aria-invalid')).toBe('true');
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('never echoes a rejected name, which may be a pasted secret', () => {
    render(<OrgSecretInput />);
    fill(`pasted ${VALUE}`, 'x');
    expect(screen.getByRole('alert').textContent).not.toContain(VALUE);
  });

  it('refuses a name with a known key prefix', () => {
    render(<OrgSecretInput />);
    fill('sk-proj-abc123', VALUE);
    expect(screen.getByRole('alert').textContent).toMatch(/looks like a key, not a name/);
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('warns, without blocking, when the name merely looks generated', () => {
    render(<OrgSecretInput />);
    fill('a3f9c2e1b7d84f6a9e0c5b2d', VALUE);
    expect(screen.getByText(/looks like a key, not a name/)).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(false);

    fill('SF_TOKEN', VALUE);
    expect(screen.queryByText(/looks like a key/)).toBeNull();
  });

  it('needs a non-empty value of at most 64 KB', () => {
    render(<OrgSecretInput />);
    fill('OK', '');
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByRole('alert')).toBeNull();

    fill('OK', 'x'.repeat(64 * 1024 + 1));
    expect(screen.getByRole('alert').textContent).toBe('Secret value exceeds 65536 bytes');
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);

    fill('OK', 'x'.repeat(64 * 1024));
    expect(screen.queryByRole('alert')).toBeNull();
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('shows the API message when the server refuses, without the value', async () => {
    putError = { status: 500, error: 'Org secrets need ENCRYPTION_SECRET to be set' };
    render(<OrgSecretInput />);
    fill('SF_TOKEN', VALUE);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Org secrets need ENCRYPTION_SECRET to be set');
    // Kept in the field for a retry, but only as its live value: not in the markup.
    expect((screen.getByLabelText('Secret value') as HTMLInputElement).value).toBe(VALUE);
    expect(document.body.innerHTML).not.toContain(VALUE);
    expect(JSON.stringify(consoleSpies.map((s) => s.mock.calls))).not.toContain(VALUE);
  });

  it('hands the parent the name and time only', async () => {
    const onSaved = vi.fn();
    render(<OrgSecretInput name="WAREHOUSE_PASSWORD" onSaved={onSaved} />);
    expect(screen.queryByLabelText('Secret name')).toBeNull();
    fireEvent.change(screen.getByLabelText('New value for WAREHOUSE_PASSWORD'), { target: { value: VALUE } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith({ name: 'WAREHOUSE_PASSWORD', updatedAt: '2026-10-30T12:00:00.000Z' }));
    expectValueNowhere();
  });

  it('first-time setup adds a fixed name without permission to replace it', async () => {
    render(<OrgSecretInput name="OPENAI_KEY" createOnly />);
    fireEvent.change(screen.getByLabelText('New value for OPENAI_KEY'), { target: { value: VALUE } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(requests).toContainEqual({ method: 'PUT', url: '/api/admin/org-secrets/OPENAI_KEY', body: { value: VALUE, create: true } }));
    expect(confirm).not.toHaveBeenCalled();
  });

  it('with a fixed name, asks before saving even when existingNames does not list it', async () => {
    render(<OrgSecretInput name="WAREHOUSE_PASSWORD" />);
    fireEvent.change(screen.getByLabelText('New value for WAREHOUSE_PASSWORD'), { target: { value: VALUE } });
    vi.mocked(confirm).mockReturnValueOnce(false);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('If it\'s already set, everything that uses secret:WAREHOUSE_PASSWORD'));
    expect(requests.filter((r) => r.method === 'PUT')).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Saved "WAREHOUSE_PASSWORD"'));
  });

  it('skips the confirmation only when the caller opts out', async () => {
    render(<OrgSecretInput name="WAREHOUSE_PASSWORD" existingNames={['WAREHOUSE_PASSWORD']} confirmOverwrite={false} />);
    fireEvent.change(screen.getByLabelText('New value for WAREHOUSE_PASSWORD'), { target: { value: VALUE } });
    fireEvent.click(screen.getByRole('button', { name: 'Rotate' }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Rotated "WAREHOUSE_PASSWORD"'));
    expect(confirm).not.toHaveBeenCalled();
  });

  it.each([
    ['PRIVATE KEY', '-----BEGIN PRIVATE KEY-----' + PEM_BODY + '-----END PRIVATE KEY-----'],
    ['OPENSSH PRIVATE KEY', '-----BEGIN OPENSSH PRIVATE KEY-----b3BlbnNzaC1rZXk='],
    ['ENCRYPTED PRIVATE KEY', 'prefix -----BEGIN ENCRYPTED PRIVATE KEY-----' + PEM_BODY],
    // Firefox turns the pasted line breaks into spaces.
    ['PRIVATE KEY with spaces', '-----BEGIN PRIVATE KEY----- ' + PEM_BODY + ' -----END PRIVATE KEY-----'],
  ])('rejects a %s pasted without its line breaks', (_kind, flattened) => {
    render(<OrgSecretInput />);
    fill('SF_KEY', flattened);
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toBe('PEM keys must keep their line breaks — use Load from file');
    expect(alert.textContent).not.toContain(PEM_BODY);
    expect(screen.getByLabelText('Secret value').getAttribute('aria-invalid')).toBe('true');
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('accepts values that merely mention BEGIN', () => {
    render(<OrgSecretInput />);
    fill('NOTE', '-----BEGIN PRIVATE KEY----- is how PEM starts');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('loads a multi-line value from a file, line breaks intact, without rendering it', async () => {
    render(<OrgSecretInput />);
    fireEvent.change(screen.getByLabelText('Secret name'), { target: { value: 'SF_PRIVATE_KEY' } });
    fireEvent.change(screen.getByLabelText('Secret value file'), {
      target: { files: [file(PEM, 'rsa_key.p8')] },
    });
    expect(await screen.findByPlaceholderText('Loaded from rsa_key.p8')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expectValueNowhere(PEM_BODY);

    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Saved "SF_PRIVATE_KEY"'));
    expect(requests).toContainEqual({ method: 'PUT', url: '/api/admin/org-secrets/SF_PRIVATE_KEY', body: { value: PEM, create: true } });
    expect(screen.queryByPlaceholderText('Loaded from rsa_key.p8')).toBeNull();
    expectValueNowhere(PEM_BODY);
  });

  it('typing after a file load replaces the loaded value', async () => {
    render(<OrgSecretInput />);
    fireEvent.change(screen.getByLabelText('Secret name'), { target: { value: 'SF_TOKEN' } });
    fireEvent.change(screen.getByLabelText('Secret value file'), { target: { files: [file(PEM, 'rsa_key.p8')] } });
    await screen.findByPlaceholderText('Loaded from rsa_key.p8');
    fireEvent.change(screen.getByLabelText('Secret value'), { target: { value: VALUE } });
    expect(screen.queryByPlaceholderText('Loaded from rsa_key.p8')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(requests).toContainEqual({ method: 'PUT', url: '/api/admin/org-secrets/SF_TOKEN', body: { value: VALUE, create: true } }));
  });

  it('refuses a binary file instead of storing it mangled', async () => {
    render(<OrgSecretInput />);
    fireEvent.change(screen.getByLabelText('Secret name'), { target: { value: 'SF_KEY' } });
    fireEvent.change(screen.getByLabelText('Secret value file'), { target: { files: [file('0\uFFFD\u0002\uFFFD', 'key.der')] } });
    expect((await screen.findByRole('alert')).textContent).toBe("This file isn't text. Load a PEM or other text file.");
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('drops a loaded value when the next file fails to read', async () => {
    render(<OrgSecretInput />);
    fireEvent.change(screen.getByLabelText('Secret name'), { target: { value: 'SF_KEY' } });
    fireEvent.change(screen.getByLabelText('Secret value file'), { target: { files: [file(PEM, 'a.p8')] } });
    await screen.findByPlaceholderText('Loaded from a.p8');
    const unreadable = Object.assign(new File([''], 'b.p8'), { text: vi.fn(async () => { throw new Error('NotReadableError'); }) });
    fireEvent.change(screen.getByLabelText('Secret value file'), { target: { files: [unreadable] } });
    expect((await screen.findByRole('alert')).textContent).toBe('Could not read the file');
    expect(screen.queryByPlaceholderText('Loaded from a.p8')).toBeNull();
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('refuses an oversized file without reading it', async () => {
    render(<OrgSecretInput />);
    fireEvent.change(screen.getByLabelText('Secret name'), { target: { value: 'BIG' } });
    const big = file('x'.repeat(64 * 1024 + 1), 'big.bin');
    fireEvent.change(screen.getByLabelText('Secret value file'), { target: { files: [big] } });
    expect((await screen.findByRole('alert')).textContent).toBe('Secret value exceeds 65536 bytes');
    expect(big.text).not.toHaveBeenCalled();
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
  });
});
