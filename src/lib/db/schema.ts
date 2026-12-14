import {
  pgSchema,
  uuid,
  text,
  boolean,
  timestamp,
  jsonb,
  varchar,
  integer,
  bigint,
  bigserial,
  date,
  doublePrecision,
  numeric,
  unique,
  check,
  index,
  uniqueIndex,
  primaryKey,
  customType,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { RUN_SURFACES, type RunSurface } from '../agent/run-surface';
import { INVITE_EXPIRY_DAYS } from '../roles/invite-expiry';
import { MessageMetadata, ArtifactQueryParams, ChartConfig, TableData, DocumentData, DashboardLayoutConfig, DashboardFilterDefinition, KPIConfig, WidgetPosition, DashboardSnapshot, WidgetDataSource } from '@/types';
import type { DeckSnapshot, SlideConfig, DeckTheme, OutlineItem } from '@/lib/deck/types';
import type { AppFiles, AppQueries } from '@/lib/workflow-app/types';
import type { PlanStep } from '@/lib/plans/types';
import type { LimitsSection } from '@/lib/org-config/schema';
import type { WorkflowVisibility } from '@/lib/workflow-app/visibility';
import type { DashboardViewAccess, EditAccess, SessionViewAccess } from '@/lib/access/visibility';
import type {
  CertificationFinding,
  CertificationFixPlan,
  CertificationPreAuditWidget,
  CertificationWidgetReview,
} from '@/lib/dashboards/certification-types';
import {
  EVAL_CASE_STATUSES,
  EVAL_RUN_STATUSES,
  EVAL_RUN_TRIGGERS,
  type EvalCaseGrades,
  type EvalCaseQuery,
  type EvalCaseStatus,
  type EvalRunStatus,
  type EvalRunTrigger,
} from '../evals/run-types';
import type { OverridePatch } from '../evals/override-schema';
import type { DraftAnnotations, DraftFiles, DraftInputs, DraftKind, DraftStatus, WarehouseMetadata } from '@/lib/onboarding/types';

export const appSchema = pgSchema('app');

// ============================================================
// profiles
// ============================================================
export const PROFILE_ROLES = ['owner', 'admin', 'member'] as const;
export type ProfileRole = (typeof PROFILE_ROLES)[number];

export const profiles = appSchema.table(
  'profiles',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    email: text('email').unique(),
    // No longer read or written (codemode is now AGENT_CODEMODE). Kept until the
    // deploy that stopped using it is out: pods still running the old build
    // select it, so dropping it in the same release breaks them mid-rollout.
    agentSettings: jsonb('agent_settings').$type<Record<string, unknown>>().default({}).notNull(),
    // Access (src/lib/admin.ts). Seeded once by src/lib/roles/bootstrap.ts, then
    // managed in Settings; never derived from org config, so there is one source.
    role: text('role').$type<ProfileRole>().default('member').notNull(),
    // Set = may not sign in or use the app; their MCP tokens were revoked with it.
    disabledAt: timestamp('disabled_at', { withTimezone: true }),
    // Set = removed by an admin (src/lib/roles/members.ts): also disabled, their
    // content reassigned, and hidden from the user list. Kept, not deleted, so
    // the history they wrote (runs, messages, comments, audit rows) keeps its author.
    removedAt: timestamp('removed_at', { withTimezone: true }),
    // Set = the person deleted their own account (src/lib/roles/account-deletion.ts):
    // also removed and disabled, email cleared, personal data gone. The row stays
    // as the pseudonymous author of what they wrote in their orgs.
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    // The org the user last switched to; null = the deployment's own
    // org. resolveOrgId (src/lib/orgs/context.ts) uses it only while they are
    // still a member and the org is active.
    activeOrgId: uuid('active_org_id').references((): AnyPgColumn => organizations.id, { onDelete: 'set null' }),
    // The last sign-in (src/lib/auth/session-access.ts nextSessionToken); null =
    // never signed in, e.g. a profile an invite created. Only a profile that has
    // signed in is an existing account to open sign-up's checks.
    signedInAt: timestamp('signed_in_at', { withTimezone: true }),
    // The person's notification setting: also email each new notification
    // (src/lib/notifications/email.ts), while the org has a sender.
    emailNotifications: boolean('email_notifications').notNull().default(false),
    // The person's notification setting: a Slack DM for new comments in threads
    // they're part of (src/lib/comments/notify-thread.ts), while the org has Slack.
    slackThreadNotifications: boolean('slack_thread_notifications').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow(),
  },
  () => [
    check('profiles_role_check', sql.raw(`role IN (${PROFILE_ROLES.map((r) => `'${r}'`).join(',')})`)),
  ],
);

// ============================================================
// organizations
// ============================================================
// The orgs of a deployment (Project 11). A single-tenant install has
// one, SINGLE_ORG_ID, seeded by migration 0058; every org_id column defaults to
// it, so rows written by builds that don't know about orgs land there. Nothing
// reads this table yet: requests are scoped by org from 11.3.
export const SINGLE_ORG_ID = '00000000-0000-0000-0000-000000000001';
// 'deleted': an owner deleted it. Refused everywhere like a suspended
// org (every entry point admits only 'active'), restorable until the purge
// (src/lib/orgs/deletion.ts) hard-deletes it ORG_DELETION_RETENTION_DAYS after deleted_at.
export const ORG_STATUSES = ['active', 'suspended', 'deleted'] as const;
export type OrgStatus = (typeof ORG_STATUSES)[number];

export const organizations = appSchema.table(
  'organizations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    // URL-safe and DNS-label shaped, for org routing by subdomain (11.23).
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    status: text('status').$type<OrgStatus>().default('active').notNull(),
    // Set only by demo bootstrap at creation, never inferred from a deleted creator.
    demoPack: text('demo_pack'),
    createdBy: uuid('created_by').references(() => profiles.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    // When status became 'deleted'; null otherwise. The purge clock starts here.
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
  },
  (table) => [
    unique('organizations_slug_key').on(table.slug),
    check('organizations_slug_check', sql.raw("slug ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$'")),
    check('organizations_status_check', sql.raw(`status IN (${ORG_STATUSES.map((s) => `'${s}'`).join(',')})`)),
    check('organizations_deleted_at_check', sql.raw("(status = 'deleted') = (deleted_at IS NOT NULL)")),
  ],
);

// org_id on a root table: rows whose org isn't implied by a parent row.
// Defaults to SINGLE_ORG_ID so writes from builds that don't set it land in
// the one org; requests are scoped by it from 11.3. Restrict: an org
// is never deleted with its data still in it.
function orgIdColumn() {
  return uuid('org_id')
    .default(SINGLE_ORG_ID)
    .notNull()
    .references(() => organizations.id, { onDelete: 'restrict' });
}

// ============================================================
// org_memberships
// ============================================================
// Who belongs to which org, with their role there: for every org but the
// deployment's own, whose roles stay on profiles.role while older builds write
// only that (src/lib/orgs/membership.ts). A profile may have no membership
// (signed up, no org yet).
export const orgMemberships = appSchema.table(
  'org_memberships',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: uuid('org_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    profileId: uuid('profile_id')
      .notNull()
      .references(() => profiles.id, { onDelete: 'cascade' }),
    role: text('role').$type<ProfileRole>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('org_memberships_org_profile_key').on(table.orgId, table.profileId),
    // The org switcher lists a profile's orgs.
    index('idx_org_memberships_profile').on(table.profileId),
    check('org_memberships_role_check', sql.raw(`role IN (${PROFILE_ROLES.map((r) => `'${r}'`).join(',')})`)),
  ],
);

// ============================================================
// platform_org_limits
// ============================================================
// Per-org caps set by platform admins, over the org's own org.yaml
// `limits`: the lower of the two applies (src/lib/orgs/platform-limits.ts).
// Kept out of the org config so nothing an org's admins can save, import or
// restore reaches it. `limits` has the org.yaml section's keys, so a key added
// there needs no migration here.
export const platformOrgLimits = appSchema.table('platform_org_limits', {
  orgId: uuid('org_id')
    .primaryKey()
    .references(() => organizations.id, { onDelete: 'cascade' }),
  limits: jsonb('limits').$type<LimitsSection>().default({}).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  /** Email of the platform admin who last set them. */
  updatedBy: text('updated_by'),
});

// ============================================================
// org_domains
// ============================================================
// Email domains an org claims, for auto-join and SSO routing (11.6, 11.15).
// Several orgs may claim a domain; only one may hold it verified.
export const orgDomains = appSchema.table(
  'org_domains',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: uuid('org_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    domain: text('domain').notNull(),
    verifiedAt: timestamp('verified_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('org_domains_org_domain_key').on(table.orgId, table.domain),
    // Sign-in looks claims up by domain, verified or not.
    index('idx_org_domains_domain').on(table.domain),
    uniqueIndex('org_domains_verified_domain_key').on(table.domain).where(sql`${table.verifiedAt} IS NOT NULL`),
    check('org_domains_domain_lower_check', sql.raw('domain = lower(domain)')),
  ],
);

// ============================================================
// org_invites
// ============================================================
// People added to the org before they have signed in (src/lib/roles/members.ts).
// A pre-added member has no token; their role applies at first sign-in (or, for
// another org, when they accept in the app) and the row becomes accepted.
// org_id defaults to the one org a single-tenant install has (SINGLE_ORG_ID).
// 'expired' is never written: a pending row past expires_at is expired, and
// stays pending so a resend can reopen it in place.
export const ORG_INVITE_STATUSES = ['pending', 'accepted', 'revoked', 'expired', 'declined'] as const;
export type OrgInviteStatus = (typeof ORG_INVITE_STATUSES)[number];

export const orgInvites = appSchema.table(
  'org_invites',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: uuid('org_id')
      .default(SINGLE_ORG_ID)
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    email: text('email').notNull(),
    role: text('role').$type<ProfileRole>().notNull(),
    status: text('status').$type<OrgInviteStatus>().default('pending').notNull(),
    invitedBy: uuid('invited_by').references(() => profiles.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    // Null = never expires: only adds from before 0069. A database default so
    // a build from before it, which doesn't set it, still writes expiring adds.
    expiresAt: timestamp('expires_at', { withTimezone: true }).default(sql.raw(`now() + interval '${INVITE_EXPIRY_DAYS} days'`)),
    acceptedAt: timestamp('accepted_at', { withTimezone: true }),
    // SHA-256 of an emailed invite's link token; null for a pre-add.
    tokenHash: text('token_hash'),
  },
  (table) => [
    check('org_invites_role_check', sql.raw(`role IN (${PROFILE_ROLES.map((r) => `'${r}'`).join(',')})`)),
    check('org_invites_status_check', sql.raw(`status IN (${ORG_INVITE_STATUSES.map((s) => `'${s}'`).join(',')})`)),
    check('org_invites_email_lower_check', sql.raw('email = lower(email)')),
    // One open invite per person: a second add is refused, not stacked.
    uniqueIndex('org_invites_pending_email_key').on(table.orgId, table.email).where(sql`${table.status} = 'pending'`),
  ],
);

// ============================================================
// sessions
// ============================================================
export const sessions = appSchema.table(
  'sessions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: orgIdColumn(),
    userId: uuid('user_id')
      .references(() => profiles.id, { onDelete: 'cascade' })
      .notNull(),
    title: text('title'),
    agentSessionId: text('agent_session_id'),
    forkedFrom: uuid('forked_from'),
    // Superseded by view_access and edit_access (0068): only builds from before
    // read or write them, and a trigger keeps them in sync until a follow-up
    // drops it and them.
    isPublic: boolean('is_public').default(false).notNull(),
    workflowId: uuid('workflow_id'), // set after workflows table is defined
    isBuilder: boolean('is_builder').default(false).notNull(),
    orgCanEdit: boolean('org_can_edit').default(false).notNull(),
    // 'org': every member of the org may view (src/lib/access/visibility.ts).
    viewAccess: text('view_access').$type<SessionViewAccess>().notNull().default('private'),
    // 'org': the owner invited everyone, so every member may edit (src/lib/access/org-edit.ts).
    editAccess: text('edit_access').$type<EditAccess>().notNull().default('private'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow(),
  },
  (table) => [
    index('idx_sessions_user_id').on(table.userId),
    index('idx_sessions_forked_from').on(table.forkedFrom),
    index('idx_sessions_workflow_id').on(table.workflowId),
    // The org's session list: its user-or-member OR rules out idx_sessions_user_id.
    // Ascending: scanned backward it gives the list's ORDER BY updated_at DESC
    // (NULLS FIRST, as updated_at is nullable) without a sort.
    index('idx_sessions_org_updated').on(table.orgId, table.updatedAt),
    check('sessions_view_access_check', sql`${table.viewAccess} IN ('private','org')`),
    check('sessions_edit_access_check', sql`${table.editAccess} IN ('private','org')`),
  ],
);

// ============================================================
// session_prompt_snapshots
// ============================================================
// The system prompt a session's first run sent, per agent composition (`key`:
// the mode, plus codemode). Later runs send it again byte for byte and announce
// what changed as notes, so the conversation stays in the prompt cache
// (src/lib/agent/zidane/prompt-freeze.ts). `digests` fingerprints each section
// the prompt was built from.
export const sessionPromptSnapshots = appSchema.table(
  'session_prompt_snapshots',
  {
    sessionId: uuid('session_id')
      .references(() => sessions.id, { onDelete: 'cascade' })
      .notNull(),
    key: text('key').notNull(),
    system: text('system').notNull(),
    digests: jsonb('digests').$type<Record<string, string>>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [primaryKey({ columns: [table.sessionId, table.key] })],
);

// ============================================================
// session_plans
// ============================================================
// The working plan of a multi-step analysis or build: its purpose
// and steps with their status, written by the agent's plan tools and edited by
// the session's editors (src/lib/plans). One per session. `version` is bumped
// on every write so an edit made against an older copy is refused (409).
export const sessionPlans = appSchema.table(
  'session_plans',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: orgIdColumn(),
    sessionId: uuid('session_id')
      .references(() => sessions.id, { onDelete: 'cascade' })
      .notNull(),
    purpose: text('purpose').notNull(),
    steps: jsonb('steps').$type<PlanStep[]>().notNull(),
    version: integer('version').notNull().default(1),
    /** 'agent', or the id of the user who last edited it. */
    updatedBy: text('updated_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('session_plans_session_key').on(table.sessionId),
    index('idx_session_plans_org_id').on(table.orgId),
  ],
);

// ============================================================
// messages
// ============================================================
export const messages = appSchema.table(
  'messages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    sessionId: uuid('session_id')
      .references(() => sessions.id, { onDelete: 'cascade' })
      .notNull(),
    role: text('role').notNull(),
    content: text('content').notNull(),
    metadata: jsonb('metadata').$type<MessageMetadata | null>(),
    createdByUserId: uuid('created_by_user_id').references(() => profiles.id),
    // On a steer: the admin who sent it while impersonating created_by_user_id
    // (getAuthenticatedUser's realUserId), else null. Only a run with the same
    // runs.acting_user_id takes it, and a requeued steer's run gets it as its
    // acting_user_id. Not in the message's metadata, which every
    // viewer of the session is sent.
    actingUserId: uuid('acting_user_id').references(() => profiles.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
  },
  (table) => [
    index('idx_messages_session_id').on(table.sessionId),
    // The history list's latest message per session, read backward with LIMIT 1.
    index('idx_messages_session_created').on(table.sessionId, table.createdAt),
    // Deleting a profile sets acting_user_id null by it. Partial: it is rarely set.
    index('idx_messages_acting_user').on(table.actingUserId).where(sql`acting_user_id IS NOT NULL`),
  ],
);

// ============================================================
// artifacts
// ============================================================
export const artifacts = appSchema.table(
  'artifacts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    sessionId: uuid('session_id')
      .references(() => sessions.id, { onDelete: 'cascade' })
      .notNull(),
    messageId: uuid('message_id').references(() => messages.id),
    type: text('type').notNull(),
    title: text('title'),
    data: jsonb('data').$type<ChartConfig | TableData | KPIConfig | DocumentData>().notNull(),
    // The SQL that produced a chart/table artifact's rows, with no unbound
    // placeholders, and how it was run; null when the rows have no single
    // backing query (Python output, non-Snowflake tools, older artifacts).
    query: text('query'),
    queryParams: jsonb('query_params').$type<ArtifactQueryParams | null>(),
    // The org connection `query` ran on (W.8); null: the org's default (rows no build recorded one for).
    connectionId: text('connection_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
  },
  (table) => [
    index('idx_artifacts_session_id').on(table.sessionId),
  ],
);

// ============================================================
// agent_memories
// ============================================================
export const agentMemories = appSchema.table(
  'agent_memories',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: orgIdColumn(),
    userId: uuid('user_id')
      .references(() => profiles.id, { onDelete: 'cascade' })
      .notNull(),
    path: text('path').notNull(),
    content: text('content').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow(),
  },
  (table) => [
    // Per org: the same user may keep the same path in two orgs.
    uniqueIndex('agent_memories_user_org_path_key').on(table.userId, table.orgId, table.path),
    index('idx_agent_memories_user_id').on(table.userId),
  ],
);

// ============================================================
// session_memories
// ============================================================
export const sessionMemories = appSchema.table(
  'session_memories',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    sessionId: uuid('session_id')
      .references(() => sessions.id, { onDelete: 'cascade' })
      .notNull(),
    messageId: uuid('message_id').references(() => messages.id),
    category: text('category').notNull(), // 'schema' | 'insight' | 'query_result' | 'preference' | 'temporal'
    content: text('content').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
  },
  (table) => [
    index('idx_session_memories_session_id').on(table.sessionId),
  ],
);

