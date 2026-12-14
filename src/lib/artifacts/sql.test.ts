import { describe, expect, it } from 'vitest';
import type { ChartConfig, TableData } from '@/types';
import { ArtifactResultError, chartColumns, createRunQueryLog, statementConnection, statementKey, toArtifactColumns, toMessageArtifact, withQueryRows } from './sql';

const chart = (over: Partial<ChartConfig> = {}): ChartConfig => ({
  type: 'bar',
  data: [{ MONTH: 'Jan', ARR: 1 }, { MONTH: 'Feb', ARR: 2 }],
  xAxis: 'MONTH',
  yAxis: 'ARR',
  ...over,
});

const LIMIT = { limit: 500 };

describe('chartColumns', () => {
  it('lists the x axis and every series', () => {
    expect(chartColumns(chart({ yAxis: ['PRO', 'TEAM'] }))).toEqual(['MONTH', 'PRO', 'TEAM']);
  });

  it("includes a sankey chart's keys", () => {
    const sankey = chart({ type: 'sankey', xAxis: '', yAxis: [], sankey: { sourceKey: 'S', targetKey: 'T', valueKey: 'V' } });
    expect(chartColumns(sankey)).toEqual(['S', 'T', 'V']);
  });
});

describe('createRunQueryLog().sourceFor', () => {
  it('returns null when the run ran no query', () => {
    expect(createRunQueryLog().sourceFor(chart())).toBeNull();
  });

  it('links a chart to the query whose result has its columns', () => {
    const log = createRunQueryLog();
    log.record('SELECT month, arr FROM t', { limit: 1000 }, { columns: ['MONTH', 'ARR'], row_count: 2 });
    expect(log.sourceFor(chart())).toEqual({ sql: 'SELECT month, arr FROM t', params: { limit: 1000 } });
  });

  it('returns null when no query returned every column the chart plots', () => {
    const log = createRunQueryLog();
    log.record('SELECT month FROM t', LIMIT, { columns: ['MONTH'], row_count: 2 });
    log.record('SELECT plan, arr FROM t', LIMIT, { columns: ['PLAN', 'ARR'], row_count: 2 });
    expect(log.sourceFor(chart())).toBeNull();
  });

  it('skips a later query whose row count differs from the chart’s', () => {
    const log = createRunQueryLog();
    log.record('SELECT 2 rows', LIMIT, { columns: ['MONTH', 'ARR'], row_count: 2 });
    log.record('SELECT 12 rows', LIMIT, { columns: ['MONTH', 'ARR', 'PLAN'], row_count: 12 });
    expect(log.sourceFor(chart())?.sql).toBe('SELECT 2 rows');
  });

  it('links no query when none has the chart’s row count (the rows were reshaped)', () => {
    const log = createRunQueryLog();
    log.record('SELECT first', LIMIT, { columns: ['MONTH', 'ARR'], row_count: 30 });
    log.record('SELECT second', LIMIT, { columns: ['MONTH', 'ARR'], row_count: 40 });
    expect(log.sourceFor(chart())).toBeNull();
  });

  it('links no query when two different queries have the chart’s columns and row count', () => {
    const log = createRunQueryLog();
    log.record("SELECT month, arr FROM t WHERE plan = 'pro'", LIMIT, { columns: ['MONTH', 'ARR'], row_count: 2 });
    log.record("SELECT month, arr FROM t WHERE plan = 'team'", LIMIT, { columns: ['MONTH', 'ARR'], row_count: 2 });
    expect(log.sourceFor(chart())).toBeNull();
  });

  it('links no query when the same SQL ran with different params', () => {
    const log = createRunQueryLog();
    log.record('SELECT month, arr FROM t', { limit: 2 }, { columns: ['MONTH', 'ARR'], row_count: 2 });
    log.record('SELECT month, arr FROM t', { limit: 500 }, { columns: ['MONTH', 'ARR'], row_count: 2 });
    expect(log.sourceFor(chart())).toBeNull();
  });

  it('links a query the run repeated', () => {
    const log = createRunQueryLog();
    log.record('SELECT month, arr FROM t', LIMIT, { columns: ['MONTH', 'ARR'], row_count: 2 });
    log.record('SELECT month, arr FROM t', LIMIT, { columns: ['MONTH', 'ARR'], row_count: 2 });
    expect(log.sourceFor(chart())).toEqual({ sql: 'SELECT month, arr FROM t', params: LIMIT });
  });
});

