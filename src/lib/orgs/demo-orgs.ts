import { and, eq, inArray, sql } from 'drizzle-orm';
import { db, getLockPool } from '@/lib/db';
import { runWithOrg } from '@/lib/db/org-context';
import { PROFILE_ACCESS_CHANNEL } from '@/lib/db/pg-notify';
import { auditEvents, organizations, orgMemberships, orgSecrets, profiles } from '@/lib/db/schema';
import { invalidateProfileAccessCache } from '@/lib/admin';
import { isAllowedSignInEmail } from '@/lib/auth/validation';
import { PACK_ACTOR, syncOrgConfigFromPack, type PackBootstrapResult } from '@/lib/org-config/bootstrap';
import { resolvePackLocation } from '@/lib/org-config/pack';
import { orgSecretRef } from '@/lib/org-config/secret-names';
import { OrgSecretError, OrgSecretExistsError, resolveSecretRef, setOrgSecret } from '@/lib/org-config/secrets';
import { redactEmail } from '@/lib/redact-email';
import { ROLE_LOCK_KEY } from '@/lib/roles/bootstrap';
import { withAdvisoryLock } from '@/lib/scheduler/advisory-lock';
import { declaredDemoPacks, readDemoPack, type DemoPack } from './demo-packs';
import { isMultiTenant } from './platform';

// Server-only: the demo orgs DEMO_ORG_PACKS declares (./demo-packs.ts), so
// staff can demo query.new on data that isn't the company's own. Runs at server
// start (src/instrumentation.ts), after the deployment org's own bootstrap. Per
// pack, in this order:
//   - the org: created with demo_pack provenance and no creator, so it counts against
//     nobody's org limit. Its slug can't be created by anyone while declared
//     (./create.ts); an org already there that a user created stays theirs and
//     is not touched. One a platform admin suspended or deleted is left alone,
//     a deleted one only until it's purged: then it is created again.
//   - its owners: roles.yaml's, added while the org has no owner at all (at
//     creation, in practice), so owners and roles changed in the app stay.
//   - its config: the pack's files, by the rules of the deployment org's pack
//     (syncOrgConfigFromPack): seeded, updated while nobody has saved over it.
//   - its secrets: each copied from its deployment env var when missing or
//     different, and left alone while the var is unset or an admin has saved
//     over it. The org itself never reads the env (src/lib/orgs/platform.ts).
// Writes are audited in the org as PACK_ACTOR. One replica runs it at a time
// (a session advisory lock); the rest skip, and every step is idempotent.

const LOCK_NAME = 'query-new:demo-orgs';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Seed = { email: string; role: 'owner' | 'admin' };

/** kept: an admin saved its value, so the env var no longer applies. */
export type DemoSecretResult = 'set' | 'replaced' | 'unchanged' | 'kept' | 'unset' | 'unavailable' | 'invalid';

export type DemoOrgResult =
  | {
      pack: string;
      status: 'ready';
      orgId: string;
      created: boolean;
      /** Seeds added as members on this run. */
      membersAdded: string[];
      config: Exclude<PackBootstrapResult, 'disabled'>;
      secrets: Record<string, DemoSecretResult>;
    }
  /** taken: an org without matching pack provenance has the slug. inactive: the demo org is suspended or deleted. */
  | { pack: string; status: 'taken' | 'inactive' }
  | { pack: string; status: 'failed'; error: unknown };

export interface DemoOrgOptions {
  env?: Record<string, string | undefined>;
  cwd?: string;
  /** Whether the deployment's sign-in admits an email. Defaults to its sign-in policy. */
  admits?: (email: string) => boolean;
}

/**
 * Creates or updates every demo org DEMO_ORG_PACKS declares. 'disabled' with
 * none declared or without MULTI_TENANT (nobody could switch to one); 'busy'
 * while another replica holds the lock. A pack that fails is logged and
 * reported, and the others still run.
 */
export async function bootstrapDemoOrgs(opts: DemoOrgOptions = {}): Promise<'disabled' | 'busy' | DemoOrgResult[]> {
  const env = opts.env ?? process.env;
  const packs = declaredDemoPacks(env.DEMO_ORG_PACKS);
  if (packs.length === 0) return 'disabled';
  if (!isMultiTenant()) {
    console.warn('[demo-orgs] DEMO_ORG_PACKS is set without MULTI_TENANT=true, so no demo org: nobody could switch to it');
    return 'disabled';
  }

  const outcome = await withAdvisoryLock(getLockPool(), LOCK_NAME, async () => {
    const admits = opts.admits ?? (await signInAdmits());
    const results: DemoOrgResult[] = [];
    for (const pack of packs) {
      try {
        results.push(await bootstrapDemoOrg(readDemoPack(pack, opts.cwd, env), env, admits));
      } catch (err) {
        console.error(`[demo-orgs] ${resolvePackLocation(pack, opts.cwd, env).label}/demo failed:`, err);
        results.push({ pack, status: 'failed', error: err });
      }
    }
    return results;
  });
  return outcome.acquired ? outcome.result : 'busy';
}