// ============================================================
// share_links
// ============================================================
export const shareLinks = appSchema.table(
  'share_links',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    sessionId: uuid('session_id')
      .references(() => sessions.id, { onDelete: 'cascade' })
      .notNull(),
    createdBy: uuid('created_by').references(() => profiles.id),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    isActive: boolean('is_active').default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
  },
  (table) => [
    index('idx_share_links_session_id').on(table.sessionId),
  ],
);

// ============================================================
// session_members
// ============================================================
export const sessionMembers = appSchema.table(
  'session_members',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    sessionId: uuid('session_id')
      .references(() => sessions.id, { onDelete: 'cascade' })
      .notNull(),
    userId: uuid('user_id')
      .references(() => profiles.id, { onDelete: 'cascade' })
      .notNull(),
    role: text('role').notNull(), // 'owner' | 'editor' | 'viewer'
    invitedBy: uuid('invited_by').references(() => profiles.id),
    invitedAt: timestamp('invited_at', { withTimezone: true }).defaultNow(),
    acceptedAt: timestamp('accepted_at', { withTimezone: true }),
  },
  (table) => [
    unique('session_members_session_user_key').on(table.sessionId, table.userId),
    index('idx_session_members_session_id').on(table.sessionId),
    index('idx_session_members_user_id').on(table.userId),
  ],
);

// ============================================================
// session_reads
// ============================================================
// When each user last looked at a session: a run that finished
// after it marks the session "new result" in that user's history list. Per
// user, so viewing a shared session doesn't clear it for the others. The owner
// has no session_members row, hence a table of its own.
export const sessionReads = appSchema.table(
  'session_reads',
  {
    userId: uuid('user_id')
      .references(() => profiles.id, { onDelete: 'cascade' })
      .notNull(),
    sessionId: uuid('session_id')
      .references(() => sessions.id, { onDelete: 'cascade' })
      .notNull(),
    orgId: orgIdColumn(),
    lastViewedAt: timestamp('last_viewed_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.sessionId] }),
    // Deleting a session cascades here by session_id, which the key doesn't lead with.
    index('idx_session_reads_session_id').on(table.sessionId),
    index('idx_session_reads_org_id').on(table.orgId),
  ],
);

// ============================================================
// session_pins
// ============================================================
// Conversations a user pinned to the top of their history list. Per user, like
// session_reads: pinning a shared session doesn't pin it for the others.
export const sessionPins = appSchema.table(
  'session_pins',
  {
    userId: uuid('user_id')
      .references(() => profiles.id, { onDelete: 'cascade' })
      .notNull(),
    sessionId: uuid('session_id')
      .references(() => sessions.id, { onDelete: 'cascade' })
      .notNull(),
    orgId: orgIdColumn(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.sessionId] }),
    // Deleting a session cascades here by session_id, which the key doesn't lead with.
    index('idx_session_pins_session_id').on(table.sessionId),
    index('idx_session_pins_org_id').on(table.orgId),
  ],
);

