import { z } from 'zod';
import { CSS_VALUE_UNSAFE_CHARS, hasBalancedBrackets, hasBalancedQuotes, hasCssComment, loadsExternalResource } from './css-value.ts';
import { brandAssetRef, type BrandAssetKind } from './brand-asset-ref.ts';
import { SecretRefSchema } from './secret-ref.ts';
import { MAX_MCP_SERVERS, mcpServerSlug } from './mcp-servers.ts';
import { CONNECTION_ID_PATTERN, ConnectionsSectionSchema, LEGACY_WAREHOUSE_CONNECTION_ID, refineCatalogNotes } from './connections-schema.ts';
import { SnowflakeSettingsSchema, StoredSnowflakeSettingsSchema } from '../warehouse/settings/snowflake.ts';
import { serverHostSchema, StoredServerHostSchema } from '../warehouse/settings/host.ts';
import { hasUrlCredentials, refuseUrlCredentials, URL_CREDENTIALS_MESSAGE } from './url-credentials.ts';
import { parseTablePattern } from './table-access-pattern.ts';
import { PACK_CONNECTOR_CONFIG } from '#org-pack/connector-config';

export { DENIED_ENV_SECRET_REFS, isDeniedEnvSecretName, SECRET_REF_PATTERN, SecretRefSchema, type SecretRef } from './secret-ref.ts';

// Org configuration: the per-company settings that replace the app's once
// hardcoded values. Three files make up one org: org.yaml (OrgYamlSchema),
// semantic.yaml (SemanticYamlSchema) and knowledge.md (free text).
//
// Ground rule: if not configured, invisible. Every section is optional or
// empty-defaulted, so an empty org validates; runtime code treats a missing
// section as "feature off", never as "fall back to a hardcoded value".
//
// This module must import nothing but zod, dependency-free siblings named
// with their .ts extension, and the pack's #org-pack/connector-config (which
// imports nothing): scripts/gen-org-config-docs.mjs loads it directly with
// Node's type stripping, which can't resolve the "@/" alias or extensionless
// relative imports. Without an alias, #org-pack/connector-config is no-pack.ts
// (package.json "imports").

/** Max characters of knowledge.md. It is injected into the prompt and is a prompt-injection surface. */
export const KNOWLEDGE_MAX_CHARS = 20_000;

/** Max org.starterQuestions, and characters per question: they are buttons on the landing page. */
export const STARTER_QUESTIONS_MAX = 8;
export const STARTER_QUESTION_MAX_CHARS = 200;

/** Default for org.settings.dashboardRecertifyAfterDays: a quarter. */
const DASHBOARD_RECERTIFY_AFTER_DAYS_DEFAULT = 90;

/**
 * Bounds and defaults of the retention section, in days. The purge
 * (src/lib/scheduler/retention-purge.ts) never deletes a row newer than the
 * minimum, whatever it reads.
 */
export const RETENTION_DAYS = {
  queryHistory: { min: 7, max: 3650, default: 90 },
  auditLog: { min: 90, max: 3650, default: 400 },
} as const;

/**
 * Max characters of semantic.compositeGuidance.body, and of all
 * dashboardSourceNotes together: free markdown that goes into every chat,
 * dashboard and certification prompt.
 */
export const PROMPT_NOTES_MAX_CHARS = 8_000;

/**
 * Version of the config files' shape, stored with every saved version
 * (org_config_versions.schema_version). Bump it, and add the forward migration
 * to ./migrations.ts, when a field is renamed, moved or changes meaning; adding
 * an optional field needs neither, since older builds ignore keys they don't know.
 */
export const ORG_CONFIG_SCHEMA_VERSION = 1;

const AWS_REGION_PATTERN = /^[a-z]{2}(-[a-z]+)+-\d{1,2}$/;

/** The hosts {@link isFirstPartyLlmHost} accepts, for messages and descriptions. */
export const FIRST_PARTY_LLM_HOSTS = 'api.anthropic.com, api.openai.com, openrouter.ai, bedrock-runtime.<region>.amazonaws.com or bedrock-mantle.<region>.api.aws';

/**
 * Whether llm.baseUrl points at Anthropic, OpenAI, OpenRouter or AWS. Anywhere else, the config
 * chooses who receives the API key, so it must be a key stored for that purpose
 * ("secret:NAME"), never the deployment's own env key. Interim guard until
 * base URLs are allowlisted per install.
 */
export function isFirstPartyLlmHost(baseUrl: string): boolean {
  return firstPartyLlmProvider(baseUrl) !== null;
}

/** Bolt's endpoint while llm.baseUrl is unset. The SDK appends `/v1/messages`, so this must NOT include that path. */
export const DEFAULT_BOLT_BASE_URL = 'https://bolt.new/api/inference';

/**
 * The provider whose first-party endpoint llm.baseUrl is: `anthropic` for
 * api.anthropic.com, `openai` for api.openai.com, `openrouter` for openrouter.ai, `bedrock` for the
 * bedrock-runtime and bedrock-mantle endpoints, null for any other host (or no URL).
 */
export function firstPartyLlmProvider(baseUrl: string): 'anthropic' | 'bedrock' | 'openai' | 'openrouter' | null {
  let host: string;
  try {
    host = new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return null;
  }
  if (host === 'api.anthropic.com') return 'anthropic';
  if (host === 'api.openai.com') return 'openai';
  if (host === 'openrouter.ai') return 'openrouter';
  // Exact Bedrock endpoints only: other AWS hosts, such as API Gateway's
  // <id>.execute-api.<region>.amazonaws.com, are customer-controlled.
  const region = /^bedrock-(?:runtime\.(.+)\.amazonaws\.com|mantle\.(.+)\.api\.aws)$/.exec(host);
  return region && AWS_REGION_PATTERN.test(region[1] ?? region[2]) ? 'bedrock' : null;
}

const nonEmpty = z.string().trim().min(1);

/** A length limit's message: "8,123 characters; the limit is 8,000". */
const tooLong = (length: number, max: number) =>
  `${length.toLocaleString('en-US')} characters; the limit is ${max.toLocaleString('en-US')}`;

/** sentry.io or a host under it (us.sentry.io, de.sentry.io). */
export function isSentryHost(host: string): boolean {
  return host === 'sentry.io' || host.endsWith('.sentry.io');
}

export function isIncidentIoHost(host: string): boolean {
  return host === 'api.incident.io';
}

/**
 * The host of `apiUrl` when it is off the vendor's hosts and `ref` isn't a
 * "secret:NAME" ref, so a deployment env var would be sent there; else null
 * (also for a URL that doesn't parse: z.url() reports that).
 */
export function offHostEnvRefHost(apiUrl: string | undefined, ref: string | undefined, isVendorHost: (host: string) => boolean): string | null {
  if (!apiUrl || !URL.canParse(apiUrl)) return null;
  const host = new URL(apiUrl).hostname.toLowerCase();
  return isVendorHost(host) || ref?.startsWith('secret:') ? null : host;
}

/** How the host policy (src/lib/net/host-policy.ts) treats a host an admin picks, for the field descriptions. */
const OUTBOUND_HOST_RULE =
  'Refused, on save and before every request, when it is or resolves to a loopback, link-local or cloud metadata address, and in a multi-tenant deployment when it is or resolves to a private one (10.x, 172.16-31.x, 192.168.x, *.internal and the like), except for the deployment\'s own organization.';

// As for llm.baseUrl: an integration whose apiUrl points off its vendor's
// hosts receives the token, so the token must be a secret saved for it, never
// one of the deployment's env vars. Sentry's and incident.io's apiUrl were in
// the schema before this rule, but nothing read them until #365 (the tools
// called SENTRY_API_URL / INCIDENT_IO_API_URL), so no stored value changes
// meaning and the rule needs no ORG_CONFIG_SCHEMA_VERSION bump. A stored row
// that breaks it fails its integrations section on read: those connectors are
// off, never pointed at another host with an env key. The tools check again
// where they send the token.
function requireSecretRefOffHost(
  apiUrl: string | undefined,
  ref: string | undefined,
  refKey: string,
  isVendorHost: (host: string) => boolean,
  vendor: string,
  ctx: z.RefinementCtx,
): void {
  const host = offHostEnvRefHost(apiUrl, ref, isVendorHost);
  if (!host) return;
  ctx.addIssue({
    code: 'custom',
    path: [refKey],
    message: `Must be a "secret:NAME" ref when apiUrl is not on ${vendor} (${host}); the deployment's env keys are never sent to another host`,
  });
}

// GitHub shows App and installation ids as numbers, so accept `123456` unquoted.
// Without an error option, a value matching neither branch reads as a bare "Invalid input".
const githubId = z.union([nonEmpty, z.int().positive().transform(String)], {
  error: 'A GitHub id: a positive integer or non-empty string',
});

/**
 * An https URL as the WHATWG parser writes it: ASCII only (punycode host,
 * percent-encoded path, no CR/LF), so it is safe in a Location or User-Agent
 * header. Keeps "https://example.com" without the slash the parser adds.
 */
export function normalizeHttpsUrl(value: string): string {
  const url = new URL(value);
  const bare = url.pathname === '/' && !url.search && !url.hash && !value.trim().endsWith('/');
  return bare ? url.href.slice(0, -1) : url.href;
}

// https only: the standalone image ships no public/ directory, so a web-root
// path would 404; an uploaded image is named by assetUrlOrUpload instead.
const assetUrl = refuseUrlCredentials(z.url({ protocol: /^https$/, error: 'Must be an https:// URL' })).transform(normalizeHttpsUrl);

// An https URL, or "asset:<kind>": the latest image uploaded in Settings →
// Admin → Branding (app.brand_assets), served from /brand-icon.
function assetUrlOrUpload(kind: BrandAssetKind) {
  const ref = brandAssetRef(kind);
  return z.union([z.literal(ref), assetUrl], {
    error: (iss) => {
      if (iss.code !== 'invalid_union') return undefined;
      // The union's own message would hide why the URL was refused.
      return typeof iss.input === 'string' && hasUrlCredentials(iss.input) ? URL_CREDENTIALS_MESSAGE : `An https:// URL, or "${ref}" for the uploaded ${kind}`;
    },
  });
}

// A value the root layout writes into a <style> element: nothing that could
// close the declaration, the rule or the element, swallow what follows (an open
// comment, string or bracket), or load a resource. The checks live in
// ./css-value, which brandingStyleSheet (./branding.ts) re-runs before writing.
const cssValue = nonEmpty
  .refine((v) => !CSS_VALUE_UNSAFE_CHARS.test(v), 'A CSS value without ; { } < > \\ or line breaks')
  .refine((v) => !hasCssComment(v), 'A CSS value without comments (/* */)')
  .refine(hasBalancedQuotes, 'A CSS value with balanced quotes')
  .refine(hasBalancedBrackets, 'A CSS value with balanced brackets ( ) [ ]')
  .refine((v) => !loadsExternalResource(v), 'A CSS value that loads nothing: no url(), image-set() or @import');

/** Adds an issue for each listed key that is unset while the integration is enabled. */
function requireWhenEnabled<T extends { enabled: boolean }>(
  keys: (keyof T & string)[],
  message = 'Required when the integration is enabled',
) {
  return (value: T, ctx: z.RefinementCtx) => {
    if (!value.enabled) return;
    for (const key of keys) {
      const v = value[key];
      if (v === undefined || (Array.isArray(v) && v.length === 0)) {
        ctx.addIssue({ code: 'custom', path: [key], message });
      }
    }
  };
}

