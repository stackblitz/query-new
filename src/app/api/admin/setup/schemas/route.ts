import { NextResponse } from 'next/server';
import { z } from 'zod';
import { requireAdmin } from '@/lib/auth/require-admin';
import { saveCompanyFirst } from '@/lib/org-config/first-version';
import { OrgConfigError, readStoredOrgConfig } from '@/lib/org-config/loader';
import { STARTER_QUESTIONS_MAX } from '@/lib/org-config/schema';
import { getLatestOrgConfigVersion } from '@/lib/org-config/store';
import { answerSurfaceDatabase, schemaAdvice, withAnswerSurface, type SchemaAdvice } from '@/lib/setup/answer-surface';
import { bySchema, refreshConnectionTables } from '../../databases/refresh-tables';
import { edited, ExpectedVersionSchema, latestForEdit, readJson, refused, saveEdit, storedConnections, validateEdit, zodIssues } from '../../databases/shared';

// The guided setup's "Which schemas hold your reporting tables?",
// on the default connection: the agent answers from it unless told otherwise.
// POST lists its schemas and tables as the Data tab's Refresh does (a recorded,
// audited refresh, refresh-tables.ts), each with the drafter's advice: a POST
// like Refresh, so the same-origin check (src/proxy.ts) covers it; PUT
// saves the picks as catalog.answerSurface through the Settings → Databases
// save path (shared.ts: in place, validated, audited). Admin-only.

export const maxDuration = 90;

export interface SetupSchema {
  name: string;
  catalog?: string;
  tables: string[];
  advice: SchemaAdvice;
}

const NO_CONNECTION = 'Connect a database first: the schemas come from it.';

export async function POST() {
  const admin = await requireAdmin();
  if (admin instanceof NextResponse) return admin;

  const row = await getLatestOrgConfigVersion(admin.orgId);
  if (!row) return refused(saveCompanyFirst('pick schemas here'), [], 409);
  const stored = storedConnections(row);
  if (stored.error) return refused(`The stored connections aren't valid: ${stored.error}`, [], 409);
  const connection = stored.connections.find((c) => c.default);
  if (!connection) return refused(NO_CONNECTION, [], 409);

  const refreshed = await refreshConnectionTables(admin, connection);
  if (refreshed instanceof NextResponse) return refreshed;
  const catalog = readStoredOrgConfig(row).sections.catalog;
  const surface = catalog instanceof OrgConfigError ? undefined : catalog.answerSurface;
  const schemas: SetupSchema[] = bySchema(refreshed.tables).map((s) => ({
    name: s.name,
    ...(s.catalog && { catalog: s.catalog }),
    tables: s.tables.map((t) => t.name),
    advice: schemaAdvice(s.name, connection),
  }));
  return NextResponse.json({
    version: row.version,
    connection: { id: connection.id, label: connection.label, type: connection.type },
    schemas,
    picked: surface?.schemas ?? [],
    // A schema name can be in more than one database: the picks are the ones in this one.
    pickedDatabase: surface?.database ?? null,
  });
}

const SaveBodySchema = z.strictObject({
  expectedVersion: ExpectedVersionSchema,
  schemas: z.array(z.string().trim().min(1)).min(1).max(200),
  /** The picked schemas' database, project or catalog, on engines with three-part names. */
  catalog: z.string().trim().min(1).optional(),
  /** Saved as org.starterQuestions only while the org has none. */
  starterQuestions: z.array(z.string().trim().min(1)).max(STARTER_QUESTIONS_MAX).optional(),
});

export async function PUT(request: Request) {
  const admin = await requireAdmin();
  if (admin instanceof NextResponse) return admin;

  const json = await readJson(request);
  if (!json.ok) return json.response;
  const body = SaveBodySchema.safeParse(json.body);
  if (!body.success) return refused('Invalid schemas', zodIssues(body.error));
  const { expectedVersion, schemas, catalog, starterQuestions } = body.data;

  const row = await latestForEdit(admin.orgId, expectedVersion);
  if (row instanceof NextResponse) return row;
  const stored = storedConnections(row);
  if (stored.error) return refused(`The stored connections aren't valid: ${stored.error}`, [], 409);
  const connection = stored.connections.find((c) => c.default);
  if (!connection) return refused(NO_CONNECTION, [], 409);

  const surface = { database: answerSurfaceDatabase(connection, catalog), schemas: [...new Set(schemas)] };
  const orgYaml = edited(() => withAnswerSurface(row.orgYaml, surface, starterQuestions));
  if (orgYaml instanceof NextResponse) return orgYaml;
  const invalid = validateEdit(admin.orgId, row, orgYaml);
  if (invalid) return invalid;
  const saved = await saveEdit(admin, row, orgYaml, { action: 'catalog.answer_surface.update', target: connection.id, metadata: surface });
  if (saved instanceof NextResponse) return saved;
  return NextResponse.json(saved);
}