// ============================================================
// runs
// ============================================================
export const runs = appSchema.table(
  'runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: orgIdColumn(),
    sessionId: uuid('session_id')
      .references(() => sessions.id, { onDelete: 'cascade' })
      .notNull(),
    userId: uuid('user_id')
      .references(() => profiles.id, { onDelete: 'cascade' })
      .notNull(),
    // The admin who started the run while impersonating user_id
    // (getAuthenticatedUser's realUserId), else null. Attribution only: the
    // run acts as user_id. Its audit events name this admin as the actor and
    // user_id's email as actingAs, like a web request's.
    actingUserId: uuid('acting_user_id').references(() => profiles.id, { onDelete: 'set null' }),
    messageId: uuid('message_id').references(() => messages.id),
    status: text('status').notNull().default('pending'), // pending | queued | running | completed | failed | cancelled
    error: text('error'),
    startedAt: timestamp('started_at', { withTimezone: true }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    // Set by the process executing the run, from its claim and then every
    // RUN_HEARTBEAT_MS: a stale one means no process is left to end the run's
    // stream when it is cancelled (src/lib/agent/run-cancel.ts).
    heartbeatAt: timestamp('heartbeat_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
    inputTokens: integer('input_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
    cacheCreationTokens: integer('cache_creation_tokens').notNull().default(0),
    cacheReadTokens: integer('cache_read_tokens').notNull().default(0),
    // Mode context captured at enqueue time so queued runs execute in the same
    // mode as immediate runs — startNextQueuedRun restores these.
    // Plain uuids, no FK: a dashboard deleted while a run is queued is tolerated
    // downstream (loadDashboardState returns '' and widget tools degrade to
    // caught tool errors).
    dashboardId: uuid('dashboard_id'),
    deckId: uuid('deck_id'),   // plain uuid, no FK — queued runs tolerate deck deletion
    slideId: uuid('slide_id'), // plain uuid, nullable — restores focused-slide edit on dequeue
    workflowId: uuid('workflow_id'),
    // The paper a paper-surface run edits; plain uuid, as dashboard_id.
    paperId: uuid('paper_id'),
    // The chat monitor a monitor-surface run reports for (session_monitors); plain uuid, as dashboard_id.
    monitorId: uuid('monitor_id'),
    // Which product surface started the run (see src/lib/agent/run-surface.ts).
    // No default here on purpose: Drizzle's insert type then requires it, so a
    // new run creator cannot silently land as 'chat'. The DB column does keep
    // DEFAULT 'chat' permanently (migration 0039) so an older binary or a
    // rollback can still insert; `db:push` will offer to drop that default on a
    // dev DB, and declining is correct.
    surface: text('surface').$type<RunSurface>().notNull(),
    // "Notify me when done" — set at enqueue time from the composer's send menu.
    // Read back at terminal state by notifyRunComplete(); see
    // src/lib/slack/notify-run.ts.
    notifyOnComplete: boolean('notify_on_complete').default(false).notNull(),
  },
  (table) => [
    index('idx_runs_session').on(table.sessionId),
    index('idx_runs_status').on(table.status),
    index('idx_runs_user_created').on(table.userId, table.createdAt),
    index('idx_runs_surface_created').on(table.surface, table.createdAt),
    // The org's usage pages filter on created_at and its reliability page on completed_at.
    index('idx_runs_org_created').on(table.orgId, table.createdAt),
    // The retention purge's eval sessions, one org's at a time.
    index('idx_runs_org_eval_created').on(table.orgId, table.createdAt).where(sql`surface = 'eval'`),
    index('idx_runs_org_completed').on(table.orgId, table.completedAt),
    // Deleting a message unlinks its runs and re-checks runs_message_id_fkey, both by message_id.
    index('idx_runs_message_id').on(table.messageId),
    // The history list's latest run per session, read backward with LIMIT 1.
    index('idx_runs_session_created').on(table.sessionId, table.createdAt),
    // Deleting a profile sets acting_user_id null by it. Partial: it is rarely set.
    index('idx_runs_acting_user').on(table.actingUserId).where(sql`acting_user_id IS NOT NULL`),
    check('runs_surface_check', sql.raw(`surface IN (${RUN_SURFACES.map((s) => `'${s}'`).join(',')})`)),
  ],
);

// ============================================================
// session_monitors
// ============================================================
// A chat monitor: a chat whose finding is looked at again at fixed
// slots, each slot a 'monitor' run that reports into the chat as its owner.
// One live (active or paused) monitor per chat.
export const sessionMonitors = appSchema.table(
  'session_monitors',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: orgIdColumn(),
    sessionId: uuid('session_id')
      .references(() => sessions.id, { onDelete: 'cascade' })
      .notNull(),
    // The owner: every slot runs as them.
    userId: uuid('user_id')
      .references(() => profiles.id, { onDelete: 'cascade' })
      .notNull(),
    name: text('name').notNull(),
    instructions: text('instructions').notNull(),
    // The finding copied at confirmation; '' when there was none.
    baseline: text('baseline').notNull().default(''),
    // Pinned when confirmed: the connections as an explicit list, the model resolved.
    connectionIds: text('connection_ids').array().notNull(),
    model: text('model').notNull(),
    storyBlocks: boolean('story_blocks').notNull(),
    cronExpression: text('cron_expression').notNull(),
    scheduleLabel: text('schedule_label').notNull(),
    timezone: text('timezone').notNull(),
    // Every slot's time (planSlots), fixed at creation.
    slotTimes: timestamp('slot_times', { withTimezone: true }).array().notNull(),
    endsAt: timestamp('ends_at', { withTimezone: true }).notNull(),
    // null once no slot is left.
    nextRunAt: timestamp('next_run_at', { withTimezone: true }),
    status: text('status').$type<'active' | 'paused' | 'ended'>().notNull().default('active'),
    statusReason: text('status_reason').$type<'user' | 'unread' | 'completed' | 'expired' | 'access_lost'>(),
    // Unread reports count from here: creation, then each resume.
    unreadSince: timestamp('unread_since', { withTimezone: true }).defaultNow().notNull(),
    // The last skipped or missed slot notification: at most one a day.
    skipNotifiedAt: timestamp('skip_notified_at', { withTimezone: true }),
    // Set once an automatic pause or the end has been notified; cleared on resume.
    transitionNotifiedAt: timestamp('transition_notified_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
    endedAt: timestamp('ended_at', { withTimezone: true }),
  },
  (table) => [
    uniqueIndex('session_monitors_live_session_key').on(table.sessionId).where(sql`status IN ('active','paused')`),
    index('idx_session_monitors_session_id').on(table.sessionId),
    // The scheduler pass's due monitors.
    index('idx_session_monitors_status_next_run').on(table.status, table.nextRunAt),
    index('idx_session_monitors_org_id').on(table.orgId),
    index('idx_session_monitors_user_id').on(table.userId),
  ],
);

// ============================================================
// session_monitor_slots
// ============================================================
// One row per decided slot of a monitor: run (queued → running → completed,
// failed or cancelled), skipped or missed, and why. The record the strip, the
// transcript and the notifications read; messages alone would lose a slot an
// editor deletes.
export const sessionMonitorSlots = appSchema.table(
  'session_monitor_slots',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: orgIdColumn(),
    monitorId: uuid('monitor_id')
      .references(() => sessionMonitors.id, { onDelete: 'cascade' })
      .notNull(),
    slotNumber: integer('slot_number').notNull(),
    slotAt: timestamp('slot_at', { withTimezone: true }).notNull(),
    status: text('status').$type<'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'skipped' | 'missed'>().notNull(),
    reason: text('reason'),
    // The slot's run; plain uuid, as runs' own mode columns.
    runId: uuid('run_id'),
    reportMessageId: uuid('report_message_id').references(() => messages.id, { onDelete: 'set null' }),
    // Set at insert for skipped and missed slots.
    endedAt: timestamp('ended_at', { withTimezone: true }),
    notifiedAt: timestamp('notified_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('session_monitor_slots_monitor_slot_key').on(table.monitorId, table.slotNumber),
    index('idx_session_monitor_slots_run_id').on(table.runId),
    // Deleting a message sets report_message_id null by it.
    index('idx_session_monitor_slots_report_message_id').on(table.reportMessageId),
    // The notification pass's ended, unnotified slots.
    index('idx_session_monitor_slots_unnotified').on(table.orgId).where(sql`notified_at IS NULL AND ended_at IS NOT NULL`),
  ],
);

// ============================================================
// claude_calls
// ============================================================
// One row per Anthropic API call we make. Powers per-source spend breakdowns
// ("how much is deep_research costing us?") and serves as the audit log behind
// the cumulative totals on `runs`. Stays consistent with `runs.input_tokens`
// because both writes happen inside the same recordClaudeCall() transaction.
// Outlives its run and user (SET NULL): the org's token budgets and spend sum
// these rows, so deleting a conversation must not lower them.
export const claudeCalls = appSchema.table(
  'claude_calls',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: orgIdColumn(),
    userId: uuid('user_id').references(() => profiles.id, { onDelete: 'set null' }),
    runId: uuid('run_id').references(() => runs.id, { onDelete: 'set null' }),
    // The run's surface when the call was made; null for a call without a run.
    // Kept when the run is deleted, so Usage can still leave out the calls of
    // eval runs the retention purge removed.
    surface: text('surface').$type<RunSurface>(),
    // Free-text source label, e.g. 'main', 'review_analysis', 'deep_research',
    // 'memory_retriever', 'memory_extractor', 'route_prompt', 'slack_notification'.
    source: text('source').notNull(),
    model: text('model').notNull(),
    inputTokens: integer('input_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
    cacheCreationTokens: integer('cache_creation_tokens').notNull().default(0),
    cacheReadTokens: integer('cache_read_tokens').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
  },
  (table) => [
    // DESC on created_at matches drizzle/0020_claude_calls.sql — both indexes
    // were created with descending sort. Keeping them aligned so db:generate
    // doesn't produce a spurious "alter index" diff in the future.
    index('idx_claude_calls_user_created').on(table.userId, table.createdAt.desc()),
    index('idx_claude_calls_run').on(table.runId),
    index('idx_claude_calls_source_created').on(table.source, table.createdAt.desc()),
    index('idx_claude_calls_org_created').on(table.orgId, table.createdAt.desc()),
  ],
);

// ============================================================
// run_starts
// ============================================================
// One row per run created, written by a trigger on runs (drizzle/0082), so the
// org's maxRunsPerHour count (org-run-limits.ts) outlives the run: deleting a
// conversation cascades its runs away, not their starts. No FK to
// runs for that reason. The retention pass deletes rows older than a day.
export const runStarts = appSchema.table(
  'run_starts',
  {
    runId: uuid('run_id').primaryKey(),
    orgId: uuid('org_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
  },
  (table) => [index('idx_run_starts_org_started').on(table.orgId, table.startedAt)],
);

// ============================================================
// inference_errors
// ============================================================
// One row per provider error the main agent or a sub-agent hit, as zidane sees
// it: every retry and recovered context overflow (final = false) and each
// turn's terminal failure (final = true). One row is one zidane attempt; the
// SDK may have retried the HTTP call up to twice more underneath it. Powers
// the "Inference errors" panel on /usage. Cascades with the run, so eval
// cleanup removes its rows.
export const inferenceErrors = appSchema.table(
  'inference_errors',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    runId: uuid('run_id')
      .references(() => runs.id, { onDelete: 'cascade' })
      .notNull(),
    source: text('source').notNull(), // 'main' | 'subagent'
    model: text('model').notNull(), // resolved id sent on the wire; its prefix names the endpoint
    statusCode: integer('status_code'),
    errorType: text('error_type'),
    message: text('message').notNull(),
    requestId: text('request_id'),
    attempt: integer('attempt'),
    final: boolean('final').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('idx_inference_errors_created').on(table.createdAt.desc()),
    index('idx_inference_errors_run').on(table.runId),
  ],
);

// ============================================================
// run_events
// ============================================================
export const runEvents = appSchema.table(
  'run_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    runId: uuid('run_id')
      .references(() => runs.id, { onDelete: 'cascade' })
      .notNull(),
    seq: integer('seq').notNull(),
    type: text('type').notNull(),
    data: jsonb('data').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
  },
  (table) => [
    index('idx_run_events_run_seq').on(table.runId, table.seq),
  ],
);

// ============================================================
// artifact_comments
// ============================================================
export const artifactComments = appSchema.table(
  'artifact_comments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    artifactId: uuid('artifact_id').references(() => artifacts.id, { onDelete: 'cascade' }),
    messageId: uuid('message_id').references(() => messages.id, { onDelete: 'cascade' }),
    // A paper thread: its top-level comment's id is the `comment` mark's
    // threadId in the document, so the anchor moves with edits.
    paperId: uuid('paper_id').references((): AnyPgColumn => papers.id, { onDelete: 'cascade' }),
    // The text the thread was started on, shown when its anchor is deleted.
    quotedText: text('quoted_text'),
    userId: uuid('user_id')
      .references(() => profiles.id, { onDelete: 'cascade' })
      .notNull(),
    // 'agent': written by zidane in a run `user_id` started (src/lib/paper/agent-tools.ts).
    authorKind: text('author_kind').notNull().default('user'),
    runId: uuid('run_id'),
    parentId: uuid('parent_id'),
    content: text('content').notNull(),
    // Set on a resolved thread (top-level comments only, src/lib/comments/resolution.ts).
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    resolvedBy: uuid('resolved_by').references(() => profiles.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    check(
      'chk_comment_target',
      sql`num_nonnulls(artifact_id, message_id, paper_id) = 1`,
    ),
    check('artifact_comments_author_kind_check', sql`${table.authorKind} IN ('user','agent')`),
    index('idx_artifact_comments_artifact').on(table.artifactId),
    index('idx_artifact_comments_paper').on(table.paperId),
    index('idx_artifact_comments_message').on(table.messageId),
    index('idx_artifact_comments_user').on(table.userId),
    index('idx_artifact_comments_parent').on(table.parentId),
  ],
);

// ============================================================
// scheduled_queries
// ============================================================
export const scheduledQueries = appSchema.table(
  'scheduled_queries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: orgIdColumn(),
    userId: uuid('user_id')
      .references(() => profiles.id, { onDelete: 'cascade' })
      .notNull(),
    name: text('name').notNull(),
    description: text('description'),
    sqlQuery: text('sql_query').notNull(),
    cronExpression: text('cron_expression').notNull(),
    scheduleLabel: text('schedule_label').notNull(),
    timezone: text('timezone').notNull().default('UTC'),
    isActive: boolean('is_active').notNull().default(true),
    thresholdEnabled: boolean('threshold_enabled').notNull().default(false),
    thresholdMetric: text('threshold_metric').notNull(), // 'row_count' | 'first_value' | 'sum' | 'avg'
    thresholdColumn: text('threshold_column'),
    thresholdOperator: text('threshold_operator').notNull(), // 'gt' | 'lt' | 'gte' | 'lte' | 'eq' | 'neq'
    thresholdValue: numeric('threshold_value', { precision: 20, scale: 6 }).notNull(),
    alertMessage: text('alert_message'),
    notifyEmail: boolean('notify_email').notNull().default(false),
    slackChannels: text('slack_channels').array().notNull().default(sql`'{}'::text[]`),
    slackMentionUserIds: text('slack_mention_user_ids').array().notNull().default(sql`'{}'::text[]`),
    slackNotifyAlways: boolean('slack_notify_always').notNull().default(false),
    slackNotifyOnThreshold: boolean('slack_notify_on_threshold').notNull().default(false),
    slackThreadingEnabled: boolean('slack_threading_enabled').notNull().default(true),
    slackIncludeData: boolean('slack_include_data').notNull().default(true),
    slackAttachCsv: boolean('slack_attach_csv').notNull().default(false),
    analysisInstructions: text('analysis_instructions'),
    reportSqlQuery: text('report_sql_query'),
    // The org connection the check and report SQL run on (W.8); null: the org's default.
    connectionId: text('connection_id'),
    lastRunAt: timestamp('last_run_at', { withTimezone: true }),
    nextRunAt: timestamp('next_run_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow(),
  },
  (table) => [
    index('idx_scheduled_queries_user_id').on(table.userId),
    index('idx_scheduled_queries_active_next_run').on(table.isActive, table.nextRunAt),
  ],
);

// ============================================================
// scheduled_query_checks
// ============================================================
// A scheduled query's checks: each its own SQL, threshold and
// schedule, in its job's org. The job's own columns mirror check #1.
export const scheduledQueryChecks = appSchema.table(
  'scheduled_query_checks',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    scheduledQueryId: uuid('scheduled_query_id')
      .references(() => scheduledQueries.id, { onDelete: 'cascade' })
      .notNull(),
    orgId: orgIdColumn(),
    label: text('label').notNull(),
    position: integer('position').notNull().default(0),
    sqlQuery: text('sql_query').notNull(),
    thresholdEnabled: boolean('threshold_enabled').notNull().default(false),
    thresholdMetric: text('threshold_metric').notNull(), // 'row_count' | 'first_value' | 'sum' | 'avg'
    thresholdColumn: text('threshold_column'),
    thresholdOperator: text('threshold_operator').notNull(), // 'gt' | 'lt' | 'gte' | 'lte' | 'eq' | 'neq'
    thresholdValue: numeric('threshold_value', { precision: 20, scale: 6 }).notNull(),
    alertMessage: text('alert_message'),
    cronExpression: text('cron_expression').notNull(),
    scheduleLabel: text('schedule_label').notNull(),
    timezone: text('timezone').notNull().default('UTC'),
    lastRunAt: timestamp('last_run_at', { withTimezone: true }),
    nextRunAt: timestamp('next_run_at', { withTimezone: true }),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow(),
  },
  (table) => [
    index('idx_scheduled_query_checks_query_id').on(table.scheduledQueryId),
    index('idx_scheduled_query_checks_due').on(table.nextRunAt),
    index('idx_scheduled_query_checks_org_id').on(table.orgId),
    // One live check #1 per job: the job row mirrors it, and readers take it with [check].
    uniqueIndex('uq_scheduled_query_checks_first').on(table.scheduledQueryId).where(sql`${table.position} = 0 AND ${table.deletedAt} IS NULL`),
  ],
);

// ============================================================
// scheduled_query_runs
// ============================================================
export const scheduledQueryRuns = appSchema.table(
  'scheduled_query_runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    scheduledQueryId: uuid('scheduled_query_id')
      .references(() => scheduledQueries.id, { onDelete: 'cascade' })
      .notNull(),
    // The check this run ran; null: history before checks, and runs an older build inserts
    // during a deploy or rollback. Readers take null as the job's own columns (check #1).
    checkId: uuid('check_id').references(() => scheduledQueryChecks.id, { onDelete: 'set null' }),
    status: text('status').notNull().default('pending'), // pending | running | completed | failed
    resultRowCount: integer('result_row_count'),
    resultSnapshot: jsonb('result_snapshot').$type<Record<string, unknown>[]>(),
    resultColumns: text('result_columns').array(),
    reportSql: text('report_sql'),
    checkResultSnapshot: jsonb('check_result_snapshot').$type<Record<string, unknown>[]>(),
    checkResultColumns: text('check_result_columns').array(),
    checkResultRowCount: integer('check_result_row_count'),
    // The check as it ran (checkSql: report runs only; the rule: every run with a
    // threshold): thread replies and a late Slack post read these, not the
    // item's current settings, which may have been edited since.
    checkSql: text('check_sql'),
    // The connection the run's SQL ran on, as its scheduled query named it (W.8); null: the org's default.
    connectionId: text('connection_id'),
    thresholdMetric: text('threshold_metric'),
    thresholdColumn: text('threshold_column'),
    thresholdOperator: text('threshold_operator'),
    thresholdValue: numeric('threshold_value', { precision: 20, scale: 6 }),
    thresholdEvaluated: boolean('threshold_evaluated').default(false),
    thresholdTriggered: boolean('threshold_triggered').default(false),
    thresholdActualValue: numeric('threshold_actual_value', { precision: 20, scale: 6 }),
    slackThreadTs: text('slack_thread_ts'),
    // On a completed run: its report query was skipped (REPORT_SKIPPED_PREFIX, report-mode.ts), its result was cut at the row cap (truncated-run.ts).
    error: text('error'),
    durationMs: integer('duration_ms'),
    startedAt: timestamp('started_at', { withTimezone: true }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
  },
  (table) => [
    index('idx_scheduled_query_runs_query_id').on(table.scheduledQueryId),
    index('idx_scheduled_query_runs_status').on(table.status),
    index('idx_scheduled_query_runs_check_id').on(table.checkId),
  ],
);

// ============================================================
// notifications
// ============================================================
export const notifications = appSchema.table(
  'notifications',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: orgIdColumn(),
    userId: uuid('user_id')
      .references(() => profiles.id, { onDelete: 'cascade' })
      .notNull(),
    type: text('type').notNull(), // 'threshold_alert' | 'scheduled_run_failed' | 'scheduled_run_skipped' | 'scheduled_slack_channel_skipped' | 'scheduled_slack_channel_unchecked' | 'comment_mention' | 'comment_reply' | 'config_proposal' | 'support_access' | 'eval_regression' | 'connection_failing'
    title: text('title').notNull(),
    body: text('body').notNull(),
    scheduledQueryId: uuid('scheduled_query_id').references(() => scheduledQueries.id, {
      onDelete: 'set null',
    }),
    scheduledQueryRunId: uuid('scheduled_query_run_id').references(
      () => scheduledQueryRuns.id,
      { onDelete: 'set null' },
    ),
    // A mention goes with its comment: deleting the comment withdraws it.
    commentId: uuid('comment_id').references(() => artifactComments.id, { onDelete: 'cascade' }),
    // In-app path the notification opens, e.g. /chat/<sessionId>.
    link: text('link'),
    isRead: boolean('is_read').notNull().default(false),
    // Set = cleared from the inbox (the panel's "Clear all"); still listed under Archived.
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
  },
  (table) => [
    index('idx_notifications_user_id').on(table.userId),
    index('idx_notifications_is_read').on(table.isRead),
    index('idx_notifications_created_at').on(table.createdAt),
    index('idx_notifications_comment_id').on(table.commentId),
    // One mention notification per person per comment, however edits race.
    uniqueIndex('uq_notifications_comment_mention')
      .on(table.commentId, table.userId)
      .where(sql`${table.type} = 'comment_mention'`),
  ],
);

