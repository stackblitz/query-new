import { describe, expect, it } from 'vitest';
import { bigqueryAdapter } from './adapters/bigquery';
import { clickhouseAdapter } from './adapters/clickhouse';
import { databricksAdapter } from './adapters/databricks';
import { motherDuckAdapter } from './adapters/motherduck';
import { mysqlAdapter } from './adapters/mysql';
import { postgresAdapter } from './adapters/postgres';
import { redshiftAdapter } from './adapters/redshift';
import { spreadsheetAdapter } from './adapters/spreadsheet';
import { snowflakeAdapter } from './adapters/snowflake';
import { DIALECT_HINTS, connectionDialect, dialectHints, renderDialectHints } from './dialect-hints';
import { DIALECTS } from './dialects';
import { DIALECT_BIND_STYLE } from '@/lib/warehouse/parameterize';
import type { SqlDialect } from './types';

const ADAPTERS = [snowflakeAdapter, postgresAdapter, redshiftAdapter, bigqueryAdapter, databricksAdapter, clickhouseAdapter, motherDuckAdapter, mysqlAdapter, spreadsheetAdapter];
const ALL = Object.keys(DIALECTS) as SqlDialect[];

describe('dialect hints', () => {
  it('cover every dialect, each under its own name', () => {
    expect(Object.keys(DIALECT_HINTS).sort()).toEqual([...ALL].sort());
    for (const dialect of ALL) expect(DIALECT_HINTS[dialect].dialect).toBe(dialect);
  });

  it("cover every adapter's dialect, and dashboard binds use the adapter's preferred bind style", () => {
    for (const adapter of ADAPTERS) {
      expect(dialectHints(adapter.dialect)).toBeDefined();
      expect(DIALECT_BIND_STYLE[adapter.dialect]).toBe(adapter.binds[0]);
    }
    // MariaDB is a flavor of the mysql adapter.
    expect(DIALECT_BIND_STYLE.mariadb).toBe(mysqlAdapter.binds[0]);
  });

  it('map a connection to its dialect', () => {
    expect(connectionDialect('snowflake')).toBe('snowflake');
    expect(connectionDialect('motherduck')).toBe('duckdb');
    expect(connectionDialect('mysql')).toBe('mysql');
    expect(connectionDialect('mysql', { flavor: 'mariadb' })).toBe('mariadb');
    for (const adapter of ADAPTERS.filter((a) => a.type !== 'mysql')) expect(connectionDialect(adapter.type)).toBe(adapter.dialect);
  });

  // The prompts are built from these; golden.test.ts pins the prompts themselves.
  it("build Snowflake's prompt SQL exactly as the prompts have always written it", () => {
    const { sql } = DIALECT_HINTS.snowflake;
    expect(sql.minus('day', 'N', sql.today)).toBe("DATEADD('day', -N, CURRENT_DATE)");
    expect(sql.minus('day', '30', sql.now, { timestamp: true })).toBe("DATEADD('day', -30, CURRENT_TIMESTAMP)");
    expect(sql.truncate('week', sql.today)).toBe("DATE_TRUNC('week', CURRENT_DATE)");
    expect(sql.minus('month', '12', sql.truncate('month', sql.todayCall))).toBe("DATEADD('month', -12, DATE_TRUNC('month', CURRENT_DATE()))");
    expect(sql.minus('day', ':days', sql.today, { bareUnit: true })).toBe('DATEADD(day, -:days, CURRENT_DATE)');
    expect(sql.rangeBound('range_start')).toBe('TO_DATE(:range_start)');
    expect(`${sql.isoDate('d')} AS ${sql.alias('month')}`).toBe(`TO_CHAR(d, 'YYYY-MM-DD') AS "month"`);
  });

  it('teach no Snowflake-only SQL outside Snowflake', () => {
    for (const dialect of ALL.filter((d) => d !== 'snowflake')) {
      const text = renderDialectHints(dialect);
      for (const snowflakeOnly of ["DATEADD('", 'TO_DATE(:', 'SEMANTIC_VIEW', 'FLATTEN']) {
        expect(text, `${dialect}: ${snowflakeOnly}`).not.toContain(snowflakeOnly);
      }
      // Widget SQL writes the bounds bare; the binder casts them (parameterize.ts).
      expect(text).toContain('d BETWEEN :range_start AND :range_end');
    }
  });

  // Reviewed once per dialect, then pinned: update with `npx vitest run src/lib/warehouse/dialect-hints.test.ts -u`.
  it.each(ALL)('render the %s hints as pinned', async (dialect) => {
    await expect(`${renderDialectHints(dialect)}\n`).toMatchFileSnapshot(`./__golden__/dialect-hints/${dialect}.md`);
  });
});
