import { isDeepStrictEqual } from 'node:util';
import { parseDocument } from 'yaml';
import { getOrgAccess } from '@/lib/admin';
import { configAllowedEmailDomains } from '@/lib/auth/config';
import { consumerDomainSaveRefusal } from '@/lib/auth/consumer-email-domains';
import { findSelfLockout } from '@/lib/auth/lockout';
import { isAllowedEmailDomain } from '@/lib/auth/validation';
import { resolveLlmProviderConfig } from '@/lib/agent/provider-config';
import { usesDeploymentSettings } from '@/lib/orgs/platform';
import { BRAND_ASSET_KINDS, brandAssetRef } from './brand-asset-ref';
import { getLatestBrandAssetInfo } from './brand-assets-store';
import { llmSaveIssue, missingEnvKeyMessage } from './llm-checks';
import { offHostKeyImportRefusal, storedLlmSection } from './llm-form';
import { OrgConfigError, readStoredOrgConfig, type OrgConfigIssue, type StoredOrgConfigFiles } from './loader';
import type { AuthSections, LlmSection, OrgConfig, StoredAuthSections } from './schema';
import { referencedOrgSecretNames } from './secret-names';
import { resolveSecretRef } from './secrets';
import type { OrgConfigVersionRow } from './store';

// Server-only: the checks a save of a whole org.yaml makes beyond validation,
// shared by the import (PUT /api/admin/org-config) and the Config files page
// (PUT /api/admin/org-config/files/org.yaml). Each guards against a save that
// would lock everyone out, send the LLM key somewhere new or name a brand
// image nobody uploaded; the admin may confirm the first two past them.
// Settings → Admin → Branding shares the brand image check. Changing who may
// sign in, or the email sender that carries sign-in links, is an owner's alone
// (signInOwnerRefusal), whatever the page: the store makes that check on every
// save over a stored version too (store.ts), as some pages don't.

export type OrgYamlConfirmation = 'allowSelfLockout' | 'allowConsumerDomain' | 'allowOffHostKey';

export interface OrgYamlSaveRefusal {
  error: string;
  issues?: OrgConfigIssue[];
  consumerDomains?: string[];
  /** The confirmation that lets the save past this refusal; none when the config must change. */
  confirm?: OrgYamlConfirmation;
  /** 403 when the saving admin may not make this change at all; the response status, else 400. Not part of the body. */
  status?: 403;
}

export interface OrgYamlSaveChecks {
  orgId: string;
  /** The saving admin's email. */
  email: string;
  /** The config that would be saved. */
  config: OrgConfig;
  /** The version the save goes over; null before the first. */
  stored: OrgConfigVersionRow | null;
  confirmed: Partial<Record<OrgYamlConfirmation, boolean>>;
  /**
   * How a refusal says to confirm: the import names its request field, a page
   * its control. `lockout` and `consumer` end a sentence the check starts.
   */
  howToConfirm: {
    lockout: string;
    consumer: string;
    offHostKey: (llm: LlmSection, stored: LlmSection | null) => string | null;
  };
}

/** The import's wording: the request fields to send. */
export const IMPORT_CONFIRM_WORDING: OrgYamlSaveChecks['howToConfirm'] = {
  lockout: 'send "allowSelfLockout": true to save it anyway',
  consumer: 'To confirm, send "allowConsumerDomain": true.',
  offHostKey: offHostKeyImportRefusal,
};

/** A page's wording: it shows a confirmation control with the refusal. */
export const PAGE_CONFIRM_WORDING: OrgYamlSaveChecks['howToConfirm'] = {
  lockout: 'confirm to save it anyway',
  consumer: 'Confirm to allow it.',
  offHostKey: (llm, stored) => offHostKeyImportRefusal(llm, stored)?.replace('send "allowOffHostKey": true', 'confirm') ?? null,
};

/**
 * Why `branding` can't be saved: it names an uploaded image ("asset:logo")
 * that the org hasn't uploaded, which would serve a broken one. Null when it
 * can. Not confirmable: upload the image or name another. A ref `storedBranding`
 * already names isn't checked: that config already serves the broken image, and
 * refusing would only block edits that don't touch it.
 */
