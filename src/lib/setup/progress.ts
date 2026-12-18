import { hasUsableLlm, providerConfigIssue, resolveLlmProviderConfig } from '@/lib/agent/provider-config';
import { isLocalOnly } from '@/lib/app-url';
import { getRequestAppUrl } from '@/lib/request-url';
import { hasAppliedDraft } from '@/lib/onboarding/store';
import { getOrgSection } from '@/lib/org-config/current';
import { dbtRepo } from '@/lib/org-config/dbt';
import { usesDeploymentSettings } from '@/lib/orgs/platform';
import { hasRatedAnswer } from './first-answer';
import { hasBusinessFacts, SETUP_STEP_IDS, type SetupStep, type SetupStepId } from './steps';

/**
 * Where each guided setup step stands, or null for an install with
 * ORG_CONFIG_PACK (a pack sets its install up). A step is done once what it
 * saves is there:
 *
 * - company: the org allows an email domain. The org section reads as
 *   defaults once any version is saved (the Email page can save the first), so
 *   being there isn't enough.
 * - llm: an llm section is saved (with an API key, for an org other than the
 *   deployment's), or the deployment env provides one.
 * - warehouse: the agent has a database (`warehouse`, the caller's
 *   isWarehouseConfigured, which can throw on its own).
 * - schemas: catalog.answerSurface is saved, or the ANSWER_SURFACE_* env gives the
 *   deployment's org one.
 * - dbt: the dbt repo is connected, or a draft (table descriptions from the
 *   catalog) was applied: the two branches of "Do you use dbt?".
 * - business: knowledge.md has its Business facts section.
 * - extras: optional, never done (see OPTIONAL_SETUP_STEPS).
 * - first-question: someone in the org has said whether an answer looked
 *   right (message feedback, any rating).
 *
 * A section that can't be read counts as done: something was saved. A failed
 * draft or feedback lookup doesn't. The pack, the ANSWER_SURFACE_* env and the LLM
 * env are the deployment org's: another org sees its own steps
 * (src/lib/orgs/platform.ts).
 */
export async function setupProgress(orgId: string, warehouse: boolean): Promise<{ steps: SetupStep[]; spreadsheet: boolean } | null> {
  const deploymentEnv = usesDeploymentSettings(orgId);
  if (deploymentEnv && process.env.ORG_CONFIG_PACK?.trim()) return null;
  const [org, catalog, llm, integrations, knowledge, applied, rated, connections] = await Promise.allSettled([
    getOrgSection(orgId, 'org'),
    getOrgSection(orgId, 'catalog'),
    getOrgSection(orgId, 'llm'),
    getOrgSection(orgId, 'integrations'),
    getOrgSection(orgId, 'knowledge'),
    hasAppliedDraft(orgId),
    hasRatedAnswer(orgId),
    warehouse ? getOrgSection(orgId, 'connections') : undefined,
  ]);
  const present = (read: PromiseSettledResult<unknown>) => read.status === 'rejected' || read.value !== undefined;
  const fulfilled = (read: PromiseSettledResult<boolean>) => read.status === 'fulfilled' && read.value;
  const done: Record<SetupStepId, boolean> = {
    company: org.status === 'rejected' || (org.value?.allowedEmailDomains?.length ?? 0) > 0,
    llm: deploymentEnv ? present(llm) || envLlmConfigured(orgId) : llm.status === 'rejected' || hasUsableLlm(orgId, llm.value),
    warehouse,
    schemas: catalog.status === 'rejected' || Boolean(catalog.value?.answerSurface) || (deploymentEnv && envAnswerSurface()),
    dbt:
      integrations.status === 'rejected' ||
      Boolean(dbtRepo(integrations.value && { org: { integrations: integrations.value } }, deploymentEnv)) ||
      fulfilled(applied),
    business: knowledge.status === 'rejected' || hasBusinessFacts(knowledge.value),
    extras: false,
    'first-question': fulfilled(rated),
  };
  // Display only. Never use the request host for access control. A saved
  // sign-in on a loopback install needs no further onboarding.
  const local = done.company && org.status === 'fulfilled' && isLocalOnly(await getRequestAppUrl());
  const spreadsheet = connections.status === 'fulfilled' && Object.values(connections.value ?? {}).some((c) => c.enabled && c.default && c.type === 'spreadsheet');
  const steps = SETUP_STEP_IDS
    .filter((id) => !(local && id === 'company') && !(spreadsheet && (id === 'schemas' || id === 'dbt')))
    .map((id) => ({ id, done: done[id] }));
  return { steps, spreadsheet };
}

export const SHEET_QUESTIONS = [
  'How many rows are in my spreadsheet, and what does each column contain?',
  'Which values appear most often in my spreadsheet?',
  'Are there any missing values or duplicate rows in my spreadsheet?',
];

/**
 * Whether the agent has an answer surface from the deployment env with no
 * catalog.answerSurface saved, as the scoping connector's health check
 * (src/lib/agent/connectors/scoping.ts) judges it.
 */
function envAnswerSurface(): boolean {
  return Boolean(process.env.ANSWER_SURFACE_DATABASE?.trim()) && Boolean(process.env.ANSWER_SURFACE_SCHEMAS?.split(',').some((s) => s.trim()));
}

/** Whether runs would get an LLM from the deployment env with no llm section saved: its key is set and the settings are valid. */
function envLlmConfigured(orgId: string): boolean {
  const llm = resolveLlmProviderConfig(undefined, orgId);
  const keyVar = llm.apiKeyRef.startsWith('env:') ? llm.apiKeyRef.slice('env:'.length) : null;
  return Boolean(keyVar && process.env[keyVar]?.trim()) && providerConfigIssue(llm) === null;
}
