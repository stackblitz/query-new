import { NextResponse } from 'next/server';
import { z } from 'zod';
import { requireAdmin } from '@/lib/auth/require-admin';
import { PACK_ACTOR } from '@/lib/org-config/bootstrap';
import {
  removeConnectionFromOrgYaml,
  setConnectionEnabledInOrgYaml,
  setDefaultConnectionInOrgYaml,
  updateConnectionInOrgYaml,
} from '@/lib/org-config/connection-yaml';
import { deleteOrgSecret } from '@/lib/org-config/secrets';
import { getLatestOrgConfigVersion } from '@/lib/org-config/store';
import { getConnectionStates } from '@/lib/warehouse/connection-state';
import { CONNECTION_FORMS, settingsKeys, settingsToFormValues } from '@/lib/warehouse/forms';
import {
  edited,
  ExpectedVersionSchema,
  FormValuesSchema,
  latestForEdit,
  namesUsedElsewhere,
  readJson,
  refused,
  saveEdit,
  saveWithSecrets,
  secretNamer,
  secretsSavedFor,
  settingsFromForm,
  storedConnections,
  TypedSecretsSchema,
  validateEdit,
  zodIssues,
} from '../shared';

// Settings → Databases → one connection (W.10): GET its settings as
// the form edits them (secret fields hold "secret:NAME" references, never a
// value) and its connection_state, PUT an edit, PATCH make default / disable / enable, DELETE. Each
// change is a new org config version, audited as connection.update or
// connection.delete. Admin-only; an id is looked up in the admin's own org.

type Params = { params: Promise<{ id: string }> };

const notFound = (id: string) => NextResponse.json({ error: `No connection "${id}"` }, { status: 404 });

export async function GET(_request: Request, { params }: Params) {
  const admin = await requireAdmin();
  if (admin instanceof NextResponse) return admin;
  const { id } = await params;

  const row = await getLatestOrgConfigVersion(admin.orgId);
  if (!row) return notFound(id);
  const stored = storedConnections(row);
  if (stored.error) return refused(`The stored connections aren't valid: ${stored.error}`, [], 409);
  const connection = stored.connections.find((c) => c.id === id);
  if (!connection) return notFound(id);
  const { settings, ...summary } = connection;
  let state = null;
  try {
    state = (await getConnectionStates(admin.orgId)).find((s) => s.connectionId === id) ?? null;
  } catch (err) {
    // The page still loads; the Data tab says the last refresh isn't known.
    console.error(`[databases] connection state not read: ${err instanceof Error ? err.name : 'error'}`);
  }
  return NextResponse.json({
    version: row.version,
    packOwned: row.createdBy === PACK_ACTOR,
    connection: summary,
    /** connection_state: last test, last refresh, health; null when not read. */
    state,
    values: settingsToFormValues(CONNECTION_FORMS[connection.type], settings as Record<string, unknown>),
  });
}

const UpdateBodySchema = z.strictObject({
  expectedVersion: ExpectedVersionSchema,
  label: z.string(),
  description: z.string().optional(),
  /** false: /api/health skips it; absent turns the check back on. */
  healthCheck: z.boolean().optional(),
  values: FormValuesSchema,
  secrets: TypedSecretsSchema,
});

/** Edits connection `id`'s label, description, healthCheck and settings; secrets typed into the form are stored as for a new one. Its id and type are fixed. */
export async function PUT(request: Request, { params }: Params) {
  const admin = await requireAdmin();
  if (admin instanceof NextResponse) return admin;
  const { orgId } = admin;
  const { id } = await params;

  const json = await readJson(request);
  if (!json.ok) return json.response;
  const body = UpdateBodySchema.safeParse(json.body);
  if (!body.success) return refused('Invalid connection', zodIssues(body.error));
  const { expectedVersion, values, secrets } = body.data;

  const row = await latestForEdit(orgId, expectedVersion);
  if (row instanceof NextResponse) return row;
  const stored = storedConnections(row);
  if (stored.error) return refused(`The stored connections aren't valid: ${stored.error}`, [], 409);
  const connection = stored.connections.find((c) => c.id === id);
  if (!connection) return notFound(id);

  const form = CONNECTION_FORMS[connection.type];
  const built = settingsFromForm(form, values, secrets, secretNamer(id, values));
  if ('issues' in built) return refused('Invalid connection', built.issues);
  const usedElsewhere = namesUsedElsewhere(row.orgYaml, id, built.typed);
  if (usedElsewhere.length > 0) return refused('Invalid connection', usedElsewhere);

  const keys = [...new Set(settingsKeys(form.settingsSchema).map((k) => k.split('.')[0]))];
  const update = (settings: Record<string, unknown>) =>
    edited(() =>
      updateConnectionInOrgYaml(
        row.orgYaml,
        id,
        { type: connection.type, label: body.data.label.trim(), description: body.data.description?.trim() || undefined, healthCheck: body.data.healthCheck, settings },
        keys,
      ),
    );
  const orgYaml = update(built.settings);
  if (orgYaml instanceof NextResponse) return orgYaml;
  const invalid = validateEdit(orgId, row, orgYaml);
  if (invalid) return invalid;

  const saved = await saveWithSecrets(
    admin,
    row,
    id,
    built.typed,
    (nameOf) => {
      const named = settingsFromForm(form, values, secrets, nameOf);
      return 'issues' in named ? refused('Invalid connection', named.issues) : update(named.settings);
    },
    { action: 'connection.update', target: id, metadata: { type: connection.type } },
  );
  if (saved instanceof NextResponse) return saved;
  return NextResponse.json({ version: saved.version });
}