/** Flags case-insensitive duplicates of `field` in a list; issue paths are relative to `prefix`. */
function addDuplicateIssues(names: string[], field: string, ctx: z.RefinementCtx, prefix: PropertyKey[] = []) {
  const seen = new Set<string>();
  names.forEach((name, i) => {
    const key = name.toUpperCase();
    if (seen.has(key)) ctx.addIssue({ code: 'custom', path: [...prefix, i, field], message: `Duplicate ${field} "${name}"` });
    seen.add(key);
  });
}

function uniqueNames(items: { name: string }[], ctx: z.RefinementCtx) {
  addDuplicateIssues(items.map((item) => item.name), 'name', ctx);
}

const enabledFlag = z.boolean().default(true).describe('Set false to turn the integration off without deleting its settings.');

// ---------------------------------------------------------------------------
// org.yaml
// ---------------------------------------------------------------------------

/** Who besides its owner and editors can open a workflow app (src/lib/workflow-app/visibility.ts). */
export const WORKFLOW_VISIBILITIES = ['private', 'link', 'org'] as const;

const OrgSettingsSchema = z.strictObject({
  sessionsDefaultVisibility: z
    .enum(['private', 'org'])
    .default('private')
    .describe('Who can open a session they were not invited to: only its members ("private") or any org member as viewer ("org").'),
  workflowsDefaultVisibility: z
    .enum(WORKFLOW_VISIBILITIES)
    .default('private')
    .describe('Who can open a new workflow app besides its owner and editors: nobody ("private"), anyone signed in who has the link ("link"), or anyone signed in, with the app listed in everyone\'s Explore tab ("org"). The owner can change it per app.'),
  dashboardRecertifyAfterDays: z
    .int()
    .min(0)
    .max(3650)
    .default(DASHBOARD_RECERTIFY_AFTER_DAYS_DEFAULT)
    .describe('Days a dashboard certification holds before it is due for re-certification: the dashboard then shows "Re-certification due", its owner can renew it unchanged by running the review again once it is due, and the owner gets an in-app reminder (again every period while it stays due). 0 = certifications never come due; they also never do while no org config is saved.'),
});

const OrgSectionSchema = z.strictObject({
  id: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]*$/, 'Lowercase letters, digits and dashes')
    .default('default')
    .describe('Stable org slug.'),
  displayName: nonEmpty.optional().describe('Company name shown in the UI ("Enter your <displayName> email").'),
  allowedEmailDomains: z
    .array(
      z
        .string()
        .trim()
        .toLowerCase()
        .regex(/^[a-z0-9-]+(\.[a-z0-9-]+)+$/, 'A bare domain like "acme.com" (no "@")'),
    )
    .default([])
    .describe('Email domains whose users may sign in, e.g. ["acme.com"]. Required by any auth.providers entry. Only an owner of the org can change it. Empty = nobody may sign in: the deployment\'s default domain applies only while no org config is saved, and saving a config that would lock out the saving admin is refused unless the import sets "allowSelfLockout": true. An admin save of a consumer email domain (gmail.com, ...) is likewise refused unless confirmed ("allowConsumerDomain": true on the import or restore); the import and a restore don\'t ask again for one the stored config already allows.'),
  appUrl: refuseUrlCredentials(z.url({ protocol: /^https?$/ })).optional().describe('Absolute base URL of this install, used for links in Slack and MCP results.'),
  starterQuestions: z
    .array(nonEmpty.max(STARTER_QUESTION_MAX_CHARS))
    .max(STARTER_QUESTIONS_MAX)
    .default([])
    .superRefine((questions, ctx) => {
      const seen = new Set<string>();
      questions.forEach((q, i) => {
        if (seen.has(q.toLowerCase())) ctx.addIssue({ code: 'custom', path: [i], message: `Duplicate question "${q}"` });
        seen.add(q.toLowerCase());
      });
    })
    .describe(
      `Suggested questions on the landing page; clicking one asks it. At most ${STARTER_QUESTIONS_MAX}, each up to ${STARTER_QUESTION_MAX_CHARS} characters. Empty = none shown.`,
    ),
  settings: OrgSettingsSchema.prefault({}),
});

const GoogleProviderSchema = z.strictObject({
  type: z.literal('google'),
  clientId: nonEmpty,
  clientSecretRef: SecretRefSchema,
});

/** Entra tenants that are multi-tenant endpoints (the GUID is the consumers tenant), lower-case. */
export const MULTI_TENANT_ENTRA_TENANTS = ['common', 'organizations', 'consumers', '9188040d-6c67-4c5b-b112-36a304b66dad'] as const;

const MicrosoftEntraIdProviderSchema = z.strictObject({
  type: z.literal('microsoft-entra-id'),
  clientId: nonEmpty,
  clientSecretRef: SecretRefSchema,
  tenantId: nonEmpty
    // Multi-tenant endpoints accept any tenant, whose admins can set any email claim.
    .refine((id) => !(MULTI_TENANT_ENTRA_TENANTS as readonly string[]).includes(id.toLowerCase()), 'A single tenant id, not "common", "organizations", "consumers" or the consumers tenant GUID')
    .describe('Entra ID (Azure AD) tenant id.'),
});

/**
 * The OIDC client secret goes to whatever token endpoint `issuer` names, and
 * the config picks the issuer, so as for llm.baseUrl it must be a secret saved
 * for it, or the deployment's own OIDC secret, never another env var. That one
 * is only sent to the deployment's AUTH_OIDC_ISSUER (configLoginProviders in
 * src/lib/auth/providers.ts; the schema can't see env).
 * Google's and Entra's endpoints are fixed, so their refs need no such rule.
 * Tightening only, so no ORG_CONFIG_SCHEMA_VERSION bump: a read leaves out a
 * stored method that breaks it (turnOffUnsafeSecretRefs in ./loader.ts).
 */
export function isOidcClientSecretRef(ref: string): boolean {
  return ref.startsWith('secret:') || isDeploymentOidcSecretRef(ref);
}

/** Whether `ref` names the deployment's own OIDC secret, env:AUTH_OIDC_SECRET. */
export function isDeploymentOidcSecretRef(ref: string): boolean {
  return ref.toUpperCase() === 'ENV:AUTH_OIDC_SECRET';
}

const OidcProviderSchema = z.strictObject({
  type: z.literal('oidc'),
  name: nonEmpty.optional().describe('Button label, e.g. "Okta".'),
  issuer: refuseUrlCredentials(z.url({ protocol: /^https$/ })).describe(`OIDC issuer URL. ${OUTBOUND_HOST_RULE} The endpoints its discovery document names are checked the same way.`),
  clientId: nonEmpty,
  clientSecretRef: SecretRefSchema.refine(isOidcClientSecretRef, {
    error: 'Must be a "secret:NAME" ref or env:AUTH_OIDC_SECRET: the secret is sent to the issuer this config names',
  }).describe('Secret reference: "secret:NAME", or "env:AUTH_OIDC_SECRET" when issuer is the deployment\'s AUTH_OIDC_ISSUER.'),
});

const TrustedHeaderProviderSchema = z.strictObject({
  type: z.literal('trusted-header').describe('Sign-in by an auth proxy header, restricted to allowedEmailDomains.'),
  emailHeader: nonEmpty
    .default('x-forwarded-email')
    .describe('Header carrying the authenticated email, set by an auth proxy (e.g. oauth2-proxy). Only safe when every request passes through that proxy, so it takes effect only when the deployment sets AUTH_TRUSTED_HEADER to the same header.'),
});

const EmailLinkProviderSchema = z.strictObject({
  type: z
    .literal('email-link')
    .describe('Sign-in by a single-use link emailed to the address, restricted to allowedEmailDomains. Sent by the transactional email sender (the email section, else the deployment\'s); offered only while one is configured.'),
});

const DevProviderSchema = z.strictObject({
  type: z.literal('dev').describe('Email-only sign-in with no password, restricted to allowedEmailDomains. Local development only: in production it takes effect only with AUTH_DEV_LOGIN=true.'),
});

const authProviderOptions = [
  GoogleProviderSchema,
  MicrosoftEntraIdProviderSchema,
  OidcProviderSchema,
  TrustedHeaderProviderSchema,
  EmailLinkProviderSchema,
  DevProviderSchema,
] as const;

const authProviderTypes = authProviderOptions.map((o) => o.shape.type.value).join(', ');

export const AuthProviderSchema = z.discriminatedUnion('type', authProviderOptions, {
  // Zod's default for an unmatched discriminator is a bare "Invalid input".
  error: (iss) => (iss.code === 'invalid_union' ? `Must be one of: ${authProviderTypes}` : undefined),
});

const AuthSectionSchema = z.strictObject({
  providers: z.array(AuthProviderSchema).default([]).describe('Sign-in methods, discriminated by "type". Only an owner of the org can change them.'),
});

// Credentials here must be "secret:NAME" refs: the config chooses the SMTP host
// they are sent to, so an env: ref could hand the deployment's env to any server.
const emailSecretRef = SecretRefSchema.refine((ref) => ref.startsWith('secret:'), 'Must be a "secret:NAME" ref');

// A host name only: a pasted smtp:// URL or user:pass@host would keep the password in org.yaml.
const SmtpHostSchema = serverHostSchema(
  'A host name or IP address only, without a scheme, user:password@, port or path: set port, and username with passwordRef (a "secret:NAME" ref) for the password',
);

// `host` is SmtpHostSchema on save, and as saved before it (StoredServerHostSchema) on a read of a stored version (loader.ts).
const emailSection = (host: typeof SmtpHostSchema | typeof StoredServerHostSchema) => z
  .strictObject({
    provider: z.enum(['resend', 'smtp']),
    from: z.email().describe('Sender address, on a domain with SPF and DKIM set up for the provider. The product name is the sender name.'),
    replyTo: z.email().optional(),
    resend: z
      .strictObject({ apiKeyRef: emailSecretRef.describe('Resend API key, as "secret:NAME".') })
      .optional()
      .describe('Required when provider is resend.'),
    smtp: z
      .strictObject({
        host: host.describe(`SMTP server: a host name or IP address only, no scheme, credentials, port or path. ${OUTBOUND_HOST_RULE}`),
        port: z.int().min(1).max(65535).default(587),
        secure: z.boolean().default(false).describe('TLS from the first byte (port 465). false = STARTTLS, required when username is set so the password never goes in clear.'),
        username: nonEmpty.optional(),
        passwordRef: emailSecretRef.optional().describe('SMTP password, as "secret:NAME". Set with username.'),
      })
      .refine((smtp) => (smtp.username === undefined) === (smtp.passwordRef === undefined), {
        path: ['passwordRef'],
        message: 'Set username and passwordRef together, or neither',
      })
      .optional()
      .describe('Required when provider is smtp.'),
  })
  .superRefine((email, ctx) => {
    if (!email[email.provider]) {
      ctx.addIssue({ code: 'custom', path: [email.provider], message: `Required when provider is ${email.provider}` });
    }
  });

const EmailSectionSchema = emailSection(SmtpHostSchema);

/** The section as a read of a stored version validates it (loader.ts). Saving takes the email section of OrgYamlSchema. */
export const StoredEmailSectionSchema = emailSection(StoredServerHostSchema);

const BrandingSectionSchema = z.strictObject({
  productName: nonEmpty.max(60, 'At most 60 characters').default('query.new').describe('Product name in page titles and prompts. The header shows the logo, or the Query logo without one.'),
  logoUrl: assetUrlOrUpload('logo').optional().describe('Header logo: an https URL, or "asset:logo" for the logo uploaded in Settings > Admin > Branding.'),
  faviconUrl: assetUrlOrUpload('favicon').optional().describe('Favicon: an https URL, or "asset:favicon" for the favicon uploaded in Settings > Admin > Branding.'),
  fontFamily: cssValue.optional().describe('CSS font-family for the UI. A font a user picks in Settings still wins.'),
  theme: z
    .strictObject({
      light: z.record(z.string().regex(/^[a-z0-9-]+$/), cssValue).optional(),
      dark: z.record(z.string().regex(/^[a-z0-9-]+$/), cssValue).optional(),
    })
    .optional()
    .describe('CSS custom-property overrides by name without "--", e.g. { light: { primary: "#0B5FFF" } }. Workflow apps get only literal values: one that uses var() themes query.new itself, not the apps.'),
  websiteUrl: refuseUrlCredentials(z.url({ protocol: /^https$/ }))
    .transform(normalizeHttpsUrl)
    .optional()
    .describe('Public product website, named in the User-Agent of web pages the agent fetches. Unset = no URL.'),
  chartPalette: z.array(cssValue).default([]).describe('Chart series colours (CSS colours). Empty = the built-in colour-blind-safe palette.'),
});

