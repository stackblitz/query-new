// `npm run eval`: runs vitest with this script's arguments and, when the run
// fails before the harness could report (a config that won't load, a crash on
// startup), posts the exit code and the output's tail to
// SLACK_EVAL_CHANNEL. The harness's own report and alerts live in its
// globalSetup (harness/global-setup.ts), which such a run never reaches.
//
// Plain Node ESM with no imports beyond node: built-ins, so this script can't
// fail to load the way the eval config did.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TAIL_LINES = 40;
/** A posted line is cut here (after redaction), so one huge line can't fill the message. */
const MAX_LINE_CHARS = 500;
/** How much of each stream is kept to redact over: far more than the posted tail, so secrets in it are whole. */
const BUFFER_CHARS = 256 * 1024;
/** Slack caps a message's text well above this; staying under a section's 3000 keeps it readable. */
const MAX_TAIL_CHARS = 2800;
const SLACK_TIMEOUT_MS = 10_000;

/**
 * Whether to post: only a failed run (non-zero exit or killed by a signal), only
 * where a channel is configured (the CronJob; local runs stay silent), and only
 * when the harness hasn't already posted a report or alert of its own.
 */
export function shouldAlert({ code, signal, channel, markerExists }) {
  if (!channel || markerExists) return false;
  return code !== 0 || Boolean(signal);
}

/** The exit code to leave with: vitest's, or 128 + the signal's number as a shell reports it. */
export function exitCodeOf(code, signal) {
  if (signal) return 128 + (os.constants.signals[signal] ?? 0);
  return code ?? 1;
}

/**
 * The last `max` lines of the run's output, redacted, in the order they started. Each stream is buffered on its own,
 * ANSI-stripped as it arrives (its raw text kept too), so neither a chunk of the other stream nor an escape code can split a line or a
 * secret. `text()` redacts each stream's whole buffer and only then cuts lines and takes the tail, so a secret is
 * matched whole before any cut, and a key block whose BEGIN line is outside the tail is still matched from it.
 *
 * The buffer keeps the last `bufferChars` of each stream. Once it has dropped older output, a secret can straddle
 * its start: such an env value lies within the first (longest env secret) chars and a token within the first line,
 * so those lines are dropped; a key block whose BEGIN was dropped is redacted up to its END (or to the end).
 *
 * Escape codes can still split a secret in ways no single view of a line undoes, so two checks drop a line whole
 * (REDACTED_LINE): one holding an escape or control character whose other views show a secret (`hidesSecret`), and,
 * last, any posted line still showing SECRET_WINDOW characters of an env value in a row (`showsSecret`).
 */
export class Tail {
  constructor(max = TAIL_LINES, bufferChars = BUFFER_CHARS) {
    this.max = max;
    this.bufferChars = bufferChars;
    this.seq = 0;
    this.streams = new Map();
  }

  /** @param {string} chunk @param {string} [stream] */
  push(chunk, stream = 'stdout') {
    let buffer = this.streams.get(stream);
    if (!buffer) this.streams.set(stream, (buffer = new StreamBuffer(this.bufferChars)));
    buffer.push(chunk, () => this.seq++);
  }

  /** @param {Record<string, string | undefined>} [env] */
  text(env = process.env) {
    const secrets = secretValues(env);
    const longest = secrets[0]?.length ?? 0;
    const windows = secretWindows(env);
    return [...this.streams.values()]
      .flatMap((buffer) => buffer.redactedLines(secrets, longest))
      .sort((a, b) => a.seq - b.seq)
      .map((line) => line.text.slice(0, MAX_LINE_CHARS))
      .slice(-this.max)
      .map((line) => (showsSecret(line, windows) ? REDACTED_LINE : line))
      .join('\n');
  }
}

/** One stream's recent output: whole lines, oldest first, each numbered by when it started, plus the line still being written. */
class StreamBuffer {
  constructor(limit) {
    this.limit = limit;
    this.lines = [];
    this.chars = 0;
    this.partial = null;
    this.carry = '';
    this.trimmed = false;
    this.keyOpen = false;
  }

