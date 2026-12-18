import net from 'node:net';

/**
 * The port the app's server listens on, and so the port in every link it
 * makes (APP_URL=http://127.0.0.1:4317). Fixed, not picked at random: links
 * the app made earlier, and what an MCP client was told, keep working across
 * restarts.
 */
export const DEFAULT_PORT = 4317;

/**
 * A configured port; unset or blank is DEFAULT_PORT. Anything but an integer
 * in 1024-65535 throws: below 1024 needs root, and a typo must not start on
 * another port than the one links point at.
 * @param {unknown} value
 * @returns {number}
 */
export function parsePort(value) {
  if (value === undefined || value === null || String(value).trim() === '') return DEFAULT_PORT;
  const text = String(value).trim();
  const port = /^\d+$/.test(text) ? Number(text) : NaN;
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error(`Port ${JSON.stringify(text)} is not a port Query can use: choose a number from 1024 to 65535 (the default is ${DEFAULT_PORT}).`);
  }
  return port;
}

export class PortInUseError extends Error {
  /** @param {number} port */
  constructor(port) {
    super(
      `Port ${port} is in use by another program, so Query can't start. ` +
        `Links to Query point at http://127.0.0.1:${port}, so it doesn't move to another port on its own: ` +
        `quit the program using it (\`lsof -iTCP:${port} -sTCP:LISTEN\` names it on macOS and Linux), or choose another port.`,
    );
    this.name = 'PortInUseError';
    this.port = port;
  }
}

/**
 * Whether `host`:`port` can be bound. "unavailable": the host has no such
 * address (no IPv6 loopback), which is no conflict.
 * @param {number} port
 * @param {string} host
 * @returns {Promise<'free' | 'busy' | 'unavailable'>}
 */
function probe(port, host) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', (/** @type {NodeJS.ErrnoException} */ error) => {
      if (error.code === 'EADDRINUSE' || error.code === 'EACCES') resolve('busy');
      else if (error.code === 'EADDRNOTAVAIL' || error.code === 'EAFNOSUPPORT') resolve('unavailable');
      else reject(error);
    });
    server.listen({ port, host, exclusive: true }, () => server.close(() => resolve('free')));
  });
}

/**
 * Throws PortInUseError when another program listens on the port. Both
 * loopbacks: the server binds 127.0.0.1 and the window opens that address, but
 * a link typed as localhost may resolve to ::1, where another program would answer.
 * @param {number} port
 * @param {{ hosts?: string[] }} [options]
 */
export async function assertPortFree(port, { hosts = ['127.0.0.1', '::1'] } = {}) {
  for (const host of hosts) {
    if ((await probe(port, host)) === 'busy') throw new PortInUseError(port);
  }
}
