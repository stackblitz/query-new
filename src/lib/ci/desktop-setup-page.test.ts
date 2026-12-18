// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The desktop app's setup screen (desktop/setup): its page and its script, in a DOM, with a
// stand-in for the bridge its preload gives it. desktop/'s own tests have no DOM; the page
// itself runs in Electron in `query-desktop --smoke`.

const html = readFileSync('desktop/setup/index.html', 'utf8');
const script = readFileSync('desktop/setup/setup.js', 'utf8');

type Check = { id: string; label: string; status: 'ok' | 'failed' | 'running'; fix?: string };
type Result = { ok: boolean; checks: Check[] } | { ok: false; errors: Record<string, string> };

const KEYCHAIN: Check = { id: 'keychain', label: "The system keychain is available, for Query's passwords", status: 'ok' };
const PORT_BUSY: Check = { id: 'port', label: 'Port 4317 is free', status: 'failed', fix: 'Port 4317 is in use by another program.' };
const DATABASE: Check = { id: 'database', label: 'The database on this computer starts', status: 'running' };

const byId = (id: string) => document.getElementById(id) as HTMLElement;
const input = (id: string) => byId(id) as HTMLInputElement;
const shown = () => ['step-welcome', 'step-profile', 'step-ready'].filter((id) => !byId(id).hidden);
const rows = () => [...byId('ready-checks').querySelectorAll('li')].map((li) => `${li.className}: ${li.textContent}`);

let submit: ReturnType<typeof vi.fn<(answers: { email: string; company: string }) => Promise<Result>>>;
let report: (check: Check) => void;

beforeEach(() => {
  document.documentElement.innerHTML = html.replace(/^<!doctype html>/i, '');
  submit = vi.fn(async () => ({ ok: true, checks: [KEYCHAIN] }));
  (window as unknown as { queryDesktop: unknown }).queryDesktop = { setup: { submit, onCheck: (listener: (check: Check) => void) => void (report = listener) } };
  new Function(script)();
});