  push(chunk, nextSeq) {
    let raw = this.carry + chunk;
    // An escape code cut off at the chunk's end waits for its rest; one that never ends is only text.
    this.carry = raw.match(ANSI_UNFINISHED)?.[0] ?? '';
    if (this.carry.length > 256) this.carry = '';
    // Each line keeps its raw text too, for env values an escape code would eat into (see redactedLines). A line
    // break inside an escape code isn't one on screen, so it is dropped: each raw line then strips to its text.
    raw = raw.slice(0, raw.length - this.carry.length).replace(ANSI, (code) => code.replace(/\n/g, ''));
    const parts = raw.split('\n');
    const last = parts.pop();
    for (const part of parts) {
      const line = this.partial ?? { seq: nextSeq(), text: '', raw: '' };
      this.partial = null;
      line.text = (line.text + stripAnsi(part)).replace(/\r$/, '');
      line.raw += part;
      this.lines.push(line);
      this.chars += line.text.length + 1;
    }
    if (last) {
      this.partial ??= { seq: nextSeq(), text: '', raw: '' };
      this.partial.text += stripAnsi(last);
      this.partial.raw += last;
    }
    this.trim();
  }

  trim() {
    let dropped = '';
    while (this.lines.length && this.chars + (this.partial?.text.length ?? 0) > this.limit) {
      const line = this.lines.shift();
      this.chars -= line.text.length + 1;
      dropped += `${line.text}\n`;
    }
    if (dropped) this.drop(dropped, (this.lines[0] ?? this.partial)?.text ?? '');
    if (this.partial && this.partial.text.length > this.limit) {
      const cut = this.partial.text.length - this.limit;
      this.drop(this.partial.text.slice(0, cut), this.partial.text.slice(cut));
      this.partial.text = this.partial.text.slice(cut);
      this.partial.raw = this.partial.raw.slice(visibleTailStart(this.partial.raw, this.limit));
    }
  }

  /** Note dropped output: whether a key block it opened is still open. `next` is what follows, for a marker the cut split. */
  drop(dropped, next) {
    this.trimmed = true;
    for (const marker of (dropped + next.slice(0, 100)).matchAll(KEY_MARKER)) {
      if (marker.index >= dropped.length) break;
      this.keyOpen = marker[1] === 'BEGIN';
    }
  }

  redactedLines(secrets, longest) {
    const lines = this.partial?.text ? [...this.lines, this.partial] : this.lines;
    if (!lines.length) return [];
    // Env values are matched in the raw text as well as the stripped: an ESC right before one would take its first
    // character as an escape code, and one inside it splits it until stripped. A NUL in the output would read as GONE;
    // \x01 strips the same way. Each line is stripped on its own, so an escape code left open can't take the next.
    const raw = replaceSecrets(lines.map((line) => line.raw.replace(/\0/g, '\x01')).join('\n'), secrets);
    let text = raw
      .split('\n')
      .map((line) => (line.startsWith(GONE) ? GONE : '') + stripAnsi(line).replace(/\r$/, ''))
      .join('\n');
    // The rest of a key block whose BEGIN line was dropped: the KEY pattern then redacts it up to its END.
    if (this.keyOpen) text = `-----BEGIN PRIVATE KEY-----${text}`;
    const redacted = redactKeepingLines(text, secrets).split('\n');
    let skip = 0;
    if (this.trimmed) {
      for (let chars = 0; skip < lines.length && (skip === 0 || chars < longest); skip++) chars += lines[skip].text.length + 1;
    }
    const out = [];
    for (let i = skip; i < lines.length; i++) {
      const line = keptLine(redacted[i]);
      if (line === null) continue;
      const { raw: rawLine, seq } = lines[i];
      out.push({ seq, text: CONTROL.test(rawLine) && hidesSecret(rawLine, secrets) ? REDACTED_LINE : line });
    }
    return out;
  }
}

