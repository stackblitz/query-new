import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { CdpError, Session, endpointsIn, js } from './cdp.js';

describe('endpointsIn', () => {
  it("finds both endpoints in Electron's output, whatever else is printed around them", () => {
    const output = [
      '[query-desktop] Setting up ~/Applications/Query.app…',
      'Debugger listening on ws://127.0.0.1:52100/0f2c1b9e-7a51-4b0e-9a57-0f6a1f0c2d11',
      'For help, see: https://nodejs.org/en/docs/inspector',
      '',
      'DevTools listening on ws://127.0.0.1:52101/devtools/browser/6d8f0c58-9f38-4b9c-8a3e-4a0d6f2f1c77',
    ].join('\r\n');
    expect(endpointsIn(output)).toEqual({
      inspector: 'ws://127.0.0.1:52100/0f2c1b9e-7a51-4b0e-9a57-0f6a1f0c2d11',
      devtools: 'ws://127.0.0.1:52101/devtools/browser/6d8f0c58-9f38-4b9c-8a3e-4a0d6f2f1c77',
    });
    expect(endpointsIn('Downloading Electron binary...')).toEqual({ inspector: null, devtools: null });
  });
});

describe('js', () => {
  it('writes a value into an expression as a literal', () => {
    expect(js("it's \"quoted\"\n")).toBe('"it\'s \\"quoted\\"\\n"');
    expect(js({ email: 'ada@example.com' })).toBe('{"email":"ada@example.com"}');
  });
});

// A WebSocket server in a few lines, speaking just enough of the protocol: it answers
// Runtime.evaluate as a debugger would, for the expressions below.
describe('Session', () => {
  /** @type {import('node:http').Server[]} */
  const servers = [];
  /** @type {import('node:stream').Duplex[]} */
  const sockets = [];
  afterEach(() => {
    sockets.splice(0).forEach((socket) => socket.destroy());
    servers.splice(0).forEach((server) => server.close());
  });

  /** @param {(message: any) => object | null} answer null: no answer at all */
  async function debuggerAt(answer) {
    const server = createServer();
    servers.push(server);
    server.on('upgrade', (request, socket) => {
      sockets.push(socket);
      const accept = createHash('sha1').update(`${request.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      socket.on('data', (frame) => {
        // One masked text frame from the client, short enough for these tests; a close frame gets no answer.
        if ((frame[0] & 0x0f) !== 1) return;
        let length = frame[1] & 0x7f;
        let offset = 2;
        if (length === 126) {
          length = frame.readUInt16BE(2);
          offset = 4;
        }
        const mask = frame.subarray(offset, offset + 4);
        const payload = Buffer.from(frame.subarray(offset + 4, offset + 4 + length).map((/** @type {number} */ byte, /** @type {number} */ i) => byte ^ mask[i % 4]));
        const message = JSON.parse(payload.toString('utf8'));
        const reply = answer(message);
        if (!reply) return;
        const body = Buffer.from(JSON.stringify({ id: message.id, ...reply }));
        const header = body.length < 126 ? Buffer.from([0x81, body.length]) : Buffer.from([0x81, 126, body.length >> 8, body.length & 0xff]);
        socket.write(Buffer.concat([header, body]));
      });
      socket.on('error', () => {});
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
    const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
    return `ws://127.0.0.1:${port}/devtools/page/1`;
  }

  it('evaluates an expression and returns its value', async () => {
    /** @type {any[]} */
    const seen = [];
    const url = await debuggerAt((message) => {
      seen.push(message);
      return { result: { result: { type: 'string', value: 'http://127.0.0.1:4317/get-started' } } };
    });
    const session = await Session.connect(url);
    expect(await session.evaluate('location.href')).toBe('http://127.0.0.1:4317/get-started');
    expect(seen[0]).toMatchObject({ method: 'Runtime.evaluate', params: { expression: 'location.href', awaitPromise: true, returnByValue: true, includeCommandLineAPI: false } });
    await session.evaluate("require('electron').app.quit()", { commandLineApi: true });
    expect(seen[1].params.includeCommandLineAPI).toBe(true);
    expect(seen[1].id).not.toBe(seen[0].id);
    session.close();
  });

  it('throws what the expression threw, and what the protocol refused', async () => {
    const url = await debuggerAt((message) =>
      message.params.expression === 'boom()'
        ? { result: { result: { type: 'object' }, exceptionDetails: { text: 'Uncaught', exception: { description: 'ReferenceError: boom is not defined' } } } }
        : { error: { message: "'Nope.method' wasn't found" } },
    );
    const session = await Session.connect(url);
    await expect(session.evaluate('boom()')).rejects.toThrow('ReferenceError: boom is not defined');
    await expect(session.send('Nope.method')).rejects.toThrow("'Nope.method' wasn't found");
    await expect(session.send('Nope.method')).rejects.toBeInstanceOf(CdpError);
    session.close();
  });

  it('fails what was waiting when the other side goes away, and everything after', async () => {
    const url = await debuggerAt(() => null);
    const session = await Session.connect(url);
    const waiting = session.evaluate('never answered');
    // The app quit: its end of the connection is gone.
    await new Promise((resolve) => setTimeout(resolve, 50));
    sockets.forEach((socket) => socket.destroy());
    await expect(waiting).rejects.toThrow(/closed/);
    await expect(session.evaluate('1')).rejects.toThrow(/closed/);
  });

  it("says so when there is nothing to connect to", async () => {
    const server = createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
    const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
    await new Promise((resolve) => server.close(() => resolve(undefined)));
    await expect(Session.connect(`ws://127.0.0.1:${port}/devtools/page/1`, { timeoutMs: 5_000 })).rejects.toBeInstanceOf(CdpError);
  });
});
