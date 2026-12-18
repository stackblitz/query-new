import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { exitCodeOf, formatAlert, redact, shouldAlert, Tail } from './run.mjs';

describe('shouldAlert', () => {
  it('alerts on a failed run the harness did not report', () => {
    expect(shouldAlert({ code: 1, signal: null, channel: 'C1', markerExists: false })).toBe(true);
  });

  it('alerts on a run killed by a signal', () => {
    expect(shouldAlert({ code: null, signal: 'SIGTERM', channel: 'C1', markerExists: false })).toBe(true);
  });

  it('stays silent on a passing run', () => {
    expect(shouldAlert({ code: 0, signal: null, channel: 'C1', markerExists: false })).toBe(false);
  });

  it('stays silent when the harness already posted', () => {
    expect(shouldAlert({ code: 1, signal: null, channel: 'C1', markerExists: true })).toBe(false);
  });

  it('stays silent without a channel (local runs)', () => {
    expect(shouldAlert({ code: 1, signal: null, channel: undefined, markerExists: false })).toBe(false);
    expect(shouldAlert({ code: 1, signal: null, channel: '', markerExists: false })).toBe(false);
  });
});

describe('exitCodeOf', () => {
  it("is vitest's exit code, or 128 + the signal number", () => {
    expect(exitCodeOf(0, null)).toBe(0);
    expect(exitCodeOf(1, null)).toBe(1);
    expect(exitCodeOf(null, 'SIGTERM')).toBe(143);
    expect(exitCodeOf(null, null)).toBe(1);
  });
});

describe('Tail', () => {
  it('keeps the last lines across chunks, including a line still being written', () => {
    const tail = new Tail(3);
    tail.push('one\ntwo\nth');
    tail.push('ree\nfour\nfi');
    expect(tail.text()).toBe('three\nfour\nfi');
  });

  it('caps a single huge line', () => {
    const tail = new Tail(3);
    tail.push(`${'x'.repeat(10_000)}\n`);
    expect(tail.text().length).toBe(500);
  });

  it('keeps the start of a huge line that arrives in several chunks', () => {
    const tail = new Tail(3);
    tail.push(`Error: boom ${'x'.repeat(600)}`);
    tail.push(`${'y'.repeat(600)}\nnext`);
    expect(tail.text()).toBe(`Error: boom ${'x'.repeat(488)}\nnext`);
  });
});

