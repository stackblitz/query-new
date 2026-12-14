import { usesDeploymentSettings } from '@/lib/orgs/platform';
import { readRepoCatalog, type OtherSuite, type RepoCatalog, type RepoCatalogEntry } from './catalog';
import { repoPatchForm } from './override-schema';
import { overrideState, patchToCode, type OverrideState } from './override-state';
import type { EvalOverrideListItem, EvalOverrideRow } from './override-store';

// The deployment's repo eval cases on the Evals page: the pack the
// deployment declares (ORG_CONFIG_PACK) is its own org's, so only that org
// sees them, from the pack's committed catalog, with the org's overrides.

/** The deployment pack's catalog for `orgId`; null for any other org, or with no pack or catalog. Throws on an invalid catalog. */
export function deploymentRepoCatalog(orgId: string): RepoCatalog | null {
  const pack = usesDeploymentSettings(orgId) ? process.env.ORG_CONFIG_PACK?.trim() : undefined;
  return pack ? readRepoCatalog(pack) : null;
}

/** An override as the API returns it. */
export interface RepoCaseOverrideView {
  patch: EvalOverrideRow['patch'];
  disabled: boolean;
  baseHash: string;
  state: OverrideState;
  /** The patch as the case's TypeScript ("copy as code"). */
  code: string | null;
  createdAt: Date;
  updatedAt: Date;
  updatedByEmail: string | null;
}

export type RepoCaseView = RepoCatalogEntry & {
  /** The case's override; a dashboard mirror shows its chat case's (entry.mirrorOf), which applies to it. */
  override: RepoCaseOverrideView | null;
  /** Fields that can't be overridden, with why ("… is written as code in <file>; edit it in the repo"). */
  locked: Partial<Record<string, string>>;
};

export interface RepoCasesResponse {
  pack: string;
  cases: RepoCaseView[];
  /** Overrides of cases no longer in the catalog (state 'orphaned'), to discard. */
  orphaned: { caseId: string; override: RepoCaseOverrideView }[];
  otherSuites: OtherSuite[];
}

export function overrideView(row: EvalOverrideRow & { updatedByEmail?: string | null }, entry: RepoCatalogEntry | undefined): RepoCaseOverrideView {
  return {
    patch: row.patch,
    disabled: row.disabled,
    baseHash: row.baseHash,
    state: overrideState(row, entry),
    code: entry ? patchToCode(entry, row.patch) : null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    updatedByEmail: row.updatedByEmail ?? null,
  };
}

/** The catalog's cases, each with its override (a mirror with its chat case's) and state, and the overrides whose case is gone. */
export function repoCasesResponse(catalog: RepoCatalog, overrides: EvalOverrideListItem[]): RepoCasesResponse {
  const byId = new Map(catalog.cases.map((c) => [c.id, c]));
  const byCase = new Map(overrides.map((o) => [o.caseId, o]));
  const cases = catalog.cases.map((entry): RepoCaseView => {
    const baseId = entry.mirrorOf ?? entry.id;
    const row = byCase.get(baseId);
    return { ...entry, override: row ? overrideView(row, byId.get(baseId)) : null, locked: repoPatchForm(entry).locked };
  });
  const orphaned = overrides.filter((o) => !byId.has(o.caseId)).map((o) => ({ caseId: o.caseId, override: overrideView(o, undefined) }));
  return { pack: catalog.pack, cases, orphaned, otherSuites: catalog.otherSuites };
}
