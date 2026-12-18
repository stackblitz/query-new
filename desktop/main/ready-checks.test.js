import { describe, expect, it, vi } from 'vitest';
import { DATABASE_CHECK, runReadyChecks } from './ready-checks.js';

const pass = { keychain: async () => {}, portFree: async () => {}, msvcRuntime: () => {} };

describe('runReadyChecks', () => {
  it('checks the keychain and the port, and the Visual C++ runtime on Windows only', async () => {
    expect(await runReadyChecks({ port: 4317, platform: 'darwin', ...pass })).toEqual([
      { id: 'keychain', label: "The system keychain is available, for Query's passwords", status: 'ok' },
      { id: 'port', label: 'Port 4317 is free', status: 'ok' },
    ]);
    expect((await runReadyChecks({ port: 4317, platform: 'win32', ...pass })).map((check) => check.id)).toEqual(['keychain', 'port', 'msvc']);
  });

  it("shows a failed check's own message as what to do, and still runs the rest", async () => {
    const portFree = vi.fn(async () => {});
    const checks = await runReadyChecks({
      port: 4317,
      platform: 'linux',
      ...pass,
      keychain: async () => {
        throw new Error('Install and unlock a keyring.');
      },
      portFree,
    });
    expect(checks[0]).toEqual({ id: 'keychain', label: expect.any(String), status: 'failed', fix: 'Install and unlock a keyring.' });
    expect(checks[1].status).toBe('ok');
    expect(portFree).toHaveBeenCalledWith(4317);
  });
});

describe('DATABASE_CHECK', () => {
  it('is the row the start reports on', () => {
    expect(DATABASE_CHECK).toEqual({ id: 'database', label: 'The database on this computer starts' });
  });
});

describe('runReadyChecks, when a check throws something odd', () => {
  it('shows it as text all the same, and still runs the checks after it', async () => {
    const checks = await runReadyChecks({
      port: 4317,
      platform: 'linux',
      keychain: async () => {
        throw 'no keyring';
      },
      portFree: async () => {},
    });
    expect(checks).toEqual([
      { id: 'keychain', label: "The system keychain is available, for Query's passwords", status: 'failed', fix: 'no keyring' },
      { id: 'port', label: 'Port 4317 is free', status: 'ok' },
    ]);
  });
});
