import { describe, it, expect } from 'vitest';
import { parameterizeQuery } from './parameterize';
import { DIALECTS } from '@/lib/warehouse/dialects';
import type { QueryParams, SqlDialect } from '@/lib/warehouse/types';

const REGION = { region: 'region' };

describe('parameterizeQuery', () => {
  it.each([
    ['WHERE x = :region', 'WHERE x = ?'],
    ['WHERE x=:region', 'WHERE x=?'],
    ['WHERE d >=:region', 'WHERE d >=?'],
    ['WHERE x IN (:region)', 'WHERE x IN (?)'],
    ['WHERE (:region = \'ALL\' OR r = :region)', 'WHERE (? = \'ALL\' OR r = ?)'],
    ['DATEADD(day, -:region, CURRENT_DATE)', 'DATEADD(day, -?, CURRENT_DATE)'],
    ['WHERE x = :region\nAND y = 1', 'WHERE x = ?\nAND y = 1'],
    [':region', '?'],
  ])('substitutes a normal placeholder: %s', (query, sql) => {
    const { sql: out, binds } = parameterizeQuery(query, REGION, { region: 'EU' });
    expect(out).toBe(sql);
    expect(binds).toEqual(Array(sql.split('?').length - 1).fill('EU'));
  });

  it('binds in placeholder order', () => {
    const r = parameterizeQuery(
      'SELECT * FROM t WHERE d BETWEEN TO_DATE(:start_date) AND TO_DATE(:end_date) AND r = :region',
      { start_date: 'start_date', end_date: 'end_date', region: 'region' },
      { start_date: '2026-01-01', end_date: '2026-01-31', region: 'EU' },
    );
    expect(r).toEqual({
      sql: 'SELECT * FROM t WHERE d BETWEEN TO_DATE(?) AND TO_DATE(?) AND r = ?',
      binds: ['2026-01-01', '2026-01-31', 'EU'],
    });
  });

  it('expands arrays and maps empty arrays to NULL', () => {
    expect(parameterizeQuery('x IN (:region)', REGION, { region: ['EU', 'US'] })).toEqual({ sql: 'x IN (?, ?)', binds: ['EU', 'US'] });
    expect(parameterizeQuery('x IN (:region)', REGION, { region: [] })).toEqual({ sql: 'x IN (NULL)', binds: [] });
  });

  it('leaves undeclared and longer-named placeholders alone', () => {
    expect(parameterizeQuery('x = :other AND y = :region_id', REGION, { region: 'EU' })).toEqual({
      sql: 'x = :other AND y = :region_id',
      binds: [],
    });
  });

  it.each([
    ["single-quoted string", "SELECT 'a:region' AS s, r = :region"],
    ["string with '' escape", "SELECT 'it''s :region' AS s, r = :region"],
    ["string with backslash escape", "SELECT 'it\\'s :region' AS s, r = :region"],
    ['quoted identifier', 'SELECT ":region" FROM t WHERE r = :region'],
    ['quoted identifier with "" escape', 'SELECT "a"":region" FROM t WHERE r = :region'],
    ['dollar-quoted string', 'SELECT $$ :region \' $$ AS s, r = :region'],
    ['-- comment', 'SELECT 1 -- :region\nWHERE r = :region'],
    ['// comment', 'SELECT 1 // :region\nWHERE r = :region'],
    ['block comment', 'SELECT /* :region\n:region */ 1 WHERE r = :region'],
    ['variant path', 'SELECT payload:region FROM t WHERE r = :region'],
    ['nested variant path', 'SELECT payload:geo:region FROM t WHERE r = :region'],
    ['variant path after quoted column', 'SELECT "Payload":region FROM t WHERE r = :region'],
    ['variant path after array index', 'SELECT arr[0]:region FROM t WHERE r = :region'],
    ['variant path after call', 'SELECT PARSE_JSON(s):region FROM t WHERE r = :region'],
    ['variant path on positional column', 'SELECT $1:region FROM @stage WHERE r = :region'],
    [':: cast', 'SELECT col::region FROM t WHERE r = :region'],
  ])('only substitutes outside %s', (_, query) => {
    const r = parameterizeQuery(query, REGION, { region: 'EU' });
    expect(r.sql).toBe(query.slice(0, query.lastIndexOf(':region')) + '?');
    expect(r.binds).toEqual(['EU']);
  });

  it('keeps an unterminated string or comment verbatim', () => {
    for (const query of ["SELECT ':region", 'SELECT /* :region', 'SELECT $$ :region', 'SELECT ":region']) {
      expect(parameterizeQuery(query, REGION, { region: 'EU' })).toEqual({ sql: query, binds: [] });
    }
  });

  it('does not bind Object.prototype members as params', () => {
    for (const name of ['constructor', 'toString', 'hasOwnProperty', '__proto__']) {
      const query = `SELECT :${name}, :region`;
      expect(parameterizeQuery(query, REGION, { region: 'EU' })).toEqual({
        sql: `SELECT :${name}, ?`,
        binds: ['EU'],
      });
    }
  });

  it.each([
    ['WHERE d BETWEEN:a AND:b', 'WHERE d BETWEEN ? AND ?', ['A', 'B']],
    ['CASE WHEN x THEN:a ELSE:b END', 'CASE WHEN x THEN ? ELSE ? END', ['A', 'B']],
    ['WHERE x=1 AND:a', 'WHERE x=1 AND ?', ['A']],
    ['WHERE x=1 and:a or:b', 'WHERE x=1 and ? or ?', ['A', 'B']],
    ['WHERE r in(:a) OR r IN:b', 'WHERE r in(?) OR r IN ?', ['A', 'B']],
    ['SELECT TOP:a * FROM t LIMIT:b', 'SELECT TOP ? * FROM t LIMIT ?', ['A', 'B']],
  ])('binds a placeholder glued to a keyword: %s', (query, sql, binds) => {
    expect(parameterizeQuery(query, { a: 'a', b: 'b' }, { a: 'A', b: 'B' })).toEqual({ sql, binds });
  });

  it.each([
    'SELECT payload:a FROM t',
    'SELECT payload:and:a FROM t',
    'SELECT t.on:a FROM t',
    'SELECT android:a FROM t',
    'SELECT "AND":a FROM t',
  ])('keeps a non-keyword or qualified word before ":" a variant path: %s', (query) => {
    expect(parameterizeQuery(query, { a: 'a' }, { a: 'A' })).toEqual({ sql: query, binds: [] });
  });

  it('does not open a $ string inside an identifier', () => {
    expect(parameterizeQuery('SELECT a$$b, :region, c$$d', REGION, { region: 'EU' })).toEqual({
      sql: 'SELECT a$$b, ?, c$$d',
      binds: ['EU'],
    });
  });
});