// The Snowflake settings live with the other engines' (src/lib/warehouse/settings/): a `connections`
// entry of type snowflake takes the same keys. `type` first, as before, so a parsed section's keys
// keep their order (warehouseConnectionId digests it).
const WarehouseSectionSchema = z.strictObject({
  type: z.literal('snowflake'),
  ...SnowflakeSettingsSchema.shape,
});

/** The section as a read of a stored version validates it (loader.ts), as for connections (StoredConnectionsSectionSchema). */
export const StoredWarehouseSectionSchema = z.strictObject({
  type: z.literal('snowflake'),
  ...StoredSnowflakeSettingsSchema.shape,
});

const CatalogSectionSchema = z.strictObject({
  answerSurface: z
    .strictObject({
      database: nonEmpty,
      defaultSchema: nonEmpty
        .optional()
        .describe(
          'Schema a bare table name resolves to when there is no warehouse section and SNOWFLAKE_DATABASE is unset. Defaults to the first of schemas.',
        ),
      schemas: z.array(nonEmpty).min(1).describe('Schemas the agent answers from.'),
    })
    .optional()
    .describe('Where published, reporting-grade tables live. Scope checks and certification both read this. On a Snowflake default connection, database and schemas are Snowflake names: a letter or _, then letters, digits, _ or $.'),
  dbtOnlyLayers: z
    .array(nonEmpty)
    .default([])
    .describe('Table-name prefixes of dbt models that are not materialized in the warehouse, e.g. ["stg_", "int_"].'),
  excludeSchemas: z.array(nonEmpty).default([]).describe('Schemas inside the answer-surface database that are not reporting data (sandboxes, snapshots, seeds).'),
  excludeSchemaPrefixes: z.array(nonEmpty).default([]).describe('Schema-name prefixes to exclude, e.g. ["DBT_"] for personal dbt dev schemas.'),
  calendarTable: nonEmpty.optional().describe('Fully qualified calendar/date dimension for business-day and fiscal questions.'),
  // What the agent prompts say about the catalog; each part is left out of the
  // prompts when unset.
  reportingSchemas: z
    .array(nonEmpty)
    .min(1)
    .optional()
    .describe(
      'Every reporting schema of the answer-surface database, in the order the agent prompts list them. Can be wider than answerSurface.schemas, which scope checks enumerate. Unset = answerSurface.schemas.',
    ),
  qualifiedNameExample: nonEmpty
    .regex(/^[^\s.]+\.[^\s.]+\.[^\s.]+$/, 'A database.schema.table name')
    .optional()
    .describe('A table outside the default schema, fully qualified. The prompts use it to show that a bare name only resolves in the default schema.'),
  intermediateSchemas: z
    .array(nonEmpty.regex(/^[^\s.]+\.[^\s.]+$/, 'A database.schema name'))
    .default([])
    .describe(
      'Schemas (database.schema) where dbt intermediate models are visible. Needs "int_" in dbtOnlyLayers. The prompts treat them as a starting point for definitions, never an answer surface.',
    ),
  excludeSchemaNotes: z
    .array(z.strictObject({ schema: nonEmpty, note: nonEmpty }))
    .default([])
    .describe('Why an excludeSchemas entry is not reporting data, and what to read instead. The certification reviewer is shown the note.'),
  dataFlow: nonEmpty.optional().describe('Plain-text lineage diagram, from the raw sources to the semantic layer, shown to the agent as written.'),
  joins: z
    .array(z.strictObject({ from: nonEmpty, to: nonEmpty }))
    .default([])
    .describe('Join keys between tables, e.g. from "dim_customers.user_id" to "dim_users.user_id".'),
  joinExamples: z
    .array(z.strictObject({ title: nonEmpty, sql: nonEmpty }))
    .default([])
    .describe('Known-good join SQL; the prompt shows each under its title.'),
  upstreamSources: z
    .array(z.strictObject({ name: nonEmpty, description: nonEmpty }))
    .default([])
    .describe('Systems the warehouse loads from and what each provides, e.g. Stripe: "subscriptions, customers, prices".'),
}).superRefine(refineCatalogNotes);

/** The top-level catalog's keys, in order: Make default puts the keys it moves back in this order (connection-yaml.ts). */
export const CATALOG_SECTION_KEYS = Object.keys(CatalogSectionSchema.shape);

const DoctrineSectionSchema = z.strictObject({
  defaultWindowDays: z.int().min(1).max(3650).default(30).describe('Window used when a question gives none (complete days ending yesterday).'),
});

// Unset = the platform default (src/lib/agent/org-run-limits.ts,
// src/lib/warehouse/warehouse-limits.ts). In an org other than the
// deployment's, a value can only tighten that default: the run limits protect
// capacity the orgs share, and the warehouse ones are a runaway guard on the
// org's own warehouse, so an org's own admin can't lift either. The monthly
// budgets have no default: unset is no budget, in any org.
const runLimit = z.int().min(1).optional();

export const LimitsSectionSchema = z.strictObject({
  maxConcurrentRuns: runLimit.describe(
    'Agent runs (chat, MCP, Slack, builder, certification) that may be running or queued at once across the org; a new one beyond it is refused. Unset = no limit in the deployment\'s own org (or RUN_LIMIT_MAX_CONCURRENT_RUNS), 5 in any other; there a higher value counts as 5.',
  ),
  maxRunsPerHour: runLimit.describe(
    'Agent runs the org may start in any rolling hour. Unset = no limit in the deployment\'s own org (or RUN_LIMIT_MAX_RUNS_PER_HOUR), 60 in any other; there a higher value counts as 60.',
  ),
  dailyLlmTokens: runLimit.describe(
    'LLM tokens (input, output, cache writes and reads, as on the Usage page) the org may use in any rolling 24 hours. Once used, new agent runs are refused and scheduled queries post to Slack without their AI summary; runs already going finish. Unset = no limit in the deployment\'s own org (or RUN_LIMIT_DAILY_LLM_TOKENS), 50000000 in any other; there a higher value counts as 50000000.',
  ),
  warehouseQueriesPerHour: runLimit.describe(
    'Warehouse queries (agent, dashboard refresh, scheduled queries, downloads, workflow apps; as in Query history) the org may run in any rolling hour; one beyond it is refused. A threshold alert still runs its check. Unset = no limit in the deployment\'s own org (or WAREHOUSE_LIMIT_QUERIES_PER_HOUR), 1000 in any other; there a higher value counts as 1000.',
  ),
  warehouseQuerySecondsPerDay: runLimit.describe(
    'Seconds of warehouse query time (the sum of Query history durations, a proxy for compute cost) the org may use in any rolling 24 hours; once used, further queries are refused as for warehouseQueriesPerHour. This is an approximate guard: in-flight queries and queries running in other replicas can overshoot the threshold before it is enforced; it does not cancel running queries or guarantee a hard spend limit. Unset = no limit in the deployment\'s own org (or WAREHOUSE_LIMIT_QUERY_SECONDS_PER_DAY), 14400 (4 hours) in any other; there a higher value counts as 14400.',
  ),
  monthlyLlmTokens: runLimit.describe(
    'LLM tokens (counted as for dailyLlmTokens) the org may use in a calendar month (UTC). Once used, new agent runs are refused and scheduled queries post to Slack without their AI summary until the 1st of the next month (UTC); runs already going finish. Unset = no monthly budget, in any org, unless a platform admin sets one.',
  ),
  warehouseQuerySecondsPerMonth: runLimit.describe(
    'Seconds of warehouse query time (counted as for warehouseQuerySecondsPerDay) the org may use in a calendar month (UTC). Once used, further queries and new agent runs are refused until the 1st of the next month (UTC). Counts every query of the month, those retention.queryHistoryDays has since purged from Query history included. Approximate, as for warehouseQuerySecondsPerDay. Unset = no monthly budget, in any org, unless a platform admin sets one.',
  ),
});

const LlmModelSchema = z.strictObject({
  id: nonEmpty.describe('Catalog id: what the picker, stored selections and defaultModel/fastModel/judgeModel name, and the model id sent unless model is set, e.g. "claude-opus-5-5". Can\'t be the model of another entry that runs on a provider other than bedrock.'),
  model: nonEmpty.optional().describe('Model id sent to the provider. Unset = id. Lets two entries offer the same model through two providers.'),
  provider: nonEmpty.optional().describe('The llm.providers[].id that serves this model. Unset = the top-level provider.'),
  label: nonEmpty.optional().describe('Name in the model picker.'),
  description: nonEmpty.optional(),
  adminOnly: z.boolean().default(false).describe('Only admins may select it.'),
  enabled: z.boolean().default(true).describe('Off = offered to no one. The default model runs regardless.'),
  workspaceId: nonEmpty.optional().describe('Bedrock project for this model, sent as the anthropic-workspace-id header. On Bedrock, claude-fable-5 is unavailable without one (it requires 30-day data retention).'),
  fallbacks: z
    .array(nonEmpty)
    .optional()
    .describe('Other llm.models[].id entries to try, in order, when this model\'s provider fails. Helper calls fail over on a connection error, timeout, 429, 5xx or overloaded. Agent runs fail over on any provider error before anything has streamed (a 400 or 401 included), except a context-window overflow. A run that falls back stays on the fallback for the rest of the run.'),
});

const LLM_PROVIDERS = ['anthropic', 'bedrock', 'bolt', 'openai', 'openrouter'] as const;

// Where requests go and with which key: the top-level provider and each llm.providers[] entry.
const llmEndpointFields = {
  provider: z
    .enum(LLM_PROVIDERS)
    .default('anthropic')
    .describe('anthropic: the Anthropic Messages API. bedrock: Claude on Amazon Bedrock. bolt: Bolt\'s inference gateway. openai: any OpenAI-compatible Chat Completions endpoint at baseUrl. openrouter: OpenRouter, with its model slugs (anthropic/claude-opus-5.5).'),
  apiKeyRef: SecretRefSchema.optional().describe(`Anthropic API key, Bedrock API key, Bolt API token, OpenAI-compatible or OpenRouter API key. Unset = env:ANTHROPIC_API_KEY, env:AWS_BEARER_TOKEN_BEDROCK for bedrock, env:OPENAI_API_KEY for openai or env:OPENROUTER_API_KEY for openrouter, in the deployment's own org only; every other org must set a "secret:NAME" ref. Required, and must be a "secret:NAME" ref, for bolt (a Bolt API token with the inference scope; the deployment has no Bolt key) and when baseUrl is not on ${FIRST_PARTY_LLM_HOSTS}.`),
  // Interpolated into the default endpoint's hostname, which receives the API key.
  region: z
    .string()
    .regex(AWS_REGION_PATTERN, 'An AWS region such as "us-east-1"')
    .optional()
    .describe('Bedrock region of the default base URL. Unset = "us-east-1".'),
  baseUrl: refuseUrlCredentials(z.url({ protocol: /^https$/ }))
    .optional()
    .describe(`Override the API base URL: without /v1/messages, or for openai and openrouter without /chat/completions (usually ending in /v1). Unset = api.anthropic.com, for bedrock the Mantle endpoint of region (bedrock-runtime with an inferenceProfile), for bolt https://bolt.new/api/inference, for openai https://api.openai.com/v1, for openrouter https://openrouter.ai/api/v1. A host other than ${FIRST_PARTY_LLM_HOSTS} needs an explicit "secret:NAME" apiKeyRef: the deployment's env key is never sent there. Such a host is also subject to the host policy: ${OUTBOUND_HOST_RULE}`),
  inferenceProfile: z
    .string()
    .regex(/^[a-z]{2,8}$/, 'A Bedrock geo/global profile such as "global" or "us"')
    .optional()
    .describe('Bedrock cross-region inference profile.'),
};