// ============================================================
// comment_reply_slack_queue
// ============================================================
// A comment_reply notification waiting for its Slack DM
// (src/lib/comments/notify-thread.ts): the scheduler sends a thread's queued
// comments to a person as one DM once the thread has been quiet for a minute,
// deleting the rows as its claim. A deleted comment takes its rows with it.
export const commentReplySlackQueue = appSchema.table(
  'comment_reply_slack_queue',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: orgIdColumn(),
    userId: uuid('user_id')
      .references(() => profiles.id, { onDelete: 'cascade' })
      .notNull(),
    // The thread's top-level comment.
    threadId: uuid('thread_id')
      .references(() => artifactComments.id, { onDelete: 'cascade' })
      .notNull(),
    commentId: uuid('comment_id')
      .references(() => artifactComments.id, { onDelete: 'cascade' })
      .notNull(),
    // The host the comment was posted on (a preview's own), for the DM's link.
    appUrl: text('app_url'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('idx_comment_reply_slack_queue_recipient').on(table.orgId, table.userId, table.threadId),
    index('idx_comment_reply_slack_queue_created_at').on(table.createdAt),
  ],
);

// ============================================================
// slack_thread_sessions
// ============================================================
export const slackThreadSessions = appSchema.table(
  'slack_thread_sessions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    scheduledQueryId: uuid('scheduled_query_id')
      .references(() => scheduledQueries.id, { onDelete: 'cascade' })
      .notNull(),
    slackChannel: text('slack_channel').notNull(),
    slackThreadTs: text('slack_thread_ts').notNull(),
    sessionId: uuid('session_id')
      .references(() => sessions.id, { onDelete: 'cascade' })
      .notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
  },
  (table) => [
    unique('slack_thread_sessions_channel_ts_key').on(table.slackChannel, table.slackThreadTs),
    index('idx_slack_thread_sessions_thread').on(table.slackChannel, table.slackThreadTs),
  ],
);

// ============================================================
// slack_event_claims
// ============================================================
// One row per Slack Events API event an org's app handed to a reply
// (src/lib/slack/webhook.ts): the insert that writes it is the claim,
// so a retried or replayed delivery of the same event_id starts no second run,
// on any replica. Per org: a Slack Connect channel's event reaches every org's
// app in it. The retention pass deletes rows older than a day: Slack's retries
// come within minutes, and the webhook refuses a request over five minutes old.
export const slackEventClaims = appSchema.table(
  'slack_event_claims',
  {
    orgId: uuid('org_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    /** The envelope's event_id, unique per Slack app's event. */
    eventId: text('event_id').notNull(),
    claimedAt: timestamp('claimed_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [primaryKey({ columns: [table.orgId, table.eventId] }), index('idx_slack_event_claims_org_claimed').on(table.orgId, table.claimedAt)],
);

// ============================================================
// artifact_reactions
// ============================================================
export const artifactReactions = appSchema.table(
  'artifact_reactions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    artifactId: uuid('artifact_id').references(() => artifacts.id, { onDelete: 'cascade' }),
    messageId: uuid('message_id').references(() => messages.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .references(() => profiles.id, { onDelete: 'cascade' })
      .notNull(),
    emoji: varchar('emoji', { length: 8 }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    check(
      'chk_reaction_target',
      sql`(artifact_id IS NOT NULL AND message_id IS NULL) OR (artifact_id IS NULL AND message_id IS NOT NULL)`,
    ),
    uniqueIndex('idx_reactions_unique_artifact')
      .on(table.artifactId, table.userId, table.emoji)
      .where(sql`artifact_id IS NOT NULL`),
    uniqueIndex('idx_reactions_unique_message')
      .on(table.messageId, table.userId, table.emoji)
      .where(sql`message_id IS NOT NULL`),
    index('idx_artifact_reactions_artifact').on(table.artifactId),
    index('idx_artifact_reactions_message').on(table.messageId),
    index('idx_artifact_reactions_user').on(table.userId),
  ],
);

// ============================================================
// share_events
// ============================================================
export const shareEvents = appSchema.table(
  'share_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .references(() => profiles.id, { onDelete: 'cascade' })
      .notNull(),
    sessionId: uuid('session_id')
      .references(() => sessions.id, { onDelete: 'cascade' })
      .notNull(),
    messageId: uuid('message_id').references(() => messages.id, { onDelete: 'set null' }),
    type: text('type').notNull(), // 'share' | 'ask_data_team'
    destination: text('destination').notNull(), // 'clipboard' | 'slack'
    slackChannelId: text('slack_channel_id'),
    slackChannelName: text('slack_channel_name'),
    note: text('note'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
  },
  (table) => [
    index('idx_share_events_session').on(table.sessionId),
    index('idx_share_events_user_created').on(table.userId, table.createdAt.desc()),
  ],
);

// ============================================================
// message_feedback
// ============================================================
export const messageFeedback = appSchema.table(
  'message_feedback',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: orgIdColumn(),
    userId: uuid('user_id')
      .references(() => profiles.id, { onDelete: 'cascade' })
      .notNull(),
    sessionId: uuid('session_id')
      .references(() => sessions.id, { onDelete: 'cascade' })
      .notNull(),
    messageId: uuid('message_id').references(() => messages.id, { onDelete: 'set null' }),
    rating: text('rating').notNull(), // 'positive' | 'negative'
    comment: text('comment'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow(),
  },
  (table) => [
    uniqueIndex('idx_message_feedback_unique').on(table.messageId, table.userId),
    index('idx_message_feedback_session').on(table.sessionId),
    index('idx_message_feedback_message').on(table.messageId),
  ],
);

// ============================================================
// workflows
// ============================================================
export const workflows = appSchema.table(
  'workflows',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: orgIdColumn(),
    userId: uuid('user_id')
      .references(() => profiles.id, { onDelete: 'cascade' })
      .notNull(),
    name: text('name').notNull(),
    description: text('description'),
    systemPrompt: text('system_prompt').notNull(),
    allowedTools: text('allowed_tools').array().notNull().default(sql`'{}'`),
    // Superseded by visibility (0052); nothing reads or writes it. Kept so a
    // build from before 0052 sharing the database (previews, a rollback) still
    // runs; drop it in a later migration.
    isPublic: boolean('is_public').notNull().default(false),
    // Who besides its members can open the app: 'private' | 'link' | 'org'
    // (src/lib/workflow-app/visibility.ts). The app always sets it on insert;
    // the default only applies to rows a pre-0052 build inserts, so it is the
    // closed one.
    visibility: text('visibility').$type<WorkflowVisibility>().notNull().default('private'),
    // WebContainer app: agent-authored files overlaid on the fixed template,
    // and the named read-only queries the app may run (src/lib/workflow-app).
    appFiles: jsonb('app_files').$type<AppFiles>().notNull().default({}),
    appQueries: jsonb('app_queries').$type<AppQueries>().notNull().default({}),
    // JPEG/PNG data URL the app renders of itself after a healthy build (the
    // host can't screenshot the cross-origin sandbox); shown on the Apps list.
    thumbnail: text('thumbnail'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow(),
  },
  (table) => [
    index('idx_workflows_user_id').on(table.userId),
    index('idx_workflows_is_public').on(table.isPublic),
    index('idx_workflows_visibility').on(table.visibility),
    check('workflows_visibility_check', sql`${table.visibility} IN ('private','link','org')`),
  ],
);

// ============================================================
// workflow_members
// ============================================================
export const workflowMembers = appSchema.table(
  'workflow_members',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workflowId: uuid('workflow_id')
      .references(() => workflows.id, { onDelete: 'cascade' })
      .notNull(),
    userId: uuid('user_id')
      .references(() => profiles.id, { onDelete: 'cascade' })
      .notNull(),
    role: text('role').notNull(), // 'owner' | 'editor'
    invitedBy: uuid('invited_by').references(() => profiles.id),
    invitedAt: timestamp('invited_at', { withTimezone: true }).defaultNow(),
  },
  (table) => [
    unique('workflow_members_workflow_user_key').on(table.workflowId, table.userId),
    index('idx_workflow_members_workflow_id').on(table.workflowId),
    index('idx_workflow_members_user_id').on(table.userId),
  ],
);

// ============================================================
// dashboards
// ============================================================
export const dashboards = appSchema.table(
  'dashboards',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: orgIdColumn(),
    userId: uuid('user_id')
      .references(() => profiles.id, { onDelete: 'cascade' })
      .notNull(),
    sessionId: uuid('session_id')
      .references(() => sessions.id, { onDelete: 'cascade' })
      .notNull(),
    title: text('title').notNull(),
    description: text('description'),
    layoutConfig: jsonb('layout_config').$type<DashboardLayoutConfig>().notNull().default({ columns: 12, rowHeight: 80 }),
    filterDefinitions: jsonb('filter_definitions').$type<DashboardFilterDefinition[]>().notNull().default([]),
    filterValues: jsonb('filter_values').$type<Record<string, unknown>>().notNull().default({}),
    // Superseded by view_access and edit_access (0068), as on sessions.
    isPublic: boolean('is_public').notNull().default(false),
    orgCanEdit: boolean('org_can_edit').notNull().default(false),
    // 'org': org members may view; 'public': anyone with the link may
    // (src/lib/access/visibility.ts).
    viewAccess: text('view_access').$type<DashboardViewAccess>().notNull().default('private'),
    // 'org': every member may edit (src/lib/access/org-edit.ts). Mirrored onto
    // the backing session so the dashboard chat sidebar follows.
    editAccess: text('edit_access').$type<EditAccess>().notNull().default('private'),
    thumbnail: text('thumbnail'),
    activeVersionId: uuid('active_version_id'),
    certifiedBy: uuid('certified_by').references(() => profiles.id, { onDelete: 'set null' }),
    certifiedAt: timestamp('certified_at', { withTimezone: true }),
    // The certification review that passed, and the certification content hash
    // of the dashboard it passed on (src/lib/dashboards/certification.ts). An
    // edit that changes the hash revokes the certification. Plain uuid, no FK:
    // the reviews table references dashboards, and a pruned review must not
    // take the certification with it.
    certifiedReviewId: uuid('certified_review_id'),
    certifiedContentHash: text('certified_content_hash'),
    // The dashboard_versions row the certification is pinned to. Plain uuid,
    // like active_version_id.
    certifiedVersionId: uuid('certified_version_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow(),
  },
  (table) => [
    index('idx_dashboards_user_id').on(table.userId),
    index('idx_dashboards_session_id').on(table.sessionId),
    index('idx_dashboards_public_updated_at')
      .on(table.updatedAt.desc())
      .where(sql`${table.isPublic} = true`),
    // The public gallery's, on view_access; the one above goes with is_public.
    index('idx_dashboards_view_public_updated_at')
      .on(table.updatedAt.desc())
      .where(sql`${table.viewAccess} = 'public'`),
    check('dashboards_view_access_check', sql`${table.viewAccess} IN ('private','org','public')`),
    check('dashboards_edit_access_check', sql`${table.editAccess} IN ('private','org')`),
  ],
);

// ============================================================
// dashboard_widgets
// ============================================================
export const dashboardWidgets = appSchema.table(
  'dashboard_widgets',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    dashboardId: uuid('dashboard_id')
      .references(() => dashboards.id, { onDelete: 'cascade' })
      .notNull(),
    type: text('type').notNull(), // 'chart' | 'kpi' | 'table'
    title: text('title'),
    config: jsonb('config').$type<ChartConfig | KPIConfig | TableData>().notNull(),
    position: jsonb('position').$type<WidgetPosition>().notNull(),
    datasetId: uuid('dataset_id'), // FK added in Phase 2 when dashboard_datasets table exists
    query: text('query'),
    queryParams: jsonb('query_params').$type<Record<string, string> | null>(),
    // Non-Snowflake / unified data source. Null = legacy Snowflake widget (uses query/queryParams).
    dataSource: jsonb('data_source').$type<WidgetDataSource | null>(),
    // The org connection all of the widget's SQL runs on (query, data_source, grains,
    // aggregate; W.8); null: the org's default, or a widget without SQL.
    connectionId: text('connection_id'),
    sortOrder: integer('sort_order').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow(),
    // When a refresh last wrote the shared rows with nothing failing (refresh.ts
    // saveConfig), even identical ones; layout and title writes leave it, and so
    // does a partly failed refresh (the failed parts keep their old rows). Null:
    // none since this column was added. Clears another tab's refresh flags.
    dataUpdatedAt: timestamp('data_updated_at', { withTimezone: true }),
  },
  (table) => [
    index('idx_dashboard_widgets_dashboard_id').on(table.dashboardId),
  ],
);

// ============================================================
// dashboard_versions
// ============================================================
export const dashboardVersions = appSchema.table(
  'dashboard_versions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    dashboardId: uuid('dashboard_id')
      .references(() => dashboards.id, { onDelete: 'cascade' })
      .notNull(),
    versionNumber: integer('version_number').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    snapshot: jsonb('snapshot').$type<DashboardSnapshot>().notNull(),
    authorKind: text('author_kind').notNull(), // 'agent' | 'baseline' | 'user'
    authorUserId: uuid('author_user_id').references(() => profiles.id, { onDelete: 'set null' }),
    runId: uuid('run_id').references(() => runs.id, { onDelete: 'set null' }),
    triggerMessageId: uuid('trigger_message_id').references(() => messages.id, { onDelete: 'set null' }),
    changeSummary: text('change_summary'),
    restoredFromVersionId: uuid('restored_from_version_id'),
    thumbnail: text('thumbnail'),
    // Set when this version was certified: the passing review it was certified
    // on. Certified versions are never pruned, and restoring one re-certifies.
    certifiedReviewId: uuid('certified_review_id'),
  },
  (table) => [
    unique('dashboard_versions_dashboard_version_key').on(table.dashboardId, table.versionNumber),
    index('idx_dashboard_versions_dashboard_created').on(table.dashboardId, table.createdAt.desc()),
  ],
);

// ============================================================
// dashboard_certification_reviews
// ============================================================
// One row per certification review — an agent run in the dashboard's session
// that audits every widget against the data team's criteria (answer-surface
// sources, simple logic, simple scope) and proposes fixes. `pre_audit` holds
// the deterministic facts gathered before the reviewer ran; `widgets` and
// `fix_plan` hold its submitted result after the server has enforced the
// blocking rules. A `passed` review lets the owner certify, but only while the
// dashboard's certification content hash still equals `content_hash`.
export const dashboardCertificationReviews = appSchema.table(
  'dashboard_certification_reviews',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    dashboardId: uuid('dashboard_id')
      .references(() => dashboards.id, { onDelete: 'cascade' })
      .notNull(),
    runId: uuid('run_id').references(() => runs.id, { onDelete: 'set null' }),
    requestedBy: uuid('requested_by')
      .references(() => profiles.id, { onDelete: 'cascade' })
      .notNull(),
    status: text('status').notNull().default('running'), // running | passed | changes_requested | incomplete
    contentHash: text('content_hash').notNull(),
    preAudit: jsonb('pre_audit').$type<CertificationPreAuditWidget[]>(),
    dashboardFindings: jsonb('dashboard_findings').$type<CertificationFinding[]>(),
    widgets: jsonb('widgets').$type<CertificationWidgetReview[]>(),
    fixPlan: jsonb('fix_plan').$type<CertificationFixPlan>(),
    summary: text('summary'),
    // Dashboard title the review saw, so a later review can carry the title
    // check when it hasn't changed.
    dashboardTitle: text('dashboard_title'),
    // The automatic fix loop (src/lib/dashboards/certification-loop.ts): every
    // review started by one Certify click shares a loop_id; round 0 is the
    // first review, round n follows the n-th fix run.
    loopId: uuid('loop_id'),
    round: integer('round').notNull().default(0),
    fixRunId: uuid('fix_run_id'),
    loopStopReason: text('loop_stop_reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
  },
  (table) => [
    index('idx_dashboard_cert_reviews_dashboard_created').on(table.dashboardId, table.createdAt.desc()),
    uniqueIndex('idx_dashboard_cert_reviews_run_id').on(table.runId),
  ],
);

// ============================================================
// dashboard_bookmarks
// ============================================================
export const dashboardBookmarks = appSchema.table(
  'dashboard_bookmarks',
  {
    userId: uuid('user_id')
      .references(() => profiles.id, { onDelete: 'cascade' })
      .notNull(),
    dashboardId: uuid('dashboard_id')
      .references(() => dashboards.id, { onDelete: 'cascade' })
      .notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.dashboardId] }),
    index('idx_dashboard_bookmarks_user_id').on(table.userId),
    index('idx_dashboard_bookmarks_dashboard_id').on(table.dashboardId),
  ],
);

