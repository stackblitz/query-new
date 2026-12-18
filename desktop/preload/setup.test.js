import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { CHECK_CHANNEL, SUBMIT_CHANNEL } from '../main/setup-wizard.js';

vi.mock('electron', () => ({ BrowserWindow: class {}, ipcMain: {}, session: {}, app: {} }));

// The preload is CommonJS for a sandboxed renderer: run here with a stand-in for its one require.
const source = readFileSync(new URL('./setup.cjs', import.meta.url), 'utf8');

function load() {
  /** @type {Record<string, any>} */
  const exposed = {};
  const ipcRenderer = { invoke: vi.fn(async () => ({ ok: true, checks: [] })), on: vi.fn() };
  const contextBridge = { exposeInMainWorld: vi.fn((/** @type {string} */ name, /** @type {unknown} */ api) => void (exposed[name] = api)) };
  const required = vi.fn((/** @type {string} */ name) => {
    if (name !== 'electron') throw new Error(`The preload required ${name}`);
    return { contextBridge, ipcRenderer };
  });
  new Function('require', source)(required);
  return { exposed, ipcRenderer, contextBridge, required };
}

describe("the setup screen's preload", () => {
  it('gives the page one object, with two functions, and nothing of Electron', () => {
    const { exposed, required } = load();
    expect(Object.keys(exposed)).toEqual(['queryDesktop']);
    expect(Object.keys(exposed.queryDesktop)).toEqual(['setup']);
    expect(Object.keys(exposed.queryDesktop.setup)).toEqual(['submit', 'onCheck']);
    expect(Object.isFrozen(exposed.queryDesktop) && Object.isFrozen(exposed.queryDesktop.setup)).toBe(true);
    expect(required.mock.calls).toEqual([['electron']]);
  });

  it("sends the name to main as one string, whatever the page passed, and returns main's answer", async () => {
    const { exposed, ipcRenderer } = load();
    const result = await exposed.queryDesktop.setup.submit({ name: 'Ada Lovelace', email: 'ada@example.com', channel: 'other', __proto__: { admin: true } });
    expect(result).toEqual({ ok: true, checks: [] });
    expect(ipcRenderer.invoke).toHaveBeenCalledWith(SUBMIT_CHANNEL, { name: 'Ada Lovelace' });
    await exposed.queryDesktop.setup.submit({ name: 42 });
    expect(ipcRenderer.invoke).toHaveBeenLastCalledWith(SUBMIT_CHANNEL, { name: '42' });
    for (const none of [{}, { name: undefined }, { name: null }, undefined]) {
      await exposed.queryDesktop.setup.submit(none);
      expect(ipcRenderer.invoke).toHaveBeenLastCalledWith(SUBMIT_CHANNEL, { name: '' });
    }
  });

  it("passes main's checks on to the page, without the event that carried them", () => {
    const { exposed, ipcRenderer } = load();
    const listener = vi.fn();
    exposed.queryDesktop.setup.onCheck(listener);
    expect(ipcRenderer.on).toHaveBeenCalledWith(CHECK_CHANNEL, expect.any(Function));
    const check = { id: 'database', label: 'The database on this computer starts', status: 'running' };
    ipcRenderer.on.mock.calls[0][1]({ sender: 'the event' }, check);
    expect(listener.mock.calls).toEqual([[check]]);
  });
});