async function signInAdmits(): Promise<(email: string) => boolean> {
  // Imported lazily, like src/lib/roles/bootstrap.ts: auth/config pulls in the org config.
  const [{ getAuthSettings }, { SIGN_IN_ORG_ID }] = await Promise.all([import('@/lib/auth/config'), import('@/lib/auth/sign-in-org')]);
  const { allowedEmailDomains, allowedEmails } = await getAuthSettings(SIGN_IN_ORG_ID);
  return (email) => isAllowedSignInEmail(email, allowedEmailDomains, allowedEmails);
}

async function bootstrapDemoOrg(demo: DemoPack, env: Record<string, string | undefined>, admits: (email: string) => boolean): Promise<DemoOrgResult> {
  const seeds: Seed[] = [...demo.owners.map((email) => ({ email, role: 'owner' as const })), ...demo.admins.map((email) => ({ email, role: 'admin' as const }))];
  const unusable = seeds.filter((seed) => !admits(seed.email));
  if (unusable.length > 0) {
    throw new Error(`${demo.label}/roles.yaml: ${unusable.map((seed) => redactEmail(seed.email)).join(', ')} could never sign in to this deployment`);
  }

  const org = await ensureOrg(demo, seeds);
  if (org.status !== 'ready') {
    if (org.status === 'taken') {
      console.error(`[demo-orgs] ${demo.label}: an org without matching demo-pack provenance already has the URL "${demo.slug}", so the demo org isn't created. Nothing is provisioned into it. If it is this deployment's own demo org (created before demo_pack existed), verify its origin and ownership independently, then set organizations.demo_pack to "${demo.pack}" and restart (docs/SELF_HOST.md#demo-orgs). Otherwise rename it, and only delete it once you know it is not a real org.`);
    } else {
      console.warn(`[demo-orgs] ${demo.label}: the demo org "${demo.slug}" is suspended or deleted; left as it is`);
    }
    return { pack: demo.pack, status: org.status };
  }
  if (org.created) console.log(`[demo-orgs] Created the demo org "${demo.slug}" from ${demo.label}`);
  if (org.membersAdded.length > 0) console.log(`[demo-orgs] ${demo.label}: added ${org.membersAdded.map(redactEmail).join(', ')}`);

  return runWithOrg(org.orgId, async () => {
    const config = await syncOrgConfigFromPack(org.orgId, { label: demo.label, read: () => demo.files });
    const secrets = await syncSecrets(org.orgId, demo, env);
    return { pack: demo.pack, status: 'ready' as const, orgId: org.orgId, created: org.created, membersAdded: org.membersAdded, config, secrets };
  });
}

type Ensured = { status: 'ready'; orgId: string; created: boolean; membersAdded: string[] } | { status: 'taken' | 'inactive' };

