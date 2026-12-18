// The setup screen's page (main/setup-wizard.js): what Query is, who is
// using this computer, then the ready checks while the app starts. Main
// checks the answers, runs the checks and saves; the errors it sends back
// show on their steps.
'use strict';

/**
 * @typedef {'form' | 'email' | 'company'} Field
 * @typedef {{ id: string; label: string; status: 'ok' | 'failed' | 'running'; fix?: string }} ReadyCheck
 * @typedef {{ ok: boolean; checks: ReadyCheck[] } | { ok: false; errors: Partial<Record<Field, string>> }} SubmitResult
 * @typedef {{
 *   setup: {
 *     submit(answers: { email: string; company: string }): Promise<SubmitResult>;
 *     onCheck(listener: (check: ReadyCheck) => void): void;
 *   };
 * }} SetupBridge
 */

/** @type {SetupBridge} */
const bridge = /** @type {any} */ (window).queryDesktop;

/** @param {string} id */
const byId = (id) => /** @type {HTMLElement} */ (document.getElementById(id));
const STEPS = { welcome: byId('step-welcome'), profile: byId('step-profile'), ready: byId('step-ready') };
const emailInput = /** @type {HTMLInputElement} */ (byId('email'));
const companyInput = /** @type {HTMLInputElement} */ (byId('company'));

/** @type {Field[]} */
const FIELDS = ['form', 'email', 'company'];
/** @type {Partial<Record<Field, HTMLInputElement>>} */
const INPUTS = { email: emailInput, company: companyInput };

/** @param {Partial<Record<Field, string>>} errors */
function showErrors(errors) {
  for (const field of FIELDS) {
    const message = errors[field];
    const element = byId(`${field}-error`);
    element.textContent = message ?? '';
    element.hidden = !message;
    INPUTS[field]?.setAttribute('aria-invalid', message ? 'true' : 'false');
  }
}

/** @param {keyof typeof STEPS} id */
function show(id) {
  for (const [key, element] of Object.entries(STEPS)) element.hidden = key !== id;
}

byId('start').addEventListener('click', () => {
  show('profile');
  emailInput.focus();
});
byId('back').addEventListener('click', () => show('welcome'));
byId('ready-back').addEventListener('click', () => show('profile'));
STEPS.profile.addEventListener('submit', (event) => {
  event.preventDefault();
  void finish();
});

// Ready checks: main runs them, then saves; the start reports the database.
// Nothing is saved while one fails.

/** @param {ReadyCheck} check */
function checkRow(check) {
  const row = document.createElement('li');
  row.className = check.status;
  row.dataset.id = check.id;
  row.append(Object.assign(document.createElement('span'), { textContent: check.label }));
  if (check.fix) row.append(Object.assign(document.createElement('p'), { className: 'hint', textContent: check.fix }));
  return row;
}
/** @param {ReadyCheck[]} checks */
const showChecks = (checks) => byId('ready-checks').replaceChildren(...checks.map(checkRow));

/** @param {'checking' | 'failed' | 'starting'} state */
function readyState(state) {
  byId('ready-title').textContent = state === 'failed' ? 'Something needs fixing' : 'Getting ready';
  byId('ready-actions').hidden = state !== 'failed';
  byId('ready-next').hidden = state !== 'starting';
  const progress = byId('ready-progress');
  progress.hidden = state === 'failed';
  progress.textContent = state === 'checking' ? 'Checking this computer…' : 'Opening Query…';
}

bridge.setup.onCheck((check) => {
  const rows = byId('ready-checks');
  const existing = rows.querySelector(`li[data-id="${check.id}"]`);
  if (existing) existing.replaceWith(checkRow(check));
  else rows.append(checkRow(check));
  // The app then says so and quits.
  if (check.status === 'failed') byId('ready-title').textContent = "Query couldn't start";
});

async function finish() {
  showErrors({});
  showChecks([]);
  show('ready');
  readyState('checking');
  /** @type {SubmitResult} */
  let result;
  try {
    result = await bridge.setup.submit({ email: emailInput.value, company: companyInput.value });
  } catch {
    showErrors({ form: "Your answers couldn't be saved. Try again." });
    readyState('failed');
    return;
  }
  if ('checks' in result) showChecks(result.checks);
  if (result.ok) {
    readyState('starting');
    return;
  }
  if ('errors' in result) {
    showErrors(result.errors);
    const field = FIELDS.find((name) => result.errors[name]);
    if (field && field !== 'form') {
      show('profile');
      INPUTS[field]?.focus();
      return;
    }
  }
  readyState('failed');
}

byId('check-again').addEventListener('click', () => void finish());
