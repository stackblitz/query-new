import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Guard: the app reaches Snowflake through the adapter. Only the
 * adapter and the connection code it wraps (adapters/snowflake/: login, pool,
 * queries, Test connection) import snowflake-sdk or name its Connection; the
 * eval harness keeps its own until W.13. Tests are exempt (they build stand-ins).
 * The query log, warehouse limits, query errors and bind parameters serve every
 * engine and live in src/lib/warehouse, so the guard covers them.
 */

const ROOT = path.join(__dirname, '../../../..');
const ALLOWED = [/^src\/lib\/warehouse\/adapters\/snowflake(\.ts$|\/)/, /^evals\/harness\//];

function sourceFiles(dir: string, { tests = false } = {}): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : sourceFiles(full, { tests });
    if (!/\.tsx?$/.test(entry.name) || (!tests && /\.test\.tsx?$/.test(entry.name))) return [];
    return [full];
  });
}

const relative = (file: string) => path.relative(ROOT, file).split(path.sep).join('/');

describe('snowflake-sdk outside the Snowflake adapter', () => {
  it('is imported, or its Connection named, only by the adapter and the connection code it wraps', () => {
    const offenders = ['src', 'evals']
      .flatMap((dir) => sourceFiles(path.join(ROOT, dir)))
      .map(relative)
      .filter((file) => !ALLOWED.some((allowed) => allowed.test(file)))
      .filter((file) => /from\s+'snowflake-sdk'|snowflake\.Connection\b/.test(readFileSync(path.join(ROOT, file), 'utf8')));
    expect(offenders).toEqual([]);
  });
});

describe('src/lib/snowflake', () => {
  it('is gone: its code lives under src/lib/warehouse, and nothing imports or mocks the old path', () => {
    const files = ['src', 'evals'].flatMap((dir) => sourceFiles(path.join(ROOT, dir), { tests: true })).map(relative);
    expect(files.filter((file) => file.startsWith('src/lib/snowflake/'))).toEqual([]);
    // A vi.mock of an old @/lib/snowflake/ path would still typecheck, and mock nothing.
    const importers = files.filter((file) => /['"]@\/lib\/snowflake\//.test(readFileSync(path.join(ROOT, file), 'utf8')));
    expect(importers).toEqual([]);
  });
});

describe('neutral types outside the Snowflake adapter', () => {
  // This file names them in its own patterns.
  const files = ['src', 'evals'].flatMap((dir) => sourceFiles(path.join(ROOT, dir), { tests: true })).map(relative).filter((file) => file !== relative(__filename));
  const outsideAdapter = files.filter((file) => !ALLOWED[0].test(file));

  it("leaves SHOW OBJECTS and DESCRIBE rows (SnowflakeTableInfo, SnowflakeColumnInfo) to the adapter: everything else reads TableInfo, ColumnInfo or the tool's own row", () => {
    const naming = outsideAdapter.filter((file) => /\bSnowflake(Table|Column)Info\b/.test(readFileSync(path.join(ROOT, file), 'utf8')));
    expect(naming).toEqual([]);
  });

  it('takes WarehousePurpose from src/lib/warehouse/types, not from the Snowflake resolver', () => {
    const fromResolve = files.filter((file) =>
      /import\s+(type\s+)?\{[^}]*\bWarehousePurpose\b[^}]*\}\s+from\s+'[^']*adapters\/snowflake\/resolve'/.test(readFileSync(path.join(ROOT, file), 'utf8')),
    );
    expect(fromResolve).toEqual([]);
  });
});