type LlmEndpointFields = { provider: (typeof LLM_PROVIDERS)[number]; apiKeyRef?: string; baseUrl?: string };

// Bolt authenticates with a token minted for this org: the deployment has no
// Bolt key, and its Anthropic or Bedrock key must never reach Bolt. One issue
// per key, so this one stands in for the off-host rule.
// zod still runs this refine when baseUrl failed z.url(); that issue is already reported.
function checkEndpointKey(endpoint: LlmEndpointFields, ctx: z.RefinementCtx, prefix: PropertyKey[] = []) {
  if (endpoint.provider === 'bolt' && !endpoint.apiKeyRef?.startsWith('secret:')) {
    ctx.addIssue({
      code: 'custom',
      path: [...prefix, 'apiKeyRef'],
      message: 'Must be set to a "secret:NAME" ref for bolt: a Bolt API token saved as an org secret. The deployment has no Bolt key',
    });
  } else if (endpoint.baseUrl && URL.canParse(endpoint.baseUrl) && !isFirstPartyLlmHost(endpoint.baseUrl) && !endpoint.apiKeyRef?.startsWith('secret:')) {
    ctx.addIssue({
      code: 'custom',
      path: [...prefix, 'apiKeyRef'],
      message: `Must be set to a "secret:NAME" ref when baseUrl is not on ${FIRST_PARTY_LLM_HOSTS} (${new URL(endpoint.baseUrl).hostname}); the deployment's env key is never sent to another host`,
    });
  }
}

const LlmProviderEntrySchema = z.strictObject({
  id: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{0,39}$/, 'Lowercase letters, digits and dashes, e.g. "bedrock-us"')
    .describe('Name llm.models[].provider uses for this provider.'),
  ...llmEndpointFields,
});

const LlmSectionSchema = z
  .strictObject({
    ...llmEndpointFields,
    providers: z
      .array(LlmProviderEntrySchema)
      .optional()
      .describe('More providers besides the top-level one, each with its own endpoint and key. A model runs on one through llm.models[].provider. Unset = the top-level provider serves every model.'),
    models: z.array(LlmModelSchema).default([]).describe('Models users may select. Unset = only defaultModel.'),
    defaultModel: nonEmpty.describe('Model every run uses unless the user picks another: an llm.models[].id when models are listed. Bolt takes a tier alias (standard, max or forge), not a model id, here and in every model setting.'),
    fastModel: nonEmpty.optional().describe('Model for lightweight helper calls (classifier, memory, research, Slack summaries): an llm.models[].id runs on its provider, any other id on the top-level provider. Unset = claude-haiku-4-5, standard for bolt, or defaultModel for openai and openrouter.'),
    judgeModel: nonEmpty.optional().describe('Model for grading calls (time-saved judge, scheduled-report summaries with instructions), resolved like fastModel. Unset = claude-sonnet-4-6, standard for bolt, or defaultModel for openai and openrouter.'),
  })
  .superRefine((llm, ctx) => {
    const ids = llm.models.map((m) => m.id);
    if (ids.length > 0 && !ids.includes(llm.defaultModel)) {
      ctx.addIssue({ code: 'custom', path: ['defaultModel'], message: 'Must be one of llm.models[].id' });
    }
    addDuplicateIssues(ids, 'id', ctx, ['models']);
    // Usage rows record a catalog id (helper calls) or a sent id (agent turns), and
    // pricing tells the provider from it: an id another entry sends would be both.
    // Bedrock sends its model with an `anthropic.` prefix, so only other providers collide.
    const kindOf = (m: { provider?: string }) => (m.provider === undefined ? llm.provider : llm.providers?.find((p) => p.id === m.provider)?.provider);
    llm.models.forEach((m, i) => {
      const j = llm.models.findIndex((other, k) => k !== i && other.model === m.id && kindOf(other) !== undefined && kindOf(other) !== 'bedrock');
      if (j >= 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['models', i, 'id'],
          message: `"${m.id}" is the model llm.models[${j}] ("${llm.models[j].id}") sends, so usage recorded as "${m.id}" couldn't be told apart and priced by the provider that served it. Give this entry another id`,
        });
      }
    });
    const providers = llm.providers ?? [];
    addDuplicateIssues(providers.map((p) => p.id), 'id', ctx, ['providers']);
    checkEndpointKey(llm, ctx);
    providers.forEach((p, i) => checkEndpointKey(p, ctx, ['providers', i]));
    const providerIds = new Set(providers.map((p) => p.id));
    llm.models.forEach((m, i) => {
      if (m.provider !== undefined && !providerIds.has(m.provider)) {
        ctx.addIssue({ code: 'custom', path: ['models', i, 'provider'], message: `Must be one of llm.providers[].id; there is no provider "${m.provider}"` });
      }
      const fallbacks = m.fallbacks ?? [];
      fallbacks.forEach((f, j) => {
        const path = ['models', i, 'fallbacks', j];
        if (f === m.id) ctx.addIssue({ code: 'custom', path, message: 'A model can\'t fall back to itself' });
        else if (!ids.includes(f)) ctx.addIssue({ code: 'custom', path, message: `Must be one of llm.models[].id; there is no model "${f}"` });
        else if (fallbacks.indexOf(f) !== j) ctx.addIssue({ code: 'custom', path, message: `Duplicate fallback "${f}"` });
      });
    });
  });

// Neither segment may be "." or "..": fetch would normalise them away, so a
// listed "./acme" plus a path of "contents/x" would read the repo acme/contents.
const githubRepo = z.string().regex(/^(?!\.{1,2}\/)[\w.-]+\/(?!\.{1,2}$)[\w.-]+$/, 'GitHub "owner/name"');