/** Fills the form and submits it, as the button does. */
async function answer(email: string, company = '') {
  byId('start').click();
  input('email').value = email;
  input('company').value = company;
  byId('step-profile').dispatchEvent(new Event('submit', { cancelable: true }));
  await vi.waitFor(() => expect(submit).toHaveBeenCalled());
  // Let the page take main's answer.
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("the desktop app's setup screen", () => {
  it('opens on what Query is, then asks who is using this computer, and goes back', () => {
    expect(shown()).toEqual(['step-welcome']);
    byId('start').click();
    expect(shown()).toEqual(['step-profile']);
    expect(document.activeElement).toBe(input('email'));
    byId('back').click();
    expect(shown()).toEqual(['step-welcome']);
  });

  it('sends main what was typed, and nothing before the form is submitted', async () => {
    expect(submit).not.toHaveBeenCalled();
    await answer(' Ada@Example.com ', ' Analytical Engines ');
    // As typed: main trims and lower-cases. (An email field drops the spaces around its own value.)
    expect(submit).toHaveBeenCalledExactlyOnceWith({ email: 'Ada@Example.com', company: ' Analytical Engines ' });
  });

  it('shows the checks while it waits, then says the app is opening', async () => {
    let finish: (result: Result) => void = () => {};
    submit.mockImplementation(() => new Promise((resolve) => void (finish = resolve)));
    byId('start').click();
    input('email').value = 'ada@example.com';
    byId('step-profile').dispatchEvent(new Event('submit', { cancelable: true }));
    expect(shown()).toEqual(['step-ready']);
    expect(byId('ready-title').textContent).toBe('Getting ready');
    expect(byId('ready-progress').textContent).toBe('Checking this computer…');
    expect(byId('ready-actions').hidden).toBe(true);
    finish({ ok: true, checks: [KEYCHAIN] });
    await vi.waitFor(() => expect(byId('ready-progress').textContent).toBe('Opening Query…'));
    expect(rows()).toEqual([`ok: ${KEYCHAIN.label}`]);
    expect(byId('ready-next').hidden).toBe(false);
    expect(byId('ready-actions').hidden).toBe(true);
  });

  it('puts an answer main refuses back on its field, with what to enter', async () => {
    submit.mockResolvedValue({ ok: false, errors: { email: 'Enter your address without the + part: ada@example.com, not ada+query@example.com.' } });
    await answer('ada+query@example.com');
    expect(shown()).toEqual(['step-profile']);
    expect(byId('email-error').hidden).toBe(false);
    expect(byId('email-error').textContent).toContain('without the + part');
    expect(input('email').getAttribute('aria-invalid')).toBe('true');
    expect(input('company').getAttribute('aria-invalid')).toBe('false');
    expect(document.activeElement).toBe(input('email'));
    expect(byId('form-error').hidden).toBe(true);
    // The next try clears it.
    submit.mockResolvedValue({ ok: true, checks: [KEYCHAIN] });
    await answer('ada@example.com');
    expect(byId('email-error').hidden).toBe(true);
    expect(input('email').getAttribute('aria-invalid')).toBe('false');
    expect(shown()).toEqual(['step-ready']);
  });

  it('says what needs fixing when a check fails, and checks again or goes back', async () => {
    submit.mockResolvedValue({ ok: false, checks: [KEYCHAIN, PORT_BUSY] });
    await answer('ada@example.com');
    expect(shown()).toEqual(['step-ready']);
    expect(byId('ready-title').textContent).toBe('Something needs fixing');
    expect(rows()).toEqual([`ok: ${KEYCHAIN.label}`, `failed: ${PORT_BUSY.label}${PORT_BUSY.fix}`]);
    expect(byId('ready-actions').hidden).toBe(false);
    expect(byId('ready-progress').hidden).toBe(true);
    expect(byId('ready-next').hidden).toBe(true);

    byId('ready-back').click();
    expect(shown()).toEqual(['step-profile']);
    expect(input('email').value).toBe('ada@example.com');

    // Fixed: the same answers, sent again.
    submit.mockResolvedValue({ ok: true, checks: [KEYCHAIN, { ...PORT_BUSY, status: 'ok', fix: undefined }] });
    byId('check-again').click();
    await vi.waitFor(() => expect(byId('ready-progress').textContent).toBe('Opening Query…'));
    expect(submit).toHaveBeenCalledTimes(2);
    expect(submit.mock.calls[1]).toEqual(submit.mock.calls[0]);
    expect(byId('ready-title').textContent).toBe('Getting ready');
    expect(rows()).toEqual([`ok: ${KEYCHAIN.label}`, `ok: ${PORT_BUSY.label}`]);
    expect(byId('ready-actions').hidden).toBe(true);
  });

  it("follows the start's own check, the database, and says so when it fails", async () => {
    await answer('ada@example.com');
    report(DATABASE);
    expect(rows()).toEqual([`ok: ${KEYCHAIN.label}`, `running: ${DATABASE.label}`]);
    // The same row, updated in place.
    report({ ...DATABASE, status: 'ok' });
    expect(rows()).toEqual([`ok: ${KEYCHAIN.label}`, `ok: ${DATABASE.label}`]);
    expect(byId('ready-title').textContent).toBe('Getting ready');
    report({ ...DATABASE, status: 'failed', fix: "Postgres didn't start." });
    expect(rows()).toEqual([`ok: ${KEYCHAIN.label}`, `failed: ${DATABASE.label}Postgres didn't start.`]);
    expect(byId('ready-title').textContent).toBe("Query couldn't start");
  });

  it("says the answers couldn't be saved when main doesn't answer, and offers to try again", async () => {
    submit.mockRejectedValue(new Error('No handler registered'));
    await answer('ada@example.com');
    expect(shown()).toEqual(['step-ready']);
    expect(byId('form-error').hidden).toBe(false);
    expect(byId('form-error').textContent).toBe("Your answers couldn't be saved. Try again.");
    expect(byId('ready-title').textContent).toBe('Something needs fixing');
    expect(byId('ready-actions').hidden).toBe(false);
  });

  it("shows a refusal that names no field on the ready step, where the form's error line is", async () => {
    submit.mockResolvedValue({ ok: false, errors: { form: "Your answers couldn't be saved: EACCES" } });
    await answer('ada@example.com');
    expect(shown()).toEqual(['step-ready']);
    expect(byId('form-error').textContent).toBe("Your answers couldn't be saved: EACCES");
    expect(byId('ready-actions').hidden).toBe(false);
  });

  it('shows text as text: a check or an error is never read as markup', async () => {
    submit.mockResolvedValue({ ok: false, checks: [{ id: 'port', label: '<img src=x onerror=alert(1)>', status: 'failed', fix: '<b>bold</b>' }] });
    await answer('ada@example.com');
    expect(byId('ready-checks').querySelector('img, b')).toBeNull();
    expect(byId('ready-checks').textContent).toContain('<img src=x onerror=alert(1)>');
  });
});
