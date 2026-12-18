import net from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_PORT, PortInUseError, assertPortFree, parsePort } from './port.js';

describe('parsePort', () => {
  it('defaults to 4317 when unset or blank', () => {
    expect(parsePort(undefined)).toBe(DEFAULT_PORT);
    expect(parsePort(' ')).toBe(4317);
  });

  it('reads a number or a numeric string', () => {
    expect(parsePort(5000)).toBe(5000);
    expect(parsePort(' 4318 ')).toBe(4318);
  });

  it.each(['80', '65536', '43a17', '4317.5', '-1', 'true'])('refuses %s', (value) => {
    expect(() => parsePort(value)).toThrow(/1024 to 65535/);
  });
});

describe('assertPortFree', () => {
  /** @type {net.Server | null} */
  let busy = null;
  afterEach(() => new Promise((resolve) => (busy ? busy.close(() => resolve(undefined)) : resolve(undefined))));

  /** @returns {Promise<number>} */
  const listen = (host = '127.0.0.1') =>
    new Promise((resolve) => {
      busy = net.createServer();
      busy.listen(0, host, () => resolve(/** @type {net.AddressInfo} */ (busy?.address()).port));
    });

  it('passes on a free port', async () => {
    const port = await listen();
    await new Promise((resolve) => busy?.close(resolve));
    busy = null;
    await expect(assertPortFree(port)).resolves.toBeUndefined();
  });

  it('refuses a port another program listens on, naming it, rather than picking another', async () => {
    const port = await listen();
    const error = await assertPortFree(port).catch((e) => e);
    expect(error).toBeInstanceOf(PortInUseError);
    expect(error.message).toContain(`Port ${port} is in use by another program`);
    expect(error.message).toContain(`http://127.0.0.1:${port}`);
  });
});

describe('assertPortFree, on addresses this computer may not have', () => {
  it("passes an address the computer doesn't have: nothing there can hold the port", async () => {
    // TEST-NET-1 (RFC 5737): never a local address.
    await expect(assertPortFree(4317, { hosts: ['192.0.2.1'] })).resolves.toBeUndefined();
  });

  it("doesn't call any other failure a free port", async () => {
    // A real lookup can take longer than the test timeout on a slow resolver.
    const server = net.createServer();
    const error = Object.assign(new Error('lookup failed'), { code: 'ENOTFOUND' });
    vi.spyOn(server, 'listen').mockImplementationOnce(() => {
      server.emit('error', error);
      return server;
    });
    const create = vi.spyOn(net, 'createServer').mockReturnValueOnce(server);
    try {
      await expect(assertPortFree(4317)).rejects.toBe(error);
    } finally {
      create.mockRestore();
    }
  });
});
