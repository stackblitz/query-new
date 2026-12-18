import { NextResponse } from 'next/server';
import { signedInSession } from '@/lib/auth/signed-in-session';
import { isAdmin } from '@/lib/admin';
import { ensureProfile } from '@/lib/db/ensure-profile';
import { getOrgSection } from '@/lib/org-config/current';
import { dbtRepo } from '@/lib/org-config/dbt';
import { getDeclaredPackConfig } from '@/lib/org-config/pack';
import { resolveOrgId } from '@/lib/orgs/context';
import { usesDeploymentSettings } from '@/lib/orgs/platform';
import { setupProgress } from '@/lib/setup/progress';
import { OPTIONAL_SETUP_STEPS, type SetupStep } from '@/lib/setup/steps';
import { isWarehouseConfigured } from '@/lib/warehouse/adapters/snowflake/resolve';

/** A setup step an admin sees on the landing page; members get none. */
export type LandingHint = 'no-semantic-layer' | 'no-dbt';

export interface LandingInfo {
  starterQuestions: string[];
  hints: LandingHint[];
  /**
   * "Finish setup": the guided setup's required steps, in its
   * order, for admins of an install without a pack until every one is done;
   * else empty. Each links into /get-started.
   */
  setup: SetupStep[];
}

/**
 * For the landing page: the org's starter questions (org.starterQuestions) and,
 * for admins, the setup steps still open. The hints wait for a warehouse: until
 * one is connected, "Connect a database" (/api/warehouse/status) is the step.
 * While a new install's checklist shows, it is the guide: the hints would
 * repeat its draft step.
 */
export async function GET() {
  const session = await signedInSession();
  if (!session?.user?.email) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const profile = await ensureProfile({ email: session.user.email });
  const orgId = await resolveOrgId(profile);
  const [starterQuestions, admin] = await Promise.all([readStarterQuestions(orgId), isAdmin(session.user.email, orgId)]);
  const warehouse = admin && (await warehouseConfigured(orgId));
  const setup = admin ? await openSetup(orgId, warehouse) : [];
  const hints = warehouse && setup.length === 0 ? await openSetupSteps(orgId) : [];
  return NextResponse.json({ starterQuestions, hints, setup } satisfies LandingInfo);
}

// An unreadable section shows nothing rather than failing the landing page.
async function readStarterQuestions(orgId: string): Promise<string[]> {
  try {
    return (await getOrgSection(orgId, 'org'))?.starterQuestions ?? [];
  } catch (error) {
    console.warn(`[landing] starter questions not read: ${error instanceof Error ? error.message : String(error)}`);
    return [];
  }
}

// A check that throws leaves the hints out rather than failing the page, and
// with it the members' starter questions.
async function warehouseConfigured(orgId: string): Promise<boolean> {
  try {
    return await isWarehouseConfigured(orgId);
  } catch (error) {
    console.warn(`[landing] warehouse status not read: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

/** The guided setup's required steps while any is open (src/lib/setup/progress.ts); none for a pack install. */
async function openSetup(orgId: string, warehouse: boolean): Promise<SetupStep[]> {
  const steps = (await setupProgress(orgId, warehouse))?.filter((s) => !OPTIONAL_SETUP_STEPS.has(s.id)) ?? [];
  return steps.every((s) => s.done) ? [] : steps;
}

// Each read as the agent reads it (the prompts' semantic layer, the dbt tools'
// repo), so a hint shows exactly when the agent goes without. A hint whose
// setting can't be read is left out: it would be a guess.
async function openSetupSteps(orgId: string): Promise<LandingHint[]> {
  const deploymentEnv = usesDeploymentSettings(orgId);
  const [semantic, integrations] = await Promise.allSettled([
    getOrgSection(orgId, 'semantic').then((stored) => stored ?? (deploymentEnv ? getDeclaredPackConfig()?.semantic : undefined)),
    getOrgSection(orgId, 'integrations'),
  ]);
  const hints: LandingHint[] = [];
  if (semantic.status === 'fulfilled' && !semantic.value?.cubes.length) hints.push('no-semantic-layer');
  if (integrations.status === 'fulfilled') {
    const saved = integrations.value && { org: { integrations: integrations.value } };
    if (!dbtRepo(saved, deploymentEnv)) hints.push('no-dbt');
  }
  return hints;
}