// Only complete CSI and OSC codes. A lone ESC is a control character, dropped on its own: taking the next character
// with it as a two-character code would cut a secret's or a token's first character off.
const ANSI = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g;
const CSI = /\x1b\[[0-?]*[ -/]*([@-~])/g;
const ANSI_UNFINISHED = /\x1b(?:\[[0-?]*[ -/]*|\][^\x07\x1b]*\x1b?)?$/;
// Control characters other than tab and line breaks; this also clears any NUL, which GONE relies on.
const CONTROLS = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const CONTROL = new RegExp(CONTROLS.source);

function stripAnsi(text) {
  return text.replace(ANSI, '').replace(CONTROLS, '');
}

/**
 * Whether a raw line shows a secret in any way its escape codes could have hidden it from the stripped text: as is,
 * stripped, or stripped with any one CSI, or every CSI, taken as a stray `ESC[` instead, which made the value's first
 * characters its parameters and final byte: that CSI then keeps all it took, or (an `ESC[3` with a parameter) its
 * final byte.
 */
function hidesSecret(raw, secrets) {
  const views = [raw, stripAnsi(raw), stripAnsi(raw.replace(/\x1b\[/g, ''))];
  for (const code of raw.matchAll(CSI)) {
    const [before, after] = [raw.slice(0, code.index), raw.slice(code.index + code[0].length)];
    views.push(stripAnsi(before) + code[0].slice(2) + stripAnsi(after), stripAnsi(before) + code[1] + stripAnsi(after));
  }
  return views.some((view) => secrets.some((secret) => view.includes(secret)) || PATTERNS.some(([pattern]) => view.search(pattern) !== -1));
}

/** Where `raw` starts showing its last `keep` characters once stripped: at a shown one, so never inside an escape code. */
function visibleTailStart(raw, keep) {
  const codes = [...raw.matchAll(ANSI)];
  let shown = 0;
  let end = raw.length;
  for (let k = codes.length; k >= 0; k--) {
    const start = k > 0 ? codes[k - 1].index + codes[k - 1][0].length : 0;
    for (let i = end - 1; i >= start; i--) {
      if (!CONTROL.test(raw[i]) && ++shown === keep) return i;
    }
    if (k > 0) end = codes[k - 1].index;
  }
  return 0;
}

// A minimal copy of harness/redact.ts's rules (that module is TypeScript, which plain node can't load):
// credential env values wherever they appear, plus the recognisable token shapes.
const REDACTED = '[redacted]';
const REDACTED_LINE = '[redacted line]';
/** A posted line showing this many characters of an env value in a row is dropped, however escape codes split it. */
const SECRET_WINDOW = 6;
const SECRET_ENV_NAME = /API_?KEY|ACCESS_KEY|PRIVATE_KEY|_KEY$|SECRET|TOKEN|PASSWORD|PASSWD|PASSPHRASE|CREDENTIAL|_PAT$/i;
const MIN_SECRET_LENGTH = 8;
const KEY_MARKER = /-----(BEGIN|END) [A-Z ]*PRIVATE KEY-----/g;
const PATTERNS = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, REDACTED],
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:'"]+:[^\s/@'"]+@/gi, `$1${REDACTED}@`],
  [/\bsk-ant-[\w-]{16,}/g, REDACTED],
  [/\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/g, REDACTED],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, REDACTED],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})/g, REDACTED],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, REDACTED],
  [/\blin_(?:api|oauth)_[A-Za-z0-9]{32,}/g, REDACTED],
  [/\beyJ[\w-]{10,}\.eyJ[\w-]{10,}\.[\w-]{10,}/g, REDACTED],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/-]{16,}=*/g, `$1 ${REDACTED}`],
  [/\b([\w-]*?(?:api[_-]?key|secret|password|passwd|token)["']?\s*[:=]\s*["']?)[^\s"',;]{6,}/gi, `$1${REDACTED}`],
];

function hasUrlPassword(value) {
  try {
    return new URL(value).password !== '';
  } catch {
    return false;
  }
}

/**
 * The credential env values, longest first. A multi-line value's lines are listed too, so the value is still
 * matched when it was printed indented, with other line endings, or only in part.
 */