const DbtIntegrationSchema = z
  .strictObject({
    enabled: enabledFlag,
    repo: githubRepo.optional().describe('GitHub repo holding the dbt project. Required when enabled.'),
    root: nonEmpty.optional().describe('Path of the dbt project inside the repo, e.g. "dbt_project/".'),
    metricsDocPath: nonEmpty.optional().describe('Path of the metrics definitions doc inside the repo.'),
    manifestPath: nonEmpty
      .optional()
      .describe('Path of a dbt manifest.json inside the repo, for the onboarding drafter (unset = target/manifest.json under root) and, when set, the get_model_lineage tool.'),
    manifestArtifact: z
      .string()
      .regex(/^[^/\\:*?"<>|\r\n]+$/, 'A GitHub Actions artifact name, e.g. "dbt-prod-manifest"')
      .max(256)
      .optional()
      .describe('Name of a GitHub Actions artifact in the repo that holds manifest.json, e.g. one a dbt CI workflow uploads with actions/upload-artifact. The newest unexpired one uploaded by a workflow run on the default branch of the repo (not another branch, not a fork; looked for in the newest 500 artifacts of that name) feeds get_model_lineage and the upstream check of check_data_availability, ahead of manifestPath. Needs the GitHub App (or token) to have Actions: read.'),
    metricsDocCoreSections: z
      .array(nonEmpty)
      .default([])
      .describe('Headings of the metrics doc sections every get_metrics_docs answer scoped to topics includes, e.g. how to read the doc and which table serves which metric. Matched ignoring case, backticks and leading section numbers. Empty = only the sections matching the topics.'),
    metricsDocCovers: z
      .array(nonEmpty)
      .default([])
      .describe('What the metrics doc covers, listed in the get_metrics_docs tool description, e.g. ["revenue (ARR, MRR)", "active users"]. Empty = a description that names no metrics.'),
    appId: githubId.optional().describe('GitHub App id (App auth).'),
    installationId: githubId.optional().describe('GitHub App installation id; looked up from the repo when unset.'),
    privateKeyRef: SecretRefSchema.optional().describe('GitHub App private key (App auth): the PEM, or the PEM base64-encoded as GITHUB_APP_PRIVATE_KEY holds it.'),
    tokenRef: SecretRefSchema.optional().describe('GitHub personal access token (fallback auth).'),
  })
  .superRefine((dbt, ctx) => {
    requireWhenEnabled<typeof dbt>(['repo'])(dbt, ctx);
    if (dbt.enabled && !dbt.tokenRef && !(dbt.appId && dbt.privateKeyRef)) {
      ctx.addIssue({ code: 'custom', path: ['tokenRef'], message: 'Set tokenRef, or appId and privateKeyRef' });
    }
  });

// The token may reach more than `repos` (an App installed on every repo, a
// PAT with its owner's access); the tools read only the listed repos
// (src/lib/agent/tools/github-repos.ts), so the list itself is the boundary.
const GithubIntegrationSchema = z
  .strictObject({
    enabled: enabledFlag,
    repos: z
      .array(githubRepo)
      .default([])
      .describe('Repos the GitHub tools may read, as "owner/name". Required when enabled. The tools read only these, whatever else the token can reach.'),
    appId: githubId.optional().describe('GitHub App id (App auth, preferred): an App the organization owns, installed on these repos with Contents: read.'),
    installationId: githubId.optional().describe('GitHub App installation id; looked up from each repo\'s owner when unset.'),
    privateKeyRef: SecretRefSchema.optional().describe('GitHub App private key (App auth): the PEM, or the PEM base64-encoded.'),
    tokenRef: SecretRefSchema.optional().describe('GitHub personal access token (fallback auth). Prefer a fine-grained token with the organization as resource owner, limited to these repos, with read-only Contents.'),
  })
  .superRefine((github, ctx) => {
    requireWhenEnabled<typeof github>(['repos'])(github, ctx);
    const seen = new Set<string>();
    github.repos.forEach((repo, i) => {
      // GitHub owner and repo names are case-insensitive.
      if (seen.has(repo.toLowerCase())) ctx.addIssue({ code: 'custom', path: ['repos', i], message: `Duplicate repo "${repo}"` });
      seen.add(repo.toLowerCase());
    });
    if (github.enabled && !github.tokenRef && !(github.appId && github.privateKeyRef)) {
      ctx.addIssue({ code: 'custom', path: ['tokenRef'], message: 'Set tokenRef, or appId and privateKeyRef' });
    }
  });

/** The teams integrations.linear.allowedTeamKeys restricts reads to; [] = every team, which ["*"] alone also means (as in LINEAR_ALLOWED_TEAM_KEYS). */
export function linearReadTeams(allowedTeamKeys: string[]): string[] {
  // Only a lone "*" opens every team, as the env var's exact match does: a "*" appended to a real list must not lift its restriction.
  return allowedTeamKeys.length === 1 && allowedTeamKeys[0] === '*' ? [] : allowedTeamKeys;
}

const LinearIntegrationSchema = z
  .strictObject({
    enabled: enabledFlag,
    apiKeyRef: SecretRefSchema.optional().describe('Required when enabled.'),
    allowedTeamKeys: z
      .array(nonEmpty)
      .default([])
      .describe('Team keys the read tools may see. Empty (or ["*"]) = every team the key can read.'),
    enableDataRequests: z.boolean().default(false).describe('Let the agent file data requests as Linear issues.'),
    requestTeamKey: nonEmpty.optional().describe('Team data requests are filed into. Required when enableDataRequests.'),
    requestLabel: nonEmpty.optional().describe('Label put on filed requests (must already exist). Required when enableDataRequests.'),
  })
  .superRefine((linear, ctx) => {
    requireWhenEnabled<typeof linear>(['apiKeyRef'])(linear, ctx);
    if (linear.enabled && linear.enableDataRequests) {
      requireWhenEnabled<typeof linear>(['requestTeamKey', 'requestLabel'], 'Required when enableDataRequests is true')(linear, ctx);
    }
  });

const SentryIntegrationSchema = z
  .strictObject({
    enabled: enabledFlag,
    tokenRef: SecretRefSchema.optional().describe('Required when enabled. Must be a "secret:NAME" ref when apiUrl is not on sentry.io.'),
    orgSlug: nonEmpty.optional().describe('Required when enabled.'),
    apiUrl: refuseUrlCredentials(z.url({ protocol: /^https$/ })).optional().describe(`Sentry API base, e.g. "https://us.sentry.io/api/0". ${OUTBOUND_HOST_RULE}`),
    projectHints: z.array(nonEmpty).default([]).describe('Project slugs suggested to the agent.'),
  })
  .superRefine((sentry, ctx) => {
    requireWhenEnabled<typeof sentry>(['tokenRef', 'orgSlug'])(sentry, ctx);
    requireSecretRefOffHost(sentry.apiUrl, sentry.tokenRef, 'tokenRef', isSentryHost, 'sentry.io', ctx);
  });

const FrontIntegrationSchema = z
  .strictObject({
    enabled: enabledFlag,
    tokenRef: SecretRefSchema.optional().describe('Required when enabled.'),
    inboxIds: z.array(nonEmpty).default([]).describe('Inboxes the tools read, e.g. ["inb_abc12"]. Required when enabled.'),
    inboxLabel: nonEmpty.optional().describe('How the agent refers to these inboxes, e.g. "Support".'),
    minRequestSpacingMs: z.int().min(0).optional().describe('Minimum gap between API calls, to fit the Front plan rate limit.'),
  })
  .superRefine(requireWhenEnabled(['tokenRef', 'inboxIds']));

const MintlifyIntegrationSchema = z
  .strictObject({
    enabled: enabledFlag,
    tokenRef: SecretRefSchema.optional().describe('Required when enabled.'),
    projectId: nonEmpty.optional().describe('Required when enabled, unless projectIdRef is set.'),
    // For an install that keeps the project id only in its secret manager.
    projectIdRef: SecretRefSchema.optional().describe('Where to read the project id instead of projectId, e.g. "env:MINTLIFY_PRODUCT_ID".'),
  })
  .superRefine((mintlify, ctx) => {
    requireWhenEnabled<typeof mintlify>(['tokenRef'])(mintlify, ctx);
    if (mintlify.projectId && mintlify.projectIdRef) {
      ctx.addIssue({ code: 'custom', path: ['projectIdRef'], message: 'Set projectId or projectIdRef, not both' });
    } else if (mintlify.enabled && !mintlify.projectId && !mintlify.projectIdRef) {
      ctx.addIssue({ code: 'custom', path: ['projectId'], message: 'Set projectId or projectIdRef' });
    }
  });

const IncidentIoIntegrationSchema = z
  .strictObject({
    enabled: enabledFlag,
    apiKeyRef: SecretRefSchema.optional().describe('Required when enabled. Must be a "secret:NAME" ref when apiUrl is not api.incident.io.'),
    apiUrl: refuseUrlCredentials(z.url({ protocol: /^https$/ })).optional().describe(`incident.io API base. Unset = "https://api.incident.io". ${OUTBOUND_HOST_RULE}`),
  })
  .superRefine((incidentIo, ctx) => {
    requireWhenEnabled<typeof incidentIo>(['apiKeyRef'])(incidentIo, ctx);
    requireSecretRefOffHost(incidentIo.apiUrl, incidentIo.apiKeyRef, 'apiKeyRef', isIncidentIoHost, 'api.incident.io', ctx);
  });

const StripeIntegrationSchema = z
  .strictObject({
    enabled: enabledFlag,
    apiKeyRef: SecretRefSchema.optional().describe('Required when enabled. A Stripe restricted key (rk_…) with read-only permissions; a secret key (sk_…) is refused when the tools run.'),
  })
  .superRefine(requireWhenEnabled(['apiKeyRef']));

const SlackIntegrationSchema = z
  .strictObject({
    enabled: enabledFlag,
    botTokenRef: SecretRefSchema.optional().describe(
      'Required when enabled. The Slack app\'s Bot User OAuth Token ("xoxb-…", OAuth & Permissions). Bot scopes: chat:write, chat:write.public, im:write, files:write, channels:read, groups:read, channels:history, groups:history, users:read, users:read.email.',
    ),
    signingSecretRef: SecretRefSchema.optional().describe(
      'Required when enabled. The Slack app\'s Signing Secret (Basic Information → App Credentials). In Event Subscriptions, set the Request URL to <app URL>/api/slack/webhook/<org id> (shown on Settings → Admin → Connectors) and subscribe to the bot events message.channels and message.groups. Whoever holds it can sign a Slack event as any org member and run the agent as them, so guard it like an admin credential.',
    ),
    dataTeamChannelId: z
      .string()
      .trim()
      .regex(/^[CG][A-Z0-9]{8,30}$/, 'A Slack channel ID: "C" or "G", then at least 8 capital letters and digits')
      .optional()
      .describe(
        'The channel "Ask Data Team" under a chat answer posts to: its channel ID ("C…", at the bottom of the channel\'s details in Slack), not its name. Set with dataTeamChannelName. Unset = no button. Anyone in the org can post there through it, in the channel or not; invite the app to a private channel. The post links to the conversation, which opens only for people who can view it (see org.settings.sessionsDefaultVisibility).',
      ),
    dataTeamChannelName: z
      .string()
      .trim()
      .regex(/^[^\s#]\S{0,79}$/, 'A channel name without the "#": up to 80 characters, no spaces')
      .optional()
      .describe('That channel\'s name without the "#", as the button shows it. Set with dataTeamChannelId.'),
  })
  .superRefine((slack, ctx) => {
    requireWhenEnabled<typeof slack>(['botTokenRef', 'signingSecretRef'])(slack, ctx);
    // The id is where the post goes and the name is what the button says: one without the other is neither.
    const { dataTeamChannelId: id, dataTeamChannelName: name } = slack;
    if ((id === undefined) !== (name === undefined)) {
      ctx.addIssue({
        code: 'custom',
        path: [id === undefined ? 'dataTeamChannelId' : 'dataTeamChannelName'],
        message: 'Set dataTeamChannelId and dataTeamChannelName together, or neither',
      });
    }
  });

const BoltIntegrationSchema = z.strictObject({
  enabled: enabledFlag,
  allowWrites: z
    .boolean()
    .optional()
    .describe(
      "Also give the agent Bolt's tools that change projects (create, publish), in web chat only. Off or unset: only the tools Bolt marks read-only. They act as the connecting admin's Bolt account, in runs that read text outsiders wrote (emails, issues), so an injected instruction could publish data.",
    ),
  allowSlackAndMcp: z
    .boolean()
    .optional()
    .describe("Also give Slack and MCP (/mcp) runs Bolt's read-only tools, as the connecting admin's Bolt account for anyone who can start them. Off or unset: web chat only. Write tools stay web chat only either way."),
});

// Headers the MCP transport sets itself, or that would change what the request is.
const RESERVED_MCP_AUTH_HEADERS = new Set(['host', 'content-length', 'content-type', 'accept', 'connection', 'transfer-encoding', 'cookie', 'mcp-session-id', 'mcp-protocol-version', 'last-event-id']);

const McpServerSchema = z
  .strictObject({
    name: nonEmpty
      .max(60)
      .describe('Any name, shown in Settings and to the agent. Its letters and digits name the tools: mcp_<slug>_<tool>, e.g. "Acme Docs" gives mcp_acmedocs_search. Renaming a server renames its tools.'),
    url: refuseUrlCredentials(z.url({ protocol: /^https$/ })).describe(`The server's Streamable HTTP endpoint, e.g. "https://mcp.example.com/mcp". ${OUTBOUND_HOST_RULE} Redirects are refused.`),
    enabled: enabledFlag,
    tokenRef: SecretRefSchema.optional().describe('Must be a "secret:NAME" ref. Sent as "Authorization: Bearer <value>", or as the value of authHeader when set. Unset: no credential is sent.'),
    authHeader: z
      .string()
      .regex(/^[A-Za-z0-9-]+$/, 'Must be a header name: letters, digits and "-"')
      .refine((h) => !RESERVED_MCP_AUTH_HEADERS.has(h.toLowerCase()), 'This header is set by the MCP transport')
      .optional()
      .describe('Header that carries tokenRef\'s value as is, e.g. "X-API-Key". Unset: Authorization: Bearer.'),
    allowWrites: z
      .boolean()
      .optional()
      .describe("Also give the agent this server's tools that don't declare readOnlyHint, in web chat only. Off or unset: only read-only tools. They act with tokenRef's credential, in runs that read text outsiders wrote (emails, issues), so an injected instruction could change or send data."),
    allowSlackAndMcp: z
      .boolean()
      .optional()
      .describe("Also give Slack and MCP (/mcp) runs this server's read-only tools, with tokenRef's credential, for anyone who can start them. Off or unset: web chat only. Write tools stay web chat only either way."),
  })
  .superRefine((server, ctx) => {
    if (!mcpServerSlug(server.name)) ctx.addIssue({ code: 'custom', path: ['name'], message: 'Must contain a letter or digit' });
    // Sent to a host an admin picks: never one of the deployment's env vars.
    if (server.tokenRef && !server.tokenRef.startsWith('secret:')) ctx.addIssue({ code: 'custom', path: ['tokenRef'], message: 'Must be a "secret:NAME" ref: a token saved as an org secret' });
    if (server.authHeader && !server.tokenRef) ctx.addIssue({ code: 'custom', path: ['authHeader'], message: 'Needs tokenRef' });
  });

const McpIntegrationSchema = z
  .strictObject({
    enabled: enabledFlag,
    servers: z.array(McpServerSchema).max(MAX_MCP_SERVERS).default([]).describe(`MCP servers whose tools the agent gets, at most ${MAX_MCP_SERVERS}. Required when enabled.`),
  })
  .superRefine((mcp, ctx) => {
    requireWhenEnabled<typeof mcp>(['servers'])(mcp, ctx);
    const seen = new Map<string, number>();
    mcp.servers.forEach((server, i) => {
      const slug = mcpServerSlug(server.name);
      if (!slug) return;
      const first = seen.get(slug);
      if (first !== undefined) ctx.addIssue({ code: 'custom', path: ['servers', i, 'name'], message: `Names the same tools as servers[${first}] (mcp_${slug}_*): pick a name with other letters or digits` });
      else seen.set(slug, i);
    });
  });

/** What a pack's integration schemas are built from (PackIntegration.schema in src/lib/agent/connectors/pack.ts). */
export const INTEGRATION_SCHEMA_KIT = { z, enabledFlag, nonEmpty, SecretRefSchema, requireWhenEnabled, OUTBOUND_HOST_RULE };
export type IntegrationSchemaKit = typeof INTEGRATION_SCHEMA_KIT;

/**
 * What the build's org pack integrations parse to, by key: each pack adds its
 * own with `declare module '@/lib/org-config/schema' { interface PackIntegrationSettings { ... } }`.
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type -- extended by the packs
export interface PackIntegrationSettings {}

/** The org pack's integrations (#org-pack/connector-config), by key. */
export const PACK_INTEGRATIONS = PACK_CONNECTOR_CONFIG.integrations;

// packOnly: left out of the org config docs Settings serves (scripts/gen-org-config-docs.mjs).
const PACK_INTEGRATION_SCHEMAS = Object.fromEntries(
  Object.entries(PACK_INTEGRATIONS).map(([key, integration]) => [
    key,
    integration.schema(INTEGRATION_SCHEMA_KIT).optional().meta({ description: integration.docs, packOnly: true }),
  ]),
) as unknown as { [K in keyof PackIntegrationSettings]: z.ZodOptional<z.ZodType<PackIntegrationSettings[K]>> };

const IntegrationsSectionSchema = z.strictObject({
  dbt: DbtIntegrationSchema.optional(),
  github: GithubIntegrationSchema.optional().describe('Read-only access for the agent to more GitHub repos than the dbt project (application code, event tracking). Absent: off, with no env fallback.'),
  linear: LinearIntegrationSchema.optional(),
  sentry: SentryIntegrationSchema.optional(),
  front: FrontIntegrationSchema.optional(),
  mintlify: MintlifyIntegrationSchema.optional(),
  incidentIo: IncidentIoIntegrationSchema.optional(),
  stripe: StripeIntegrationSchema.optional().describe('Read-only Stripe: coupon settings and discount end dates, which the warehouse does not carry. Absent: off; with no stored config, the deployment\'s own org uses STRIPE_RESTRICTED_KEY.'),
  bolt: BoltIntegrationSchema.optional().describe("Bolt projects, through Bolt's MCP server (https://bolt.new/mcp), as the agent's bolt_* tools. Connected with OAuth by an admin under Settings → Admin → Connectors (Connect Bolt), which adds this section; the tokens are stored as the org secret BOLT_MCP_OAUTH.<org id>. Absent: off, with no env fallback."),
  mcp: McpIntegrationSchema.optional().describe("Any MCP servers over Streamable HTTP (https), each named by the admin, as the agent's mcp_<slug>_* tools: listed from the server's tools/list in each web chat run. No auth, or a token from an org secret; OAuth servers are not supported here. Absent: off, with no env fallback."),
  slack: SlackIntegrationSchema.optional().describe("The org's own Slack app (scheduled posts, DMs, thread replies). Absent: the deployment's own org uses SLACK_BOT_TOKEN and SLACK_SIGNING_SECRET, any other org has no Slack. Saved but disabled turns Slack off for the deployment's org too, with no env fallback."),
  ...PACK_INTEGRATION_SCHEMAS,
});

const DismissedChangeSchema = z.strictObject({
  // Not trimmed: it is matched exactly against the refresh's ids, which can carry quoted names with spaces.
  id: z.string().min(1).describe('The proposal, as the refresh names it, e.g. "semantic.yaml:cubes+ANALYTICS.MARTS.SV_RENTALS".'),
  label: nonEmpty.describe('What it proposed, as the review showed it.'),
  value: z
    .unknown()
    .optional()
    .describe(
      'For a proposal that sets a value (a description, the calendar table): the value dismissed. A different value is proposed again, unless the LLM drafted it. For a routing rule: the rule; a rule preferring the same table is not proposed again, however worded.',
    ),
});

const OnboardingSectionSchema = z.strictObject({
  dismissedChanges: z
    .array(DismissedChangeSchema)
    .default([])
    .describe(
      'Refresh proposals an admin left out when saving a refresh (Settings → Draft org config): later refreshes do not propose them again. Bring them back under Dismissed proposals there.',
    ),
});

const RetentionSectionSchema = z.strictObject({
  queryHistoryDays: z
    .int()
    .min(RETENTION_DAYS.queryHistory.min)
    .max(RETENTION_DAYS.queryHistory.max)
    .default(RETENTION_DAYS.queryHistory.default)
    .describe(`Days a warehouse query stays in Settings → Admin → Query history, SQL text included, before the hourly purge deletes it. Eval runs, their results (answers and SQL included) and their cases' chats are kept as long. ${RETENTION_DAYS.queryHistory.min} to ${RETENTION_DAYS.queryHistory.max}.`),
  auditLogDays: z
    .int()
    .min(RETENTION_DAYS.auditLog.min)
    .max(RETENTION_DAYS.auditLog.max)
    .default(RETENTION_DAYS.auditLog.default)
    .describe(`Days an audit event stays in Settings → Admin → Audit log before the hourly purge deletes it. ${RETENTION_DAYS.auditLog.min} to ${RETENTION_DAYS.auditLog.max}.`),
});

/** The org roles a tableAccess rule can name: src/lib/db/schema.ts's PROFILE_ROLES (table-access.ts checks they agree). */
export const TABLE_ACCESS_ROLES = ['owner', 'admin', 'member'] as const;

const TablePatternSchema = z
  .string()
  .trim()
  .refine((pattern) => parseTablePattern(pattern) !== null, {
    message: 'Must be DATABASE.SCHEMA.TABLE, SCHEMA.TABLE or TABLE: names with * wildcards, or a "quoted" name matched exactly as written',
  });

const TableAccessRuleSchema = z
  .strictObject({
    roles: z
      .array(z.enum(TABLE_ACCESS_ROLES))
      .min(1)
      .describe('The org roles this rule restricts. A query run for no one with a role in the org (a scheduled query whose owner has left it or is disabled, a run with no user) gets every rule.'),
    connections: z
      .array(z.string().trim().regex(CONNECTION_ID_PATTERN, 'Must be a connection id, e.g. warehouse'))
      .min(1)
      .optional()
      .describe('Connection ids the rule applies on. Unset = every connection.'),
    allow: z
      .array(TablePatternSchema)
      .min(1)
      .optional()
      .describe(
        'The only tables these roles may read on those connections, as table patterns: DATABASE.SCHEMA.TABLE, SCHEMA.TABLE or TABLE (parts left out on the left match anything), * matching any characters within a part, a "quoted" part matching exactly as written. Unset = any table the deny list leaves.',
      ),
    deny: z.array(TablePatternSchema).default([]).describe('Tables these roles may not read on those connections, even where allow matches them: table patterns as for allow, matched in any case.'),
  })
  .refine((rule) => rule.allow !== undefined || rule.deny.length > 0, { message: 'Set allow, deny or both' });

const TableAccessSectionSchema = z.strictObject({
  rules: z
    .array(TableAccessRuleSchema)
    .default([])
    .describe(
      'Every rule whose roles and connections match a query must let it read each table it names, or it is refused before it reaches the database, with the table and role in the reason. No rules = no restriction.',
    ),
});

export type TableAccessSection = z.infer<typeof TableAccessSectionSchema>;

// Every sign-in method is gated on the domain list, so a provider without one
// admits nobody (and dev / trusted-header would otherwise take any email).
function requireDomainsForProviders(
  yaml: { org: { allowedEmailDomains: string[] }; auth: { providers: { type: string }[] } },
  ctx: z.RefinementCtx,
): void {
  if (yaml.org.allowedEmailDomains.length > 0) return;
  yaml.auth.providers.forEach((provider, i) => {
    ctx.addIssue({ code: 'custom', path: ['auth', 'providers', i, 'type'], message: `${provider.type} sign-in requires org.allowedEmailDomains` });
  });
}

export const OrgYamlSchema = z.strictObject({
  org: OrgSectionSchema.prefault({}).describe('Identity and access.'),
  auth: AuthSectionSchema.prefault({}).describe('Sign-in.'),
  branding: BrandingSectionSchema.prefault({}),
  connections: ConnectionsSectionSchema.optional().describe(
    'The databases the org connects, by id: a lowercase slug, fixed once saved because saved SQL and query history name it: a save that drops, renames, disables or changes the type of an id saved SQL still runs on is refused, with how much uses it. Each entry is type, label, description, default, enabled, healthCheck, controlPlane and answerCatalog plus its engine\'s settings, as below. Replaces warehouse, which reads as the one connection "warehouse": set one or the other. The agent\'s SQL tools run on every enabled connection, of any engine. Saved SQL (dashboards, scheduled queries, workflow apps, downloads, re-run charts) runs on the connection it was saved on, else the default, of any engine.',
  ),
  warehouse: WarehouseSectionSchema.optional().describe(
    'Warehouse connection the SQL tools run on; changes apply on the next query. Unset = the SNOWFLAKE_* environment variables (migration fallback); with neither, no SQL tools.',
  ),
  catalog: CatalogSectionSchema.prefault({}).describe(
    "Which warehouse objects the agent answers from, on the default connection. Another connection's are its connections.<id>.answerCatalog.",
  ),
  doctrine: DoctrineSectionSchema.prefault({}).describe('Tunable analysis defaults.'),
  llm: LlmSectionSchema.optional().describe("LLM provider and models. Unset = the deployment's defaults, in the deployment's own org only; any other org has no LLM until it sets this section with an apiKeyRef."),
  integrations: IntegrationsSectionSchema.prefault({}).describe('Third-party connectors. A connector that is absent or disabled exposes no tools and no prompt text.'),
  email: EmailSectionSchema.optional().describe(
    "Sender for transactional email, overriding the deployment's (EMAIL_PROVIDER, EMAIL_FROM). Unset = the deployment's, in the deployment's own org only. With no sender, features that send email are off. Only an owner of the org can change it, or the org secrets it names: it delivers sign-in links.",
  ),
  // No ORG_CONFIG_SCHEMA_VERSION bump: nothing stored changes meaning. A build from before it reads past the
  // key but its saves, strict, reject it; a bump wouldn't help, as those builds refuse to save over a newer
  // schema too. Before rolling back to one, bringing every dismissal back removes the section.
  onboarding: OnboardingSectionSchema.prefault({}).describe('What the onboarding drafter remembers between refreshes.'),
  // No ORG_CONFIG_SCHEMA_VERSION bump, as for onboarding: a build from before it reads past the key.
  limits: LimitsSectionSchema.prefault({}).describe(
    'Per-org usage limits on agent runs, LLM tokens and warehouse queries. Platform admins may also set an override for each, outside this file: the lower of the two applies, and in an org other than the deployment\'s the override replaces the default as the most a value here counts as.',
  ),
  // No ORG_CONFIG_SCHEMA_VERSION bump, as for onboarding: a build from before it reads past the key, and has no purge.
  retention: RetentionSectionSchema.prefault({}).describe(
    'How long query history and the audit log are kept. Unset = the defaults, the deployment org included. While the stored section is invalid, the purge leaves the org alone.',
  ),
  // No ORG_CONFIG_SCHEMA_VERSION bump, as for onboarding: a build from before it reads past the key (and so does not enforce it).
  tableAccess: TableAccessSectionSchema.optional().describe(
    "Which warehouse tables each org role may read, checked against the tables a query names before it runs (agent, papers, re-run charts, downloads, dashboards, scheduled queries, workflow apps). Names resolve as the connection's engine resolves them: a name that leaves out its database or schema takes the connection's defaults, and where those aren't known a restricted role must name the table in full. The agent's list_tables leaves out the tables a role may not read, and its describe_table refuses them. Defence in depth: the warehouse role's own grants stay the boundary. Unset = no restriction. While the stored section is invalid, every query is refused.",
  ),
})
  .superRefine(requireDomainsForProviders)
  .superRefine((org, ctx) => {
    // Two sources for the same connection would disagree about which one the SQL tools run on.
    if (org.connections && org.warehouse) {
      ctx.addIssue({
        code: 'custom',
        path: ['connections'],
        message: `Set connections or warehouse, not both: move warehouse to connections.${LEGACY_WAREHOUSE_CONNECTION_ID} (type: snowflake, default: true)`,
      });
    }
  });

export type OrgYaml = z.infer<typeof OrgYamlSchema>;
export type { ConnectionEntry, ConnectionsSection } from './connections-schema.ts';
export type LlmSection = z.infer<typeof LlmSectionSchema>;
export type LlmProviderEntry = z.infer<typeof LlmProviderEntrySchema>;
export type RetentionSection = z.infer<typeof RetentionSectionSchema>;
export type LimitsSection = z.infer<typeof LimitsSectionSchema>;
export type EmailSection = z.infer<typeof EmailSectionSchema>;
export type DismissedChange = z.infer<typeof DismissedChangeSchema>;
export type AuthProvider = z.infer<typeof AuthProviderSchema>;

/** org.yaml read for sign-in only (`org`, `auth` and the rule tying them): other keys are ignored. */
export const OrgYamlAuthSchema = z
  .object({ org: OrgYamlSchema.shape.org, auth: OrgYamlSchema.shape.auth })
  .superRefine(requireDomainsForProviders);
export type AuthSections = z.infer<typeof OrgYamlAuthSchema>;
/** The sign-in sections as a stored read returns them (readStoredOrgConfig); saving takes AuthSections. */
export type StoredAuthSections = AuthSections & {
  /**
   * Set only by a read (readStoredOrgConfig) that left out every stored
   * auth.providers method: sign-in offers none of them, not the env fallback
   * that an empty list gets. Never saved.
   */
  allProvidersLeftOut?: true;
};

/**
 * org.yaml read for branding only: `org` (company name, email domain) and
 * `branding` validated, `warehouse` and `connections` only checked for a
 * Snowflake connection (the page description). Other keys are ignored.
 */
export const OrgYamlBrandingSchema = z.object({
  org: OrgYamlSchema.shape.org,
  branding: OrgYamlSchema.shape.branding,
  warehouse: z.unknown().optional(),
  connections: z.unknown().optional(),
});
export type BrandingSections = z.infer<typeof OrgYamlBrandingSchema>;

// ---------------------------------------------------------------------------
// semantic.yaml
// ---------------------------------------------------------------------------

// A pointer into the metrics doc is structured, not part of the free text, so
// the prompts can leave it out when no metrics doc is configured to point at.
const DOC_POINTER = 'Pointer into the metrics doc (integrations.dbt.metricsDocPath); left out when the org has none.';
const docPointer = nonEmpty.optional();

const CubeSchema = z.strictObject({
  name: nonEmpty.describe('Cube (semantic view) name, ideally fully qualified.'),
  description: nonEmpty.optional(),
  connection: z
    .string()
    .trim()
    .regex(CONNECTION_ID_PATTERN, 'Must be a connection id, e.g. warehouse')
    .optional()
    .describe(
      "The id of the Snowflake connection the semantic view is on (SEMANTIC_VIEW is Snowflake-only); must name one of org.yaml's Snowflake connections. Unset = the default connection when it is Snowflake, else the org's only Snowflake connection. With two or more connections, the prompts teach the SEMANTIC_VIEW syntax under that connection only, and the primary cube's reference queries run there.",
    ),
  primary: z
    .boolean()
    .default(false)
    .describe(
      "The cube for core revenue and customer metrics (ARR, MRR, customer counts). The prompts' financial-query guidance (required filters, snapshot flags, reference queries, dimensions, metric list) is written against it, and renders only when it has a latest-day-of-month and a month-end snapshot flag. At most one cube.",
    ),
  preferred: z
    .boolean()
    .default(false)
    .describe('The certified company-metric surface: preferred over every other source for any metric it publishes. At most one cube.'),
  baseTable: nonEmpty
    .optional()
    .describe('Table the cube reads that is itself a certified read (e.g. a long-format metrics table). Unlike inputTables, querying it is not a recomputation.'),
  requiredFilters: z
    .array(z.strictObject({ column: nonEmpty, values: z.array(nonEmpty).min(1) }))
    .default([])
    .describe('Filters every query on this cube must apply, e.g. { column: REVENUE_SOURCE, values: [stripe] }.'),
  inputTables: z.array(nonEmpty).default([]).describe('Tables the cube is built from; querying them for a cube metric is a recomputation.'),
  snapshotFlags: z
    .array(
      z.strictObject({
        column: nonEmpty,
        description: nonEmpty.optional(),
        selects: z
          .enum(['latest-day-of-month', 'month-end'])
          .optional()
          .describe('Which row per month the flag keeps: the latest available day (including the in-progress month) or true calendar month-ends only.'),
        examples: z
          .strictObject({
            monthEnds: z.array(z.iso.date()).default([]).describe('Completed month-ends the flag keeps, e.g. ["2026-03-31", "2026-05-31"].'),
            latestDay: z.iso.date().optional().describe('The latest available day, which the flag keeps for the in-progress month, e.g. "2026-06-21".'),
          })
          .optional()
          .describe('Dates the prompt uses to illustrate which rows the flag keeps. Only on the latest-day-of-month flag.'),
      }),
    )
    .default([])
    .describe('Boolean columns that pick one row per period for level metrics.'),
  dimensions: z
    .array(
      z.strictObject({
        name: nonEmpty,
        description: nonEmpty.optional(),
        values: z.array(nonEmpty).default([]).describe('The complete set of values, when it is closed (e.g. plan groups).'),
        valuesNote: nonEmpty.optional().describe('Shown after the values, e.g. that every value has data.'),
        docPointer: docPointer.describe(`${DOC_POINTER} Shown after the description, e.g. "see the 32-day-rule section".`),
      }),
    )
    .default([])
    .superRefine(uniqueNames)
    .describe('Dimensions the prompt names for this cube.'),
  // The primary cube's prompt guidance. Metric lists name declared metrics this cube publishes.
  snapshotFlagPrefix: nonEmpty
    .optional()
    .describe('Prefix every snapshot flag column starts with, e.g. "IS_"; the query template names flags without it.'),
  flowExamples: z.array(nonEmpty).default([]).describe('Flow metrics the snapshot-filter guidance names as summable across days.'),
  incompleteDay: z
    .strictObject({
      nearZeroMetrics: z.array(nonEmpty).default([]).describe('Flow metrics that read near zero on a still-loading day.'),
      nearZeroExample: nonEmpty.optional().describe('How small "near zero" is next to a normal day, e.g. "a few dollars vs. the usual thousands".'),
      nullMetrics: z.array(nonEmpty).default([]).describe('Metrics that are NULL on a still-loading day while earlier days are populated.'),
    })
    .optional()
    .describe('How the still-loading last day shows in the metrics, so the prompt can say how to spot and drop it.'),
  scopeNote: nonEmpty.optional().describe('Markdown appended to the paragraph saying which questions the cube is the primary source for.'),
  scopeNoteDocPointer: docPointer.describe(`${DOC_POINTER} Inserted before scopeNote's closing period as ", <pointer>", e.g. "per the 32-day-rule section".`),
  metricChoices: z
    .array(
      z.strictObject({
        topic: nonEmpty,
        metrics: z.array(nonEmpty).min(1),
        note: nonEmpty.optional(),
        docPointer: docPointer.describe(`${DOC_POINTER} Shown after the note.`),
      }),
    )
    .default([])
    .describe('Which metrics answer which question, e.g. { topic: Churn, metrics: [METRIC_CHURNED_CUSTOMERS] }; note is shown after the metrics.'),
  notes: z.array(nonEmpty).default([]).describe('Markdown paragraphs shown after the cube\'s metric list: caveats a query on it must know.'),
  // The dashboard check (src/lib/dashboards/widget-lint.ts).
  unflaggedFlows: z
    .strictObject({
      label: nonEmpty.describe('What the warning calls them, e.g. "Net-new metrics".'),
      metrics: z.array(nonEmpty).min(1).describe('Flow metrics (kind: flow) this cube publishes.'),
    })
    .optional()
    .describe('Daily flow metrics a query must sum over every day of the period. The dashboard check warns when a widget query on this cube names one of them and one of its snapshot flags, which would keep one day per month.'),
  usage: z
    .strictObject({
      summary: nonEmpty.describe('Markdown: what the cube and its related tables are for.'),
      rules: z.array(nonEmpty).default([]).describe('Markdown rules a query on the cube must follow, one per item.'),
    })
    .optional()
    .describe('How to query the cube correctly; shown to the certification reviewer.'),
});

const MetricSchema = z.strictObject({
  name: nonEmpty.describe('Metric column or name, e.g. "METRIC_MRR".'),
  kind: z
    .enum(['level', 'flow', 'unknown'])
    .default('unknown')
    .describe('level = a stock read at one point per period (never summed over days); flow = summed over the period.'),
  description: nonEmpty.optional(),
  composite: z
    .strictObject({
      of: z.array(nonEmpty).min(2).describe('Columns that together make the metric.'),
      rule: nonEmpty.describe('How they combine, e.g. "METRIC_ARR + COALESCE(METRIC_OVERAGE_ARR, 0)".'),
      widgetCheck: z
        .strictObject({
          label: nonEmpty.describe('How the prompts name the mistake in their list of dashboard checks, e.g. "ARR without overage".'),
          message: nonEmpty
            .optional()
            .describe('The warning, when the default (which names the missing columns and the rule) isn\'t enough, e.g. when leaving them out is right.'),
        })
        .optional()
        .describe('Warn when a dashboard widget queries this metric without the other columns of "of". The metric must be one of them.'),
    })
    .optional()
    .describe('Set when the default value of this metric is a combination of columns.'),
  cube: nonEmpty
    .optional()
    .describe('Cube that publishes the metric, by its full or unqualified name; must be a declared cube. Unset means the primary cube.'),
  monthToDate: z
    .boolean()
    .default(false)
    .describe('The value accumulates through the month (e.g. month-to-date x 12), so it is small early in a month. When it is part of a composite, the generic composite guidance says the composite dips early in the month.'),
});

/** A semantic.yaml entry's connection: an id, checked against org.yaml's connections on save (loader.ts). */
const entryConnection = (description: string) =>
  z.string().trim().regex(CONNECTION_ID_PATTERN, 'Must be a connection id, e.g. warehouse').optional().describe(description);

const RoutingRuleSchema = z.strictObject({
  when: nonEmpty.describe('Signal phrase or situation, e.g. "closed books / GL".'),
  prefer: nonEmpty.describe(
    'Table or cube to use. A rule that is not closed-book and prefers the primary cube is shown with the cube guidance: "For <when>, use <cube> (<dimensions> × <metrics>), NOT <avoid> — <note>".',
  ),
  avoid: z.array(nonEmpty).default([]).describe('Tables not to use in that situation.'),
  dimensions: z
    .array(nonEmpty)
    .default([])
    .describe("Dimensions to use for it, e.g. [DIM_COUNTRY]. Free names, rendered as written: unlike metrics they aren't checked against the preferred cube, whose dimensions list holds only the ones the prompt describes."),
  metrics: z.array(nonEmpty).default([]).describe('Metrics to use for it; must be declared metrics.'),
  closedBook: z
    .boolean()
    .default(false)
    .describe('Routes to locked month-end accounting numbers that never restate after close. Rendered as the prompt\'s closed-book table; consecutive rules with the same "when" share a row. "prefer" must then be a qualified table name, and every closed-book table must be in the same schema.'),
  note: nonEmpty.optional().describe('Shown with the preferred table, or after the rule when it prefers the primary cube: a caveat, or what the table is for (a rule that steers a metrics-doc recipe away from intermediate models renders as "For <note>, that table is <prefer>"; without a note, "when" stands in).'),
  docPointer: docPointer.describe(`${DOC_POINTER} Shown after the note.`),
  connection: entryConnection(
    "The id of the connection the rule applies on; must name one of org.yaml's connections and, when \"prefer\" names a cube, be the cube's connection. Unset = no connection named, as before: the rule applies on every connection, except that one preferring the primary cube goes with that cube and a closed-book one with the default connection. With two or more connections, the prompts name it with the rule, and a chat limited to databases that leave it out isn't told the rule.",
  ),
});

/**
 * The declared cube `ref` names, by full or unqualified name (case-insensitive,
 * like unquoted Snowflake names). `undefined` when none matches, or when an
 * unqualified name matches cubes in several schemas.
 */
export function findCube<C extends { name: string }>(cubes: C[], ref: string): C | undefined {
  const key = ref.toUpperCase();
  const exact = cubes.find((c) => c.name.toUpperCase() === key);
  if (exact) return exact;
  const matches = cubes.filter((c) => c.name.slice(c.name.lastIndexOf('.') + 1).toUpperCase() === key);
  return matches.length === 1 ? matches[0] : undefined;
}

const QUALIFIED_TABLE = /^[^\s.]+(\.[^\s.]+)+$/;

function onlyOne(flag: 'primary' | 'preferred') {
  return (cubes: { name: string; primary: boolean; preferred: boolean }[], ctx: z.RefinementCtx) => {
    const marked = cubes.filter((c) => c[flag]);
    if (marked.length > 1) ctx.addIssue({ code: 'custom', message: `at most one cube can be ${flag}; got ${marked.map((c) => c.name).join(', ')}` });
  };
}

export const SemanticYamlSchema = z.strictObject({
  cubes: z
    .array(CubeSchema)
    .default([])
    .superRefine(uniqueNames)
    .superRefine(onlyOne('primary'))
    .superRefine(onlyOne('preferred'))
    .describe('Semantic views (cubes) and the rules for querying them.'),
  metrics: z.array(MetricSchema).default([]).superRefine(uniqueNames).describe('Metric definitions.'),
  routingRules: z.array(RoutingRuleSchema).default([]).describe('Which table to use for which kind of question.'),
  retiredTables: z
    .array(
      z.strictObject({
        name: nonEmpty,
        replacement: nonEmpty.optional(),
        connection: entryConnection(
          "The id of the connection the table is on; must name one of org.yaml's connections. Unset = retired on every connection. Named, list_tables and describe_table mark it retired only on that connection, and the dashboard check flags a widget that reads it only when the widget's SQL runs on that connection, or on one it can't tell.",
        ),
      }),
    )
    .default([])
    .describe('Tables that must not be queried any more.'),
  referenceQueries: z
    .array(
      z.strictObject({
        question: nonEmpty,
        sql: nonEmpty,
        connection: entryConnection(
          "The id of the connection the query runs on; must name one of org.yaml's connections. Unset = no connection named, as before: the query goes with the primary cube, shown wherever the cube is and run on its connection. With two or more connections, the prompt says to run it on the named one, and a chat limited to databases that leave it out isn't shown it.",
        ),
      }),
    )
    .default([])
    .describe('Known-good SQL for common questions on the primary cube; the prompt shows each under "Reference Query — <question>".'),
  glossary: z
    .array(z.strictObject({ term: nonEmpty, definition: nonEmpty }))
    .default([])
    .describe('Business terms and what they mean here.'),
  compositeGuidance: z
    .strictObject({
      heading: nonEmpty.describe('Section heading, e.g. "Overage Revenue (Include in ARR by Default)".'),
      body: nonEmpty
        .max(PROMPT_NOTES_MAX_CHARS, { error: (iss) => tooLong(String(iss.input).length, PROMPT_NOTES_MAX_CHARS) })
        .describe(`Markdown: what the added component is, when to include or exclude it, how to compute the totals, and how it behaves. At most ${PROMPT_NOTES_MAX_CHARS.toLocaleString('en-US')} characters.`),
    })
    .optional()
    .describe("The prompt section on the composite metrics (metrics[].composite), in the org's own words. Unset, the prompts explain the composites generically. Needs a metric with a composite."),
  siblingTables: z
    .array(nonEmpty)
    .default([])
    .describe('Markdown examples of near-duplicate tables whose describe_table description says which one to use, e.g. "fact_orders_daily vs _latest". The requirements check quotes them.'),
  productTables: z
    .array(
      z.strictObject({
        name: nonEmpty.describe('Marts table, e.g. "fact_sessions".'),
        description: nonEmpty.describe('What it holds, e.g. "app session events".'),
        shortDescription: nonEmpty.optional().describe('Shorter form for the list of product data the agent must not call missing. Unset means description.'),
      }),
    )
    .default([])
    .superRefine(uniqueNames)
    .describe('Marts tables that hold product data no cube covers. The prompts name them as data to query directly, not to report as unavailable.'),
  metricExamples: z
    .array(nonEmpty)
    .default([])
    .describe('Org-specific metric words the prompts add to their examples of a metric question (revenue, users, churn, ...), e.g. ["seats"].'),
  primaryCubeTopics: z
    .array(nonEmpty)
    .default([])
    .describe('Metrics the primary cube is the source for beyond ARR, MRR, ARPU, customer counts, churn, MRR movement and NRR/GRR, as the prompts add them to that list, e.g. ["seat-expansion"].'),
  primaryCubeBreakdowns: z
    .array(nonEmpty)
    .default([])
    .describe('What the primary cube\'s metrics break down by, as the prompts name it, e.g. ["plan", "region"] for "broken down by plan or region". Unset, they name no breakdown.'),
  otherCubeFamilies: z
    .array(nonEmpty)
    .default([])
    .describe('Metric families that have a cube of their own besides the primary one, e.g. ["revenue splits", "usage"]. The prompts send those questions to that cube rather than the primary one; unset, they say "other metric families".'),
  metricsDocTopics: z
    .array(nonEmpty)
    .default([])
    .describe('What the metrics docs (get_metrics_docs) cover, as its tool description lists them, e.g. ["revenue (ARR, MRR)", "customers"].'),
  dashboardSourceNotes: z
    .array(nonEmpty)
    .default([])
    .superRefine((notes, ctx) => {
      const total = notes.reduce((n, note) => n + note.length, 0);
      if (total > PROMPT_NOTES_MAX_CHARS) ctx.addIssue({ code: 'custom', message: tooLong(total, PROMPT_NOTES_MAX_CHARS) });
    })
    .describe(`Markdown paragraphs for the dashboard prompt's source routing, e.g. data that sounds like a connector's but is in the warehouse. At most ${PROMPT_NOTES_MAX_CHARS.toLocaleString('en-US')} characters in all.`),
}).superRefine((semantic, ctx) => {
  if (semantic.compositeGuidance && !semantic.metrics.some((m) => m.composite)) {
    ctx.addIssue({ code: 'custom', path: ['compositeGuidance'], message: 'compositeGuidance needs a metric with a composite' });
  }
  semantic.metrics.forEach((metric, i) => {
    if (metric.cube && !findCube(semantic.cubes, metric.cube)) {
      ctx.addIssue({ code: 'custom', path: ['metrics', i, 'cube'], message: `"${metric.cube}" is not a declared cube (or names cubes in several schemas)` });
    }
  });
  // The prompt guidance names these metrics as columns of the cube, and calls some of them flows.
  const metricsByName = new Map(semantic.metrics.map((m) => [m.name.toUpperCase(), m]));
  const checkMetrics = (names: string[], path: PropertyKey[], cube?: (typeof semantic.cubes)[number], flowOnly = false) =>
    names.forEach((name, j) => {
      const metric = metricsByName.get(name.toUpperCase());
      const onCube = !cube || !metric || (metric.cube ? findCube(semantic.cubes, metric.cube) === cube : cube.primary);
      const message = !metric
        ? `"${name}" is not a declared metric`
        : !onCube
          ? `"${name}" is not a metric of this cube`
          : flowOnly && metric.kind !== 'flow'
            ? `"${name}" is not a flow metric (kind: flow)`
            : undefined;
      if (message) ctx.addIssue({ code: 'custom', path: [...path, j], message });
    });
  semantic.cubes.forEach((cube, i) => {
    const at = ['cubes', i];
    checkMetrics(cube.flowExamples, [...at, 'flowExamples'], cube, true);
    checkMetrics(cube.incompleteDay?.nearZeroMetrics ?? [], [...at, 'incompleteDay', 'nearZeroMetrics'], cube, true);
    checkMetrics(cube.incompleteDay?.nullMetrics ?? [], [...at, 'incompleteDay', 'nullMetrics'], cube);
    cube.metricChoices.forEach((choice, j) => checkMetrics(choice.metrics, [...at, 'metricChoices', j, 'metrics'], cube));
    const prefix = cube.snapshotFlagPrefix?.toUpperCase();
    cube.snapshotFlags.forEach((flag, j) => {
      if (prefix && !flag.column.toUpperCase().startsWith(prefix)) {
        ctx.addIssue({ code: 'custom', path: [...at, 'snapshotFlags', j, 'column'], message: `Does not start with snapshotFlagPrefix "${cube.snapshotFlagPrefix}"` });
      }
      if (flag.examples && flag.selects !== 'latest-day-of-month') {
        ctx.addIssue({ code: 'custom', path: [...at, 'snapshotFlags', j, 'examples'], message: 'Examples are only shown for the latest-day-of-month flag' });
      }
    });
  });
  // The prompt shows a rule's metrics beside the cube it prefers; free-text `prefer` names no cube, so only declared is checked.
  semantic.routingRules.forEach((rule, i) => checkMetrics(rule.metrics, ['routingRules', i, 'metrics'], findCube(semantic.cubes, rule.prefer)));
  // The dashboard check's rules must be able to fire.
  semantic.cubes.forEach((cube, i) => {
    if (!cube.unflaggedFlows) return;
    checkMetrics(cube.unflaggedFlows.metrics, ['cubes', i, 'unflaggedFlows', 'metrics'], cube, true);
    if (cube.snapshotFlags.length === 0) {
      ctx.addIssue({ code: 'custom', path: ['cubes', i, 'unflaggedFlows'], message: 'Needs snapshotFlags on the cube: the check warns about a flow metric read through one' });
    }
  });
  semantic.metrics.forEach((metric, i) => {
    const composite = metric.composite;
    if (composite?.widgetCheck && !composite.of.some((c) => c.toUpperCase() === metric.name.toUpperCase())) {
      ctx.addIssue({ code: 'custom', path: ['metrics', i, 'composite', 'widgetCheck'], message: `composite.of must include "${metric.name}": the check warns when it is queried without the rest` });
    }
  });
  // The prompt names the closed-book tables' schema once, in its heading.
  const schemas = new Set<string>();
  semantic.routingRules.forEach((rule, i) => {
    if (!rule.closedBook) return;
    if (!QUALIFIED_TABLE.test(rule.prefer)) {
      ctx.addIssue({ code: 'custom', path: ['routingRules', i, 'prefer'], message: 'A closed-book rule must prefer a qualified table name (schema.table)' });
      return;
    }
    schemas.add(rule.prefer.slice(0, rule.prefer.lastIndexOf('.')).toUpperCase());
  });
  if (schemas.size > 1) {
    ctx.addIssue({ code: 'custom', path: ['routingRules'], message: `Closed-book tables must share one schema; got ${[...schemas].join(', ')}` });
  }
});

export type SemanticYaml = z.infer<typeof SemanticYamlSchema>;

// ---------------------------------------------------------------------------
// knowledge.md + the whole config
// ---------------------------------------------------------------------------

export const KnowledgeSchema = z
  .string()
  .max(KNOWLEDGE_MAX_CHARS, { error: (iss) => tooLong(String(iss.input).length, KNOWLEDGE_MAX_CHARS) })
  .default('')
  .describe('Free-text org context (markdown) injected into the prompt.');

export const OrgConfigSchema = z.strictObject({
  org: OrgYamlSchema.prefault({}),
  semantic: SemanticYamlSchema.prefault({}),
  knowledge: KnowledgeSchema,
});

export type OrgConfig = z.infer<typeof OrgConfigSchema>;
