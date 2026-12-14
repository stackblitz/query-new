import path from 'node:path';
import { evalCaseHash, readRepoCatalog, serializeEvalCase } from '@/lib/evals/catalog';
import { applyOverridePatch, validateOverridePatch, type OverridePatch } from '@/lib/evals/override-schema';
import { patchInRepo } from '@/lib/evals/override-state';
import type { EvalOverrideForRun } from '@/lib/evals/override-store';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import { recordOverrideNote } from './collector';
import { mirrorSource, mirrorToDashboard } from './modes';
import { resolveEvalPack, type EvalPack } from './pack';
import type { EvalCase, OverrideNote } from './types';

// UI overrides of repo eval cases in the nightly run.
// Read-only: the run reads the deployment org's overrides of its pack once per
// worker process and never writes them. Overrides are saved on chat cases; a
// dashboard mirror (modes.ts) runs its chat case's, applied before mirroring.

/** What a case's override does in this run. */
export type OverrideDecision =
  | { state: 'none' }
  /** Enabled, and the repo already has every patched field (whatever the hash): nothing to apply, the repo version runs. */
  | { state: 'in_repo' }
  /** Hash current, enabled, and the patch fits the case: the case runs with it. */
  | { state: 'applied'; patch: OverridePatch }
  /** The repo changed the case since the override was saved (disabled or not): the repo version runs. */
  | { state: 'stale' }
  /** Disabled, hash current: the case is skipped. */
  | { state: 'off' }
  /** The stored patch doesn't fit today's rules or the case: the repo version runs. */
  | { state: 'invalid'; error: string };

/**
 * The decision for `evalCase` (a chat case, never a mirror) and its override,
 * against the case as the repo has it now. `file` names the case file in
 * validation messages. Order: in the repo (enabled only) → stale → off →
 * invalid → applied, as override-state.ts ranks them (in_repo before stale).
 */
export function decideOverride(evalCase: EvalCase, override: EvalOverrideForRun | undefined, file = ''): OverrideDecision {
  if (!override) return { state: 'none' };
  const entry = serializeEvalCase(evalCase, { file });
  // The repo adopted the patch's values: its hash changed, but this isn't stale (the Evals page says "in repo").
  if (!override.disabled && override.patch && patchInRepo(entry, override.patch)) return { state: 'in_repo' };
  if (override.baseHash !== evalCaseHash(evalCase)) return { state: 'stale' };
  if (override.disabled) return { state: 'off' };
  if (!override.patch) return { state: 'invalid', error: override.patchError ?? 'the stored patch is invalid' };
  const valid = validateOverridePatch(entry, override.patch);
  if (!valid.ok) return { state: 'invalid', error: [valid.error, ...(valid.issues ?? []).map((i) => `${i.path}: ${i.message}`)].join('; ') };
  if (patchInRepo(entry, valid.patch)) return { state: 'in_repo' };
  return { state: 'applied', patch: valid.patch };
}

/** The run's overrides by case id, the case files the catalog names, and why none could be read. */
export interface RunOverrides {
  byCase: Map<string, EvalOverrideForRun>;
  files: Map<string, string>;
  warning?: string;
}

export interface LoadDeps {
  /** The pack being run: the eval config's, or EVAL_PACK outside it. Undefined: no pack, no overrides. */
  pack: () => Promise<Pick<EvalPack, 'dir'> | undefined>;
  read: (orgId: string, pack: string) => Promise<EvalOverrideForRun[]>;
}

const defaultDeps: LoadDeps = {
  pack: async () => {
    const { inject } = await import('vitest');
    const provided = inject('evalPack');
    if (provided) return provided;
    try {
      return resolveEvalPack(process.env, undefined);
    } catch {
      return undefined;
    }
  },
  read: async (orgId, pack) => (await import('@/lib/evals/override-store')).getEvalOverridesForRun(orgId, pack),
};

/**
 * The deployment org's overrides of the pack's cases. A pack without a catalog
 * has none (nothing to read). Never throws: a catalog or database that can't be
 * read leaves the run on the repo cases, with a warning for the report.
 */
export async function loadRunOverrides(deps: LoadDeps = defaultDeps): Promise<RunOverrides> {
  const none: RunOverrides = { byCase: new Map(), files: new Map() };
  try {
    const pack = await deps.pack();
    if (!pack) return none;
    const catalog = readRepoCatalog(path.dirname(pack.dir));
    if (!catalog) return none;
    const rows = await deps.read(SINGLE_ORG_ID, catalog.pack);
    return { byCase: new Map(rows.map((r) => [r.caseId, r])), files: new Map(catalog.cases.map((c) => [c.id, c.file])) };
  } catch (err) {
    return { ...none, warning: `UI overrides could not be read, the repo cases ran: ${(err as Error).message || String(err)}` };
  }
}

let loaded: Promise<RunOverrides> | undefined;

/** loadRunOverrides once per worker process; its warning is recorded (and logged) once too. */
function runOverrides(): Promise<RunOverrides> {
  loaded ??= loadRunOverrides().then((o) => {
    if (o.warning) {
      console.warn(`[eval] ${o.warning}`);
      recordOverrideNote({ warning: o.warning });
    }
    return o;
  });
  return loaded;
}

/** The calling vitest test's own context (its `skip`), as the case's test fn receives it. */
export interface CaseTest {
  skip: (note?: string) => never;
}

/**
 * The case to run for `evalCase`, with its override applied, recording what
 * the override did for the suite report. A case off in the UI skips `test`,
 * the case's own test context: under test.concurrent, getCurrentTest() can be
 * a sibling. Collect mode never gets here (runAndGrade).
 * A mirror must be the object expandModes returned, for its chat case.
 */
export async function caseForRun(evalCase: EvalCase, test: CaseTest, overrides: () => Promise<RunOverrides> = runOverrides): Promise<EvalCase> {
  const { byCase, files } = await overrides();
  const source = mirrorSource(evalCase);
  const base = source?.base ?? evalCase;
  const decision = decideOverride(base, byCase.get(base.id), files.get(base.id));
  if (decision.state === 'none' || decision.state === 'in_repo') return evalCase;
  const note: OverrideNote =
    decision.state === 'invalid' ? { caseId: evalCase.id, state: 'invalid', error: decision.error } : { caseId: evalCase.id, state: decision.state };
  recordOverrideNote(note);
  switch (decision.state) {
    case 'stale':
      return evalCase;
    case 'invalid':
      console.warn(`[eval] ${evalCase.id}: its UI override doesn't apply, the repo version runs: ${decision.error}`);
      return evalCase;
    case 'off':
      return test.skip(OFF_IN_THE_UI);
    case 'applied': {
      const patched = applyOverridePatch(base, decision.patch);
      if (!source) return patched;
      // The mirror is rebuilt from the patched chat case, so its variant still applies on top.
      return mirrorToDashboard(patched, source.variant) ?? evalCase;
    }
  }
}

/** The skip note of a case turned off on the Evals page. */
export const OFF_IN_THE_UI = 'off in the UI';