function secretValues(env) {
  const values = Object.entries(env)
    .filter(([name, value]) => value && value.length >= MIN_SECRET_LENGTH && (SECRET_ENV_NAME.test(name) || hasUrlPassword(value)))
    .map(([, value]) => value);
  const lines = values.flatMap((value) => (value.includes('\n') ? value.split(/\r?\n/).map((line) => line.trim()) : []));
  return [...new Set([...values, ...lines.filter((line) => line.length >= MIN_SECRET_LENGTH)])].sort((a, b) => b.length - a.length);
}

/**
 * Every SECRET_WINDOW-character run of each credential env value: of a URL only its password (its scheme and host are
 * ordinary text), and no PRIVATE KEY marker line (those are in ordinary text too).
 */
function secretWindows(env) {
  const windows = new Set();
  for (const value of secretValues(env)) {
    const source = hasUrlPassword(value) ? new URL(value).password : value;
    for (const line of source.split(/\r?\n/)) {
      if (line.search(KEY_MARKER) !== -1) continue;
      for (let i = 0; i + SECRET_WINDOW <= line.length; i++) windows.add(line.slice(i, i + SECRET_WINDOW));
    }
  }
  return windows;
}

function showsSecret(line, windows) {
  if (!windows.size) return false;
  for (let i = 0; i + SECRET_WINDOW <= line.length; i++) if (windows.has(line.slice(i, i + SECRET_WINDOW))) return true;
  return false;
}

/** Marks a line a match consumed from its start: the match's line breaks are kept, each followed by GONE. */
const GONE = '\0';

function placeholder(match, replacement) {
  return replacement.replace(/\n/g, ' ') + match.replace(/[^\n]+/g, '').replace(/\n/g, `\n${GONE}`);
}

/** `text` with each of `secrets` replaced, its line count unchanged; see GONE. */
function replaceSecrets(text, secrets) {
  let out = text;
  for (const secret of secrets) out = out.split(secret).join(placeholder(secret, REDACTED));
  return out;
}

/** `text` redacted with its line count unchanged, so each line can still be told apart; see GONE. */
function redactKeepingLines(text, secrets) {
  let out = replaceSecrets(text, secrets);
  for (const [pattern, replacement] of PATTERNS) {
    out = out.replace(pattern, (match, group) => placeholder(match, replacement.replace('$1', () => (typeof group === 'string' ? group : ''))));
  }
  return out;
}

/** A redacted line as posted, or null when a match consumed all of it. */
function keptLine(line) {
  if (!line.startsWith(GONE)) return line;
  return line.length > 1 ? line.slice(1) : null;
}

/**
 * `text` with anything that looks like a credential replaced.
 * @param {string} text
 * @param {Record<string, string | undefined>} [env]
 */
export function redact(text, env = process.env) {
  return redactKeepingLines(text, secretValues(env))
    .split('\n')
    .map(keptLine)
    .filter((line) => line !== null)
    .join('\n');
}

/** The `[preview PR #187] ` prefix of harness/slack-report.ts's formatOrigin: previews share the channel. */
function origin(env) {
  const environment = env.EVAL_ENVIRONMENT;
  if (!environment) return '';
  const pr = env.EVAL_PR_NUMBER?.match(/^(?:.*-pr-)?(\d+)$/)?.[1];
  return `[${environment}${pr ? ` PR #${pr}` : ''}] `;
}

/**
 * The Slack message: a header line and the redacted tail in a code block, cut
 * from the start (the end of the output is where the error is). `&`, `<`, `>`
 * are escaped as Slack asks, so output can't ping a channel or break the block,
 * and a ``` in the output can't close it early.
 * @param {{ code: number | null, signal: string | null, tail: string, env?: Record<string, string | undefined> }} params
 */
export function formatAlert({ code, signal, tail, env = process.env }) {
  const how = signal ? `signal ${signal}` : `exit ${code}`;
  const header = `:red_circle: ${origin(env)}Nightly eval run failed before reporting (${how})`;
  let body = redact(stripAnsi(tail), env)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/```/g, '`\u200b``');
  const chars = Array.from(body);
  if (chars.length > MAX_TAIL_CHARS) {
    body = chars.slice(-MAX_TAIL_CHARS).join('');
    const firstBreak = body.indexOf('\n');
    body = `…\n${firstBreak >= 0 ? body.slice(firstBreak + 1) : body}`;
  }
  return `${header}\n\`\`\`\n${body.trim() || '(no output)'}\n\`\`\``;
}

