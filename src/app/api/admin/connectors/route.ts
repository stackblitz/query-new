import { NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/auth/require-admin';
import { hasBoltState, isBoltConnected, orgBoltStateStore } from '@/lib/agent/tools/bolt';
import { PACK_ACTOR } from '@/lib/org-config/bootstrap';
import {
  connectorFormSpec,
  ConnectorYamlEditError,
  INTEGRATION_NAMES,
  storedIntegrations,
  validateIntegrationSettings,
  type StoredIntegration,
} from '@/lib/org-config/connector-form';
import { CONNECTOR_SETUP_STEPS } from '@/lib/org-config/connector-setup-steps';
import { ORG_CONFIG_SCHEMA_VERSION } from '@/lib/org-config/schema';
import { getLatestOrgConfigVersion } from '@/lib/org-config/store';
import { redactUrlCredentials } from '@/lib/org-config/redact-url-credentials';
import { getRequestAppUrl } from '@/lib/request-url';
import { slackWebhookPath } from '@/lib/slack/credentials';

// Settings → Admin → Connectors: every integration this build knows, with its
// stored settings as written (secret references only; values stay in the
// secrets store), the form generated from its schema, and whether it
// validates. Read from the latest row itself, so the settings and the version
// sent back on save come from the same save.

export async function GET() {
  const admin = await requireAdmin();
  if (admin instanceof NextResponse) return admin;
  const orgId = admin.orgId;

  const row = await getLatestOrgConfigVersion(orgId);
  let stored: Partial<Record<string, StoredIntegration>> = {};
  let error: string | null = null;
  if (row && row.schemaVersion !== ORG_CONFIG_SCHEMA_VERSION) {
    error = `The current org config was saved under schema ${row.schemaVersion}, and this build edits schema ${ORG_CONFIG_SCHEMA_VERSION}. Edit it through the org config import instead.`;
  } else if (row) {
    try {
      // Without the credentials an apiUrl in a version saved before they were refused may hold.
      stored = storedIntegrations(redactUrlCredentials(row.orgYaml));
    } catch (err) {
      if (!(err instanceof ConnectorYamlEditError)) throw err;
      error = err.message;
    }
  }

  // Where the org's Slack app sends events: pasted into the app's Event Subscriptions.
  const slackWebhookUrl = `${await getRequestAppUrl()}${slackWebhookPath(orgId)}`;

  // Bolt connects with OAuth (Connect Bolt): whether it is, and by whom. Never the tokens.
  const bolt = await orgBoltStateStore(orgId, admin.email).load().catch(() => ({}));
  const boltOAuth = { connected: isBoltConnected(bolt), stored: hasBoltState(bolt), connectedBy: 'connectedBy' in bolt ? bolt.connectedBy ?? null : null, connectedAt: 'connectedAt' in bolt ? bolt.connectedAt ?? null : null };

  const connectors = INTEGRATION_NAMES.map((name) => {
    const entry = stored[name];
    const valid = entry ? validateIntegrationSettings(name, entry.settings) : null;
    return {
      name,
      configured: entry !== undefined,
      settings: entry?.settings ?? null,
      yaml: entry?.yaml ?? '',
      issues: valid && !valid.ok ? valid.issues : [],
      form: connectorFormSpec(name),
      setupSteps: CONNECTOR_SETUP_STEPS[name],
      ...(name === 'slack' ? { webhookUrl: slackWebhookUrl } : {}),
      ...(name === 'bolt' ? { oauth: boltOAuth } : {}),
    };
  });

  return NextResponse.json({
    version: row?.version ?? null,
    packOwned: row?.createdBy === PACK_ACTOR,
    error,
    connectors,
  });
}
