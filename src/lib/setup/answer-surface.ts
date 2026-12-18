import { isAlias, isMap, isSeq, type Document } from 'yaml';
import { isReportingSchema, skipsColumns } from '@/lib/onboarding/draft';
import type { OrgConnection } from '@/lib/org-config/connections';
import { OrgYamlEditError, parseOrgYaml, printOrgYaml, refuseSharedAnchors } from '@/lib/org-config/warehouse-form';

// Step 2's "Which schemas hold your reporting tables?": the picked
// schemas become the default connection's answer surface (catalog.answerSurface,
// read by scope checks, certification and the agent prompts), with the
// onboarding drafter's name heuristics (src/lib/onboarding/draft.ts) behind the
// recommendation and the warning.

/** Why a schema is or isn't recommended: reporting-named, raw loads or a sandbox, or neither. */
export type SchemaAdvice = 'recommended' | 'raw' | null;

export function schemaAdvice(name: string, connection: Pick<OrgConnection, 'type'>): SchemaAdvice {
  // The drafter's engine: absent is Snowflake, whose PUBLIC is raw by name; other engines' default schema isn't.
  const engine = connection.type === 'snowflake' ? undefined : connection.type;
  if (isReportingSchema(name)) return 'recommended';
  // Never an application database's default schema (public, main): that is where its tables are.
  return skipsColumns(name, engine) ? 'raw' : null;
}

/**
 * The answer surface's database: the picked schemas' catalog on engines with
 * three-part names, else the one the connection's settings name (database,
 * Databricks' catalog, BigQuery's project). MySQL and ClickHouse name nothing
 * above their databases, which are the schemas here: the id stands in, as any
 * name does there.
 */
export function answerSurfaceDatabase(connection: OrgConnection, catalog?: string): string {
  if (catalog) return catalog;
  const settings = connection.settings as Record<string, unknown>;
  for (const key of ['database', 'catalog', 'projectId']) {
    const value = settings[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
  return connection.id;
}

/**
 * `orgYaml` with catalog.answerSurface set to `database` and `schemas`, its
 * defaultSchema kept only while it is still picked, catalog.reportingSchemas
 * (which the prompts list instead of the surface's) when set: the picks, then
 * the ones it lists beyond the old surface while the database is the same,
 * and org.starterQuestions set to `starterQuestions` when the org has none
 * (the drafter's or an admin's are kept, an explicit [] too). Everything else
 * as written.
 */
export function withAnswerSurface(orgYaml: string, surface: { database: string; schemas: string[] }, starterQuestions: string[] = []): string {
  const doc = parseOrgYaml(orgYaml);
  refuseAliasAt(doc, ['catalog', 'answerSurface']);
  refuseSharedAnchors(doc, ['catalog', 'answerSurface']);
  const at = ['catalog', 'answerSurface'];
  const before = doc.getIn(at);
  const reporting = doc.getIn(['catalog', 'reportingSchemas']);
  if (isSeq(reporting)) {
    refuseAliasAt(doc, ['catalog', 'reportingSchemas']);
    refuseSharedAnchors(doc, ['catalog', 'reportingSchemas']);
    const old = isMap(before) ? (before.toJSON() as { database?: unknown; schemas?: unknown[] }) : {};
    const sameDatabase = String(old.database) === surface.database;
    const oldSchemas = (old.schemas ?? []).map(String);
    const wider = sameDatabase ? reporting.toJSON().map(String).filter((s: string) => !oldSchemas.includes(s) && !surface.schemas.includes(s)) : [];
    doc.setIn(['catalog', 'reportingSchemas'], doc.createNode([...surface.schemas, ...wider], { flow: Boolean(reporting.flow) }));
  }
  doc.setIn([...at, 'database'], surface.database);
  doc.setIn([...at, 'schemas'], doc.createNode(surface.schemas, { flow: true }));
  const defaultSchema = doc.getIn([...at, 'defaultSchema']);
  if (defaultSchema !== undefined && !surface.schemas.includes(String(defaultSchema))) doc.deleteIn([...at, 'defaultSchema']);
  const existing = doc.getIn(['org', 'starterQuestions']);
  if (existing == null && starterQuestions.length > 0) {
    refuseAliasAt(doc, ['org', 'starterQuestions']);
    refuseSharedAnchors(doc, ['org', 'starterQuestions']);
    doc.setIn(['org', 'starterQuestions'], doc.createNode(starterQuestions));
  }
  return printOrgYaml(doc);
}

// An alias on the path can't be edited in place (refuseSharedAnchors covers aliases pointing into it).
function refuseAliasAt(doc: Document, path: string[]): void {
  for (let i = 1; i <= path.length; i++) {
    if (isAlias(doc.getIn(path.slice(0, i), true))) {
      throw new OrgYamlEditError(`The stored org.yaml's ${path.slice(0, i).join('.')} is a YAML alias, which this edit can't change in place; replace it with the value through the org config import first`);
    }
  }
}
