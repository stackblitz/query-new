import { z } from 'zod';
import { consumerDomainSaveRefusal } from '@/lib/auth/consumer-email-domains';
import { findSelfLockout } from '@/lib/auth/lockout';
import { resolveSecretRef } from '@/lib/org-config/secrets';
import type { OrgConfigVersionRow } from '@/lib/org-config/store';
import { OrgConfigError, parseOrgConfigFiles } from '@/lib/org-config/loader';
import { dismissChanges, mergeRefresh, pendingChanges } from './refresh';
import { CONFIG_SECTION, DETAILS_SECTION, draftSections, mergeReviewedConfig, type DraftSection, type ReviewIssue } from './review';
import type { OrgConfigDraftRow } from './store';
import type { RefreshChange } from './types';

// Server side of reviewing a draft, shared by the validate and
// apply routes so both refuse exactly the same things.

const MAX_TEXT_CHARS = 1_000_000;

export const ReviewBodySchema = z.strictObject({
  /** The org config version the review was loaded against; null = nothing was stored. Apply refuses if anyone saved since. */
  expectedVersion: z.number().int().positive().nullable(),
  decisions: z.record(
    z.string().max(200),
    z.discriminatedUnion('action', [
      z.strictObject({ action: z.literal('accept') }),
      z.strictObject({ action: z.literal('reject') }),
      z.strictObject({ action: z.literal('edit'), text: z.string().max(MAX_TEXT_CHARS) }),
    ]),
  ),
  details: z.strictObject({
    displayName: z.string().max(200),
    allowedEmailDomains: z.array(z.string().max(253)).max(100),
    providers: z.array(z.record(z.string(), z.unknown())).max(20),
  }),
  /** Required to save a consumer email domain (gmail.com, ...): it admits anyone with an address there. */
  allowConsumerDomain: z.boolean().optional(),
});
export type ReviewBody = z.infer<typeof ReviewBodySchema>;

/** A refresh draft's review: the changes to keep; every other one is rejected. */
export const RefreshReviewBodySchema = z.strictObject({
  /** The org config version the review was loaded against. Apply refuses if anyone saved since. */
  expectedVersion: z.number().int().positive(),
  accepted: z.array(z.string().max(1_000)).max(5_000),
});
export type RefreshReviewBody = z.infer<typeof RefreshReviewBodySchema>;

/** A refresh draft's changes the current config doesn't hold yet. */
export function changesFor(draft: OrgConfigDraftRow, current: OrgConfigVersionRow): RefreshChange[] {
  return pendingChanges(draft.annotations?.changes ?? [], current);
}

/**
 * The config saving a refresh review would store, or the issues refusing it:
 * the accepted changes written in, and every other one remembered as
 * dismissed (onboarding.dismissedChanges) so later refreshes leave it out.
 * A refresh edits only the catalog, semantic.yaml and the dismissals, never
 * the sign-in policy, so strict validation is the whole check.
 */
export function reviewRefresh(draft: OrgConfigDraftRow, current: OrgConfigVersionRow, body: RefreshReviewBody): ReviewOutcome {
  const changes = changesFor(draft, current);
  const merged = mergeRefresh(current, changes, body.accepted);
  if (!merged.ok) return merged;
  const accepted = new Set(body.accepted);
  const files = dismissChanges(merged.files, changes.filter((c) => !accepted.has(c.id)));
  if (files === merged.files) return merged;
  try {
    parseOrgConfigFiles(files);
  } catch (err) {
    if (!(err instanceof OrgConfigError)) throw err;
    return { ok: false, issues: err.issues.map((issue) => ({ ...issue, section: CONFIG_SECTION })) };
  }
  return { ok: true, files, changed: true };
}

export type ParsedReview = { kind: 'onboarding'; body: ReviewBody } | { kind: 'refresh'; body: RefreshReviewBody };

/** A review body in the shape the draft's kind takes; the issues when it isn't. */
export function parseReviewBody(draft: OrgConfigDraftRow, raw: unknown): { ok: true; review: ParsedReview } | { ok: false; issues: { path: string; message: string }[] } {
  const parsed = draft.kind === 'refresh' ? RefreshReviewBodySchema.safeParse(raw) : ReviewBodySchema.safeParse(raw);
  if (!parsed.success) return { ok: false, issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) };
  return { ok: true, review: { kind: draft.kind, body: parsed.data } as ParsedReview };
}

/** A draft's sections against the current config. */
export function sectionsFor(draft: OrgConfigDraftRow, current: OrgConfigVersionRow | null): DraftSection[] {
  return draft.files ? draftSections(draft.files, draft.annotations, current) : [];
}

export type ReviewOutcome =
  | { ok: true; files: { orgYaml: string; semanticYaml: string; knowledgeMd: string }; changed: boolean }
  | { ok: false; issues: ReviewIssue[] };

/**
 * The config saving `body` would store, or the issues refusing it: strict
 * validation, then the checks every admin save of the sign-in policy runs on the
 * sign-in and email sections it would store: a consumer email domain without
 * allowConsumerDomain (consumerDomainSaveRefusal), then the self-lockout guard (findSelfLockout).
 */
export async function reviewDraft(
  draft: OrgConfigDraftRow,
  current: OrgConfigVersionRow | null,
  body: ReviewBody,
  adminEmail: string,
): Promise<ReviewOutcome> {
  const merged = mergeReviewedConfig(current, sectionsFor(draft, current), body.decisions, body.details);
  if (!merged.ok) return merged;

  const { org, auth, email } = merged.config.org;
  const consumer = consumerDomainSaveRefusal(org.allowedEmailDomains, { allowConsumerDomain: body.allowConsumerDomain });
  if (consumer) {
    return { ok: false, issues: [{ section: DETAILS_SECTION, file: 'org.yaml', path: 'org.allowedEmailDomains', message: consumer.message }] };
  }
  const lockout = await findSelfLockout(adminEmail, { org, auth }, process.env, (ref) => resolveSecretRef(ref, draft.orgId), email, draft.orgId);
  if (lockout) {
    return { ok: false, issues: [{ section: DETAILS_SECTION, file: 'org.yaml', path: '', message: lockout }] };
  }
  return { ok: true, files: merged.files, changed: merged.changed };
}