// ============================================================
// workflow_bookmarks
// ============================================================
// An app someone else made, kept in the bookmarker's My Apps. As
// dashboard_bookmarks: no org_id, scoped through the workflow's.
export const workflowBookmarks = appSchema.table(
  'workflow_bookmarks',
  {
    userId: uuid('user_id')
      .references(() => profiles.id, { onDelete: 'cascade' })
      .notNull(),
    workflowId: uuid('workflow_id')
      .references(() => workflows.id, { onDelete: 'cascade' })
      .notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.workflowId] }),
    // Deleting a workflow cascades here by workflow_id, which the key doesn't lead with.
    index('idx_workflow_bookmarks_workflow_id').on(table.workflowId),
  ],
);

// ============================================================
// time_saved_estimates
// ============================================================
// One row per evaluated conversation (session). A nightly job scores "settled"
// sessions — those whose last activity was the prior day — with an LLM judge,
// then converts the judgment into analyst-hours-saved via the rate card in
// src/lib/agent/time-saved-rubric.ts. Powers the "Hours Saved" chart on /usage.
//
// Grain is one row per session (unique session_id) so the nightly pass is
// idempotent and every daily total drills down to specific conversations.
// `signals` + `rationale` + `rubric_version` make each number auditable and
// re-scoreable after a re-pricing.
export const timeSavedEstimates = appSchema.table(
  'time_saved_estimates',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: orgIdColumn(),
    sessionId: uuid('session_id')
      .references(() => sessions.id, { onDelete: 'cascade' })
      .notNull(),
    userId: uuid('user_id').references(() => profiles.id, { onDelete: 'set null' }),
    // The day the work is attributed to (= the session's last-activity date, UTC).
    activityDate: timestamp('activity_date', { withTimezone: true }).notNull(),
    isAnalytical: boolean('is_analytical').notNull(),
    answerQuality: text('answer_quality').notNull(), // none | partial | good | excellent
    complexityTier: text('complexity_tier').notNull(), // trivial | standard | involved | complex
    hoursSaved: numeric('hours_saved', { precision: 6, scale: 2 }).notNull().default('0'),
    signals: jsonb('signals').$type<Record<string, unknown>>(),
    rationale: text('rationale'),
    judgeModel: text('judge_model').notNull(),
    rubricVersion: text('rubric_version').notNull(),
    evaluatedAt: timestamp('evaluated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('time_saved_estimates_session_key').on(table.sessionId),
    index('idx_time_saved_estimates_activity_date').on(table.activityDate),
  ],
);

// ============================================================
// page_views (analytics-only, no FK references)
// ============================================================
export const pageViews = appSchema.table(
  'page_views',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: orgIdColumn(),
    userId: uuid('user_id').notNull(),
    visitedPath: text('visited_path').notNull(),
    dashboardId: uuid('dashboard_id'),
    sessionId: text('session_id'),
    referrer: text('referrer'),
    userAgent: text('user_agent'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
  },
  (table) => [
    index('idx_page_views_user_created').on(table.userId, table.createdAt.desc()),
    index('idx_page_views_visited_path_created').on(table.visitedPath, table.createdAt.desc()),
    index('idx_page_views_created_at').on(table.createdAt),
    index('idx_page_views_org_created').on(table.orgId, table.createdAt.desc()),
  ],
);

// ============================================================
// decks
// ============================================================
export const decks = appSchema.table(
  'decks',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: orgIdColumn(),
    userId: uuid('user_id').references(() => profiles.id, { onDelete: 'cascade' }).notNull(),
    sessionId: uuid('session_id').references(() => sessions.id, { onDelete: 'cascade' }).notNull(),
    title: text('title').notNull(),
    subtitle: text('subtitle'),
    sourceSessionId: uuid('source_session_id'), // plain uuid, no FK (matches sessions.forkedFrom)
    sourceSnapshot: jsonb('source_snapshot').$type<Record<string, unknown>>(),
    visibility: text('visibility').notNull().default('private'),
    approvedOutline: jsonb('approved_outline').$type<OutlineItem[] | null>(),
    theme: jsonb('theme').$type<DeckTheme | null>(),
    thumbnail: text('thumbnail'),
    activeVersionId: uuid('active_version_id'), // plain uuid, no FK
    certifiedBy: uuid('certified_by').references(() => profiles.id, { onDelete: 'set null' }),
    certifiedAt: timestamp('certified_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow(),
  },
  (table) => [
    index('idx_decks_user_id').on(table.userId),
    index('idx_decks_session_id').on(table.sessionId),
    index('idx_decks_visibility_updated_at').on(table.visibility, table.updatedAt.desc()),
    check('decks_visibility_check', sql`${table.visibility} IN ('private','org')`),
  ],
);

export const deckAssets = appSchema.table(
  'deck_assets',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    deckId: uuid('deck_id').references(() => decks.id, { onDelete: 'cascade' }).notNull(),
    mediaType: text('media_type').notNull(),
    data: text('data').notNull(),
    caption: text('caption'),
    altText: text('alt_text'),
    sourceNote: text('source_note'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
  },
  (table) => [
    index('idx_deck_assets_deck_id').on(table.deckId),
    check('deck_assets_media_type_check', sql`${table.mediaType} IN ('image/png','image/jpeg','image/webp')`),
  ],
);

export const deckSlides = appSchema.table(
  'deck_slides',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    deckId: uuid('deck_id').references(() => decks.id, { onDelete: 'cascade' }).notNull(),
    sortOrder: integer('sort_order').notNull().default(0),
    type: text('type').notNull(),
    config: jsonb('config').$type<SlideConfig>().notNull(),
    kicker: text('kicker'),
    speakerNotes: text('speaker_notes').notNull().default(''),
    sourceLabel: text('source_label'),
    query: text('query'),
    // The connection `query` ran on, shown beside it. Null on slides from before 0109.
    connectionLabel: text('connection_label'),
    assetId: uuid('asset_id').references(() => deckAssets.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow(),
  },
  (table) => [index('idx_deck_slides_deck_id').on(table.deckId)],
);

export const deckVersions = appSchema.table(
  'deck_versions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    deckId: uuid('deck_id').references(() => decks.id, { onDelete: 'cascade' }).notNull(),
    versionNumber: integer('version_number').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    snapshot: jsonb('snapshot').$type<DeckSnapshot>().notNull(),
    authorKind: text('author_kind').notNull(),
    authorUserId: uuid('author_user_id').references(() => profiles.id, { onDelete: 'set null' }),
    runId: uuid('run_id'), // plain uuid, no FK
    triggerMessageId: uuid('trigger_message_id').references(() => messages.id, { onDelete: 'set null' }),
    changeSummary: text('change_summary'),
    restoredFromVersionId: uuid('restored_from_version_id'),
    thumbnail: text('thumbnail'),
  },
  (table) => [
    unique('deck_versions_deck_version_key').on(table.deckId, table.versionNumber),
    index('idx_deck_versions_deck_created').on(table.deckId, table.createdAt.desc()),
  ],
);

export const deckShares = appSchema.table(
  'deck_shares',
  {
    deckId: uuid('deck_id').references(() => decks.id, { onDelete: 'cascade' }).notNull(),
    userId: uuid('user_id').references(() => profiles.id, { onDelete: 'cascade' }).notNull(),
    role: text('role').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.deckId, table.userId] }),
    index('idx_deck_shares_user_id').on(table.userId),
    check('deck_shares_role_check', sql`${table.role} IN ('viewer','editor')`),
  ],
);

export const deckThemes = appSchema.table(
  'deck_themes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: orgIdColumn(),
    userId: uuid('user_id').references(() => profiles.id, { onDelete: 'cascade' }).notNull(),
    name: text('name').notNull(),
    theme: jsonb('theme').$type<DeckTheme>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
  },
  (table) => [
    // Per org.
    uniqueIndex('deck_themes_user_org_name_key').on(table.userId, table.orgId, table.name),
  ],
);

// data_team_request_drafts
// ============================================================
export const dataTeamRequestDrafts = appSchema.table(
  'data_team_request_drafts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    runId: uuid('run_id')
      .references(() => runs.id, { onDelete: 'cascade' })
      .notNull(),
    userId: uuid('user_id')
      .references(() => profiles.id, { onDelete: 'cascade' })
      .notNull(),
    title: text('title').notNull(),
    description: text('description').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
  },
  (table) => [
    index('idx_data_team_request_drafts_user_consumed_expires').on(
      table.userId,
      table.consumedAt,
      table.expiresAt,
    ),
  ],
);

// ============================================================
// labels
// ============================================================
// Shared, org-wide tags. Anyone may create one; only the owner — or an admin,
// checked in the route layer via src/lib/admin.ts — may rename it, edit its
// description, or delete it. Once created, a label can be applied by anyone to
// any conversation or dashboard they can edit.
export const labels = appSchema.table(
  'labels',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: orgIdColumn(),
    name: text('name').notNull(),
    description: text('description'),
    // Palette token from src/lib/labels/colors.ts, not a hex value.
    color: text('color').notNull().default('slate'),
    ownerUserId: uuid('owner_user_id')
      .references(() => profiles.id, { onDelete: 'cascade' })
      .notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    // Case-insensitive and per org: "Revenue" and "revenue" are the same label
    // within an org, and two orgs may each have one.
    uniqueIndex('labels_org_name_lower_key').on(table.orgId, sql`lower(${table.name})`),
    index('idx_labels_owner_user_id').on(table.ownerUserId),
  ],
);

// ============================================================
// session_labels
// ============================================================
export const sessionLabels = appSchema.table(
  'session_labels',
  {
    sessionId: uuid('session_id')
      .references(() => sessions.id, { onDelete: 'cascade' })
      .notNull(),
    labelId: uuid('label_id')
      .references(() => labels.id, { onDelete: 'cascade' })
      .notNull(),
    createdBy: uuid('created_by').references(() => profiles.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.sessionId, table.labelId] }),
    index('idx_session_labels_label_id').on(table.labelId),
  ],
);

// ============================================================
// dashboard_labels
// ============================================================
export const dashboardLabels = appSchema.table(
  'dashboard_labels',
  {
    dashboardId: uuid('dashboard_id')
      .references(() => dashboards.id, { onDelete: 'cascade' })
      .notNull(),
    labelId: uuid('label_id')
      .references(() => labels.id, { onDelete: 'cascade' })
      .notNull(),
    createdBy: uuid('created_by').references(() => profiles.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.dashboardId, table.labelId] }),
    index('idx_dashboard_labels_label_id').on(table.labelId),
  ],
);

// ============================================================
// api_tokens
// ============================================================
// Personal bearer tokens for the remote MCP server (`POST /mcp`) and for
// scripts hitting the same validation path. The raw value is shown exactly
// once at creation and never stored — only its SHA-256 hash, so a database
// leak yields nothing usable.
//
// `prefix` is the human-identifiable head of the token (`query_` + the first
// 6 chars of the random part). It is what the management UI lists and what
// makes a leaked token traceable back to a row without knowing the secret.
//
// Revocation is a soft delete: rows are kept with `revoked_at` set so the
// audit log's token_id FK stays resolvable after a user revokes.
//
// An OAuth grant (src/lib/mcp-server/oauth/) is a row here too, so
// it shares resolveToken's checks, the audit trail and Settings' revoke
// button. Its `oauth_client_*` columns are set, `token_hash` is the current
// access token (it expires at `expires_at`), and `refresh_token_hash` the
// current refresh token; a refresh replaces both on the same row, so the
// grant keeps one token_id for its whole life. The refresh tokens it replaced
// are kept in oauth_refresh_token_history. Personal tokens leave the OAuth
// columns null and never expire.
export const apiTokens = appSchema.table(
  'api_tokens',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: orgIdColumn(),
    userId: uuid('user_id')
      .references(() => profiles.id, { onDelete: 'cascade' })
      .notNull(),
    name: text('name').notNull(),
    tokenHash: text('token_hash').notNull(),
    prefix: text('prefix').notNull(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    // The OAuth client's self-declared name, shown in Settings. Null for a personal token.
    oauthClientName: text('oauth_client_name'),
    // SHA-256 hex of the client_id the grant was issued to; a refresh must present the same one.
    oauthClientHash: text('oauth_client_hash'),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    refreshTokenHash: text('refresh_token_hash'),
    refreshExpiresAt: timestamp('refresh_expires_at', { withTimezone: true }),
  },
  (table) => [
    // Lookup on every authenticated MCP request — the hash is the only index
    // the hot path touches. Unique so two rows can never share a secret.
    uniqueIndex('api_tokens_token_hash_key').on(table.tokenHash),
    index('idx_api_tokens_user_id').on(table.userId),
    uniqueIndex('api_tokens_refresh_token_hash_key').on(table.refreshTokenHash),
  ],
);

