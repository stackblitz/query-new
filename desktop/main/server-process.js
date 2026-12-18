import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** @import { ChildProcess } from 'node:child_process' */
/** @import { Writable } from 'node:stream' */

// Runs server.js and exits when the shell does (see server-entry.cjs).
const SERVER_ENTRY = fileURLToPath(new URL('./server-entry.cjs', import.meta.url));
const TAIL_LINES = 40;

/**
 * @typedef {object} ServerHandle
 * @property {ChildProcess} child
 * @property {Promise<{ code: number | null; signal: NodeJS.Signals | null }>} exited
 * @property {() => string} tail the last lines the server printed, for error messages
 * @property {(host: string, port: number) => Promise<void>} whenListening resolves once the server's own process
 *   listens there (server-entry.cjs says so over its IPC channel): what answers on that port is then this server
 */

/**
 * Starts the standalone Next server in `serverDir` with Electron's own binary
 * run as Node (env carries ELECTRON_RUN_AS_NODE=1, see serverEnv), so the
 * app needs no Node install. Its output goes to `log` and a short tail.
 * @param {{ serverDir: string; env: Record<string, string>; log?: Writable; execPath?: string }} options
 * @returns {ServerHandle}
 */
export function startServer({ serverDir, env, log, execPath = process.execPath }) {
  const serverJs = path.join(serverDir, 'server.js');
  if (!existsSync(serverJs)) {
    throw new Error(`No Query server in ${serverDir}: build it with \`npm run build:server\` in desktop/.`);
  }
  const child = spawn(execPath, [SERVER_ENTRY, serverJs], {
    cwd: serverDir,
    env,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    windowsHide: true,
  });
  /** @type {string[]} */
  const lines = [];
  /** @param {Buffer} chunk */
  const keep = (chunk) => {
    log?.write(chunk);
    lines.push(...chunk.toString('utf8').split(/\r?\n/).filter(Boolean));
    if (lines.length > TAIL_LINES) lines.splice(0, lines.length - TAIL_LINES);
  };
  child.stdout?.on('data', keep);
  child.stderr?.on('data', keep);
  const exited = new Promise((resolve) => {
    child.once('error', (error) => {
      lines.push(String(error));
      resolve({ code: null, signal: null });
    });
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  /** @type {Set<string>} */
  const listening = new Set();
  /** @type {Map<string, (() => void)[]>} */
  const waiting = new Map();
  child.on('message', (message) => {
    const { type, address, port } = /** @type {{ type?: unknown; address?: unknown; port?: unknown }} */ (typeof message === 'object' && message !== null ? message : {});
    if (type !== 'listening' || typeof address !== 'string' || !Number.isInteger(port)) return;
    const key = `${address}:${port}`;
    listening.add(key);
    for (const resolve of waiting.get(key) ?? []) resolve();
    waiting.delete(key);
  });
  /** @type {ServerHandle['whenListening']} */
  const whenListening = (host, port) =>
    new Promise((resolve) => {
      const key = `${host}:${port}`;
      if (listening.has(key)) resolve();
      else waiting.set(key, [...(waiting.get(key) ?? []), resolve]);
    });
  return { child, exited: /** @type {ServerHandle['exited']} */ (exited), tail: () => lines.join('\n'), whenListening };
}

export class ServerStartError extends Error {
  /** @param {string} message @param {string} tail */
  constructor(message, tail) {
    super(tail ? `${message}\n\nLast lines of the server's output:\n${tail}` : message);
    this.name = 'ServerStartError';
  }
}

/**
 * Waits until the server's own process listens on `url`'s port, then until
 * `url` (/api/health?probe=ready: the database answers) returns 200. No
 * request is made before the server says it holds the port: another program
 * could have taken it since the shell's check (port.js), and the requests that
 * follow this one carry the sign-in header. Throws ServerStartError when the server exits, when it answers 500 (a
 * failed start: Next keeps listening after src/instrumentation.ts throws, and
 * answers every request with 500, e.g. a database at another schema), or at
 * the deadline. Refused connections and 503 (database not answering yet) are
 * retried.
 * @param {{
 *   url: string;
 *   server: Pick<ServerHandle, 'exited' | 'tail' | 'whenListening'>;
 *   timeoutMs?: number;
 *   intervalMs?: number;
 *   fetch?: typeof globalThis.fetch;
 * }} options
 */
export async function waitForHealth({ url, server, timeoutMs = 90_000, intervalMs = 250, fetch = globalThis.fetch }) {
  /** @type {{ exit: { code: number | null; signal: NodeJS.Signals | null } | null }} */
  const state = { exit: null };
  void server.exited.then((result) => (state.exit = result));
  const deadline = Date.now() + timeoutMs;
  const { hostname, port } = new URL(url);
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  const held = await Promise.race([
    server.whenListening(hostname, Number(port)).then(() => true),
    server.exited.then(() => false),
    new Promise((resolve) => (timer = setTimeout(() => resolve(false), timeoutMs))),
  ]);
  clearTimeout(timer);
  if (!held) {
    // Let the exit, if that is what ended the wait, be seen.
    await new Promise((resolve) => setImmediate(resolve));
    const { exit } = state;
    if (exit) throw new ServerStartError(`The Query server stopped while starting (${exit.code ?? exit.signal ?? 'unknown'}).`, server.tail());
    throw new ServerStartError(`The Query server didn't start listening on port ${port} in ${Math.round(timeoutMs / 1000)} s.`, server.tail());
  }
  let last = 'no answer';
  for (;;) {
    const { exit } = state;
    if (exit) {
      throw new ServerStartError(`The Query server stopped while starting (${exit.code ?? exit.signal ?? 'unknown'}).`, server.tail());
    }
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(Math.max(1, Math.min(5_000, deadline - Date.now()))) });
      if (res.ok) return;
      if (res.status === 500) throw new ServerStartError('The Query server failed to start.', server.tail());
      last = `HTTP ${res.status}`;
    } catch (error) {
      if (error instanceof ServerStartError) throw error;
      // A request cut short by the deadline says nothing new: keep the last answer.
      if (!(error instanceof Error && error.name === 'TimeoutError')) last = error instanceof Error ? error.message : String(error);
    }
    if (Date.now() >= deadline) {
      throw new ServerStartError(`The Query server didn't become ready in ${Math.round(timeoutMs / 1000)} s (${last}).`, server.tail());
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

/**
 * SIGTERM (Next shuts down gracefully on it), then SIGKILL after `graceMs`.
 * @param {Pick<ServerHandle, 'child' | 'exited'>} server
 * @param {{ graceMs?: number }} [options]
 */
export async function stopServer(server, { graceMs = 5_000 } = {}) {
  const { child } = server;
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  const killed = new Promise((resolve) => {
    timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve(undefined);
    }, graceMs);
  });
  await Promise.race([server.exited, killed]);
  clearTimeout(timer);
  await server.exited;
}