describe('parameterizeQuery per dialect', () => {
  const PARAMS = { region: 'region', n: 'n', range_start: 'range_start', range_end: 'range_end' };
  const VALUES = { region: ['EU', 'US'], n: 3, range_start: '2026-01-01', range_end: '2026-01-31' };
  const QUERY = 'SELECT * FROM t WHERE r IN (:region) AND n > :n AND d BETWEEN :range_start AND :range_end AND m = :n';

  it.each<[SqlDialect, string, QueryParams]>([
    [
      'postgres',
      'SELECT * FROM t WHERE r IN ($1, $2) AND n > $3 AND d BETWEEN CAST($4 AS DATE) AND CAST($5 AS DATE) AND m = $3',
      ['EU', 'US', 3, '2026-01-01', '2026-01-31'],
    ],
    [
      'redshift',
      'SELECT * FROM t WHERE r IN ($1, $2) AND n > $3 AND d BETWEEN CAST($4 AS DATE) AND CAST($5 AS DATE) AND m = $3',
      ['EU', 'US', 3, '2026-01-01', '2026-01-31'],
    ],
    [
      'duckdb',
      'SELECT * FROM t WHERE r IN ($1, $2) AND n > $3 AND d BETWEEN CAST($4 AS DATE) AND CAST($5 AS DATE) AND m = $3',
      ['EU', 'US', 3, '2026-01-01', '2026-01-31'],
    ],
    [
      'sqlite',
      'SELECT * FROM t WHERE r IN (?, ?) AND n > ? AND d BETWEEN date(?) AND date(?) AND m = ?',
      ['EU', 'US', 3, '2026-01-01', '2026-01-31', 3],
    ],
    [
      'mysql',
      'SELECT * FROM t WHERE r IN (?, ?) AND n > ? AND d BETWEEN CAST(? AS DATE) AND CAST(? AS DATE) AND m = ?',
      ['EU', 'US', 3, '2026-01-01', '2026-01-31', 3],
    ],
    [
      'bigquery',
      'SELECT * FROM t WHERE r IN (@region__0, @region__1) AND n > @n AND d BETWEEN CAST(@range_start AS DATE) AND CAST(@range_end AS DATE) AND m = @n',
      { region__0: 'EU', region__1: 'US', n: 3, range_start: '2026-01-01', range_end: '2026-01-31' },
    ],
    [
      'databricks',
      'SELECT * FROM t WHERE r IN (:region__0, :region__1) AND n > :n AND d BETWEEN CAST(:range_start AS DATE) AND CAST(:range_end AS DATE) AND m = :n',
      { region__0: 'EU', region__1: 'US', n: 3, range_start: '2026-01-01', range_end: '2026-01-31' },
    ],
    [
      'clickhouse',
      'SELECT * FROM t WHERE r IN ({region__0:String}, {region__1:String}) AND n > {n:Int64} AND d BETWEEN {range_start:Date} AND {range_end:Date} AND m = {n:Int64}',
      { region__0: 'EU', region__1: 'US', n: 3, range_start: '2026-01-01', range_end: '2026-01-31' },
    ],
  ])('%s: its placeholders, with the range bound as dates', (dialect, sql, binds) => {
    expect(parameterizeQuery(QUERY, PARAMS, VALUES, dialect)).toEqual({ sql, binds });
  });

  it("leaves Snowflake's range binds to the SQL's own TO_DATE", () => {
    expect(parameterizeQuery('d BETWEEN TO_DATE(:range_start) AND TO_DATE(:range_end)', PARAMS, VALUES, 'snowflake')).toEqual({
      sql: 'd BETWEEN TO_DATE(?) AND TO_DATE(?)',
      binds: ['2026-01-01', '2026-01-31'],
    });
  });

  it.each(Object.keys(DIALECTS) as SqlDialect[])('%s: an empty array matches no rows', (dialect) => {
    const { sql, binds } = parameterizeQuery('x IN (:region)', REGION, { region: [] }, dialect);
    expect(sql).toBe('x IN (NULL)');
    expect(binds).toEqual(Array.isArray(binds) ? [] : {});
  });

  it('binds a declared param with no filter value as null outside Snowflake', () => {
    for (const dialect of ['postgres', 'mysql', 'bigquery'] as const) {
      const { binds } = parameterizeQuery('x = :region', REGION, {}, dialect);
      expect(binds).toEqual(dialect === 'bigquery' ? { region: null } : [null]);
    }
    expect(parameterizeQuery('x = :region', REGION, {}).binds).toEqual([undefined]);
  });

  it('types ClickHouse values by kind, NULL included', () => {
    const r = parameterizeQuery('SELECT :a, :b, :c, :d', { a: 'a', b: 'b', c: 'c', d: 'd' }, { a: 1.5, b: true, c: null, d: 's' }, 'clickhouse');
    expect(r.sql).toBe('SELECT {a:Float64}, {b:Bool}, {c:Nullable(String)}, {d:String}');
  });

  it.each(['postgres', 'redshift', 'duckdb'] as const)('%s: a repeated :name reuses its $n, arrays and range included', (dialect) => {
    const params = { grain: 'grain', r: 'r', r__0: 'r__0', range_start: 'range_start' };
    const values = { grain: 'month', r: ['a', 'b'], r__0: 'c', range_start: '2026-01-01' };
    expect(
      parameterizeQuery('SELECT date_trunc(:grain, d) WHERE r IN (:r) AND s = :r__0 AND d >= :range_start AND r IN (:r) AND d < :range_start GROUP BY date_trunc(:grain, d)', params, values, dialect),
    ).toEqual({
      sql: 'SELECT date_trunc($1, d) WHERE r IN ($2, $3) AND s = $4 AND d >= CAST($5 AS DATE) AND r IN ($2, $3) AND d < CAST($5 AS DATE) GROUP BY date_trunc($1, d)',
      binds: ['month', 'a', 'b', 'c', '2026-01-01'],
    });
  });

  it("refuses a named-style array whose values would take a declared param's name", () => {
    expect(() => parameterizeQuery('x IN (:r) AND y = :r__0', { r: 'r', r__0: 'r__0' }, { r: ['a'], r__0: 'b' }, 'bigquery')).toThrow(/r__0/);
  });

  // Each engine's lexer, not Snowflake's: what is a literal or comment differs.
  it.each<[SqlDialect, string]>([
    ['postgres', 'SELECT $a$ :region $a$, r = :region'],
    ['postgres', 'SELECT /* /* :region */ :region */ 1, r = :region'],
    ['duckdb', "SELECT ':region', r = :region"],
    ['bigquery', 'SELECT 1 # :region\n, r = :region'],
    ['bigquery', 'SELECT `a:region`, r = :region'],
    ['bigquery', "SELECT r''':region''', r = :region"],
    ['mysql', 'SELECT 1 # :region\n, r = :region'],
    ['mysql', 'SELECT `:region`, r = :region'],
    ['clickhouse', 'SELECT `:region`, r = :region'],
    ['databricks', 'SELECT `x`:region, r = :region'],
  ])('%s: only substitutes in code: %s', (dialect, query) => {
    const r = parameterizeQuery(query, REGION, { region: 'EU' }, dialect);
    const at = query.lastIndexOf(':region');
    expect(r.sql.slice(0, at)).toBe(query.slice(0, at));
    // One bind: only the placeholder in code was substituted (Databricks keeps :name as its own marker).
    expect(r.binds).toEqual(Array.isArray(r.binds) ? ['EU'] : { region: 'EU' });
  });

  it("binds a Snowflake comment marker that is code elsewhere: // is division on Postgres", () => {
    expect(parameterizeQuery('SELECT 4 // 2, :region', REGION, { region: 'EU' }, 'snowflake').sql).toBe('SELECT 4 // 2, :region');
    expect(parameterizeQuery('SELECT 4 // 2, :region', REGION, { region: 'EU' }, 'postgres').sql).toBe('SELECT 4 // 2, $1');
  });

  it('leaves SQL whose literals read two ways under a server setting unchanged, for the guard to refuse', () => {
    // standard_conforming_strings: off, the \' escapes and :region is inside the string; on, it is code.
    const query = "SELECT 'a\\' , :region --'";
    expect(parameterizeQuery(query, REGION, { region: 'EU' }, 'postgres')).toEqual({ sql: query, binds: [] });
  });
});
