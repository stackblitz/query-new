import { describe, expect, it } from 'vitest';
import {
  SAMPLE_SCHEMA_COMMENT,
  SchemaExistsError,
  UsageError,
  describeTarget,
  grantHint,
  loadSampleDatabase,
  parseArgs,
  postgresTables,
  redact,
} from '../../../scripts/sample-data/postgres.mjs';

// The loader's command line (node scripts/sample-data/postgres.mjs --load <url>): what it
// accepts, that no message repeats the password, and when it refuses an existing schema.
// The load itself on a real server is in postgres.db.test.ts.

const URL_ = 'postgres://reader:s3cr%40t@db.example.com:5433/acme';

describe('parseArgs', () => {
  it('keeps the two existing modes', () => {
    expect(parseArgs([])).toEqual({ mode: 'write' });
    expect(parseArgs(['--check'])).toEqual({ mode: 'check' });
  });

  it('takes --load with a URL, and --replace on either side of it', () => {
    expect(parseArgs(['--load', URL_])).toEqual({ mode: 'load', url: URL_, replace: false });
    expect(parseArgs(['--replace', '--load', URL_])).toEqual({ mode: 'load', url: URL_, replace: true });
    expect(parseArgs(['--load', 'postgresql://localhost/acme', '--replace'])).toMatchObject({ mode: 'load', replace: true });
  });

  it.each([
    [['--load'], '--load needs a postgres:// URL.'],
    [['--load', '--replace'], '--load needs a postgres:// URL.'],
    [['--load', 'not a url'], /^--load needs a postgres:\/\/ URL/],
    [['--load', 'mysql://localhost/acme'], '--load needs a postgres:// or postgresql:// URL.'],
    [['--load', 'postgres://localhost'], 'The --load URL names no database: add /<database> after the host.'],
    [['--load', 'postgres://localhost/'], 'The --load URL names no database: add /<database> after the host.'],
    [['--replace'], '--replace only goes with --load.'],
    [['--check', '--replace'], '--replace only goes with --load.'],
    [['--check', '--load', URL_], 'Pass one of --check and --load.'],
    [['--load', URL_, '--load', URL_], 'Pass one of --check and --load.'],
    [['--force'], 'Unknown argument "--force".'],
    [[URL_], 'Unknown argument "<url>".'],
    [[`--load=${URL_}`], 'Unknown argument "--load=<url>".'],
  ])('refuses %j', (argv, message) => {
    expect(() => parseArgs(argv)).toThrow(UsageError);
    expect(() => parseArgs(argv)).toThrow(message);
  });

  it('never repeats a URL in its messages', () => {
    for (const argv of [
      [URL_],
      ['--load', URL_, URL_],
      ['--load', 'mysql://u:s3cr%40t@h/acme'],
      // Shapes the mask must not miss: --load=<url>, another case, no scheme.
      [`--load=${URL_}`],
      ['POSTGRESQL://reader:s3cr%40t@db.example.com/acme'],
      ['reader:s3cr%40t@db.example.com/acme'],
    ]) {
      expect(() => parseArgs(argv)).toThrow(UsageError);
      try {
        parseArgs(argv);
      } catch (err) {
        expect((err as Error).message).not.toContain('s3cr');
      }
    }
  });
});

describe('messages', () => {
  it('name the target without its password', () => {
    expect(describeTarget(URL_)).toBe('reader@db.example.com:5433/acme');
    expect(describeTarget('postgres://localhost/acme')).toBe('localhost:5432/acme');
  });

  it('take the password out of an error, as written and decoded', () => {
    expect(redact('bad s3cr%40t or s3cr@t', URL_)).toBe('bad *** or ***');
    expect(redact('nothing to hide', 'postgres://localhost/acme')).toBe('nothing to hide');
  });

  it('give the read-only grants of the Databases setup guide, quoting a database name that needs it', () => {
    expect(grantHint('acme')).toBe(
      [
        "CREATE ROLE qn_reader LOGIN PASSWORD '<choose a password>';",
        'GRANT CONNECT ON DATABASE acme TO qn_reader;',
        'GRANT USAGE ON SCHEMA marts TO qn_reader;',
        'GRANT SELECT ON ALL TABLES IN SCHEMA marts TO qn_reader;',
        'ALTER ROLE qn_reader SET default_transaction_read_only = on;',
      ].join('\n'),
    );
    expect(grantHint('Acme "Demo"')).toContain('GRANT CONNECT ON DATABASE "Acme ""Demo""" TO qn_reader;');
  });
});