describe('createRunQueryLog().connection', () => {
  const ran = (...connections: (string | undefined)[]) => {
    const log = createRunQueryLog();
    for (const c of connections) log.record('SELECT 1', LIMIT, { columns: ['A'], row_count: 1 }, c);
    return log;
  };

  it("is the run's when the run ran no SQL", () => {
    expect(ran().connection('finance')).toBe('finance');
  });

  it('is the one connection the SQL ran on, even when it is not the run’s', () => {
    expect(ran('sales', 'sales').connection('finance')).toBe('sales');
  });

  it("counts SQL whose result named none as the run's", () => {
    expect(ran(undefined, 'finance').connection('finance')).toBe('finance');
  });

  // null, not none: a reply with none is one from before replies recorded their connection.
  it('is null when the SQL ran on two or more', () => {
    expect(ran('sales', 'finance').connection('finance')).toBeNull();
  });
});

describe('createRunQueryLog().statementConnections', () => {
  const ran = (...queries: [string, string | undefined][]) => {
    const log = createRunQueryLog();
    for (const [sql, c] of queries) log.record(sql, LIMIT, { columns: ['A'], row_count: 1 }, c);
    return log;
  };

  it('names the connection each shown statement ran on, by its key', () => {
    const log = ran(['SELECT a\nFROM sales', 'sales'], ['SELECT b FROM fin;', 'finance'], ['SELECT c', 'finance']);
    expect(log.statementConnections('finance', ['SELECT a FROM sales', 'SELECT  b\n  FROM fin'])).toEqual([
      { sql: 'SELECT a FROM sales', connection: 'sales' },
      { sql: 'SELECT b FROM fin', connection: 'finance' },
    ]);
  });

  it("counts a statement whose result named none as the run's", () => {
    expect(ran(['SELECT a', undefined]).statementConnections('finance', ['SELECT a'])).toEqual([{ sql: 'SELECT a', connection: 'finance' }]);
  });

  it('leaves out a statement that ran on two connections, that no run_sql ran, or whose connection is unknown', () => {
    const log = ran(['SELECT a', 'sales'], ['SELECT a', 'finance'], ['SELECT b', undefined]);
    expect(log.statementConnections(undefined, ['SELECT a', 'SELECT b', 'SELECT z'])).toEqual([]);
  });

  it('lists a statement shown twice once', () => {
    expect(ran(['SELECT a', 'sales']).statementConnections('finance', ['SELECT a', 'SELECT a;'])).toEqual([{ sql: 'SELECT a', connection: 'sales' }]);
  });
});

describe('createRunQueryLog().sources', () => {
  const ran = (...queries: [string, string | undefined][]) => {
    const log = createRunQueryLog();
    for (const [sql, c] of queries) log.record(sql, LIMIT, { columns: ['A'], row_count: 1 }, c);
    return log;
  };

  it('counts the distinct statements each connection ran, in the order first used', () => {
    const log = ran(['SELECT a FROM fin', 'finance'], ['SELECT x FROM ads', 'marketing'], ['SELECT b FROM fin', 'finance'], ['SELECT  a\nFROM fin;', 'finance']);
    expect(log.sources('finance')).toEqual([{ connection: 'finance', queries: 2 }, { connection: 'marketing', queries: 1 }]);
  });

  it("counts a statement whose result named none as the run's, and leaves it out when that is unknown too", () => {
    expect(ran(['SELECT a', undefined], ['SELECT b', 'sales']).sources('finance')).toEqual([{ connection: 'finance', queries: 1 }, { connection: 'sales', queries: 1 }]);
    expect(ran(['SELECT a', undefined], ['SELECT b', 'sales']).sources(undefined)).toEqual([{ connection: 'sales', queries: 1 }]);
  });

  it('counts the same statement on two connections once on each', () => {
    expect(ran(['SELECT 1', 'sales'], ['SELECT 1', 'finance']).sources(undefined)).toEqual([{ connection: 'sales', queries: 1 }, { connection: 'finance', queries: 1 }]);
  });

  it('is empty when no SQL ran', () => {
    expect(createRunQueryLog().sources('finance')).toEqual([]);
  });
});

describe('statementConnection', () => {
  const statements = [{ sql: statementKey('SELECT a\nFROM sales;'), connection: 'sales' }];

  it('finds the statement by its key, whatever its whitespace or final semicolon', () => {
    expect(statementConnection(statements, '  SELECT a FROM   sales ')).toBe('sales');
  });

  it('is none for another statement, or an answer that recorded none', () => {
    expect(statementConnection(statements, 'SELECT b FROM sales')).toBeUndefined();
    expect(statementConnection(undefined, 'SELECT a FROM sales')).toBeUndefined();
  });
});

