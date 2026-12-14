import { isDeepStrictEqual } from 'node:util';
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { recordAuditEventBestEffort } from '@/lib/audit';
import { requireAdmin } from '@/lib/auth/require-admin';
import { getLatestOrgConfigVersion } from '@/lib/org-config/store';
import { hostPolicyForOrg } from '@/lib/orgs/platform';
import { connectionFingerprint, recordConnectionTest } from '@/lib/warehouse/connection-state';
import { ADAPTERS, ConnectionUnavailableError, resolveConnectionSecret } from '@/lib/warehouse/connections';
import { CONNECTION_FORMS, settingsToFormValues, type ConnectionFormDefinition } from '@/lib/warehouse/forms';
import { connectionHost, connectionSecretRefs, type ConnectionSettings } from '@/lib/warehouse/settings';
import { admitConnectionTest, endConnectionTest } from '@/lib/warehouse/test-limits';
import type { ConnectionTestResult } from '@/lib/warehouse/types';
import { ConnectionTypeSchema, FormValuesSchema, readJson, refused, settingsFromForm, storedConnections, TypedSecretsSchema, zodIssues } from '../shared';

// POST: Settings → Databases' "Test connection" on unsaved form values (W.10),
// the pattern of Settings → Warehouse's test (#631, #634): the
// engine's adapter runs its checks under the org's host policy, limited per
// admin with that route (src/lib/warehouse/test-limits.ts). Secrets typed into
// the form are used for this test only, in memory: never stored, logged or
// echoed. References resolve in the org's own store.
//
// With `connection` (editing a saved one) and no typed secret, a test of
// exactly its saved settings is recorded as its last test (connection_state),
// as #634 records Settings → Warehouse's: "last test" describes the saved
// connection, never unsaved edits. Every test is audited as connection.test.

// Up to 30s for the connection checks, then up to 90s for Snowflake's read-only check.
export const maxDuration = 150;

const BodySchema = z.strictObject({
  type: ConnectionTypeSchema,
  /** The saved connection being edited, if any. */
  connection: z.string().min(1).optional(),
  values: FormValuesSchema,
  secrets: TypedSecretsSchema,
});

// A typed secret stands in the settings under a placeholder reference, which resolves to the typed value.
const typedRef = (key: string) => `__typed_${key.replace(/[^A-Za-z0-9_]/g, '_')}`;

/** `result` with each placeholder reference (checks quote the reference they read) named as the field it was typed into. */
function withTypedNames(result: ConnectionTestResult, form: ConnectionFormDefinition, typed: { key: string; name: string }[]): ConnectionTestResult {
  if (typed.length === 0) return result;
  const named = (text: string) =>
    typed.reduce((out, t) => out.replaceAll(`secret:${t.name}`, `the ${(form.fields.find((f) => f.key === t.key)?.label ?? t.key).toLowerCase()} you typed`), text);
  return {
    ...result,
    checks: result.checks.map((c) => ({
      ...c,
      message: named(c.message),
      ...(c.notes && { notes: c.notes.map(named) }),
      ...(c.fix !== undefined && { fix: named(c.fix) }),
    })),
  };
}

export async function POST(request: Request) {
  const admin = await requireAdmin();
  if (admin instanceof NextResponse) return admin;
  const { orgId, email } = admin;

  const json = await readJson(request);
  if (!json.ok) return json.response;
  const body = BodySchema.safeParse(json.body);
  if (!body.success) return refused('Invalid connection', zodIssues(body.error));
  const { type, connection: id, values, secrets } = body.data;

  const form = CONNECTION_FORMS[type];
  const built = settingsFromForm(form, values, secrets, typedRef);
  if ('issues' in built) return refused('Invalid connection', built.issues);
  const settings = built.settings as ConnectionSettings;

  let saved: Record<string, unknown> | null = null;
  if (id !== undefined) {
    const row = await getLatestOrgConfigVersion(orgId);
    const stored = row ? storedConnections(row) : null;
    if (stored?.error) return refused(`The stored connections aren't valid: ${stored.error}`, [], 409);
    const connection = stored?.connections.find((c) => c.id === id);
    if (!connection || connection.type !== type) return refused(`"${id}" is no longer a ${type} connection of this org. Reload the page.`, [], 409);
    saved = connection.settings as Record<string, unknown>;
  }

  const refused429 = admitConnectionTest(email);
  if (refused429) return NextResponse.json({ error: refused429 }, { status: 429 });
  try {
    const testsSavedSettings = saved !== null && built.typed.length === 0 && isDeepStrictEqual(settingsToFormValues(form, saved), settingsToFormValues(form, settings));
    // Before the secrets resolve: a secret set during the test leaves the old version, so the result reads as stale.
    const fingerprint = testsSavedSettings ? await connectionFingerprint(orgId, { type, settings: saved as ConnectionSettings }) : null;
    const typedByRef = new Map(built.typed.map((t) => [`secret:${t.name}`, t.value]));
    const refs = connectionSecretRefs(type, settings);
    const resolved: Record<string, string> = {};
    try {
      for (const [role, ref] of Object.entries(refs)) resolved[role] = typedByRef.get(ref) ?? (await resolveConnectionSecret(orgId, id ?? 'new', ref));
    } catch (error) {
      // Names the connection and the reference, never a value.
      if (error instanceof ConnectionUnavailableError) return refused(error.message);
      throw error;
    }

    const adapter = await ADAPTERS[type]();
    const startedAt = new Date();
    const result: ConnectionTestResult = await adapter.test(settings as never, resolved, { hostPolicy: hostPolicyForOrg(orgId) });
    const latencyMs = Date.now() - startedAt.getTime();

    const failed = result.checks.find((c) => c.status === 'fail');
    const testsSaved = id !== undefined && fingerprint !== null;
    if (testsSaved) {
      const redact = async () => [...Object.values(resolved), connectionHost(type, settings).host ?? undefined];
      await recordConnectionTest(orgId, id, fingerprint, { ok: result.ok, latencyMs, error: failed && `${failed.label}: ${failed.message}` }, redact, startedAt);
    }
    await recordAuditEventBestEffort({ orgId, actorEmail: email, action: 'connection.test', target: id ?? null, metadata: { type, ok: result.ok, recorded: testsSaved } });
    return NextResponse.json(withTypedNames(result, form, built.typed));
  } finally {
    endConnectionTest(email);
  }
}