const FlagsBodySchema = z.union([
  z.strictObject({ expectedVersion: ExpectedVersionSchema, default: z.literal(true) }),
  z.strictObject({ expectedVersion: ExpectedVersionSchema, enabled: z.boolean() }),
]);

/** `{ default: true }` makes `id` the org's default connection; `{ enabled }` enables or disables it. */
export async function PATCH(request: Request, { params }: Params) {
  const admin = await requireAdmin();
  if (admin instanceof NextResponse) return admin;
  const { id } = await params;

  const json = await readJson(request);
  if (!json.ok) return json.response;
  const body = FlagsBodySchema.safeParse(json.body);
  if (!body.success) return refused('Body must be {"expectedVersion": number} plus {"default": true} or {"enabled": boolean}');

  const row = await latestForEdit(admin.orgId, body.data.expectedVersion);
  if (row instanceof NextResponse) return row;
  const stored = storedConnections(row);
  if (stored.error) return refused(`The stored connections aren't valid: ${stored.error}`, [], 409);
  const connection = stored.connections.find((c) => c.id === id);
  if (!connection) return notFound(id);

  const enabled = 'enabled' in body.data ? body.data.enabled : undefined;
  const change = enabled === undefined ? { default: true } : { enabled };
  if (enabled === false && connection.default) {
    return refused("The default connection can't be disabled. Make another connection the default first.");
  }
  const orgYaml = edited(() =>
    enabled === undefined ? setDefaultConnectionInOrgYaml(row.orgYaml, id) : setConnectionEnabledInOrgYaml(row.orgYaml, id, enabled),
  );
  if (orgYaml instanceof NextResponse) return orgYaml;
  // The save pins saved SQL with no connection to the outgoing default (store.ts).
  const saved = await saveEdit(admin, row, orgYaml, { action: 'connection.update', target: id, metadata: change });
  return saved instanceof NextResponse ? saved : NextResponse.json({ version: saved.version });
}

/**
 * Removes connection `id` from org.yaml (?expectedVersion=N). The default can
 * go only when it is the last one. Its connection_state row stays: ids are
 * fixed once saved. Its secrets stay too, unless `deleteSecrets=1`: then the
 * ones saved for it (secretsSavedFor: named DB_<ID>_…, referenced nowhere
 * else) are deleted in the save's transaction, so a refused or stale delete
 * deletes none.
 */
export async function DELETE(request: Request, { params }: Params) {
  const admin = await requireAdmin();
  if (admin instanceof NextResponse) return admin;
  const { id } = await params;

  const query = new URL(request.url).searchParams;
  const expectedVersion = ExpectedVersionSchema.safeParse(Number(query.get('expectedVersion')));
  if (!expectedVersion.success) return refused('expectedVersion (the version the page loaded) is required');
  const deleteSecrets = query.get('deleteSecrets') === '1';

  const row = await latestForEdit(admin.orgId, expectedVersion.data);
  if (row instanceof NextResponse) return row;
  const stored = storedConnections(row);
  if (stored.error) return refused(`The stored connections aren't valid: ${stored.error}`, [], 409);
  const connection = stored.connections.find((c) => c.id === id);
  if (!connection) return notFound(id);
  if (connection.default && stored.connections.length > 1) {
    return refused("The default connection can't be deleted while there are others. Make another connection the default first.");
  }

  const orgYaml = edited(() => removeConnectionFromOrgYaml(row.orgYaml, id));
  if (orgYaml instanceof NextResponse) return orgYaml;
  const secrets = deleteSecrets ? secretsSavedFor(connection, orgYaml) : [];
  const deleted: string[] = [];
  const saved = await saveEdit(
    admin,
    row,
    orgYaml,
    { action: 'connection.delete', target: id, metadata: { type: connection.type, ...(deleteSecrets && { deletedSecrets: secrets }) } },
    secrets.length > 0
      ? async (tx) => {
          for (const name of secrets) if (await deleteOrgSecret(admin.orgId, name, admin.email, { tx })) deleted.push(name);
        }
      : undefined,
  );
  return saved instanceof NextResponse ? saved : NextResponse.json({ version: saved.version, ...(deleteSecrets && { deletedSecrets: deleted }) });
}