// ============================================================
// oauth_refresh_token_history
// ============================================================
// Every refresh token an OAuth grant (api_tokens) has rotated away from, by
// SHA-256. One presented again, past a short grace, means someone
// other than the client holds the grant, which is then revoked (RFC 9700
// §4.14.2). All of them, not just the last: a thief who refreshed twice must
// not push the stolen token out of view. Rows older than a refresh token's
// life are pruned by the grant's next refresh, since such a token would be
// expired anyway.
export const oauthRefreshTokenHistory = appSchema.table(
  'oauth_refresh_token_history',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: orgIdColumn(),
    tokenId: uuid('token_id')
      .references(() => apiTokens.id, { onDelete: 'cascade' })
      .notNull(),
    tokenHash: text('token_hash').notNull(),
    rotatedAt: timestamp('rotated_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    uniqueIndex('oauth_refresh_token_history_token_hash_key').on(table.tokenHash),
    index('idx_oauth_refresh_token_history_token_rotated').on(table.tokenId, table.rotatedAt),
  ],
);

// ============================================================
// oauth_authorization_codes
// ============================================================
// One row per approval on /oauth/authorize: the code the MCP client
// exchanges at /api/oauth/token for a grant (an api_tokens row). Only the
// code's SHA-256 is stored. Single use: `used_at` is set by the exchange, and
// `token_id` names the grant it produced, so a replayed code revokes that
// grant (RFC 6749 §4.1.2). Expired rows are deleted when the same user approves again.
export const oauthAuthorizationCodes = appSchema.table(
  'oauth_authorization_codes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: orgIdColumn(),
    userId: uuid('user_id')
      .references(() => profiles.id, { onDelete: 'cascade' })
      .notNull(),
    codeHash: text('code_hash').notNull(),
    clientHash: text('client_hash').notNull(),
    clientName: text('client_name').notNull(),
    redirectUri: text('redirect_uri').notNull(),
    codeChallenge: text('code_challenge').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    tokenId: uuid('token_id').references(() => apiTokens.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('oauth_authorization_codes_code_hash_key').on(table.codeHash),
    index('idx_oauth_authorization_codes_user_expires').on(table.userId, table.expiresAt),
  ],
);

// ============================================================
// mcp_audit_log
// ============================================================
// One row per MCP tool invocation (RFC §8). Doubles as the rate-limiter's
// counter: the limiter counts rows for a user in the token's org inside the trailing window,
// which keeps the limit correct across horizontally scaled instances without
// needing Redis.
//
// Rows are written for rejected calls too (`outcome: 'rate_limited'`), so a
// client hammering the endpoint cannot reset its own window by failing.
export const mcpAuditLog = appSchema.table(
  'mcp_audit_log',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: orgIdColumn(),
    // set null (not cascade), same reasoning as token_id below: deleting a
    // profile must not erase the audit trail either. What survives is the
    // forensic content — tool, outcome, timing, ip, user_agent — even once
    // both attribution columns are null.
    userId: uuid('user_id').references(() => profiles.id, { onDelete: 'set null' }),
    // set null (not cascade): revoking a token must not erase its history.
    tokenId: uuid('token_id').references(() => apiTokens.id, { onDelete: 'set null' }),
    toolName: text('tool_name').notNull(),
    // success | error | rate_limited | timeout
    outcome: text('outcome').notNull(),
    errorMessage: text('error_message'),
    durationMs: integer('duration_ms'),
    sessionId: uuid('session_id'), // plain uuid, no FK — a deleted session must not delete its audit trail
    runId: uuid('run_id'),
    // Attribution for a leaked token: every row for one token otherwise carries
    // the same user_id and token_id, so the caller's address is the only thing
    // that separates the owner's traffic from an attacker's. Nullable — a
    // request can arrive without either header, and a missing value must not
    // block the audit row. See src/lib/mcp-server/client-info.ts for why the
    // *last* X-Forwarded-For entry is the trustworthy one.
    ip: text('ip'),
    userAgent: text('user_agent'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    // Token for audit lookups; admission counts by user in one org since a cutoff.
    index('idx_mcp_audit_token_created').on(table.tokenId, table.createdAt.desc()),
    index('idx_mcp_audit_user_created').on(table.userId, table.createdAt.desc()),
    // "What else came from this address?" — the query an incident starts with.
    index('idx_mcp_audit_ip_created').on(table.ip, table.createdAt.desc()),
    index('idx_mcp_audit_org_created').on(table.orgId, table.createdAt.desc()),
  ],
);

// ============================================================
// custom_fonts
// ============================================================
// Font files uploaded from Settings → Typography so design can try typefaces
// that aren't on Google Fonts. The catalog is workspace-wide (anyone can see
// and select an uploaded family); which family is *active* is a per-browser
// preference, like the theme, so trying a font never restyles anyone else.
//
// The binary lives in the row rather than on disk: pods have no shared
// filesystem, and a font is ~100 KB–2 MB, well inside what Postgres serves
// comfortably. `/api/fonts/[id]/file` streams it with immutable cache headers
// (rows are never edited in place — a re-upload is a new id).
const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType() {
    return 'bytea';
  },
});

export const customFonts = appSchema.table(
  'custom_fonts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: orgIdColumn(),
    /** CSS `font-family` name, e.g. "Faustina". Faces of one family share it. */
    family: text('family').notNull(),
    /** `font-style` for the @font-face: 'normal' | 'italic'. */
    style: text('style').notNull().default('normal'),
    /** `font-weight` descriptor: "400", or a range like "100 900" for variable fonts. */
    weight: text('weight').notNull().default('400'),
    fileName: text('file_name').notNull(),
    /** font/ttf | font/otf | font/woff | font/woff2 — also picks the @font-face format(). */
    mediaType: text('media_type').notNull(),
    byteSize: integer('byte_size').notNull(),
    data: bytea('data').notNull(),
    uploadedBy: uuid('uploaded_by').references(() => profiles.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('idx_custom_fonts_family').on(table.family),
    check('custom_fonts_style_check', sql`${table.style} IN ('normal','italic')`),
    check(
      'custom_fonts_media_type_check',
      sql`${table.mediaType} IN ('font/ttf','font/otf','font/woff','font/woff2')`,
    ),
  ],
);

// ============================================================
// audit_events
// ============================================================
// Append-only record of privileged actions (e.g. admin impersonation) for
// incident review. `target` is whatever the action was aimed at — an email
// for impersonation.
export const auditEvents = appSchema.table(
  'audit_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: orgIdColumn(),
    // When the row is written, not when its transaction began (now()): account deletion's audit
    // rewrite is bounded by created_at, and an invite waiting on the deletion's role lock began first.
    createdAt: timestamp('created_at', { withTimezone: true }).default(sql`clock_timestamp()`).notNull(),
    actorEmail: text('actor_email').notNull(),
    action: text('action').notNull(),
    target: text('target'),
    metadata: jsonb('metadata').$type<Record<string, unknown>>(),
    // An impersonation.stop row's metadata.startId, null on every other row, for
    // impersonationStopped. A column, not metadata->>'startId', because
    // ->> isn't leakproof: under enforced RLS no index on it can run ahead of the
    // org_isolation policy, and text = is.
    stopStartId: text('stop_start_id').generatedAlwaysAs(
      sql`CASE WHEN "action" = 'impersonation.stop' THEN "metadata"->>'startId' END`,
    ),
  },
  (table) => [
    index('idx_audit_events_action_created').on(table.action, table.createdAt),
    // Settings → Admin → Audit log: an org's rows newest first, keyset on (created_at, id).
    index('idx_audit_events_org_created').on(table.orgId, table.createdAt, table.id),
    // The audit log's actor and action filters, same order.
    index('idx_audit_events_org_actor_created').on(table.orgId, table.actorEmail, table.createdAt, table.id),
    index('idx_audit_events_org_action_created').on(table.orgId, table.action, table.createdAt, table.id),
    // 0110's lookup index on metadata->>'startId'. This build no longer reads it, but builds
    // without stop_start_id (preview's shared database, a prod rollback) still do: kept until a later
    // cleanup migration drops it.
    index('idx_audit_events_stop_start_id')
      .on(sql`(${table.metadata}->>'startId')`)
      .where(sql`${table.action} = 'impersonation.stop'`),
    // impersonationStopped: an impersonation's stop row by its startId, on every impersonated request,
    // also under enforced RLS. Partial: stop rows are a sliver of the table.
    index('idx_audit_events_stop_start_id_col').on(table.stopStartId).where(sql`${table.stopStartId} IS NOT NULL`),
  ],
);

// ============================================================
// warehouse_query_log
// ============================================================
// One row per user-meaningful warehouse query: who ran what, from
// where, how long it took and how it ended. Holds the FULL SQL text, readable
// by the org's admins only (Settings → Admin → Query history); logs elsewhere
// carry sql_digest, never the text. Written best-effort by
// src/lib/warehouse/query-log.ts. The refs are plain uuids, no FK: deleting a
// session or dashboard must not delete its query history.
export const warehouseQueryLog = appSchema.table(
  'warehouse_query_log',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: orgIdColumn(),
    /** Who asked; null for the scheduler and other system work. */
    userId: uuid('user_id').references(() => profiles.id, { onDelete: 'set null' }),
    /** The admin really acting while impersonating user_id, or who clicked a scheduled query's Run now; else null. */
    actingUserId: uuid('acting_user_id').references(() => profiles.id, { onDelete: 'set null' }),
    /** The QueryLogPurpose (src/lib/warehouse/query-log.ts). */
    purpose: text('purpose').notNull(),
    sessionId: uuid('session_id'),
    runId: uuid('run_id'),
    dashboardId: uuid('dashboard_id'),
    scheduledQueryId: uuid('scheduled_query_id'),
    workflowId: uuid('workflow_id'),
    /**
     * The org connection the query ran on (W.8): the id resolved when it
     * ran, so a later default change doesn't move it. Null on rows logged before
     * the column existed (not backfilled, see drizzle/0100) or by an older build.
     */
    connectionId: text('connection_id'),
    /** At most MAX_LOGGED_SQL_BYTES of the SQL; sql_truncated says whether it was cut. */
    sqlText: text('sql_text').notNull(),
    sqlTruncated: boolean('sql_truncated').notNull().default(false),
    /** sha256 of the full SQL, first 12 hex chars: the id the stdout logs use. */
    sqlDigest: text('sql_digest').notNull(),
    /** Rows fetched (after any cap); null when the query failed. */
    rowCount: integer('row_count'),
    durationMs: integer('duration_ms').notNull(),
    /**
     * Bytes the engine says the query processed (QueryUsage.bytesProcessed:
     * BigQuery, ClickHouse); null for engines that don't report it,
     * failed queries, and rows logged before the column existed (drizzle/0125).
     */
    bytesProcessed: bigint('bytes_processed', { mode: 'number' }),
    /** A failed query's code as its engine's client reads it (WarehouseClient.errorCode: SQLSTATE or driver code, never the message); null on success. */
    errorCode: text('error_code'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('idx_warehouse_query_log_org_created').on(table.orgId, table.createdAt, table.id),
    index('idx_warehouse_query_log_org_user_created').on(table.orgId, table.userId, table.createdAt, table.id),
    // The purpose filter.
    index('idx_warehouse_query_log_org_purpose_created').on(table.orgId, table.purpose, table.createdAt, table.id),
    // History's connection filter (W.11) and usage per connection (W.12).
    index('idx_warehouse_query_log_org_connection_created').on(table.orgId, table.connectionId, table.createdAt, table.id),
    // For ON DELETE SET NULL: a profile delete finds its rows here instead of
    // scanning the log (the org-leading index above can't serve user_id alone).
    // Partial: system rows have no user_id, and acting_user_id is set only
    // while impersonating or on Run now; the FK's `user_id = $1` implies NOT NULL.
    index('idx_warehouse_query_log_user').on(table.userId).where(sql`user_id IS NOT NULL`),
    index('idx_warehouse_query_log_acting_user').on(table.actingUserId).where(sql`acting_user_id IS NOT NULL`),
  ],
);

