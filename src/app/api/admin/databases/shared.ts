import { NextResponse } from 'next/server';
import { parseDocument } from 'yaml';
import { z } from 'zod';
import { readSheet } from '@/lib/warehouse/spreadsheet';
import { recordAuditEventBestEffort } from '@/lib/audit';
import { orgConnections, type OrgConnection } from '@/lib/org-config/connections';
import { CONNECTION_ID_PATTERN, LEGACY_WAREHOUSE_CONNECTION_ID } from '@/lib/org-config/connections-schema';
import { saveCompanyFirst } from '@/lib/org-config/first-version';
import { OrgConfigError, readStoredOrgConfig } from '@/lib/org-config/loader';
import { ORG_CONFIG_SCHEMA_VERSION, type OrgYaml } from '@/lib/org-config/schema';
import { OrgSecretsKeyError } from '@/lib/org-config/secret-crypto';
import { orgSecretRef, orgSecretValueError, referencedOrgSecretNames } from '@/lib/org-config/secret-names';
import { OrgSecretError, OrgSecretExistsError, setOrgSecret } from '@/lib/org-config/secrets';
import { getLatestOrgConfigVersion, parseOrgConfigForSave, saveOrgConfigIfLatest, type SaveOrgConfigInput } from '@/lib/org-config/store';
import { OrgYamlEditError } from '@/lib/org-config/warehouse-form';
import { CONNECTION_TYPES, connectionSecretRefs, type ConnectionSettings } from '@/lib/warehouse/settings';
import {
  connectionSecretName,
  formValuesToSettings,
  shownSecretFields,
  type ConnectionFormDefinition,
  type FormValues,
} from '@/lib/warehouse/forms';

// Shared by the Settings → Databases routes (W.10). Every save goes
// through the org config save path as Settings → Warehouse's did: the edit is
// made in place on the latest version's org.yaml, only if that is still the
// version the page loaded, validated strictly with the org's host policy, and
// audited. Refusals are 400 with `issues` ({ path, message }: path and message
// only, since zod's issue objects can carry the input, which may be a secret).

export const STALE = 'The org config was saved by someone else since you opened this page. Reload to see their changes.';

export interface Issue {
  path: string;
  message: string;
}

export function refused(error: string, issues: Issue[] = [], status = 400) {
  return NextResponse.json({ error, issues }, { status });
}

export async function readJson(request: Request): Promise<{ ok: true; body: unknown } | { ok: false; response: NextResponse }> {
  try {
    return { ok: true, body: await request.json() };
  } catch {
    return { ok: false, response: refused('Body must be JSON') };
  }
}

export function zodIssues(error: z.ZodError): Issue[] {
  return error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
}

/** A form's values as JSON carries them: unset fields are left out. */
export const FormValuesSchema = z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]));

/** Values typed into secret fields, by field key: stored as org secrets on save, used in memory by a test. */
export const TypedSecretsSchema = z.record(z.string(), z.string()).optional();

export const ConnectionTypeSchema = z.enum(CONNECTION_TYPES);

export const ExpectedVersionSchema = z.number().int().positive();

export function connectionIdIssue(id: string): Issue | null {
  return CONNECTION_ID_PATTERN.test(id)
    ? null
    : { path: 'id', message: 'A lowercase slug: a letter, then letters, digits or _, at most 40 characters (e.g. finance, app_db)' };
}

type Row = NonNullable<Awaited<ReturnType<typeof getLatestOrgConfigVersion>>>;

/** The latest stored version, if the page's `expectedVersion` is still it and this build can edit it; else the 409. */
export async function latestForEdit(orgId: string, expectedVersion: number): Promise<Row | NextResponse> {
  const row = await getLatestOrgConfigVersion(orgId);
  // A first version holding only a connection would also be the first stored sign-in policy: nobody could sign in.
  if (!row) return refused(saveCompanyFirst('add databases here'), [], 409);
  if (row.version !== expectedVersion) return refused(STALE, [], 409);
  if (row.schemaVersion !== ORG_CONFIG_SCHEMA_VERSION) {
    return refused(
      `The current org config was saved under schema ${row.schemaVersion}, and this build edits schema ${ORG_CONFIG_SCHEMA_VERSION}. Save it through the org config import instead.`,
      [],
      409,
    );
  }
  return row;
}

/** The connections `row` stores (the legacy `warehouse` section read as one), or why they can't be read. */
export function storedConnections(row: Row): { connections: OrgConnection[]; error: string | null } {
  const { sections } = readStoredOrgConfig(row);
  const connections = sections.connections;
  const warehouse = sections.warehouse;
  const bad = [connections, warehouse].find((s): s is OrgConfigError => s instanceof OrgConfigError);
  if (bad) return { connections: [], error: bad.message };
  return { connections: orgConnections({ connections: connections as OrgYaml['connections'], warehouse: warehouse as OrgYaml['warehouse'] }), error: null };
}

