import { renameSync, writeFileSync } from 'node:fs';

/**
 * Writes a file whole or not at all (a temporary file renamed over it), mode
 * 0600: a crash mid-write must not leave the config or the secrets half
 * written, and both stay the user's alone.
 * @param {string} file
 * @param {string | Buffer} data
 */
export function writeFileAtomic(file, data) {
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, data, { mode: 0o600 });
  renameSync(temporary, file);
}