// Each case is a way the tail could cut, evict, or interleave a secret before it was redacted.
describe('Tail redaction', () => {
  const keyLines = Array.from({ length: 60 }, (_, i) => `MIIEpAIBAAKCAQEA${String(i).padStart(4, '0')}${'Q'.repeat(44)}`);
  const pem = ['-----BEGIN RSA PRIVATE KEY-----', ...keyLines, '-----END RSA PRIVATE KEY-----'].join('\n');
  const posted = (tail: Tail, env: Record<string, string>) => formatAlert({ code: 1, signal: null, tail: tail.text(env), env });

  it('redacts an env secret that straddles the line cut', () => {
    const env = { DB_PASSWORD: 'Sup3rS3cretPassw0rd!' };
    const tail = new Tail();
    tail.push(`${'x'.repeat(490)}${env.DB_PASSWORD}\n`);
    const text = posted(tail, env);
    expect(text).not.toContain('Sup3r');
    expect(text).toContain(`${'x'.repeat(490)}[redacted]`);
  });

  it('redacts a multi-line env key whose BEGIN line is outside the tail', () => {
    const env = { GITHUB_APP_PRIVATE_KEY: pem };
    const tail = new Tail();
    tail.push(`config dump:\n${pem}\nError: boom\n`);
    const text = posted(tail, env);
    expect(text).not.toContain('MIIEpA');
    expect(text).toContain('config dump:\n[redacted]\nError: boom');
  });

  it('redacts a key block not in the env whose BEGIN line is outside the tail, ended or not', () => {
    const ended = new Tail();
    ended.push(`${pem}\nError: boom\n`);
    expect(posted(ended, {})).not.toContain('MIIEpA');
    expect(posted(ended, {})).toContain('[redacted]\nError: boom');
    const unended = new Tail();
    unended.push(`-----BEGIN PRIVATE KEY-----\n${keyLines.join('\n')}\n`);
    expect(posted(unended, {})).not.toContain('MIIEpA');
  });

  it('strips ANSI codes before redacting, even one split across chunks', () => {
    const env = { AUTH_SECRET: 'abcdEFGH1234ijklMNOP' };
    const tail = new Tail();
    tail.push('secret abcd\x1b[3');
    tail.push('1mEFGH1234ijklMNOP\x1b[0m\n');
    tail.push(`key \x1b[32msk-ant-api03-${'A'.repeat(24)}\x1b[0m\n`);
    const text = posted(tail, env);
    expect(text).not.toContain('EFGH1234');
    expect(text).not.toContain('AAAAAAAA');
    // Lines with escape codes and a secret in them are dropped whole.
    expect(text).toContain('[redacted line]\n[redacted line]');
  });

  it('redacts an env secret right after a lone ESC, which would take its first character as an escape code', () => {
    const env = { APP_SECRET: 'Sup3rS3cretPassw0rd!xyzzy' };
    const tail = new Tail();
    tail.push(`x\x1b${env.APP_SECRET}\nError: boom\n`);
    const text = posted(tail, env);
    expect(text).not.toContain('up3rS3cret');
    expect(text).toContain('Error: boom');
  });

  it('redacts env secrets with a lone ESC before one and an escape code inside another, across chunks', () => {
    const env = { APP_SECRET: 'Sup3rS3cretPassw0rd!xyzzy' };
    const tail = new Tail();
    tail.push('a \x1b');
    tail.push(`${env.APP_SECRET} b Sup3rS3cret\x1b[3`);
    tail.push('1mPassw0rd!xyzzy\x1b[0m\nError: boom\n');
    const text = posted(tail, env);
    expect(text).not.toContain('up3rS3cret');
    expect(text).not.toContain('Passw0rd');
    expect(text).toContain('[redacted line]\nError: boom');
  });

  it('redacts an env secret with a lone ESC before it and an escape code inside it, whole or across chunks', () => {
    const s = 'Sup3rS3cretPassw0rd!xyzzy';
    const env = { APP_SECRET: s };
    for (const inside of ['\x1b[31m', '\x1b]0;title\x07', '\0']) {
      const whole = new Tail();
      whole.push(`x\x1b${s.slice(0, 5)}${inside}${s.slice(5)}\nError: boom\n`);
      const split = new Tail();
      split.push(`x\x1b${s.slice(0, 5)}${inside.slice(0, 2)}`);
      split.push(`${inside.slice(2)}${s.slice(5)}\nError: boom\n`);
      for (const tail of [whole, split]) {
        const text = posted(tail, env);
        expect(text).not.toContain('up3rS3');
        expect(text).not.toContain('Passw0rd');
        expect(text).toContain('[redacted line]\nError: boom');
      }
    }
  });

  it('redacts tokens by shape after a lone ESC, which no longer takes their first character', () => {
    const tail = new Tail();
    tail.push(`Authorization: \x1bBearer abcdefghij0123456789KLMN\nkey \x1bAKIAABCDEFGHIJKLMNOP\nPASSWORD=\x1bhunter2hunter2\nError: boom\n`);
    const text = posted(tail, {});
    expect(text).not.toContain('abcdefghij');
    expect(text).not.toContain('ABCDEFGHIJ');
    expect(text).not.toContain('hunter2');
    expect(text).toContain('Error: boom');
  });

  // Every 6-character run of what must not be posted, for checking that none of it is.
  const windows = (s: string) => Array.from({ length: s.length - 5 }, (_, i) => s.slice(i, i + 6));
  const codes = ['\x1b', '\x1b[', '\x1b[31m', '\x1b[0m', '\x1b]0;title\x07', '\0'];
  // Each code at each position; then, as in the review, also a lone ESC or a bare ESC[ in front of the value.
  function* mangled(value: string) {
    for (const before of ['', '\x1b', '\x1b[']) {
      for (const code of codes) {
        for (let i = 0; i <= value.length; i++) yield `${before}${value.slice(0, i)}${code}${value.slice(i)}`;
      }
    }
  }

  it('posts no 6 characters of an env secret, wherever an escape code or control character lands in it', () => {
    const s = 'Sup3rS3cretPassw0rd!xyzzy';
    const env = { APP_SECRET: s };
    for (const value of mangled(s)) {
      const tail = new Tail();
      tail.push(`dsn ${value} ok\nError: boom\n`);
      const text = posted(tail, env);
      for (const w of windows(s)) expect(text, JSON.stringify(value)).not.toContain(w);
      expect(text).toContain('Error: boom');
    }
  });

  it('posts no 6 characters of a Bearer token, wherever an escape code or control character lands in it', () => {
    const token = 'Bearer abcdefghij0123456789KLMN';
    for (const value of mangled(token)) {
      const tail = new Tail();
      tail.push(`Authorization: ${value}\nError: boom\n`);
      const text = posted(tail, {});
      for (const w of windows(token.slice('Bearer '.length))) expect(text, JSON.stringify(value)).not.toContain(w);
      expect(text).toContain('Error: boom');
    }
  });

  it("keeps each stream's lines whole when the other stream writes mid-line", () => {
    const env = { SNOWFLAKE_PASSWORD: 'hunter2hunter2xyz' };
    const tail = new Tail();
    tail.push('dsn uses hunter2h', 'stdout');
    tail.push('warning: slow\n', 'stderr');
    tail.push('unter2xyz ok\n', 'stdout');
    const text = posted(tail, env);
    expect(text).not.toContain('hunter2h');
    expect(text).not.toContain('unter2xyz');
    expect(text).toContain('dsn uses [redacted] ok\nwarning: slow');
  });

  it('redacts a key block whose BEGIN line the buffer has dropped, ended or not', () => {
    const ended = new Tail(40, 2000);
    ended.push(`${pem}\nError: boom\n`);
    expect(posted(ended, {})).not.toContain('MIIEpA');
    expect(posted(ended, {})).toContain('Error: boom');
    const unended = new Tail(40, 2000);
    unended.push(`-----BEGIN PRIVATE KEY-----\n${keyLines.join('\n')}\n`);
    expect(posted(unended, {})).not.toContain('MIIEpA');
  });

  it('drops the part of an env secret the buffer has cut off', () => {
    const env = { API_TOKEN: 'tok_0123456789abcdefghijklmnopqrstuv' };
    const tail = new Tail(40, 1000);
    // 1118 chars, so the buffer's last 1000 start 18 chars into the token.
    tail.push(`${'a'.repeat(100)}${env.API_TOKEN}${'b'.repeat(982)}`);
    tail.push('Error: boom\n', 'stderr');
    const text = posted(tail, env);
    expect(text).not.toContain('ghijkl');
    expect(text).toContain('Error: boom');
  });
});

