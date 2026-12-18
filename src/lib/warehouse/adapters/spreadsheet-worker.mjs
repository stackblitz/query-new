// One disposable, interruptible SQLite WASM instance per query. No native
// extensions, filesystem mounts, other databases or server credentials.
import { parentPort, workerData } from 'node:worker_threads';
import initSqlite from '@sqlite.org/sqlite-wasm';

async function run() {
  const { sheet, types, sql, params, maxRows, maxBytes } = workerData;
  const { oo1, capi: c } = await initSqlite();
  const db = new oo1.DB(':memory:', 'c');
  try {
    db.exec('PRAGMA hard_heap_limit = 33554432; PRAGMA temp_store = MEMORY; PRAGMA trusted_schema = OFF');
    const columns = sheet.headers.map((h, i) => `"${h.replaceAll('"', '""')}" ${types[i]}`);
    db.exec(`CREATE TABLE sheet (${columns.join(', ')})`);
    const insert = db.prepare(`INSERT INTO sheet VALUES (${columns.map(() => '?').join(',')})`);
    try {
      db.transaction(() => {
        for (const row of sheet.rows) {
          insert.bind(row.map((v) => v === '' ? null : v)).stepReset();
        }
      });
    } finally {
      insert.finalize();
    }
    db.exec('PRAGMA query_only = ON');
    c.sqlite3_limit(db.pointer, c.SQLITE_LIMIT_LENGTH, 2097152);
    c.sqlite3_limit(db.pointer, c.SQLITE_LIMIT_COLUMN, 256);
    c.sqlite3_limit(db.pointer, c.SQLITE_LIMIT_VARIABLE_NUMBER, 1000);
    const authorize = (_, op, table, name) => {
      if (op === c.SQLITE_SELECT || op === c.SQLITE_RECURSIVE) return c.SQLITE_OK;
      if (op === c.SQLITE_READ && table === 'sheet') return c.SQLITE_OK;
      if (op === c.SQLITE_FUNCTION && !/^(?:load_extension|readfile|writefile)$/i.test(name)) return c.SQLITE_OK;
      return c.SQLITE_DENY;
    };
    if (c.sqlite3_set_authorizer(db.pointer, authorize, 0) !== c.SQLITE_OK) throw new Error();
    const query = db.prepare(sql);
    try {
      if (!c.sqlite3_stmt_readonly(query.pointer) || query.parameterCount !== params.length) throw new Error();
      if (params.length) query.bind(params);
      const names = query.getColumnNames([]);
      const overhead = names.reduce((n, key) => n + Buffer.byteLength(key) + 4, 2);
      const rows = [];
      let bytes = overhead;
      while (query.step()) {
        if (rows.length >= maxRows) return { names, rows, truncated: true };
        const row = [];
        bytes += overhead;
        for (let i = 0; i < names.length; i++) {
          const v = query.get(i);
          bytes += typeof v === 'string' ? Buffer.byteLength(v) + 2 : v instanceof Uint8Array ? v.length * 2 : 16;
          if (bytes > maxBytes) return { error: 'size' };
          row.push(v);
        }
        rows.push(row);
      }
      return { names, rows, truncated: false };
    } finally {
      query.finalize();
    }
  } finally {
    db.close();
  }
}

// SQLite errors may quote a cell, a column name or a query.
run().then((result) => parentPort.postMessage(result), () => parentPort.postMessage({ error: 'query' }));
