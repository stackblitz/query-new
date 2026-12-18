import { describe, expect, it } from 'vitest';
import { searchEngines } from './engine-search';
import { CONNECTION_TYPES } from './settings';

describe('searchEngines', () => {
  it('lists every engine for a blank query', () => {
    expect(searchEngines('  ').map((m) => m.type)).toEqual([...CONNECTION_TYPES]);
  });

  it.each([
    ['csv', 'spreadsheet', 'CSV'],
    ['xlsx', 'spreadsheet', 'XLSX'],
    ['excel', 'spreadsheet', 'Excel'],
    ['google sheets', 'spreadsheet', 'Google Sheets'],
    ['Supabase', 'postgres', 'Supabase'],
    ['neon', 'postgres', 'Neon'],
    ['rds', 'postgres', 'RDS'],
    ['aurora', 'postgres', 'Aurora'],
    ['cloudsql', 'postgres', 'Cloud SQL'],
    ['Cloud SQL', 'postgres', 'Cloud SQL'],
    ['AlloyDB', 'postgres', 'AlloyDB'],
    ['PlanetScale', 'mysql', 'PlanetScale'],
    ['redshift serverless', 'redshift', 'Redshift Serverless'],
  ])('finds %s under its engine', (query, type, alias) => {
    expect(searchEngines(query)).toEqual([{ type, alias }]);
  });

  it('matches an engine by its own label or type without naming an alias', () => {
    expect(searchEngines('postgres')).toEqual([{ type: 'postgres' }]);
    expect(searchEngines('MariaDB')).toEqual([{ type: 'mysql' }]);
    expect(searchEngines('Redshift')).toEqual([{ type: 'redshift' }]);
    expect(searchEngines('duck')).toEqual([{ type: 'motherduck' }]);
  });

  it('finds nothing for an engine this build has no adapter for', () => {
    expect(searchEngines('Oracle')).toEqual([]);
  });
});