/** The demo org and its first owners, in one transaction under the lock createOrg takes. */
async function ensureOrg(demo: DemoPack, seeds: Seed[]): Promise<Ensured> {
  const ensured = await db.transaction(async (tx): Promise<Ensured> => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${ROLE_LOCK_KEY}))`);
    const [existing] = await tx
      .select({ id: organizations.id, demoPack: organizations.demoPack, status: organizations.status })
      .from(organizations)
      .where(eq(organizations.slug, demo.slug));
    // A hard-deleted creator also leaves created_by null. Only creation-time pack
    // provenance authorizes membership, config and deployment-secret syncing.
    if (existing && existing.demoPack !== demo.pack) return { status: 'taken' };
    if (existing && existing.status !== 'active') return { status: 'inactive' };

    let orgId = existing?.id;
    const created = !orgId;
    if (!orgId) {
      const [row] = await tx
        .insert(organizations)
        .values({ slug: demo.slug, name: demo.name, status: 'active', createdBy: null, demoPack: demo.pack })
        .returning({ id: organizations.id });
      orgId = row.id;
      // In the new org (DB_RLS), like createOrg.
      await runWithOrg(row.id, () =>
        tx.insert(auditEvents).values({ orgId: row.id, actorEmail: PACK_ACTOR, action: 'org.create', target: demo.slug, metadata: { name: demo.name, pack: demo.label } }),
      );
    }
    const membersAdded = await seedMembers(tx, orgId, seeds);
    if (created || membersAdded.length > 0) await tx.execute(sql`SELECT pg_notify(${PROFILE_ACCESS_CHANNEL}, '')`);
    return { status: 'ready', orgId, created, membersAdded };
  });
  if (ensured.status === 'ready' && (ensured.created || ensured.membersAdded.length > 0)) invalidateProfileAccessCache();
  return ensured;
}

/**
 * Adds the seeds as members while the org has no owner, as
 * src/lib/roles/bootstrap.ts seeds the deployment's: once it has one, owners
 * and roles are the org's to change. A seed with no account yet gets one, the
 * row their first sign-in finds; a disabled or removed account is skipped.
 */
async function seedMembers(tx: Tx, orgId: string, seeds: Seed[]): Promise<string[]> {
  const [owner] = await tx
    .select({ id: orgMemberships.id })
    .from(orgMemberships)
    .where(and(eq(orgMemberships.orgId, orgId), eq(orgMemberships.role, 'owner')))
    .limit(1);
  if (owner) return [];

  const emails = seeds.map((seed) => seed.email);
  await tx
    .insert(profiles)
    .values(emails.map((email) => ({ email })))
    .onConflictDoNothing({ target: profiles.email });
  const accounts = await tx
    .select({ id: profiles.id, email: profiles.email, disabledAt: profiles.disabledAt, removedAt: profiles.removedAt })
    .from(profiles)
    .where(inArray(profiles.email, emails));
  const usable = new Map(accounts.filter((p) => p.email && !p.disabledAt && !p.removedAt).map((p) => [p.email as string, p.id]));
  const skipped = emails.filter((email) => !usable.has(email));
  if (skipped.length > 0) console.warn(`[demo-orgs] Not adding ${skipped.map(redactEmail).join(', ')}: the account is disabled or removed`);

  const added = seeds.filter((seed) => usable.has(seed.email));
  if (added.length === 0) return [];
  await tx
    .insert(orgMemberships)
    .values(added.map((seed) => ({ orgId, profileId: usable.get(seed.email)!, role: seed.role })))
    .onConflictDoUpdate({ target: [orgMemberships.orgId, orgMemberships.profileId], set: { role: sql`excluded.role` } });
  await runWithOrg(orgId, () =>
    tx.insert(auditEvents).values(added.map((seed) => ({ orgId, actorEmail: PACK_ACTOR, action: 'user.add', target: seed.email, metadata: { role: seed.role } }))),
  );
  return added.map((seed) => seed.email);
}

/**
 * Copies each secret's env var into the org when it differs from what the pack
 * stored, like the config: a value an admin saved stays theirs. Names are
 * logged, never values.
 */
async function syncSecrets(orgId: string, demo: DemoPack, env: Record<string, string | undefined>): Promise<Record<string, DemoSecretResult>> {
  const results: Record<string, DemoSecretResult> = {};
  for (const { name, env: envName } of demo.secrets) {
    const value = env[envName];
    if (!value) {
      console.warn(`[demo-orgs] ${demo.label}: ${envName} is not set, so the org secret ${name} is left as it is`);
      results[name] = 'unset';
      continue;
    }
    // Missing, or no longer readable (a rotated key): either way, set it again.
    const current = await resolveSecretRef(orgSecretRef(name), orgId).catch(() => null);
    if (current === value) {
      results[name] = 'unchanged';
      continue;
    }
    if (current !== null) {
      const [stored] = await db
        .select({ updatedBy: orgSecrets.updatedBy })
        .from(orgSecrets)
        .where(and(eq(orgSecrets.orgId, orgId), eq(orgSecrets.name, name)));
      if (stored && stored.updatedBy !== PACK_ACTOR) {
        results[name] = 'kept';
        continue;
      }
    }
    try {
      await setOrgSecret(orgId, name, value, PACK_ACTOR);
    } catch (err) {
      if (err instanceof OrgSecretExistsError) {
        // Until step 2 of per-org secret names, a name another org holds can't be used.
        console.error(`[demo-orgs] ${demo.label}: the org secret ${name} can't be saved: another org already uses that name. Rename it in demo.yaml and org.yaml.`);
        results[name] = 'unavailable';
        continue;
      }
      if (err instanceof OrgSecretError) {
        console.error(`[demo-orgs] ${demo.label}: the org secret ${name} from ${envName}: ${err.message}`);
        results[name] = 'invalid';
        continue;
      }
      throw err;
    }
    results[name] = current === null ? 'set' : 'replaced';
    console.log(`[demo-orgs] ${demo.label}: ${results[name]} the org secret ${name} from ${envName}`);
  }
  return results;
}