/** A YAML edit, or the 400 it was refused with. */
export function edited(edit: () => string): string | NextResponse {
  try {
    return edit();
  } catch (err) {
    if (err instanceof OrgYamlEditError) return refused(err.message);
    throw err;
  }
}

const files = (row: Row, orgYaml: string) => ({ orgYaml, semanticYaml: row.semanticYaml, knowledgeMd: row.knowledgeMd });

/** The whole config with `orgYaml` validated as saving validates it (strict, host policy, env refs); the 400 if not. */
export function validateEdit(orgId: string, row: Row, orgYaml: string): NextResponse | null {
  try {
    parseOrgConfigForSave(orgId, files(row, orgYaml));
    return null;
  } catch (err) {
    if (err instanceof OrgConfigError) return refused('Invalid org config', err.issues.map(({ path, message }) => ({ path, message })));
    throw err;
  }
}

/**
 * Saves `orgYaml` as the next version after `row` and audits `action`: the new
 * version, or the 400/409. `inTransaction` runs in the save's transaction (a
 * throw rolls it back and is rethrown).
 */
export async function saveEdit(
  admin: { orgId: string; email: string },
  row: Row,
  orgYaml: string,
  audit: { action: string; target: string; metadata?: Record<string, unknown> },
  inTransaction?: SaveOrgConfigInput['inTransaction'],
): Promise<{ version: number } | NextResponse> {
  let saved: Awaited<ReturnType<typeof saveOrgConfigIfLatest>>;
  try {
    saved = await saveOrgConfigIfLatest(
      admin.orgId,
      { ...files(row, orgYaml), actor: admin.email, note: `databases: ${audit.action} ${audit.target}`, ...(inTransaction && { inTransaction }) },
      row.version,
    );
  } catch (err) {
    if (err instanceof OrgConfigError) return refused('Invalid org config', err.issues.map(({ path, message }) => ({ path, message })));
    throw err;
  }
  if (!saved) return refused(STALE, [], 409);
  await recordAuditEventBestEffort({ orgId: admin.orgId, actorEmail: admin.email, action: audit.action, target: audit.target, metadata: { ...audit.metadata, version: saved.version } });
  return { version: saved.version };
}

export interface TypedSecret {
  /** The form field it was typed into. */
  key: string;
  /** The org secret it is stored as. */
  name: string;
  value: string;
}

/**
 * The settings a form's `values` and `secrets` (typed into secret fields)
 * make for connection `id`: each typed secret's field set to its org secret's
 * reference, `nameOf` naming it. Issues are by field key, and never carry a value.
 */
export function settingsFromForm(
  form: ConnectionFormDefinition,
  values: FormValues,
  secrets: Record<string, string> | undefined,
  nameOf: (key: string) => string,
): { settings: Record<string, unknown>; typed: TypedSecret[] } | { issues: Issue[] } {
  const shown = shownSecretFields(form, values);
  const filled: FormValues = { ...values };
  const typed: TypedSecret[] = [];
  const issues: Issue[] = [];
  for (const [key, value] of Object.entries(secrets ?? {})) {
    if (!shown.some((f) => f.key === key)) {
      issues.push({ path: key, message: 'Not a secret field of this form' });
      continue;
    }
    if (form.type === 'spreadsheet') {
      try {
        readSheet(value);
      } catch {
        issues.push({ path: key, message: 'Invalid spreadsheet. Check the size and format, then upload again.' });
        continue;
      }
    } else {
      const error = orgSecretValueError(value);
      if (error) {
        issues.push({ path: key, message: error });
        continue;
      }
    }
    const name = nameOf(key);
    filled[key] = orgSecretRef(name);
    typed.push({ key, name, value });
  }
  const parsed = formValuesToSettings(form, filled);
  if (!parsed.success) {
    for (const [path, messages] of Object.entries(parsed.errors)) for (const message of messages) issues.push({ path, message });
    return { issues };
  }
  if (issues.length > 0) return { issues };
  return { settings: parsed.settings as Record<string, unknown>, typed };
}

/** Typed secrets' names for connection `id`, as connectionSecretName gives them. */
export const secretNamer = (id: string, values: FormValues) => (key: string) => connectionSecretName(id, key, values);

/**
 * Issues for typed secrets whose name org.yaml already references outside
 * connection `id`: storing the value would change what that other place uses.
 */
export function namesUsedElsewhere(orgYaml: string, id: string, typed: TypedSecret[]): Issue[] {
  const used = secretNamesUsedOutside(orgYaml, id);
  return typed
    .filter((t) => used.has(t.name))
    .map((t) => ({ path: t.key, message: `The org config already uses the secret ${t.name} elsewhere. Pick it under "Use a stored secret", or change this connection's id.` }));
}

