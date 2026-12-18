import { createServer } from 'node:net';
import { describe, expect, it } from 'vitest';
import { lanAddress, listening, until } from './app.js';

describe('until', () => {
  it('returns what it waited for, as soon as it is there', async () => {
    let calls = 0;
    expect(await until(() => (++calls === 3 ? 'there' : null), { what: 'the value', intervalMs: 1 })).toBe('there');
    expect(calls).toBe(3);
  });

  it('says what it waited for, how long, and the last thing that went wrong', async () => {
    await expect(until(() => false, { what: 'the window', timeoutMs: 20, intervalMs: 5 })).rejects.toThrow('Waited 0 s for the window.');
    const failing = until(
      () => {
        throw new Error('ECONNREFUSED');
      },
      { what: 'the window', timeoutMs: 20, intervalMs: 5 },
    );
    await expect(failing).rejects.toThrow('Waited 0 s for the window (ECONNREFUSED).');
  });

  it('stops at once for a reason not to wait', async () => {
    const started = Date.now();
    await expect(until(() => null, { what: 'the window', timeoutMs: 60_000, failIf: () => 'the app exited (1).' })).rejects.toThrow('Waiting for the window: the app exited (1).');
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

describe('listening', () => {
  it('knows a port something listens on from one nothing does', async () => {
    const server = createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
    const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
    expect(await listening(port)).toBe(true);
    await new Promise((resolve) => server.close(() => resolve(undefined)));
    expect(await listening(port)).toBe(false);
  });
});

describe('lanAddress', () => {
  it('is an IPv4 address other than loopback, or nothing', () => {
    const address = lanAddress();
    if (address !== null) {
      expect(address).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
      expect(address.startsWith('127.')).toBe(false);
    }
  });
});
