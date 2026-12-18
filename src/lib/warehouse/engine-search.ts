import { CONNECTION_SPECS, CONNECTION_TYPES, type ConnectionType } from './settings/index.ts';

// Settings → Databases' engine search (W.10): a hosted product or a
// fork is found under the engine it speaks, so an admin with a Supabase or
// PlanetScale database finds the engine to pick. Driver-free: the browser loads it.

/** Products and forks that connect as each engine, beyond its label. */
export const ENGINE_ALIASES: Record<ConnectionType, readonly string[]> = {
  snowflake: [],
  postgres: ['Supabase', 'Neon', 'RDS', 'Aurora', 'Cloud SQL', 'AlloyDB'],
  redshift: ['Redshift Serverless'],
  bigquery: [],
  databricks: [],
  clickhouse: [],
  motherduck: [],
  mysql: ['MariaDB', 'PlanetScale'],
  spreadsheet: ['CSV', 'Upload', 'Excel', 'XLSX', 'Google Sheets', 'Local file'],
};

export interface EngineMatch {
  type: ConnectionType;
  /** The alias the query matched, when the engine's own name and type didn't. */
  alias?: string;
}

/** "Cloud SQL" and "cloudsql" alike: lower case, letters and digits only. */
const normalize = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, '');

/** The engines `query` names, in CONNECTION_TYPES' order: by label, type or alias. A blank query matches every engine. */
export function searchEngines(query: string): EngineMatch[] {
  const q = normalize(query);
  if (!q) return CONNECTION_TYPES.map((type) => ({ type }));
  return CONNECTION_TYPES.flatMap((type): EngineMatch[] => {
    if (normalize(CONNECTION_SPECS[type].label).includes(q) || normalize(type).includes(q)) return [{ type }];
    const alias = ENGINE_ALIASES[type].find((a) => normalize(a).includes(q));
    return alias ? [{ type, alias }] : [];
  });
}
