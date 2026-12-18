import { assertMsvcRuntime } from './postgres.js';
import { assertPortFree } from './port.js';

/**
 * The setup screen's ready checks: what a first start needs of this
 * computer, run after the last question and before anything is saved, so a
 * failure changes nothing and can be checked again. Each failure shows its
 * error's message, which says what to do. The last check, the database
 * starting, is the start itself (index.js reports it as DATABASE_CHECK).
 */

/**
 * @typedef {'keychain' | 'port' | 'msvc' | 'database'} ReadyCheckId
 * @typedef {{ id: ReadyCheckId; label: string; status: 'ok' | 'failed' | 'running'; fix?: string }} ReadyCheck
 */

/**
 * @param {{
 *   port: number;
 *   keychain: () => Promise<unknown>;
 *   platform?: string;
 *   portFree?: (port: number) => Promise<void>;
 *   msvcRuntime?: (options: { platform: string }) => void;
 * }} options keychain: reads (on a first start, makes) the secrets, which needs the OS keychain
 * @returns {Promise<ReadyCheck[]>}
 */
export async function runReadyChecks({ port, keychain, platform = process.platform, portFree = assertPortFree, msvcRuntime = assertMsvcRuntime }) {
  /** @type {{ id: ReadyCheckId; label: string; run: () => unknown }[]} */
  const checks = [
    { id: 'keychain', label: "The system keychain is available, for Query's passwords", run: keychain },
    { id: 'port', label: `Port ${port} is free`, run: () => portFree(port) },
    // The embedded Postgres loads its VCRUNTIME140.dll (postgres.js).
    ...(platform === 'win32' ? [{ id: /** @type {const} */ ('msvc'), label: 'The Microsoft Visual C++ runtime is installed', run: () => msvcRuntime({ platform }) }] : []),
  ];
  /** @type {ReadyCheck[]} */
  const results = [];
  for (const { id, label, run } of checks) {
    try {
      await run();
      results.push({ id, label, status: 'ok' });
    } catch (error) {
      results.push({ id, label, status: 'failed', fix: error instanceof Error ? error.message : String(error) });
    }
  }
  return results;
}

/** The database check, without its status: the start itself. @type {Pick<ReadyCheck, 'id' | 'label'>} */
export const DATABASE_CHECK = Object.freeze({ id: 'database', label: 'The database on this computer starts' });
