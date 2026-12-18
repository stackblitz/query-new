// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

// Step 2's schema question: the recommended schemas start picked,
// raw ones carry a warning, and the save sends the picks with three questions
// drawn from their tables.

const { SchemaPicker } = await import('./SchemaPicker');

const LISTED = {
  version: 7,
  connection: { id: 'app_db', label: 'Product database', type: 'postgres' },
  schemas: [
    { name: 'analytics', tables: ['dim_customers', 'fct_orders'], advice: 'recommended' },
    { name: 'public', tables: ['users'], advice: null },
    { name: 'raw_stripe', tables: ['charges'], advice: 'raw' },
  ],
  picked: [],
  pickedDatabase: null,
};

function serve(listed: unknown, saved: Response = new Response(JSON.stringify({ version: 8 }))) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init?: RequestInit) => (init?.method === 'PUT' ? saved : new Response(JSON.stringify(listed)))),
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('SchemaPicker', () => {
  it('starts from the recommended schemas, warns about raw ones, and saves the picks with questions from their tables', async () => {
    serve(LISTED);
    const onSaved = vi.fn();
    render(<SchemaPicker onSaved={onSaved} />);
    const list = await screen.findByRole('list', { name: 'Schemas' });
    expect(fetch).toHaveBeenCalledWith('/api/admin/setup/schemas', { method: 'POST' });
    const box = (name: string) => within(list).getByRole('checkbox', { name: new RegExp(`^${name}`) }) as HTMLInputElement;
    expect([box('analytics').checked, box('public').checked, box('raw_stripe').checked]).toEqual([true, false, false]);
    expect(within(list).getAllByText('Recommended')).toHaveLength(1);
    expect(list.textContent).toContain('Raw, staging or sandbox data');
    fireEvent.click(box('public'));
    fireEvent.click(screen.getByRole('button', { name: 'Save schemas' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    const put = vi.mocked(fetch).mock.calls.find(([, init]) => init?.method === 'PUT')!;
    expect(JSON.parse(put[1]!.body as string)).toEqual({
      expectedVersion: 7,
      schemas: ['analytics', 'public'],
      starterQuestions: [
        'How have orders trended month by month over the last year?',
        'What stands out in customers over the last 30 days?',
        'What does public.users hold, and what can I ask about it?',
      ],
    });
  });

  it('starts from what is saved, and shows why a save was refused', async () => {
    serve({ ...LISTED, picked: ['public'] }, new Response(JSON.stringify({ error: 'Invalid org config', issues: [{ path: 'catalog', message: 'bad' }] }), { status: 400 }));
    const onSaved = vi.fn();
    render(<SchemaPicker onSaved={onSaved} />);
    const list = await screen.findByRole('list', { name: 'Schemas' });
    expect((within(list).getByRole('checkbox', { name: /^public/ }) as HTMLInputElement).checked).toBe(true);
    expect((within(list).getByRole('checkbox', { name: /^analytics/ }) as HTMLInputElement).checked).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Save schemas' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Invalid org config · catalog: bad');
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('starts from the saved schemas in the saved database only, where a name is in more than one', async () => {
    const schemas = [
      { name: 'analytics', catalog: 'A', tables: ['fct_orders'], advice: 'recommended' },
      { name: 'analytics', catalog: 'B', tables: ['fct_orders'], advice: 'recommended' },
    ];
    serve({ ...LISTED, schemas, picked: ['analytics'], pickedDatabase: 'A' });
    const onSaved = vi.fn();
    render(<SchemaPicker onSaved={onSaved} />);
    const list = await screen.findByRole('list', { name: 'Schemas' });
    expect(within(list).getAllByRole('checkbox').map((box) => (box as HTMLInputElement).checked)).toEqual([true, false]);
    fireEvent.click(screen.getByRole('button', { name: 'Save schemas' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    const put = vi.mocked(fetch).mock.calls.find(([, init]) => init?.method === 'PUT')!;
    expect(JSON.parse(put[1]!.body as string)).toMatchObject({ schemas: ['analytics'], catalog: 'A' });
  });

  it('says why the schemas could not be listed', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'Connect a database first: the schemas come from it.' }), { status: 409 })));
    render(<SchemaPicker onSaved={vi.fn()} />);
    expect((await screen.findByRole('alert')).textContent).toContain('Connect a database first');
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
  });
});