export async function missingBrandAssetRefusal(
  orgId: string,
  branding: { logoUrl?: string; faviconUrl?: string },
  storedBranding?: { logoUrl?: string; faviconUrl?: string } | null,
): Promise<string | null> {
  const named = BRAND_ASSET_KINDS.filter(
    (kind) => branding[`${kind}Url`] === brandAssetRef(kind) && storedBranding?.[`${kind}Url`] !== brandAssetRef(kind),
  );
  if (named.length === 0) return null;
  const assets = await getLatestBrandAssetInfo(orgId);
  const missing = named.filter((kind) => !assets[kind]);
  return missing.length > 0 ? `Upload a ${missing.join(' and a ')} before using an uploaded one.` : null;
}

export const SIGN_IN_OWNER_ONLY =
  'Only an owner can change who may sign in (org.allowedEmailDomains and the auth section). Ask an owner of this organization to make this change.';

export const EMAIL_SENDER_OWNER_ONLY =
  'Only an owner can change the email sender (the email section, or a secret it uses), since it delivers sign-in links. Ask an owner of this organization to make this change.';

/** Domains as a set: their order changes nothing. */
function signInSettings({ org, auth, allProvidersLeftOut }: StoredAuthSections) {
  return { domains: [...new Set(org.allowedEmailDomains)].sort(), auth, allProvidersLeftOut: allProvidersLeftOut === true };
}

/**
 * Whether saving `config` over `stored` changes the sign-in settings:
 * org.allowedEmailDomains or anything under auth. With nothing stored, any
 * domain or provider does. A stored version whose sign-in sections don't
 * validate here counts as changed.
 */
export function changesSignIn(stored: StoredOrgConfigFiles | null, config: OrgConfig): boolean {
  const next: AuthSections = { org: config.org.org, auth: config.org.auth };
  if (!stored) return next.org.allowedEmailDomains.length > 0 || next.auth.providers.length > 0;
  const before = readStoredOrgConfig(stored).auth;
  return before instanceof OrgConfigError || !isDeepStrictEqual(signInSettings(before), signInSettings(next));
}

/**
 * Whether saving `config` over `stored` changes the email section: provider,
 * sender, host, credentials, anything. With nothing stored, any section does.
 * A stored section that doesn't validate here counts as changed.
 */
export function changesEmailSender(stored: StoredOrgConfigFiles | null, config: OrgConfig): boolean {
  if (!stored) return config.org.email !== undefined;
  const before = readStoredOrgConfig(stored).sections.email;
  return before instanceof OrgConfigError || !isDeepStrictEqual(before, config.org.email);
}

/**
 * SIGN_IN_OWNER_ONLY when `email` isn't an owner of the org and saving
 * `config` over `stored` changes who may sign in (changesSignIn),
 * EMAIL_SENDER_OWNER_ONLY when it changes the email sender
 * (changesEmailSender); else null. The sign-in methods decide whose word an
 * email is taken on: an admin who could add one (an OIDC issuer of their own
 * asserting any verified email) could sign in as the owner. The sender
 * delivers email-link sign-in links: an admin who could point it at a mail
 * server or Resend account of their own could read the owner's. Multi-tenant,
 * the deployment org's methods and sender sign in every account, and its
 * domains decide who is in it, so who its admins may disable deployment-wide.
 */
export async function signInOwnerRefusal(orgId: string, email: string, stored: StoredOrgConfigFiles | null, config: OrgConfig): Promise<string | null> {
  const refusal = changesSignIn(stored, config) ? SIGN_IN_OWNER_ONLY : changesEmailSender(stored, config) ? EMAIL_SENDER_OWNER_ONLY : null;
  if (!refusal) return null;
  return (await getOrgAccess(email, orgId))?.role === 'owner' ? null : refusal;
}

/**
 * EMAIL_SENDER_OWNER_ONLY when `email` isn't an owner of the org and `name`
 * is an org secret the stored email section (`stored`, the latest version)
 * names: storing another value, say an API key of the admin's own Resend
 * account, redirects the sender as surely as editing the section. Read from
 * the stored YAML, not the validated section, so a section that no longer
 * validates still protects its secrets. Else null.
 */
export async function emailSecretOwnerRefusal(orgId: string, email: string, stored: OrgConfigVersionRow | null, name: string): Promise<string | null> {
  const section = stored ? (parseDocument(stored.orgYaml).toJS() as { email?: unknown } | null)?.email : undefined;
  if (!referencedOrgSecretNames(section).includes(name)) return null;
  return (await getOrgAccess(email, orgId))?.role === 'owner' ? null : EMAIL_SENDER_OWNER_ONLY;
}

