/**
 * A Chrome DevTools Protocol session over one WebSocket. Electron's windows
 * (--remote-debugging-port) and its main process (--inspect) both speak it,
 * and Node has the WebSocket: the end-to-end tests need nothing else.
 */

export class CdpError extends Error {}

export class Session {
  /** @param {WebSocket} socket @param {string} url */
  constructor(socket, url) {
    this.socket = socket;
    this.url = url;
    this.nextId = 1;
    /** @type {Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>} */
    this.pending = new Map();
    this.closed = false;
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data));
      const waiting = this.pending.get(message.id);
      if (!waiting) return;
      this.pending.delete(message.id);
      if (message.error) waiting.reject(new CdpError(message.error.message));
      else waiting.resolve(message.result);
    });
    socket.addEventListener('close', () => {
      this.closed = true;
      for (const { reject } of this.pending.values()) reject(new CdpError(`The connection to ${url} closed.`));
      this.pending.clear();
    });
  }

  /**
   * @param {string} url ws://127.0.0.1:<port>/...
   * @param {{ timeoutMs?: number }} [options]
   * @returns {Promise<Session>}
   */
  static connect(url, { timeoutMs = 15_000 } = {}) {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url);
      const timer = setTimeout(() => {
        socket.close();
        reject(new CdpError(`No connection to ${url} within ${timeoutMs} ms.`));
      }, timeoutMs);
      socket.addEventListener('open', () => {
        clearTimeout(timer);
        resolve(new Session(socket, url));
      });
      socket.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new CdpError(`Couldn't connect to ${url}.`));
      });
    });
  }

  /**
   * @param {string} method
   * @param {object} [params]
   * @returns {Promise<any>}
   */
  send(method, params = {}) {
    if (this.closed) return Promise.reject(new CdpError(`The connection to ${this.url} is closed.`));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  /**
   * Runs an expression there and returns its value (a promise's, once it settles). What it
   * throws is thrown here.
   * @param {string} expression
   * @param {{ commandLineApi?: boolean }} [options] commandLineApi: `require`, as a debugger's console has it (the main process)
   * @returns {Promise<any>}
   */
  async evaluate(expression, { commandLineApi = false } = {}) {
    const { result, exceptionDetails } = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, includeCommandLineAPI: commandLineApi, userGesture: true });
    if (exceptionDetails) throw new CdpError(exceptionDetails.exception?.description ?? exceptionDetails.text ?? 'The expression threw.');
    return result.value;
  }

  close() {
    this.closed = true;
    this.socket.close();
  }
}

/**
 * Where a started Electron listens, from what it printed: its windows' DevTools endpoint
 * (--remote-debugging-port) and its main process's inspector (--inspect).
 * @param {string} output
 * @returns {{ devtools: string | null; inspector: string | null }}
 */
export function endpointsIn(output) {
  return {
    devtools: /DevTools listening on (ws:\/\/\S+)/.exec(output)?.[1] ?? null,
    inspector: /Debugger listening on (ws:\/\/\S+)/.exec(output)?.[1] ?? null,
  };
}

/** A value written into an expression. @param {unknown} value */
export const js = (value) => JSON.stringify(value);