describe('withQueryRows', () => {
  const result = { columns: ['MONTH', 'ARR'], rows: [{ MONTH: 'Mar', ARR: 3 }] };

  it("replaces a chart's rows and keeps its presentation", () => {
    const before = chart({ title: 'ARR', colors: ['#000'] });
    expect(withQueryRows('chart', before, result)).toEqual({ ...before, data: result.rows });
  });

  it('refuses rows that lack a column the chart plots', () => {
    const run = () => withQueryRows('chart', chart({ yAxis: ['ARR', 'NRR'] }), result);
    expect(run).toThrow(ArtifactResultError);
    expect(run).toThrow('The result has no "NRR" column, which the chart plots.');
  });

  it("replaces a table's columns and rows", () => {
    const table: TableData = { columns: ['PLAN'], rows: [{ PLAN: 'Pro' }] };
    expect(withQueryRows('table', table, result)).toEqual({ columns: ['MONTH', 'ARR'], rows: result.rows });
  });

  it("drops a table's filter columns that are gone and keeps the rest", () => {
    const table: TableData = { columns: ['PLAN'], rows: [], filterColumns: ['PLAN', 'MONTH'] };
    expect(withQueryRows('table', table, result).filterColumns).toEqual(['MONTH']);
  });

  it("drops a table's search column when the result no longer has it", () => {
    const table: TableData = { columns: ['PLAN'], rows: [], searchColumn: 'PLAN' };
    expect(withQueryRows('table', table, result)).not.toHaveProperty('searchColumn');
  });

  it("keeps a table's search column the result still has", () => {
    const table: TableData = { columns: ['MONTH'], rows: [], searchColumn: 'MONTH' };
    expect(withQueryRows('table', table, result)).toMatchObject({ searchColumn: 'MONTH' });
  });

  it("drops a table's expandable column when its id column is gone", () => {
    const table: TableData = { columns: ['ID', 'ARR'], rows: [], expandable: { column: 'ARR', idColumn: 'ID', endpoint: '/api/x/' } };
    expect(withQueryRows('table', table, result)).not.toHaveProperty('expandable');
  });

  it("keeps a table's expandable column when both its columns remain", () => {
    const expandable = { column: 'ARR', idColumn: 'MONTH', endpoint: '/api/x/' };
    const table: TableData = { columns: ['MONTH', 'ARR'], rows: [], expandable };
    expect(withQueryRows('table', table, result)).toMatchObject({ expandable });
  });
});

describe('run artifacts', () => {
  const artifact = { type: 'chart', data: chart(), query: { sql: 'SELECT month, arr FROM t', params: LIMIT } };

  it('saves the SQL and its params on the artifact row', () => {
    expect(toArtifactColumns(artifact)).toEqual({ type: 'chart', data: chart(), query: 'SELECT month, arr FROM t', queryParams: LIMIT });
  });

  it('saves an artifact without SQL with null query columns', () => {
    expect(toArtifactColumns({ ...artifact, query: null })).toMatchObject({ query: null, queryParams: null });
  });

  it('keeps the SQL out of the message metadata', () => {
    expect(toMessageArtifact(artifact)).toEqual({ type: 'chart', data: chart() });
  });
});

// W.8: a query is its connection and its SQL.
describe('run artifacts on connections', () => {
  const RESULT = { columns: ['MONTH', 'ARR'], row_count: 2 };

  it("links a chart to its query with the query's connection, and saves the connection", () => {
    const log = createRunQueryLog();
    log.record('SELECT month, arr FROM t', LIMIT, RESULT, 'finance');
    const query = log.sourceFor(chart());
    expect(query).toEqual({ sql: 'SELECT month, arr FROM t', params: LIMIT, connectionId: 'finance' });
    expect(toArtifactColumns({ type: 'chart', data: chart(), query })).toEqual({
      type: 'chart',
      data: chart(),
      query: 'SELECT month, arr FROM t',
      queryParams: LIMIT,
      connectionId: 'finance',
    });
  });

  it('returns null when the same SQL that fits ran on two connections', () => {
    const log = createRunQueryLog();
    log.record('SELECT month, arr FROM t', LIMIT, RESULT, 'finance');
    log.record('SELECT month, arr FROM t', LIMIT, RESULT, 'sales');
    expect(log.sourceFor(chart())).toBeNull();
  });

  it('links the same SQL run twice on one connection', () => {
    const log = createRunQueryLog();
    log.record('SELECT month, arr FROM t', LIMIT, RESULT, 'finance');
    log.record('SELECT month, arr FROM t', LIMIT, RESULT, 'finance');
    expect(log.sourceFor(chart())).toMatchObject({ connectionId: 'finance' });
  });
});