/** chat.postMessage as src/lib/slack/client.ts calls it, with the deployment's bot token (as slack-report.ts). */
async function postToSlack(channel, text, env) {
  const token = env.SLACK_BOT_TOKEN;
  if (!token) throw new Error('SLACK_BOT_TOKEN not configured');
  // EVAL_RUN_TEST_SLACK_URL is for evals/run.test.ts only, which stands in a local server for Slack.
  const res = await fetch(env.EVAL_RUN_TEST_SLACK_URL || 'https://slack.com/api/chat.postMessage', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ channel, text }),
    signal: AbortSignal.timeout(SLACK_TIMEOUT_MS),
  });
  const data = await res.json();
  if (!data.ok) throw new Error(`Slack API error: ${data.error}`);
}

async function main() {
  const env = process.env;
  const channel = env.SLACK_EVAL_CHANNEL;
  const vitest = fileURLToPath(new URL('../node_modules/vitest/vitest.mjs', import.meta.url));
  const args = process.argv.slice(2);

  // Without a channel nothing would be posted: run vitest exactly as `vitest …` would, attached to the terminal.
  if (!channel) {
    const child = spawn(process.execPath, [vitest, ...args], { stdio: 'inherit' });
    forwardSignals(child);
    const { code, signal } = await exited(child);
    process.exitCode = exitCodeOf(code, signal);
    return;
  }

  // slack-report.ts creates this file whenever the harness posts, so a run it reported on isn't reported twice.
  const markerDir = mkdtempSync(path.join(os.tmpdir(), 'query-evals-'));
  const marker = path.join(markerDir, 'slack-posted');
  const tail = new Tail();
  const child = spawn(process.execPath, [vitest, ...args], {
    stdio: ['inherit', 'pipe', 'pipe'],
    env: { ...env, EVAL_SLACK_POSTED_MARKER: marker },
  });
  forwardSignals(child);
  for (const name of ['stdout', 'stderr']) {
    // Decoded per stream, so a character split across chunks arrives whole.
    child[name].setEncoding('utf8');
    child[name].on('data', (chunk) => {
      process[name].write(chunk);
      tail.push(chunk, name);
    });
  }

  const { code, signal, error } = await exited(child);
  if (error) tail.push(`\n[eval] could not start vitest: ${error.message}\n`, 'stderr');
  process.exitCode = exitCodeOf(code, signal);
  try {
    if (shouldAlert({ code: process.exitCode, signal, channel, markerExists: existsSync(marker) })) {
      await postToSlack(channel, formatAlert({ code: process.exitCode, signal, tail: tail.text(env), env }), env);
    }
  } catch (err) {
    // The run's own exit code is the signal that matters; a Slack failure only warns.
    console.warn(`[eval] could not post the failure to Slack: ${err.message}`);
  } finally {
    rmSync(markerDir, { recursive: true, force: true });
  }
}

/** Resolves once the child has exited and its output is drained; a child that never started resolves with the error. */
function exited(child) {
  return new Promise((resolve) => {
    child.once('error', (error) => resolve({ code: 1, signal: null, error }));
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
}

/**
 * Pass a stop (the Job's SIGTERM, which npm hands to this process only) on to vitest, and stay alive to report how
 * it ended. Ctrl-C at a terminal is not passed on: the terminal already sent it to vitest, in the same process
 * group, and a second SIGINT would make vitest skip its graceful shutdown. Without a terminal (`docker run`
 * without -t, `kill -INT` on npm) a SIGINT reached only this process, so it is passed on.
 */
function forwardSignals(child) {
  const signals = ['SIGTERM', 'SIGHUP'];
  if (process.stdin.isTTY) process.on('SIGINT', () => {});
  else signals.push('SIGINT');
  for (const sig of signals) {
    process.on(sig, () => child.kill(sig));
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    console.error('[eval] run wrapper failed:', err);
    process.exitCode ||= 1;
  });
}