// ============================================================
// warehouse_query_daily_usage
// ============================================================
// The query history rows the retention purge has deleted, summed per org and
// UTC day: the purge moves a batch's queries here in the statement
// that deletes them (src/lib/scheduler/retention-purge.ts), so each query is
// counted in exactly one of the two tables and the monthly warehouse budget
// (warehouse-limits.ts) sums both. Only queries that ran: refusals aren't
// counted. The purge keeps this month and the last.
export const warehouseQueryDailyUsage = appSchema.table(
  'warehouse_query_daily_usage',
  {
    orgId: uuid('org_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    day: date('day', { mode: 'string' }).notNull(),
    /**
     * The connection of the purged rows, for usage per connection
     * (W.12). '' stands for query history's null: rows logged before connections
     * were recorded, and totals summed before this column existed.
     * Not null so it is in the primary key, which publications need as the
     * replica identity for UPDATE and DELETE. Connection ids are never ''.
     */
    connectionId: text('connection_id').notNull().default(''),
    queryCount: integer('query_count').notNull(),
    durationMs: bigint('duration_ms', { mode: 'number' }).notNull(),
    /** The purged rows' bytes_processed summed; null when none of them reported bytes. */
    bytesProcessed: bigint('bytes_processed', { mode: 'number' }),
  },
  (table) => [primaryKey({ columns: [table.orgId, table.day, table.connectionId] })],
);

// ============================================================
// org_config_versions
// ============================================================
// Append-only history of the org's config files (org.yaml, semantic.yaml,
// knowledge.md, evals.yaml; see src/lib/org-config). Rows are never updated: a save
// inserts the next version, and the current config is the highest version.
// The raw texts are stored, not the parsed result, so comments and formatting
// round-trip through export/import. Every row was validated when written.
export const orgConfigVersions = appSchema.table(
  'org_config_versions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    // Every version is SINGLE_ORG_ID's until 11.3 scopes reads by
    // org. The unique key stays on version alone until then: builds still
    // running against a shared database number versions globally. Restrict, not
    // cascade: deleting an org must not silently drop its config history.
    orgId: uuid('org_id')
      .default(SINGLE_ORG_ID)
      .notNull()
      .references(() => organizations.id, { onDelete: 'restrict' }),
    version: integer('version').notNull(),
    orgYaml: text('org_yaml').notNull().default(''),
    semanticYaml: text('semantic_yaml').notNull().default(''),
    knowledgeMd: text('knowledge_md').notNull().default(''),
    /** The org's eval cases (src/lib/evals/case-schema.ts); not part of the agent's config. */
    evalsYaml: text('evals_yaml').notNull().default(''),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    /** Email of the admin who saved this version. */
    createdBy: text('created_by'),
    note: text('note'),
    /** ORG_CONFIG_SCHEMA_VERSION of the build that saved it (src/lib/org-config/migrations.ts). */
    schemaVersion: integer('schema_version').notNull().default(1),
  },
  (table) => [unique('org_config_versions_version_key').on(table.version)],
);

// ============================================================
// org_secrets
// ============================================================
// Values behind "secret:NAME" references in the org config, AES-256-GCM
// encrypted (src/lib/org-config/secret-crypto.ts). The name is bound into the
// ciphertext as associated data, so a row's ciphertext can't be moved to
// another name. v2 also binds the org. v1 doesn't: it is under the one
// deployment-wide key with the name alone, so org_secrets_v1_name_key keeps v1
// names unique across orgs even once step 2 lets names repeat, and a v1
// ciphertext can't be copied into another org's row of the same name.
// key_version names the key derivation used, for rotation.
// Names are unique per org: saves and lookups go by (org_id, name).
// The name-only primary key stays while builds on the shared preview database
// upsert on it (ON CONFLICT (name)); dropping it, which lets two orgs use the
// same name, is step 2, a follow-up. That migration must first
// build org_secrets_v1_name_key unconditionally (0119 skips it where a v1 name
// already repeats) or refuse while v1 rows exist; org-secrets-step2.test.ts
// checks it. Restrict, like
// org_config_versions: deleting an org must not silently drop its secrets.
export const orgSecrets = appSchema.table(
  'org_secrets',
  {
    name: text('name').primaryKey(),
    orgId: uuid('org_id')
      .default(SINGLE_ORG_ID)
      .notNull()
      .references(() => organizations.id, { onDelete: 'restrict' }),
    ciphertext: bytea('ciphertext').notNull(),
    iv: bytea('iv').notNull(),
    authTag: bytea('auth_tag').notNull(),
    keyVersion: integer('key_version').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
    /** Email of the admin who last set this secret. */
    updatedBy: text('updated_by'),
  },
  (table) => [
    uniqueIndex('org_secrets_org_id_name_key').on(table.orgId, table.name),
    uniqueIndex('org_secrets_v1_name_key').on(table.name).where(sql`${table.keyVersion} = 1`),
  ],
);

// ============================================================
// org_data_keys
// ============================================================
// Each org's data key for the org secrets store (envelope encryption,
// src/lib/org-config/org-data-keys.ts): a random AES-256 key, stored only
// wrapped by the master key named in master_key_id. One per org; rotating it
// replaces the row and re-encrypts the org's secrets in one transaction.
// Cascade, unlike org_secrets: dropping an org must destroy its key, which is
// what makes its secrets unreadable.
export const orgDataKeys = appSchema.table('org_data_keys', {
  id: uuid('id').primaryKey(),
  orgId: uuid('org_id')
    .notNull()
    .unique('org_data_keys_org_id_key')
    .references(() => organizations.id, { onDelete: 'cascade' }),
  /** iv (12) | auth tag (16) | encrypted key (32), from MasterKeyProvider.wrap. */
  wrappedKey: bytea('wrapped_key').notNull(),
  masterKeyId: text('master_key_id').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

// ============================================================
// brand_assets
// ============================================================
// Logo and favicon images uploaded in Settings → Admin → Branding, used when
// branding.logoUrl / faviconUrl is "asset:<kind>". Append-only: an upload
// inserts a row, /brand-icon serves the newest of its kind, and the older ones
// stay as history. Only PNG, WebP and ICO, checked by their bytes
// (src/lib/org-config/brand-assets.ts); sha256 is the served ETag.
export const brandAssets = appSchema.table(
  'brand_assets',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: orgIdColumn(),
    kind: text('kind').notNull(),
    content: bytea('content').notNull(),
    contentType: text('content_type').notNull(),
    /** Hex SHA-256 of content. */
    sha256: text('sha256').notNull(),
    /** Email of the admin who uploaded it. */
    createdBy: text('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('idx_brand_assets_kind_created').on(table.kind, table.createdAt),
    check('brand_assets_kind_check', sql`${table.kind} IN ('logo','favicon')`),
    check('brand_assets_content_type_check', sql`${table.contentType} IN ('image/png','image/webp','image/x-icon')`),
  ],
);

// ============================================================
// auth_verification_tokens
// ============================================================
// Pending email sign-in links (src/lib/auth/email-link-adapter.ts). token_hash
// is Auth.js's SHA-256 of the link's token and AUTH_SECRET, never the token
// itself; a row is deleted when its link is used.
export const authVerificationTokens = appSchema.table(
  'auth_verification_tokens',
  {
    /** The normalised email the link was sent to, or 'setup:install' for a setup link (src/lib/auth/setup.ts). */
    identifier: text('identifier').notNull(),
    tokenHash: text('token_hash').notNull(),
    expires: timestamp('expires', { withTimezone: true }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.identifier, table.tokenHash] })],
);

// ============================================================
// revoked_tokens
// ============================================================
// Tokens no longer honoured although they haven't expired, by kind and id
// (src/lib/auth/revoked-tokens.ts): a signed-out Auth.js session's sid,
// which Auth.js only deletes from the browser that signed out, and
// an Exit's startId when its impersonation.stop audit row couldn't be written.
// Streams opened under either elsewhere end at their next recheck. Deployment-level,
// no org_id: a session isn't an org's, and sign-out runs in no org scope. A row
// is swept once expired, by the next write.
export const revokedTokens = appSchema.table(
  'revoked_tokens',
  {
    /** 'sign_out': token_id is the session's sid claim; 'impersonation_stop': the impersonation's startId. */
    kind: text('kind').notNull(),
    tokenId: text('token_id').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    /** 'impersonation_stop' only: when the stop sweep last read it and left it in place; null until then. */
    attemptedAt: timestamp('attempted_at', { withTimezone: true }),
  },
  (table) => [primaryKey({ columns: [table.kind, table.tokenId] }), index('idx_revoked_tokens_expires_at').on(table.expiresAt)],
);

