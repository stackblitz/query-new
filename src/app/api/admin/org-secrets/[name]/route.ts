import { NextResponse } from 'next/server';
import { z } from 'zod';
import { invalidateAuthSettingsCache } from '@/lib/auth/config';
import { invalidateSlackCredentialsCache } from '@/lib/slack/credentials';
import { requireAdmin } from '@/lib/auth/require-admin';
import { OrgSecretsKeyError } from '@/lib/org-config/secret-crypto';
import { getOrgConfig } from '@/lib/org-config/current';
import { emailSecretOwnerRefusal } from '@/lib/org-config/org-yaml-checks';
import { referencedOrgSecretNames } from '@/lib/org-config/secret-names';
import { deleteOrgSecret, OrgSecretError, OrgSecretExistsError, setOrgSecret } from '@/lib/org-config/secrets';
import { getLatestOrgConfigVersion } from '@/lib/org-config/store';

// Write-only: PUT stores a value, DELETE removes it, and neither ever echoes
// the value back (nor does any error message). A secret the email section
// names is an owner's to set or delete (emailSecretOwnerRefusal).

/** 403 when `name` is a secret of the email sender and `email` isn't an owner. */
async function ownerOnlyResponse(orgId: string, email: string, name: string): Promise<NextResponse | null> {
  const refusal = await emailSecretOwnerRefusal(orgId, email, await getLatestOrgConfigVersion(orgId), name);
  return refusal ? NextResponse.json({ error: refusal }, { status: 403 }) : null;
}

// create: true = only add; a name that already exists is a 409, never an overwrite.
const SetBodySchema = z.strictObject({ value: z.string(), create: z.boolean().optional() });

function errorResponse(err: unknown) {
  if (err instanceof OrgSecretError) {
    return NextResponse.json({ error: err.message }, { status: 400 });
  }
  if (err instanceof OrgSecretExistsError) {
    return NextResponse.json({ error: err.message }, { status: 409 });
  }
  if (err instanceof OrgSecretsKeyError) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
  throw err;
}

export async function PUT(
  request: Request,
  { params }: { params: Promise<{ name: string }> },
) {
  const admin = await requireAdmin();
  if (admin instanceof NextResponse) return admin;
  const orgId = admin.orgId;

  const { name } = await params;
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return NextResponse.json({ error: 'Body must be JSON' }, { status: 400 });
  }
  const body = SetBodySchema.safeParse(raw);
  if (!body.success) {
    return NextResponse.json({ error: 'Body must be {"value": string, "create"?: boolean}' }, { status: 400 });
  }
  const ownerOnly = await ownerOnlyResponse(orgId, admin.email, name);
  if (ownerOnly) return ownerOnly;

  try {
    const saved = await setOrgSecret(orgId, name, body.data.value, admin.email, { createOnly: body.data.create === true });
    // Sign-in client secrets and Slack tokens may be among them; apply now, not after the TTL.
    invalidateAuthSettingsCache();
    invalidateSlackCredentialsCache();
    return NextResponse.json({ name: saved.name, updatedAt: saved.updatedAt });
  } catch (err) {
    return errorResponse(err);
  }
}

/**
 * Deleting a secret the org config uses breaks whatever uses it, so that (or a
 * config that can't be read to check) needs ?force=1, sent by the UI only after
 * its warning. A stale list in the UI then gets a 409, not a silent breakage.
 */
export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ name: string }> },
) {
  const admin = await requireAdmin();
  if (admin instanceof NextResponse) return admin;
  const orgId = admin.orgId;

  const { name } = await params;
  const ownerOnly = await ownerOnlyResponse(orgId, admin.email, name);
  if (ownerOnly) return ownerOnly;
  if (new URL(request.url).searchParams.get('force') !== '1') {
    const referenced = await getOrgConfig(orgId).then(referencedOrgSecretNames, () => null);
    if (referenced === null || referenced.includes(name)) {
      const why = referenced === null ? "the org config couldn't be read to check whether it uses it" : 'the org config uses it';
      return NextResponse.json({ error: `Not deleted: ${why}. Confirm to delete anyway.`, inUse: referenced !== null }, { status: 409 });
    }
  }
  try {
    const deleted = await deleteOrgSecret(orgId, name, admin.email);
    if (!deleted) return NextResponse.json({ error: 'Not found' }, { status: 404 });
    invalidateAuthSettingsCache();
    invalidateSlackCredentialsCache();
    return NextResponse.json({ success: true });
  } catch (err) {
    return errorResponse(err);
  }
}