/**
 * The org secrets Settings → Databases saved for `connection`: the
 * ones its settings refer to that are named after it (DB_<ID>_…,
 * connectionSecretName, a _2…_5 suffix included) and that `orgYamlWithout`,
 * org.yaml once it is removed, no longer refers to. A secret picked under "Use
 * a stored secret" has its own name, and stays.
 */
export function secretsSavedFor(connection: OrgConnection, orgYamlWithout: string): string[] {
  const prefix = `DB_${connection.id.toUpperCase()}_`;
  const stillUsed = new Set(referencedOrgSecretNames(parseDocument(orgYamlWithout).toJS() ?? {}));
  const refs = Object.values(connectionSecretRefs(connection.type, connection.settings as ConnectionSettings));
  const names = refs.flatMap((ref) => (ref.startsWith('secret:') ? [ref.slice('secret:'.length)] : []));
  return [...new Set(names)].filter((name) => name.startsWith(prefix) && !stillUsed.has(name)).sort();
}

/** The org secret names org.yaml references outside connection `id`. */
function secretNamesUsedOutside(orgYaml: string, id: string): Set<string> {
  const config = (parseDocument(orgYaml).toJS() ?? {}) as Record<string, unknown>;
  const { connections, warehouse, ...rest } = config;
  const others = {
    ...rest,
    connections: Object.fromEntries(Object.entries((connections ?? {}) as Record<string, unknown>).filter(([key]) => key !== id)),
    ...(id !== LEGACY_WAREHOUSE_CONNECTION_ID && { warehouse }),
  };
  return new Set(referencedOrgSecretNames(others));
}

// Until step 2 of per-org secret names, a secret name is unique across orgs, so another org's
// connection of the same id can hold DB_<ID>_<WHAT>: the next free suffix is used.
const NAME_ATTEMPTS = 5;

/** Another org holds `name`: the save is retried without it. */
class NameHeldElsewhere extends Error {
  constructor(readonly secretName: string) {
    super(`secret name ${secretName} is held by another org`);
  }
}

/**
 * Saves the org.yaml `build` makes for connection `id` as the next version
 * after `row`, with `typed` stored as org secrets in the save's transaction,
 * under its lock: a save that is refused (409, invalid) stores no secret and
 * rotates none. A name another org holds is replaced by the next free
 * `_2`…`_5` the config doesn't use elsewhere, and the yaml rebuilt with it.
 * `build` gets each typed secret's name by field key.
 */
export async function saveWithSecrets(
  admin: { orgId: string; email: string },
  row: Row,
  id: string,
  typed: TypedSecret[],
  build: (nameOf: (key: string) => string) => string | NextResponse,
  audit: { action: string; target: string; metadata?: Record<string, unknown> },
): Promise<{ version: number } | NextResponse> {
  const usedOutside = secretNamesUsedOutside(row.orgYaml, id);
  const heldElsewhere = new Set<string>();
  for (;;) {
    const names: Record<string, string> = {};
    for (const secret of typed) {
      const candidates = Array.from({ length: NAME_ATTEMPTS }, (_, i) => (i === 0 ? secret.name : `${secret.name}_${i + 1}`));
      // The unsuffixed name was checked against the config (namesUsedElsewhere): that one is refused, not skipped.
      const name = candidates.find((n) => !heldElsewhere.has(n) && (n === secret.name || !usedOutside.has(n)));
      if (!name) return refused("That name can't be used. Choose a different one.", [{ path: secret.key, message: `No free secret name from ${secret.name}. Change this connection's id.` }]);
      names[secret.key] = name;
    }
    const orgYaml = build((key) => names[key]);
    if (orgYaml instanceof NextResponse) return orgYaml;
    try {
      return await saveEdit(admin, row, orgYaml, { ...audit, metadata: { ...audit.metadata, secrets: Object.values(names) } }, async (tx) => {
        for (const secret of typed) {
          const name = names[secret.key];
          try {
            await setOrgSecret(admin.orgId, name, secret.value, admin.email, { tx, ...(secret.key === 'sheetRef' && { spreadsheet: true }) });
          } catch (err) {
            if (err instanceof OrgSecretExistsError) throw new NameHeldElsewhere(name);
            throw err;
          }
        }
      });
    } catch (err) {
      if (err instanceof NameHeldElsewhere) {
        heldElsewhere.add(err.secretName);
        continue;
      }
      // Unset or too short: the message says which.
      if (err instanceof OrgSecretsKeyError) return refused(err.message);
      if (err instanceof OrgSecretError) return refused(err.message);
      throw err;
    }
  }
}
