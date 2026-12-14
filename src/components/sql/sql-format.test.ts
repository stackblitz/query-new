import { describe, expect, it } from 'vitest';
import { format, type FormatOptionsWithLanguage } from 'sql-formatter';
import type { OrgConnectionInfo } from '@/hooks/useOrgConnections';
import { sqlFormatOptions, sqlFormatterLanguage } from './sql-format';

/** The SQL panels' sql-formatter language and options for a connection. */

const FINANCE: OrgConnectionInfo = { id: 'finance', label: 'Finance', type: 'snowflake', engine: 'Snowflake', default: true, formatter: 'snowflake' };
const APP_DB: OrgConnectionInfo = { id: 'app_db', label: 'App database', type: 'postgres', engine: 'PostgreSQL', default: false, formatter: 'postgresql' };
const ON_POSTGRES_DEFAULT = [{ ...FINANCE, default: false }, { ...APP_DB, default: true }];

// The options both panels formatted every query with before they used the connection's dialect.
const BEFORE: FormatOptionsWithLanguage = { language: 'snowflake', tabWidth: 2, paramTypes: { named: [':'] } };

describe('sqlFormatterLanguage', () => {
  it("is the connection's dialect", () => {
    expect(sqlFormatterLanguage([FINANCE, APP_DB], 'app_db')).toBe('postgresql');
    expect(sqlFormatterLanguage([FINANCE, APP_DB], 'finance')).toBe('snowflake');
  });

  it("is the org default's for SQL that records no connection", () => {
    expect(sqlFormatterLanguage(ON_POSTGRES_DEFAULT, null)).toBe('postgresql');
    expect(sqlFormatterLanguage(ON_POSTGRES_DEFAULT, undefined)).toBe('postgresql');
    expect(sqlFormatterLanguage([FINANCE, APP_DB], null)).toBe('snowflake');
  });

  it.each([
    ['the list is loading or unreadable', null, 'app_db'],
    ['the list lacks the connection (disabled, removed)', [FINANCE, APP_DB], 'gone'],
    ['the id is an unbound one', [FINANCE, APP_DB], 'unbound:postgres:app_db'],
    ['no connection is the default', [APP_DB], null],
    ['the server sent no formatter', [{ ...APP_DB, formatter: undefined }], 'app_db'],
  ] as const)('is Snowflake, as before, when %s', (_case, list, id) => {
    expect(sqlFormatterLanguage(list, id)).toBe('snowflake');
  });
});

describe('sqlFormatOptions', () => {
  it('formats SQL on a Snowflake connection byte-identically to before', () => {
    const sql = "select d->>'k' as k, :region as r from t qualify row_number() over (order by a) = 1";
    for (const [list, id] of [[[FINANCE], 'finance'], [[FINANCE], null], [[FINANCE, APP_DB], 'finance'], [null, 'finance']] as const) {
      expect(sqlFormatOptions(list, id)).toEqual(BEFORE);
      expect(format(sql, sqlFormatOptions(list, id))).toBe(format(sql, BEFORE));
    }
  });

  it('formats SQL on a BigQuery connection with its @name params as well as :name binds', () => {
    const MARKETING: OrgConnectionInfo = { id: 'marketing', label: 'Marketing', type: 'bigquery', engine: 'BigQuery', default: false, formatter: 'bigquery' };
    const options = sqlFormatOptions([FINANCE, MARKETING], 'marketing');
    expect(format('select * from t where id = @id and r = :region', options)).toBe('select\n  *\nfrom\n  t\nwhere\n  id = @id\n  and r = :region');
  });

  it("formats SQL on a Postgres connection as PostgreSQL, keeping ->> whole and :name binds", () => {
    expect(format("select d->>'k' as k from t where b = :region", sqlFormatOptions([FINANCE, APP_DB], 'app_db'))).toBe(
      "select\n  d ->> 'k' as k\nfrom\n  t\nwhere\n  b = :region",
    );
  });
});