describe('formatAlert', () => {
  it('redacts credentials, from the env and by shape', () => {
    const env = { SNOWFLAKE_PASSWORD: 'hunter2hunter2' };
    expect(redact('pw hunter2hunter2 and postgres://u:p4ss@db/x and xoxb-1234567890-abc', env)).toBe(
      'pw [redacted] and postgres://[redacted]@db/x and [redacted]',
    );
  });

  it("escapes Slack markup and can't close its code block early", () => {
    const text = formatAlert({ code: 1, signal: null, tail: '<!channel> ``` a & b', env: {} });
    expect(text).toBe(
      ':red_circle: Nightly eval run failed before reporting (exit 1)\n```\n&lt;!channel&gt; `\u200b`` a &amp; b\n```',
    );
  });

  it('keeps the end of a long tail, from a line boundary', () => {
    const tail = Array.from({ length: 40 }, (_, i) => `line ${i} ${'y'.repeat(100)}`).join('\n');
    const text = formatAlert({ code: 1, signal: null, tail, env: {} });
    expect(text.length).toBeLessThan(3000);
    expect(text).toContain(`line 39 ${'y'.repeat(100)}\n\`\`\``);
    expect(text).toMatch(/```\n…\nline \d+ /);
  });

  it('names a signal and a preview run', () => {
    const text = formatAlert({ code: 143, signal: 'SIGTERM', tail: '', env: { EVAL_ENVIRONMENT: 'preview', EVAL_PR_NUMBER: 'querynew-pr-187' } });
    expect(text).toBe(':red_circle: [preview PR #187] Nightly eval run failed before reporting (signal SIGTERM)\n```\n(no output)\n```');
  });
});

// The real wrapper, running real vitest against a config that fails to load,
// with a local server standing in for Slack.
describe('evals/run.mjs', () => {
  let server: Server;
  let slackUrl: string;
  let posts: { auth?: string; body: { channel: string; text: string } }[];
  let dir: string;

  beforeAll(async () => {
    server = createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        // Recorded even when unparseable, so a malformed post still fails the assertions on posts (it shouldn't throw in the server).
        let body: { channel: string; text: string };
        try {
          body = JSON.parse(raw);
        } catch {
          body = { channel: `(unparseable ${req.method} ${req.url})`, text: raw };
        }
        posts.push({ auth: req.headers.authorization, body });
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ ok: true, ts: '1' }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    slackUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/chat.postMessage`;
    dir = mkdtempSync(path.join(os.tmpdir(), 'eval-run-test-'));
    writeFileSync(path.join(dir, 'broken.config.ts'), "import '@/lib/evals/case-schema';\nexport default {};\n");
    // The harness posted (its marker is written), then the run failed anyway.
    writeFileSync(
      path.join(dir, 'reported.config.ts'),
      "import { writeFileSync } from 'node:fs';\nwriteFileSync(process.env.EVAL_SLACK_POSTED_MARKER!, '');\nthrow new Error('failed after the report');\n",
    );
    writeFileSync(path.join(dir, 'hangs.config.ts'), "console.log('config loading');\nexport default () => new Promise(() => setInterval(() => {}, 1000));\n");
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });
  beforeEach(() => {
    posts = [];
  });

  function start(config: string, env: Record<string, string>) {
    // Not this test run's own vitest settings: the wrapper's vitest is a fresh one.
    const childEnv: NodeJS.ProcessEnv = { ...process.env, SLACK_BOT_TOKEN: 'xoxb-test', EVAL_RUN_TEST_SLACK_URL: slackUrl };
    for (const key of Object.keys(childEnv)) if (key.startsWith('VITEST') || key === 'SLACK_EVAL_CHANNEL') delete childEnv[key];
    return spawn(process.execPath, ['evals/run.mjs', 'run', '--config', path.join(dir, config)], { env: { ...childEnv, ...env } });
  }

  function run(config: string, env: Record<string, string>): Promise<{ code: number | null; output: string }> {
    const child = start(config, env);
    let output = '';
    child.stdout.on('data', (c) => (output += c));
    child.stderr.on('data', (c) => (output += c));
    return new Promise((resolve) => child.on('close', (code) => resolve({ code, output })));
  }

  it("posts once, with vitest's exit code and the output's tail, and exits with that code", async () => {
    const { code, output } = await run('broken.config.ts', { SLACK_EVAL_CHANNEL: 'C-evals' });
    expect(code).toBe(1);
    expect(output).toContain('@/lib/evals/case-schema');
    expect(posts).toHaveLength(1);
    expect(posts[0].auth).toBe('Bearer xoxb-test');
    expect(posts[0].body.channel).toBe('C-evals');
    expect(posts[0].body.text).toMatch(/^:red_circle: Nightly eval run failed before reporting \(exit 1\)\n```\n/);
    expect(posts[0].body.text).toContain('@/lib/evals/case-schema');
  }, 60_000);

  it('does not post when the harness already did', async () => {
    const { code } = await run('reported.config.ts', { SLACK_EVAL_CHANNEL: 'C-evals' });
    expect(code).toBe(1);
    expect(posts).toHaveLength(0);
  }, 60_000);

  it('does not post without a channel, and still exits with the failure', async () => {
    const { code } = await run('broken.config.ts', {});
    expect(code).toBe(1);
    expect(posts).toHaveLength(0);
  }, 60_000);

  it("keeps vitest's exit code when Slack refuses the post", async () => {
    const { code, output } = await run('broken.config.ts', { SLACK_EVAL_CHANNEL: 'C-evals', EVAL_RUN_TEST_SLACK_URL: 'http://127.0.0.1:9/nope' });
    expect(code).toBe(1);
    expect(output).toContain('[eval] could not post the failure to Slack');
  }, 60_000);

  // Its stdin is a pipe, as under `docker run` without -t: no terminal sent the SIGINT to vitest too.
  it('passes a SIGINT on to vitest when there is no terminal', async () => {
    const child = start('hangs.config.ts', {});
    const closed = new Promise<string>((resolve) => child.on('close', (code, signal) => resolve(`closed ${code ?? signal}`)));
    try {
      await new Promise<void>((resolve) => child.stdout.on('data', (c) => String(c).includes('config loading') && resolve()));
      child.kill('SIGINT');
      const outcome = await Promise.race([closed, new Promise<string>((resolve) => setTimeout(() => resolve('still running'), 15_000))]);
      expect(outcome).toMatch(/^closed /);
    } finally {
      // SIGTERM is forwarded either way, so a wrapper that kept running doesn't leave vitest behind.
      child.kill('SIGTERM');
      await closed;
    }
  }, 60_000);
});