/** The first check that refuses saving `config` over `stored`, or null when none does. */
export async function orgYamlSaveRefusal({ orgId, email, config, stored, confirmed, howToConfirm }: OrgYamlSaveChecks): Promise<OrgYamlSaveRefusal | null> {
  // First, as no confirmation gets past it.
  const ownerOnly = await signInOwnerRefusal(orgId, email, stored, config);
  if (ownerOnly) return { error: ownerOnly, status: 403 };
  // Next, as it can't be confirmed: confirming the others would only lead to it.
  const storedBranding = stored && readStoredOrgConfig(stored).sections.branding;
  const missingAsset = await missingBrandAssetRefusal(
    orgId,
    config.org.branding,
    storedBranding && !(storedBranding instanceof OrgConfigError) ? storedBranding : null,
  );
  if (missingAsset) return { error: missingAsset };
  // A stored config's domain list is the only way in (no env fallback once
  // anything is saved), so a typo here would lock everyone out, the admin
  // included, with no way back but the database.
  const domains = configAllowedEmailDomains(config);
  // A consumer domain the stored policy already allows isn't asked again, so an export
  // re-imports as it is (as for a stored off-host key), even if it was stored unconfirmed.
  const storedOrg = stored && readStoredOrgConfig(stored).sections.org;
  const alreadyAllowed = storedOrg && !(storedOrg instanceof OrgConfigError) ? storedOrg.allowedEmailDomains : [];
  const consumer = consumerDomainSaveRefusal(domains, { allowConsumerDomain: confirmed.allowConsumerDomain === true, alreadyAllowed, howToConfirm: howToConfirm.consumer });
  if (consumer) {
    return { error: consumer.message, consumerDomains: consumer.consumerDomains, confirm: 'allowConsumerDomain' };
  }
  if (!confirmed.allowSelfLockout && !isAllowedEmailDomain(email, domains)) {
    return {
      error: domains.length === 0
        ? `This config sets no org.allowedEmailDomains, so nobody could sign in, including you (${email}). Add your domain, or ${howToConfirm.lockout}.`
        : `Your email (${email}) is not on org.allowedEmailDomains (${domains.join(', ')}), so you could not sign in after saving. Add your domain, or ${howToConfirm.lockout}.`,
      confirm: 'allowSelfLockout',
    };
  }
  // The rest of what Company & sign-in checks: a sign-in method must still
  // be offered once this is the stored policy.
  if (!confirmed.allowSelfLockout) {
    const lockout = await findSelfLockout(email, { org: config.org.org, auth: config.org.auth }, process.env, (ref) => resolveSecretRef(ref, orgId), config.org.email, orgId);
    if (lockout) return { error: `${lockout} Fix it, or ${howToConfirm.lockout}.`, confirm: 'allowSelfLockout' };
  }
  // What Settings → Admin → LLM checks. Without an llm section, the
  // deployment's own org runs on the deployment's env; any other org has no LLM.
  const storedLlm = storedLlmSection(stored);
  if (config.org.llm) {
    // Asked per provider (the top level, then each llm.providers[] entry), each against its stored pairing.
    const offHostRefusal = (llm: LlmSection, storedSection: LlmSection | null) => (confirmed.allowOffHostKey ? null : howToConfirm.offHostKey(llm, storedSection));
    // A stored keyless section kept as it is doesn't block the rest of the file (its runs already fail closed).
    const issue = await llmSaveIssue(orgId, config.org.llm, storedLlm, offHostRefusal, { keepStoredKeyless: true });
    if (issue) {
      return {
        error: 'Invalid org config',
        issues: [{ file: 'org.yaml', path: `llm.${issue.path}`, message: issue.message }],
        // Only the off-host key can be confirmed; every other LLM issue needs a fix.
        ...(issue.offHost && { confirm: 'allowOffHostKey' as const }),
      };
    }
  } else if (storedLlm && usesDeploymentSettings(orgId)) {
    // Dropping a stored section moves every run onto the deployment's key; a missing one fails them all.
    const missingKey = missingEnvKeyMessage(resolveLlmProviderConfig(undefined, orgId).apiKeyRef, false, 'Keep the llm section');
    if (missingKey) {
      return {
        error: 'Invalid org config',
        issues: [{ file: 'org.yaml', path: 'llm', message: `This config drops the stored llm section, so runs would use the deployment's key. ${missingKey}` }],
      };
    }
  }
  return null;
}
