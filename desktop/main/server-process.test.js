import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ServerStartError, startServer, stopServer, waitForHealth } from './server-process.js';

// A stand-in for the standalone server.js: answers /api/health with HEALTH_STATUS.
const FAKE_SERVER = `
const http = require('node:http');
console.log('fake server', process.env.APP_URL, process.cwd());
if (process.env.EXIT_AT_START) process.exit(3);
if (process.env.IGNORE_SIGTERM) process.on('SIGTERM', () => {});
if (process.env.NOISE) for (let i = 1; i < 200; i++) console.log('line ' + i);
http.createServer((req, res) => {
  res.statusCode = Number(process.env.HEALTH_STATUS || 200);
  res.end(req.url);
}).listen(Number(process.env.PORT), process.env.HOSTNAME);
`;

/** @type {string[]} */
const dirs = [];
/** @type {import('./server-process.js').ServerHandle[]} */
const servers = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => stopServer(s, { graceMs: 1_000 })));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

let nextPort = 43170 + Math.floor(Math.random() * 500);
/** @param {Record<string, string>} [extra] */
function start(extra = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'qd-server-'));
  dirs.push(dir);
  writeFileSync(path.join(dir, 'server.js'), FAKE_SERVER);
  const port = nextPort++;
  const server = startServer({ serverDir: dir, env: { PATH: process.env.PATH ?? '', APP_URL: `http://127.0.0.1:${port}`, HOSTNAME: '127.0.0.1', PORT: String(port), ...extra } });
  servers.push(server);
  return { server, port, dir, url: `http://127.0.0.1:${port}/api/health?probe=ready` };
}

describe('startServer and waitForHealth', () => {
  it('starts server.js in its directory with the given env and waits for a 200', async () => {
    const { server, url, dir, port } = start();
    await waitForHealth({ url, server, timeoutMs: 10_000 });
    expect(server.tail()).toContain(`fake server http://127.0.0.1:${port}`);
    expect(server.tail()).toContain(path.basename(dir));
  });

  it('fails at once on a 500, the answer of a server whose start failed', async () => {
    const { server, url } = start({ HEALTH_STATUS: '500' });
    const error = await waitForHealth({ url, server, timeoutMs: 10_000 }).catch((e) => e);
    expect(error).toBeInstanceOf(ServerStartError);
    expect(error.message).toContain('failed to start');
    expect(error.message).toContain('fake server http://127.0.0.1:');
  });

  it('keeps waiting through 503 until the deadline', async () => {
    const { server, url } = start({ HEALTH_STATUS: '503' });
    // Listening first, so the deadline below is spent on 503s, not on a slow spawn.
    for (let answered = false; !answered; ) answered = await fetch(url).then(() => true, () => new Promise((r) => setTimeout(() => r(false), 50)));
    const error = await waitForHealth({ url, server, timeoutMs: 1_000 }).catch((e) => e);
    expect(error.message).toMatch(/didn't become ready in 1 s \(HTTP 503\)/);
  });

  it('fails when the server exits while starting', async () => {
    const { server, url } = start({ EXIT_AT_START: '1' });
    const error = await waitForHealth({ url, server, timeoutMs: 10_000 }).catch((e) => e);
    expect(error.message).toContain('stopped while starting (3)');
  });

  it('asks nothing of a port its own server does not hold, whatever answers there', async () => {
    // Another program on the port, as another user's would be: it answers every request with 200.
    /** @type {string[]} */
    const asked = [];
    const other = createServer((req, res) => {
      asked.push(String(req.url));
      res.end('ok');
    });
    const port = nextPort++;
    await new Promise((resolve) => other.listen(port, '127.0.0.1', () => resolve(undefined)));
    try {
      const dir = mkdtempSync(path.join(tmpdir(), 'qd-server-'));
      dirs.push(dir);
      // The app's server, slow to start: it listens nowhere yet.
      writeFileSync(path.join(dir, 'server.js'), 'setInterval(() => {}, 1000);');
      const server = startServer({ serverDir: dir, env: { PATH: process.env.PATH ?? '' } });
      servers.push(server);
      const error = await waitForHealth({ url: `http://127.0.0.1:${port}/api/health?probe=ready`, server, timeoutMs: 1_500 }).catch((e) => e);
      expect(error).toBeInstanceOf(ServerStartError);
      expect(error.message).toContain(`didn't start listening on port ${port}`);
      // (A development machine may probe a new port's "/" by itself: only the app's own request counts.)
      expect(asked.filter((url) => url.startsWith('/api/'))).toEqual([]);
    } finally {
      await new Promise((resolve) => other.close(() => resolve(undefined)));
    }
  });

  it('knows its server listens from the server itself, on that address and port only', async () => {
    const { server, port } = start();
    await server.whenListening('127.0.0.1', port);
    const elsewhere = await Promise.race([server.whenListening('127.0.0.1', port + 1).then(() => 'listening'), new Promise((resolve) => setTimeout(() => resolve('not listening'), 300))]);
    expect(elsewhere).toBe('not listening');
    // Already listening: asked again, it answers at once.
    await server.whenListening('127.0.0.1', port);
  });

  it('refuses a directory without server.js', () => {
    expect(() => startServer({ serverDir: tmpdir(), env: {} })).toThrow(/npm run build:server/);
  });
});

describe('stopServer', () => {
  it('stops the server', async () => {
    const { server, url } = start();
    await waitForHealth({ url, server, timeoutMs: 10_000 });
    await stopServer(server);
    expect(server.child.exitCode !== null || server.child.signalCode !== null).toBe(true);
  });

  it('the server exits by itself once the shell is gone (its IPC channel closes)', async () => {
    const { server, url } = start();
    await waitForHealth({ url, server, timeoutMs: 10_000 });
    server.child.disconnect();
    await expect(server.exited).resolves.toEqual({ code: 0, signal: null });
  });
});

describe('a server that misbehaves', () => {
  it("reports a binary that can't be started as an exit, with the reason in its tail", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'qd-server-'));
    dirs.push(dir);
    writeFileSync(path.join(dir, 'server.js'), '');
    const server = startServer({ serverDir: dir, env: {}, execPath: path.join(dir, 'no-such-electron') });
    expect(await server.exited).toEqual({ code: null, signal: null });
    expect(server.tail()).toContain('ENOENT');
    const error = await waitForHealth({ url: 'http://127.0.0.1:9/api/health', server, timeoutMs: 5_000 }).catch((e) => e);
    expect(error).toBeInstanceOf(ServerStartError);
    expect(error.message).toContain('stopped while starting (unknown)');
  });

  it('keeps the end of a long output, not all of it', async () => {
    const { server, url } = start({ NOISE: '1' });
    await waitForHealth({ url, server, timeoutMs: 10_000 });
    await vi.waitFor(() => expect(server.tail()).toContain('line 199'));
    const lines = server.tail().split('\n');
    expect(lines.length).toBeLessThanOrEqual(40);
    expect(server.tail()).not.toContain('line 1\n');
  });

  it.skipIf(process.platform === 'win32')('is killed when it ignores the request to stop', async () => {
    const { server, url } = start({ IGNORE_SIGTERM: '1' });
    await waitForHealth({ url, server, timeoutMs: 10_000 });
    await stopServer(server, { graceMs: 300 });
    expect(server.child.signalCode).toBe('SIGKILL');
  });

  it('is left alone once it has exited', async () => {
    const { server, url } = start();
    await waitForHealth({ url, server, timeoutMs: 10_000 });
    await stopServer(server);
    const kill = vi.spyOn(server.child, 'kill');
    await stopServer(server);
    expect(kill).not.toHaveBeenCalled();
  });
});
