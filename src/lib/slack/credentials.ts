import { usesDeploymentSettings } from '@/lib/orgs/platform';
import type { OrgYaml } from '@/lib/org-config/schema';
import { createSlackClient, type SlackClient } from './client';

// Server-only: each org's Slack app, from its org config's `integrations.slack`
// (Settings → Admin → Connectors), its token and signing secret saved as org
// secrets. The deployment's own org falls back to SLACK_BOT_TOKEN and
// SLACK_SIGNING_SECRET while it has no Slack section saved; every other org
// gets only what it saved (src/lib/orgs/platform.ts), so its
// schedules, DMs and replies never go through the deployment's workspace.

type SlackSection = NonNullable<OrgYaml['integrations']['slack']>;

export interface SlackCredentials {
  botToken: string;
  /** Empty when the deployment env sets a token but no signing secret: outbound only, no webhook. */
  signingSecret: string;
}

// Secrets can change without a new config version (Settings → Admin → Secrets),
// so resolved credentials are reused for at most this long, as for sign-in
// (src/lib/auth/config.ts); a secret saved or deleted in this process drops
// them at once (the org-secrets route). A config save drops them at once
// everywhere: the section is a new object after the org-config NOTIFY.
const SECRET_TTL_MS = 60_000;

// What .env.local.example once shipped: public, so never a credential, from
// the env or a section's ref. A copied example must not leave the webhook
// accepting anyone's signature.
const PLACEHOLDERS = new Set(['xoxb-your-bot-token', 'your-signing-secret']);

function notPlaceholder(value: string): string {
  return PLACEHOLDERS.has(value) ? '' : value;
}

function envCredential(name: string): string {
  return notPlaceholder(process.env[name] ?? '');
}

interface CacheEntry {
  section: SlackSection;
  at: number;
  promise: Promise<SlackCredentials | null>;
}

declare global {
  /** By org id. */
  var _slackCredentialsCache: Map<string, CacheEntry> | undefined;
}

/** Drops every org's resolved credentials; the next read resolves them again. */
export function invalidateSlackCredentialsCache(): void {
  globalThis._slackCredentialsCache?.clear();
}

/** The org's stored Slack section; undefined when it has none, or none that validates. */
async function slackSection(orgId: string): Promise<SlackSection | undefined> {
  // Imported lazily so importing this module doesn't open a pool.
  const { getOrgSection } = await import('@/lib/org-config/current');
  const { OrgConfigError } = await import('@/lib/org-config/loader');
  try {
    return (await getOrgSection(orgId, 'integrations'))?.slack;
  } catch (err) {
    if (!(err instanceof OrgConfigError)) throw err;
    // A broken section is the admin's to fix; it must not stand for "nothing
    // saved" and send the deployment's org back to the env.
    console.warn('[slack] the stored integrations section is invalid; Slack is off for org', orgId);
    return { enabled: false };
  }
}

async function resolveSection(orgId: string, section: SlackSection): Promise<SlackCredentials | null> {
  if (!section.enabled || !section.botTokenRef || !section.signingSecretRef) return null;
  const { OrgSecretError, resolveSecretRef } = await import('@/lib/org-config/secrets');
  try {
    const [botToken, signingSecret] = await Promise.all([
      resolveSecretRef(section.botTokenRef, orgId),
      resolveSecretRef(section.signingSecretRef, orgId),
    ]);
    if (PLACEHOLDERS.has(botToken)) return null;
    return { botToken, signingSecret: notPlaceholder(signingSecret) };
  } catch (err) {
    // A secret not saved yet, or an env: ref in another org: Slack is off
    // until the admin fixes it. Messages name the reference, never a value.
    if (!(err instanceof OrgSecretError)) throw err;
    console.warn(`[slack] org ${orgId}: ${err.message}`);
    return null;
  }
}

/**
 * The org's Slack bot token and signing secret, or null when it has no Slack:
 * its `integrations.slack` off, its secrets unresolvable, or (another org than
 * the deployment's) nothing saved. Rejects on a DB error, which isn't cached.
 */
export async function getSlackCredentials(orgId: string): Promise<SlackCredentials | null> {
  const section = await slackSection(orgId);
  if (!section) {
    if (!usesDeploymentSettings(orgId)) return null;
    // Read per call, so a changed env applies without a restart.
    const botToken = envCredential('SLACK_BOT_TOKEN');
    return botToken ? { botToken, signingSecret: envCredential('SLACK_SIGNING_SECRET') } : null;
  }

  const cache = (globalThis._slackCredentialsCache ??= new Map());
  const cached = cache.get(orgId);
  if (cached && cached.section === section && Date.now() - cached.at < SECRET_TTL_MS) return cached.promise;
  const promise = resolveSection(orgId, section);
  const entry: CacheEntry = { section, at: Date.now(), promise };
  cache.set(orgId, entry);
  promise.catch(() => {
    if (cache.get(orgId) === entry) cache.delete(orgId);
  });
  return promise;
}

/** A Web API client on the org's bot token, or null when the org has no Slack. */
export async function getSlackClient(orgId: string): Promise<SlackClient | null> {
  const credentials = await getSlackCredentials(orgId);
  return credentials && createSlackClient(credentials.botToken);
}

/** Whether the org has Slack set up for posting (outbound). */
export async function hasSlack(orgId: string): Promise<boolean> {
  return (await getSlackCredentials(orgId)) !== null;
}

/**
 * The channel "Ask the data team" posts to: the org's
 * `integrations.slack.dataTeamChannelId` and `dataTeamChannelName`, or null
 * when it sets none or has no Slack.
 */
export async function getDataTeamChannel(orgId: string): Promise<{ id: string; name: string } | null> {
  if (!(await getSlackCredentials(orgId))) return null;
  const section = await slackSection(orgId);
  return section?.dataTeamChannelId && section.dataTeamChannelName
    ? { id: section.dataTeamChannelId, name: section.dataTeamChannelName }
    : null;
}

/** The URL the org's Slack app sends its events to (Event Subscriptions → Request URL). */
export function slackWebhookPath(orgId: string): string {
  return `/api/slack/webhook/${orgId}`;
}
