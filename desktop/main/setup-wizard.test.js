import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

// The wizard's window is Electron's; what main decides from the page's answers isn't.
vi.mock('electron', () => ({ BrowserWindow: class {}, ipcMain: {}, session: {} }));

const { CHECK_CHANNEL, SUBMIT_CHANNEL, isEmailAddress, setUpIfNeeded, signInProblem, validateSetupAnswers } = await import('./setup-wizard.js');

const read = (/** @type {string} */ relative) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');

describe('isEmailAddress', () => {
  it('takes what the server takes for an address', () => {
    for (const email of ['ada@example.com', 'ada.lovelace+notes@mail.example.co.uk', 'ada@münchen.example']) expect(isEmailAddress(email), email).toBe(true);
  });

  it('refuses what the server would refuse', () => {
    for (const email of ['', 'ada', 'ada@', '@example.com', 'ada@localhost', 'ada@@example.com', 'ada lovelace@example.com', 'ada,bob@example.com', 'ada@exa mple.com']) {
      expect(isEmailAddress(email), email).toBe(false);
    }
  });
});

describe('signInProblem', () => {
  it('is nothing for an address the app can sign in with', () => {
    for (const email of ['ada@example.com', 'ada.lovelace@mail.example.co.uk', "o'brien_1-2@xn--mnchen-3ya.example"]) expect(signInProblem(email), email).toBeNull();
  });

  it("says what to enter instead of a +tag, which the server signs in by no method", () => {
    expect(signInProblem('ada+query@example.com')).toBe('Enter your address without the + part: ada@example.com, not ada+query@example.com.');
    // Only the local part: the server's rule.
    expect(signInProblem('ada@a+b.example')).toBeNull();
  });

  it("refuses letters a request header doesn't carry the same way from the window as from the shell", () => {
    for (const email of ['ada@münchen.example', 'zoë@example.com', '用户@example.com']) expect(signInProblem(email), email).toContain('without accented or non-Latin letters');
  });
});

describe('validateSetupAnswers', () => {
  it('takes an email, lower-cased and trimmed, and an optional company', () => {
    expect(validateSetupAnswers({ email: '  Ada@Example.com ', company: ' Analytical Engines ' })).toEqual({
      ok: true,
      profile: { email: 'ada@example.com', company: 'Analytical Engines' },
    });
    expect(validateSetupAnswers({ email: 'ada@example.com', company: '  ' })).toEqual({ ok: true, profile: { email: 'ada@example.com' } });
    expect(validateSetupAnswers({ email: 'ada@example.com' })).toEqual({ ok: true, profile: { email: 'ada@example.com' } });
  });

  it('says what to fix, on its field', () => {
    expect(validateSetupAnswers({})).toEqual({ ok: false, errors: { email: 'Enter your email address.' } });
    expect(validateSetupAnswers({ email: 'ada' })).toEqual({ ok: false, errors: { email: 'Enter an email address like ada@example.com.' } });
    expect(validateSetupAnswers({ email: `${'a'.repeat(250)}@example.com` })).toMatchObject({ ok: false, errors: { email: expect.any(String) } });
    expect(validateSetupAnswers({ email: 'ada@example.com', company: 'x'.repeat(201) })).toEqual({ ok: false, errors: { company: 'Use a shorter name (200 characters at most).' } });
    // An address the server would never sign in must not get past this screen: there is no way back to it.
    expect(validateSetupAnswers({ email: 'Ada+Query@example.com' })).toEqual({ ok: false, errors: { email: 'Enter your address without the + part: ada@example.com, not ada+query@example.com.' } });
    expect(validateSetupAnswers({ email: 'zoë@example.com' })).toMatchObject({ ok: false, errors: { email: expect.stringContaining("can't sign in with this address yet") } });
  });

  it("trusts nothing about the page's answer", () => {
    for (const raw of [null, 'ada@example.com', 7, [], { email: { toString: () => 'ada@example.com' } }, { email: ['ada@example.com'] }]) {
      expect(validateSetupAnswers(raw).ok, JSON.stringify(raw)).toBe(false);
    }
  });
});

describe('setUpIfNeeded', () => {
  it('skips the screen once there is a profile', async () => {
    const config = { version: /** @type {const} */ (1), profile: { email: 'ada@example.com' }, port: 4317, window: null };
    const readyChecks = vi.fn();
    const setup = await setUpIfNeeded({ userDataDir: '/nowhere', config, readyChecks });
    expect(setup).toMatchObject({ profile: { email: 'ada@example.com' }, config, firstRun: false });
    expect(readyChecks).not.toHaveBeenCalled();
  });
});

describe('the setup page', () => {
  const html = read('../setup/index.html');
  const preload = read('../preload/setup.cjs');

  it('loads only its own files, with no inline code', () => {
    expect(html).toContain("default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; form-action 'none'; base-uri 'none'");
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/);
    expect(html).not.toMatch(/\son[a-z]+=/);
    expect(html).not.toMatch(/https?:\/\//);
  });

  it("has every element its script looks up, and an error line for every field main can refuse", () => {
    const script = read('../setup/setup.js');
    for (const [, id] of script.matchAll(/byId\('([a-z-]+)'\)/g)) expect(html, id).toContain(`id="${id}"`);
    for (const field of ['form', 'email', 'company']) expect(html).toContain(`id="${field}-error"`);
  });

  it("uses main's channels in its preload, which can't import them", () => {
    expect(preload).toContain(`const SUBMIT_CHANNEL = '${SUBMIT_CHANNEL}';`);
    expect(preload).toContain(`const CHECK_CHANNEL = '${CHECK_CHANNEL}';`);
  });

  it("shows the repository's own wordmark", () => {
    // A Windows checkout gives the repository's copy CRLF line ends; desktop/ is always LF (.gitattributes).
    const lf = (/** @type {string} */ text) => text.replace(/\r\n/g, '\n');
    expect(lf(read('../setup/wordmark.svg'))).toBe(lf(read('../../docs/assets/brand/query-wordmark-black.svg')));
  });
});