// ============================================================
// pending_audit_rewrites
// ============================================================
// An account deletion's audit log rewrite still to finish
// (src/lib/roles/account-deletion.ts): written in the deletion's transaction,
// deleted once the rewrite completes, retried by the hourly sweep until then.
// It holds the erased email, so it lives no longer than that. Deployment-level,
// no org_id: its policy (drizzle/0084) admits only cross-org work. No FK to
// profiles: the rewrite is owed to the audit log whatever becomes of the row.
export const pendingAuditRewrites = appSchema.table('pending_audit_rewrites', {
  profileId: uuid('profile_id').primaryKey(),
  /** The normalised email to replace. */
  email: text('email').notNull(),
  /** The end of the deletion's transaction: only audit rows created by then are rewritten. */
  cutoff: timestamp('cutoff', { withTimezone: true }).notNull(),
  /**
   * When a new profile first took this email (clock_timestamp(), set by the profiles trigger in
   * drizzle/0084): the grace's actor rows from then on are the new account's.
   */
  supersededAt: timestamp('superseded_at', { withTimezone: true }),
  /** Failed rewrites so far. */
  attempts: integer('attempts').default(0).notNull(),
  nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

// ============================================================
// org_config_drafts
// ============================================================
// Org config drafted from warehouse metadata by the onboarding drafter
// (src/lib/onboarding), for an admin to review. Never the live config: applying
// one saves it as a new org_config_versions row. At most one runs at a time.
export const orgConfigDrafts = appSchema.table(
  'org_config_drafts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: orgIdColumn(),
    /** Email of the admin who started it. */
    createdBy: text('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
    status: text('status').$type<DraftStatus>().notNull().default('running'),
    kind: text('kind').$type<DraftKind>().notNull().default('onboarding'),
    /** What the draft read besides the warehouse metadata; set when it finishes. */
    source: jsonb('source').$type<DraftInputs>(),
    /** What a running draft is doing, for the admin page. */
    progress: text('progress'),
    /** The org config version whose org.yaml the draft's catalog was written into; null when none was saved. */
    baseVersion: integer('base_version'),
    files: jsonb('files').$type<DraftFiles>(),
    annotations: jsonb('annotations').$type<DraftAnnotations>(),
    /** The warehouse metadata the draft was made from. */
    metadata: jsonb('metadata').$type<WarehouseMetadata>(),
    error: text('error'),
  },
  (table) => [
    // One running draft per org.
    uniqueIndex('org_config_drafts_one_running_per_org').on(table.orgId, table.status).where(sql`status = 'running'`),
    index('idx_org_config_drafts_created').on(table.createdAt),
  ],
);

// ============================================================
// org_config_proposals
// ============================================================
// Edits to knowledge.md or semantic.yaml the chat agent proposed
// (propose_config_edit, src/lib/org-config/proposals.ts), for an org admin to
// accept or reject in Settings → Admin → Config files. Never the live config:
// accepting saves proposed_content as a new org_config_versions row, made
// against base_version like any edit there. Never org.yaml: sign-in, LLM and
// secret settings are not the agent's to propose.
export const ORG_CONFIG_PROPOSAL_FILES = ['knowledge.md', 'semantic.yaml'] as const;
export type OrgConfigProposalFile = (typeof ORG_CONFIG_PROPOSAL_FILES)[number];
export const ORG_CONFIG_PROPOSAL_STATUSES = ['pending', 'accepted', 'rejected', 'superseded'] as const;
export type OrgConfigProposalStatus = (typeof ORG_CONFIG_PROPOSAL_STATUSES)[number];

export const orgConfigProposals = appSchema.table(
  'org_config_proposals',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: orgIdColumn(),
    file: text('file').$type<OrgConfigProposalFile>().notNull(),
    /** The org config version the edit was made on. */
    baseVersion: integer('base_version').notNull(),
    /** The whole file as accepting would save it, validated when proposed. */
    proposedContent: text('proposed_content').notNull(),
    /** The agent's one-line summary. */
    summary: text('summary').notNull(),
    /** What the user said that prompted it. */
    rationale: text('rationale').notNull().default(''),
    createdByUserId: uuid('created_by_user_id')
      .references(() => profiles.id, { onDelete: 'cascade' })
      .notNull(),
    /** The chat it came from; kept when the chat is deleted, without the link. */
    sessionId: uuid('session_id').references(() => sessions.id, { onDelete: 'set null' }),
    messageId: uuid('message_id').references(() => messages.id, { onDelete: 'set null' }),
    status: text('status').$type<OrgConfigProposalStatus>().notNull().default('pending'),
    /** Email of the admin who accepted or rejected it. */
    decidedBy: text('decided_by'),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('idx_org_config_proposals_org_status_created').on(table.orgId, table.status, table.createdAt),
    check('org_config_proposals_file_check', sql.raw(`file IN (${ORG_CONFIG_PROPOSAL_FILES.map((f) => `'${f}'`).join(',')})`)),
    check('org_config_proposals_status_check', sql.raw(`status IN (${ORG_CONFIG_PROPOSAL_STATUSES.map((s) => `'${s}'`).join(',')})`)),
  ],
);

// ============================================================
// In-app eval runs: an admin runs the cases of the org's evals.yaml
// (org_config_versions.evals_yaml at config_version) as agent runs with
// surface 'eval', graded by src/lib/evals. Purged with query history's
// retention (retention-purge.ts); the results go with their run.
export const evalRuns = appSchema.table(
  'eval_runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: orgIdColumn(),
    /** The admin who started it; kept, without the link, when their account is deleted. */
    startedBy: uuid('started_by').references(() => profiles.id, { onDelete: 'set null' }),
    trigger: text('trigger').$type<EvalRunTrigger>().notNull().default('manual'),
    status: text('status').$type<EvalRunStatus>().notNull().default('queued'),
    /** The org_config_versions version whose evals.yaml it ran; null for a harness run, and a scheduled run refused before it read one. */
    configVersion: integer('config_version'),
    /** A harness run's eval pack, e.g. "acme"; null for evals.yaml runs. */
    pack: text('pack'),
    /** The cases it runs, in file order. */
    caseIds: text('case_ids').array().notNull(),
    /** The judge's model; null when only deterministic checks ran. */
    judgeModel: text('judge_model'),
    caseCount: integer('case_count').notNull().default(0),
    passedCount: integer('passed_count').notNull().default(0),
    failedCount: integer('failed_count').notNull().default(0),
    erroredCount: integer('errored_count').notNull().default(0),
    notGradedCount: integer('not_graded_count').notNull().default(0),
    /** Weighted mean score (0..1) of the passed and failed cases; null until one is graded. */
    score: doublePrecision('score'),
    /** Written by the process running it while it runs; a stale one means that process is gone (failStaleEvalRuns). */
    heartbeatAt: timestamp('heartbeat_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    startedAt: timestamp('started_at', { withTimezone: true }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    error: text('error'),
    /** When a completed scheduled run's newly failing cases were notified (or found to be none): set once, so they are told once. */
    regressionsNotifiedAt: timestamp('regressions_notified_at', { withTimezone: true }),
  },
  (table) => [
    // The runs list (newest first, keyset on created_at, id) and the retention purge.
    index('idx_eval_runs_org_created').on(table.orgId, table.createdAt, table.id),
    // One run in progress per org: a second click can't start 25 more agent runs.
    uniqueIndex('eval_runs_one_active_per_org').on(table.orgId).where(sql`status IN ('queued', 'running')`),
    index('idx_eval_runs_started_by').on(table.startedBy),
    check('eval_runs_trigger_check', sql.raw(`trigger IN (${EVAL_RUN_TRIGGERS.map((s) => `'${s}'`).join(',')})`)),
    check('eval_runs_status_check', sql.raw(`status IN (${EVAL_RUN_STATUSES.map((s) => `'${s}'`).join(',')})`)),
  ],
);

export const evalCaseResults = appSchema.table(
  'eval_case_results',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: orgIdColumn(),
    evalRunId: uuid('eval_run_id')
      .references(() => evalRuns.id, { onDelete: 'cascade' })
      .notNull(),
    caseId: text('case_id').notNull(),
    /** Its place in the run's case list. */
    position: integer('position').notNull(),
    status: text('status').$type<EvalCaseStatus>().notNull().default('pending'),
    /** gradeTrace's overall score (0..1); null when not graded. */
    score: doublePrecision('score'),
    grades: jsonb('grades').$type<EvalCaseGrades>(),
    /** The run's answer, truncated. */
    answer: text('answer'),
    /** The queries the run executed. */
    sql: jsonb('sql').$type<EvalCaseQuery[]>(),
    agentRunId: uuid('agent_run_id').references(() => runs.id, { onDelete: 'set null' }),
    sessionId: uuid('session_id').references(() => sessions.id, { onDelete: 'set null' }),
    durationMs: integer('duration_ms'),
    error: text('error'),
    /** The org connections its reference SQL was sent to (W.8), sorted; null when none ran. */
    referenceConnectionIds: text('reference_connection_ids').array(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    // A run's results, in order.
    unique('eval_case_results_run_case_key').on(table.evalRunId, table.caseId),
    index('idx_eval_case_results_run_position').on(table.evalRunId, table.position),
    index('idx_eval_case_results_org_id').on(table.orgId),
    index('idx_eval_case_results_agent_run').on(table.agentRunId),
    index('idx_eval_case_results_session').on(table.sessionId),
    check('eval_case_results_status_check', sql.raw(`status IN (${EVAL_CASE_STATUSES.map((s) => `'${s}'`).join(',')})`)),
  ],
);

// ============================================================
// Edits of a repo eval pack's cases made on the Evals page: the
// repo (packs/<pack>/evals/catalog.json) is the source, and an override holds
// the edited fields, tied to the case's catalog hash when it was saved. It
// applies only while that hash is current (src/lib/evals/override-state.ts);
// the nightly harness reads them. One per org, pack and case; a
// dashboard mirror's is its chat case's.
export const evalCaseOverrides = appSchema.table(
  'eval_case_overrides',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: uuid('org_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    /** The pack's name, e.g. "acme" (its catalog's `pack`). */
    pack: text('pack').notNull(),
    caseId: text('case_id').notNull(),
    /** The case's catalog hash when the override was saved or re-applied. */
    baseHash: text('base_hash').notNull(),
    patch: jsonb('patch').$type<OverridePatch>().notNull().default({}),
    /** The case is off: the harness skips it while base_hash is current. */
    disabled: boolean('disabled').notNull().default(false),
    createdBy: uuid('created_by').references(() => profiles.id, { onDelete: 'set null' }),
    updatedBy: uuid('updated_by').references(() => profiles.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('eval_case_overrides_org_pack_case_key').on(table.orgId, table.pack, table.caseId),
    index('idx_eval_case_overrides_created_by').on(table.createdBy),
    index('idx_eval_case_overrides_updated_by').on(table.updatedBy),
  ],
);

// ============================================================
// connection_state
// ============================================================
// What an org's connections last did, kept out of org.yaml because it isn't
// config (W.6): the last "Test connection", the last schema refresh
// and health. One row per org and connection id, written best-effort by
// src/lib/warehouse/connection-state.ts. A row whose connection is no longer
// in org.yaml is left as is and never read: connection ids are fixed once
// saved, and the org's deletion purges it.
export const connectionState = appSchema.table(
  'connection_state',
  {
    orgId: uuid('org_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    /** The `connections` key (or "warehouse" for the legacy section). */
    connectionId: text('connection_id').notNull(),
    lastTestAt: timestamp('last_test_at', { withTimezone: true }),
    lastTestOk: boolean('last_test_ok'),
    lastTestLatencyMs: integer('last_test_latency_ms'),
    /** Secrets and hosts redacted. */
    lastTestError: text('last_test_error'),
    // The connection's fingerprint (connectionFingerprint) when the test, refresh
    // or health was recorded: each is read only while it matches the current
    // settings. Null: recorded before fingerprints, never matches.
    lastTestFingerprint: text('last_test_fingerprint'),
    lastSchemaRefreshAt: timestamp('last_schema_refresh_at', { withTimezone: true }),
    lastSchemaRefreshOk: boolean('last_schema_refresh_ok'),
    /** Secrets and hosts redacted. */
    lastSchemaRefreshError: text('last_schema_refresh_error'),
    lastSchemaRefreshFingerprint: text('last_schema_refresh_fingerprint'),
    /** How many tables the last refresh listed, for Settings → Databases; null when it failed or didn't count them. */
    lastSchemaTableCount: integer('last_schema_table_count'),
    // Health from query outcomes (W.12): failing after N consecutive auth or
    // network errors, admins notified once per failure.
    consecutiveFailures: integer('consecutive_failures').notNull().default(0),
    failingSince: timestamp('failing_since', { withTimezone: true }),
    lastQueryOkAt: timestamp('last_query_ok_at', { withTimezone: true }),
    lastQueryErrorAt: timestamp('last_query_error_at', { withTimezone: true }),
    /** Secrets and hosts redacted. */
    lastQueryError: text('last_query_error'),
    failureNotifiedAt: timestamp('failure_notified_at', { withTimezone: true }),
    healthFingerprint: text('health_fingerprint'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [primaryKey({ columns: [table.orgId, table.connectionId] })],
);

// ============================================================
// papers
// ============================================================
// Collaborative documents (src/lib/paper). Like a dashboard, a paper is backed
// by a session its agent chat runs in, and its edit_access is mirrored there.
// Its content is a Yjs document: `ydoc_state` holds the compacted state up to
// `state_seq`, and paper_updates the edits after it (src/lib/paper/sync.ts).
// `content_text` is the plain text as of the last compaction, for search.
export const papers = appSchema.table(
  'papers',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: orgIdColumn(),
    userId: uuid('user_id')
      .references(() => profiles.id, { onDelete: 'cascade' })
      .notNull(),
    sessionId: uuid('session_id')
      .references(() => sessions.id, { onDelete: 'cascade' })
      .notNull(),
    title: text('title').notNull().default('Untitled'),
    icon: text('icon'),
    // As on dashboards (src/lib/access/visibility.ts): 'public' lets anyone
    // with the link read it.
    viewAccess: text('view_access').$type<DashboardViewAccess>().notNull().default('private'),
    editAccess: text('edit_access').$type<EditAccess>().notNull().default('private'),
    ydocState: bytea('ydoc_state'),
    stateSeq: bigint('state_seq', { mode: 'number' }).notNull().default(0),
    contentText: text('content_text').notNull().default(''),
    lastEditedBy: uuid('last_edited_by').references(() => profiles.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('idx_papers_user_id').on(table.userId),
    index('idx_papers_session_id').on(table.sessionId),
    index('idx_papers_org_updated').on(table.orgId, table.updatedAt),
    check('papers_view_access_check', sql`${table.viewAccess} IN ('private','org','public')`),
    check('papers_edit_access_check', sql`${table.editAccess} IN ('private','org')`),
  ],
);

// The org-wide labels (see `labels`) on a paper. Anyone who may edit the
// paper attaches and detaches them.
export const paperLabels = appSchema.table(
  'paper_labels',
  {
    paperId: uuid('paper_id')
      .references(() => papers.id, { onDelete: 'cascade' })
      .notNull(),
    labelId: uuid('label_id')
      .references(() => labels.id, { onDelete: 'cascade' })
      .notNull(),
    createdBy: uuid('created_by').references(() => profiles.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.paperId, table.labelId] }),
    index('idx_paper_labels_label_id').on(table.labelId),
  ],
);

// One Yjs update per row, in arrival order. Compaction folds the oldest into
// papers.ydoc_state and deletes them. `run_id` marks the agent's edits.
export const paperUpdates = appSchema.table(
  'paper_updates',
  {
    seq: bigserial('seq', { mode: 'number' }).primaryKey(),
    paperId: uuid('paper_id')
      .references(() => papers.id, { onDelete: 'cascade' })
      .notNull(),
    orgId: orgIdColumn(),
    update: bytea('update').notNull(),
    clientId: text('client_id').notNull(),
    userId: uuid('user_id').references(() => profiles.id, { onDelete: 'set null' }),
    runId: uuid('run_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('idx_paper_updates_paper_seq').on(table.paperId, table.seq),
    index('idx_paper_updates_org_id').on(table.orgId),
  ],
);

export const PAPER_VERSION_AUTHOR_KINDS = ['baseline', 'user', 'agent', 'auto', 'restore'] as const;
export type PaperVersionAuthorKind = (typeof PAPER_VERSION_AUTHOR_KINDS)[number];

// Saved points in a paper's history: its ProseMirror JSON, so a version can be
// previewed and restored without replaying updates.
export const paperVersions = appSchema.table(
  'paper_versions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    paperId: uuid('paper_id')
      .references(() => papers.id, { onDelete: 'cascade' })
      .notNull(),
    orgId: orgIdColumn(),
    versionNumber: integer('version_number').notNull(),
    content: jsonb('content').$type<Record<string, unknown>>().notNull(),
    contentText: text('content_text').notNull().default(''),
    authorKind: text('author_kind').$type<PaperVersionAuthorKind>().notNull(),
    authorUserId: uuid('author_user_id').references(() => profiles.id, { onDelete: 'set null' }),
    runId: uuid('run_id').references(() => runs.id, { onDelete: 'set null' }),
    label: text('label'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('paper_versions_paper_version_key').on(table.paperId, table.versionNumber),
    index('idx_paper_versions_paper_created').on(table.paperId, table.createdAt.desc()),
    index('idx_paper_versions_org_id').on(table.orgId),
    check('paper_versions_author_kind_check', sql.raw(`author_kind IN (${PAPER_VERSION_AUTHOR_KINDS.map((k) => `'${k}'`).join(',')})`)),
  ],
);

export const PAPER_ASSET_CONTENT_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;

// Images in a paper, uploaded by people or made by the agent (a Python figure).
// Served by /api/papers/[id]/assets/[assetId] to whoever may view the paper.
export const paperAssets = appSchema.table(
  'paper_assets',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    paperId: uuid('paper_id')
      .references(() => papers.id, { onDelete: 'cascade' })
      .notNull(),
    orgId: orgIdColumn(),
    content: bytea('content').notNull(),
    contentType: text('content_type').notNull(),
    sha256: text('sha256').notNull(),
    bytes: integer('bytes').notNull(),
    source: text('source').notNull().default('upload'), // 'upload' | 'agent'
    createdBy: uuid('created_by').references(() => profiles.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('idx_paper_assets_paper_id').on(table.paperId),
    index('idx_paper_assets_org_id').on(table.orgId),
    check('paper_assets_content_type_check', sql.raw(`content_type IN (${PAPER_ASSET_CONTENT_TYPES.map((t) => `'${t}'`).join(',')})`)),
    check('paper_assets_source_check', sql`${table.source} IN ('upload','agent')`),
  ],
);

// ============================================================
// data_steps
// ============================================================
// One-time data steps the app runs at startup, by name, once each per database
// (src/lib/dashboards/unbind-foreign-connections.ts,
// src/lib/warehouse/pin-off-snowflake-defaults.ts): a row is written in the
// step's own transaction, so it exists only once the step's writes committed.
// Deployment-level, no org_id: its policy (drizzle/0106) admits only cross-org work.
export const dataSteps = appSchema.table('data_steps', {
  name: text('name').primaryKey(),
  /** What the step did, for the record: counts, never row contents. */
  result: jsonb('result').$type<Record<string, unknown>>().notNull(),
  completedAt: timestamp('completed_at', { withTimezone: true }).defaultNow().notNull(),
});

// ============================================================
// widget_connection_unbinds
// ============================================================
// What the one-time unbind (src/lib/dashboards/unbind-foreign-connections.ts)
// changed, one row per widget, written in the same transaction as the change:
// the connection reference each field held before and holds after, so
// `scripts/unbind-foreign-widget-connections.ts --restore --apply` can put it
// back. Connection ids only, never the widget's SQL. No foreign key to the
// widget: the record outlives a widget deleted since; the org's deletion purges it.
export const widgetConnectionUnbinds = appSchema.table(
  'widget_connection_unbinds',
  {
    /** The data_steps name of the step that unbound it. */
    step: text('step').notNull(),
    orgId: uuid('org_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    widgetId: uuid('widget_id').notNull(),
    dashboardId: uuid('dashboard_id').notNull(),
    /** The id the org has no connection for. */
    refusedConnectionId: text('refused_connection_id').notNull(),
    /** Where the previous reference was stored and changed: `connection_id` and/or `data_source.connectionId`. */
    storedIn: text('stored_in').array().notNull(),
    previousConnectionId: text('previous_connection_id'),
    /** The 'sql' data_source's own connectionId before; null: it had none. */
    previousSourceConnectionId: text('previous_source_connection_id'),
    unboundConnectionId: text('unbound_connection_id'),
    unboundSourceConnectionId: text('unbound_source_connection_id'),
    unboundAt: timestamp('unbound_at', { withTimezone: true }).defaultNow().notNull(),
    /** Set once the restore put the previous reference back. */
    restoredAt: timestamp('restored_at', { withTimezone: true }),
  },
  (table) => [primaryKey({ columns: [table.orgId, table.step, table.widgetId] })],
);
