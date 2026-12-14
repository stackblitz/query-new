import { describe, expect, it } from 'vitest';
import { buildSeedArtifact, resolveDashboardSql } from './drilldown';
import { dashboardWidgets, dashboards } from '@/lib/db/schema';
import { DIALECTS } from '@/lib/warehouse/dialects';
import { scanSqlWithVariants } from '@/lib/warehouse/sql-lexer';
import type { SqlDialect } from '@/lib/warehouse/types';

// Drill-down SQL with the filters inlined in each dialect's literals.

type DashboardRow = typeof dashboards.$inferSelect;
type WidgetRow = typeof dashboardWidgets.$inferSelect;

const NOW = new Date('2026-03-15T12:00:00Z');

function dashboard(filterValues: Record<string, unknown>): DashboardRow {
  return { filterValues, filterDefinitions: [] } as unknown as DashboardRow;
}

describe('resolveDashboardSql per dialect', () => {
  const DIALECT_NAMES = Object.keys(DIALECTS) as SqlDialect[];

  it("quotes with the dialect's literals: Snowflake doubles backslashes, Postgres uses E'...' and never doubles in a standard string", () => {
    const params = { p: 'p' };
    expect(resolveDashboardSql('WHERE p = :p', params, dashboard({ p: 'C:\\' }), undefined, NOW, 'snowflake')).toBe("WHERE p = 'C:\\\\'");
    expect(resolveDashboardSql('WHERE p = :p', params, dashboard({ p: 'C:\\' }), undefined, NOW, 'postgres')).toBe("WHERE p = E'C:\\\\'");
    expect(resolveDashboardSql('WHERE p = :p', params, dashboard({ p: "O'Hare" }), undefined, NOW, 'postgres')).toBe("WHERE p = 'O''Hare'");
    expect(resolveDashboardSql('WHERE p = :p', params, dashboard({ p: "O'Hare" }), undefined, NOW, 'bigquery')).toBe("WHERE p = 'O\\'Hare'");
  });

  it('casts the inlined range to dates outside Snowflake, as the binds do', () => {
    const d = dashboard({ range_preset: 'custom', range_start: '2026-01-01', range_end: '2026-01-31' });
    const sql = 'WHERE d BETWEEN :range_start AND :range_end';
    expect(resolveDashboardSql(sql, null, d, undefined, NOW, 'postgres')).toBe("WHERE d BETWEEN CAST('2026-01-01' AS DATE) AND CAST('2026-01-31' AS DATE)");
    expect(resolveDashboardSql(sql, null, d, undefined, NOW, 'clickhouse')).toBe("WHERE d BETWEEN CAST('2026-01-01' AS Date) AND CAST('2026-01-31' AS Date)");
  });

  it("leaves the placeholder where the dialect can't quote the value safely, so the SQL isn't re-runnable", () => {
    const sql = resolveDashboardSql('WHERE p = :p', { p: 'p' }, dashboard({ p: 'C:\\' }), undefined, NOW, 'redshift');
    expect(sql).toBe('WHERE p = :p');
    const widget = { type: 'table', title: 'T', config: { columns: [], rows: [] } } as unknown as WidgetRow;
    expect(buildSeedArtifact(widget, 's', 'm', sql, 'redshift')?.query).toBeUndefined();
  });

  // Security: whatever a filter value holds, it inlines as one literal on every
  // engine, under every reading of its server settings (the lexer's variants).
  const HOSTILE = [
    "'", '\\', "\\'", "'; DELETE FROM t; --", "\\'; DELETE FROM t; --", 'x\\', "''", "\\\\'",
    '*/ DELETE FROM t; /*', '/* x', '-- x', '# x\nDELETE FROM t', '// x\nDELETE FROM t',
    '$$; DELETE FROM t; $$', '$a$; DELETE FROM t; $a$', '`', '"', '"; DELETE FROM t; --',
    '\u2019; DELETE FROM t; --', '\u2018x', '\u201c', '\0', '\n; DELETE FROM t', '\r\n', '\u2028', '\u00a0',
    'é', '🎉', '?', ':p', '{p:String}', '@p', '\\x27', "\\u0027", "e'", "E'\\'",
  ];

  it.each(DIALECT_NAMES)('%s: no filter value breaks out of its literal', (dialect) => {
    const { lex, lexVariants, stringLiteral } = DIALECTS[dialect];
    for (const value of HOSTILE) {
      for (const filterValue of [value, [value, 'ok']]) {
        const sql = resolveDashboardSql('SELECT * FROM t WHERE a IN (:p) AND b = 1', { p: 'p' }, dashboard({ p: filterValue }), undefined, NOW, dialect);
        if (sql.includes(':p)')) {
          // Left as a placeholder: only where the dialect refuses to quote it.
          expect(() => stringLiteral(value), `${dialect} ${JSON.stringify(value)}`).toThrow();
          continue;
        }
        const scanned = scanSqlWithVariants(sql, lex, lexVariants);
        expect(scanned.ok, `${dialect} ${JSON.stringify(value)}: ${sql}`).toBe(true);
        if (!scanned.ok) continue;
        const literals = Array.isArray(filterValue) ? "E?'', E?''" : "E?''";
        expect(scanned.scan.masked, `${dialect} ${JSON.stringify(value)}: ${sql}`).toMatch(new RegExp(`^SELECT \\* FROM t WHERE a IN \\(${literals}\\) AND b = 1$`));
      }
    }
  });
});