describe('loadSampleDatabase', () => {
  /**
   * A client that answers the schema lookup with `existing` and the totals query with zeros, records every statement
   * (its first three words, and in full), and fails a statement starting with `refuse` as PostgreSQL refuses a drop
   * that something else depends on.
   */
  const fakeClient = (existing: { comment: string | null }[], refuse?: string) => {
    const statements: string[] = [];
    const sql: string[] = [];
    return {
      statements,
      sql,
      query: async (text: string) => {
        statements.push(text.trim().split(/\s+/).slice(0, 3).join(' '));
        sql.push(text.trim());
        if (refuse && text.startsWith(refuse)) {
          throw Object.assign(new Error('cannot drop table marts.fct_revenue_daily because other objects depend on it'), {
            code: '2BP01',
            detail: 'view my_report depends on table marts.fct_revenue_daily',
          });
        }
        if (text.includes('pg_namespace')) return { rows: existing };
        if (text.trim().startsWith('SELECT SUM(total_revenue_usd)')) return { rows: [{ total: '0', mrr: '0' }] };
        return { rows: [] };
      },
    };
  };

  it('refuses an existing marts schema without --replace, and rolls back having changed nothing', async () => {
    const client = fakeClient([{ comment: SAMPLE_SCHEMA_COMMENT }]);
    await expect(loadSampleDatabase(client)).rejects.toThrow(SchemaExistsError);
    expect(client.statements).toEqual(['BEGIN', "SELECT obj_description(oid, 'pg_namespace')", 'ROLLBACK']);
  });

  it("won't drop a marts schema that isn't the sample's, even with --replace", async () => {
    for (const comment of [null, 'Our real marts']) {
      const client = fakeClient([{ comment }]);
      await expect(loadSampleDatabase(client, { replace: true })).rejects.toThrow("isn't this sample's");
      expect(client.sql.filter((s) => s.startsWith('DROP'))).toEqual([]);
      expect(client.statements.at(-1)).toBe('ROLLBACK');
    }
  });

  it("drops only the sample's tables and then its schema with --replace, never CASCADE, in the load's transaction", async () => {
    const client = fakeClient([{ comment: SAMPLE_SCHEMA_COMMENT }]);
    // The fake's totals are zero, so the check fails: the drop and the load roll back together.
    await expect(loadSampleDatabase(client, { replace: true })).rejects.toThrow('differ from the sample');
    const tables = postgresTables().map((t) => `marts.${t.name}`);
    expect(tables).toHaveLength(9);
    expect(client.sql.slice(2, 4)).toEqual([`DROP TABLE IF EXISTS ${tables.join(', ')}`, 'DROP SCHEMA marts']);
    expect(client.sql.join('\n')).not.toMatch(/CASCADE/i);
    expect(client.statements.at(-1)).toBe('ROLLBACK');
    expect(client.statements).not.toContain('COMMIT');
  });

  it.each(['DROP TABLE', 'DROP SCHEMA'])(
    'refuses --replace, loading nothing, when PostgreSQL refuses %s because something else needs it',
    async (refuse) => {
      const client = fakeClient([{ comment: SAMPLE_SCHEMA_COMMENT }], refuse);
      const load = loadSampleDatabase(client, { replace: true });
      await expect(load).rejects.toThrow(SchemaExistsError);
      await expect(load).rejects.toThrow(
        "--replace won't drop the marts schema: cannot drop table marts.fct_revenue_daily because other objects depend on it (view my_report depends on table marts.fct_revenue_daily). Nothing was changed.",
      );
      expect(client.statements.some((s) => s.startsWith('CREATE') || s.startsWith('INSERT'))).toBe(false);
      expect(client.statements.at(-1)).toBe('ROLLBACK');
      expect(client.statements).not.toContain('COMMIT');
    },
  );
});
