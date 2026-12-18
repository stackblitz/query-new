// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

// Step 4: the name goes to Company & sign-in, the facts to
// knowledge.md's Business facts section, the rest of it kept.

const { BusinessFactsForm } = await import('./BusinessFactsForm');

const SIGN_IN = { displayName: 'Acme', allowedEmailDomains: ['acme.com'], providers: [] };

function serve(knowledgeMd = '# Acme\n\nNotes.\n', leftOut: string[] = []) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') return new Response(JSON.stringify({ version: 9 }));
      if (url === '/api/admin/org-knowledge') return new Response(JSON.stringify({ version: 7, knowledgeMd }));
      return new Response(JSON.stringify({ version: 7, signIn: SIGN_IN, leftOut }));
    }),
  );
}

const puts = () => vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === 'PUT').map(([url, init]) => [url, JSON.parse(init!.body as string)]);

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('BusinessFactsForm', () => {
  it('saves the facts to knowledge.md and a changed name to the company settings', async () => {
    serve();
    const onSaved = vi.fn();
    render(<BusinessFactsForm onSaved={onSaved} />);
    const name = (await screen.findByLabelText('Company name')) as HTMLInputElement;
    expect(name.value).toBe('Acme');
    expect((screen.getByRole('button', { name: 'Save facts' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(name, { target: { value: 'Acme Inc' } });
    fireEvent.change(screen.getByLabelText('What does the company do?'), { target: { value: 'We sell widgets.' } });
    fireEvent.change(screen.getByLabelText('Fiscal year starts in'), { target: { value: 'April' } });
    fireEvent.change(screen.getByLabelText('Time zone'), { target: { value: 'Europe/London' } });
    fireEvent.change(screen.getByLabelText('Metric 1'), { target: { value: 'ARR' } });
    fireEvent.change(screen.getByLabelText('Metric 3'), { target: { value: 'Churn' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save facts' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(puts()).toEqual([
      ['/api/admin/company', { expectedVersion: 7, signIn: { ...SIGN_IN, displayName: 'Acme Inc' }, allowConsumerDomain: true }],
      [
        '/api/admin/org-knowledge',
        {
          version: 7,
          knowledgeMd: [
            '# Acme',
            '',
            'Notes.',
            '',
            '## Business facts',
            '',
            '- What we do: We sell widgets.',
            '- Fiscal year starts in: April. Fiscal quarters and years count from it.',
            '- Time zone: Europe/London. "Today", days and months are in this time zone.',
            '- Metrics people ask about most: ARR; Churn',
            '',
          ].join('\n'),
        },
      ],
    ]);
  });

  it('fills the form from saved facts, and leaves an unchanged name alone', async () => {
    serve('## Business facts\n\n- What we do: Widgets.\n- Fiscal year starts in: July. Fiscal quarters and years count from it.\n- Time zone: UTC. "Today", days and months are in this time zone.\n- Metrics people ask about most: ARR\n');
    const onSaved = vi.fn();
    render(<BusinessFactsForm onSaved={onSaved} />);
    expect(((await screen.findByLabelText('What does the company do?')) as HTMLTextAreaElement).value).toBe('Widgets.');
    expect((screen.getByLabelText('Fiscal year starts in') as HTMLSelectElement).value).toBe('July');
    expect((screen.getByLabelText('Metric 1') as HTMLInputElement).value).toBe('ARR');
    fireEvent.click(screen.getByRole('button', { name: 'Save facts' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(puts().map(([url]) => url)).toEqual(['/api/admin/org-knowledge']);
  });

  it('leaves the name to Company & sign-in when its read left stored providers out, which a save here would drop', async () => {
    serve(undefined, ['auth.providers[0] left out (oidc, issuer https://acme.okta.com): bad ref']);
    const onSaved = vi.fn();
    render(<BusinessFactsForm onSaved={onSaved} />);
    const name = (await screen.findByLabelText('Company name')) as HTMLInputElement;
    expect(name.disabled).toBe(true);
    expect(screen.getByRole('link', { name: 'Company & sign-in' }).getAttribute('href')).toBe('/settings/admin/company');
    fireEvent.change(name, { target: { value: 'Acme Inc' } });
    fireEvent.change(screen.getByLabelText('What does the company do?'), { target: { value: 'We sell widgets.' } });
    fireEvent.change(screen.getByLabelText('Metric 1'), { target: { value: 'ARR' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save facts' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(puts().map(([url]) => url)).toEqual(['/api/admin/org-knowledge']);
  });
});
