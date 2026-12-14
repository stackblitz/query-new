import { z } from 'zod';
// Relative imports: the eval harness applies overrides, and vitest.eval.config.ts loads before "@/" resolves.
import type { CatalogCaseInput, RepoCatalogEntry } from './catalog';
import {
  ColumnSchema,
  DEFAULT_CASE_WEIGHT,
  DEFAULT_KPI_TOLERANCE,
  DEFAULT_PASS_THRESHOLD,
  EVAL_KPIS_MAX,
  EVAL_SHORT_TEXT_MAX,
  EvalCaseSchema,
  EvalKpiSchema,
  EvalToolExpectationsSchema,
  evalList,
  evalText,
  kpiSourceProblem,
  referenceSqlSchema,
  ToolNameSchema,
} from './case-schema';
import { columnPattern, factPattern, sqlPattern } from './matchers';

// An override of a repo eval case: the fields an admin edited on
// the Evals page, in the harness's EvalCase terms, stored as
// eval_case_overrides.patch. Each field replaces the repo case's field whole
// (no merging inside it). Patterns are strings, "/re/flags" as the catalog
// writes them; applyOverridePatch turns them into the RegExps the harness
// runs. The field rules are evals.yaml's (case-schema.ts).

/** The fields a patch may hold. */
export const OVERRIDE_FIELDS = ['prompt', 'history', 'expectedFacts', 'expectKpis', 'expectTools', 'judgeRubric', 'weight', 'passThreshold'] as const;
export type OverrideField = (typeof OVERRIDE_FIELDS)[number];

const kpi = EvalKpiSchema.shape;

const KpiPatchSchema = z
  .strictObject({
    name: kpi.name,
    column: kpi.column,
    value: kpi.value,
    // connection: kept so an edit doesn't move the query to the default connection (the harness skips a KPI that names one).
    // Snowflake SQL: the harness runs a repo case's reference SQL on its one Snowflake warehouse.
    referenceSql: z.strictObject({ sql: referenceSqlSchema('snowflake'), connection: kpi.connection }).optional(),
    tolerance: kpi.tolerance,
    // Kept so an edit of a case's KPIs doesn't drop them: unit is for the report, ratio changes grading.
    unit: evalText(EVAL_SHORT_TEXT_MAX).optional(),
    ratio: z.literal(true).optional(),
  })
  .superRefine((k, ctx) => {
    const problem = kpiSourceProblem(k);
    if (problem) ctx.addIssue({ code: 'custom', message: problem });
  });

const ToolsPatchSchema = EvalToolExpectationsSchema.safeExtend({
  /** [a, b]: a's first call precedes b's. */
  before: evalList(z.tuple([ToolNameSchema, ToolNameSchema])).optional(),
});

export const OverridePatchSchema = z.strictObject({
  prompt: EvalCaseSchema.shape.question.optional(),
  history: EvalCaseSchema.shape.history,
  /** Substrings, or "/re/flags" patterns. */
  expectedFacts: evalList(ColumnSchema).optional(),
  expectKpis: evalList(KpiPatchSchema, EVAL_KPIS_MAX).optional(),
  expectTools: ToolsPatchSchema.optional(),
  judgeRubric: EvalCaseSchema.shape.rubric,
  weight: EvalCaseSchema.shape.weight.unwrap().optional(),
  passThreshold: EvalCaseSchema.shape.passThreshold.unwrap().optional(),
});

export type OverridePatch = z.output<typeof OverridePatchSchema>;
export type OverridePatchInput = z.input<typeof OverridePatchSchema>;
export type KpiPatch = z.output<typeof KpiPatchSchema>;

type Kpi = NonNullable<CatalogCaseInput['expectKpis']>[number];

function kpiExpectation(k: KpiPatch): Kpi & { column: RegExp } {
  const base = {
    name: k.name,
    column: columnPattern(k.column),
    tolerance: { rel: k.tolerance },
    ...(k.unit !== undefined && { unit: k.unit }),
    ...(k.ratio && { ratio: k.ratio }),
  };
  // No extract: the value is the first row's figure (kpi.ts defaultKpiExtract).
  return k.referenceSql
    ? { ...base, referenceSql: { sql: k.referenceSql.sql, ...(k.referenceSql.connection !== undefined && { connection: k.referenceSql.connection }) } }
    : { ...base, value: k.value! };
}

/**
 * The case with the patch's fields in place of its own, as the harness runs
 * it: patterns as RegExps (a KPI column always; a plain column name matched
 * exactly, ignoring case), a KPI's tolerance relative. Fields the patch
 * doesn't hold are the case's own, untouched (code included). Pure. For a
 * dashboard mirror, apply the chat case's override before mirroring it
 * (evals/harness/modes.ts): overrides are saved on the chat case.
 */
export function applyOverridePatch<T extends CatalogCaseInput>(evalCase: T, patch: OverridePatch): T {
  const out: T = { ...evalCase };
  if (patch.prompt !== undefined) out.prompt = patch.prompt;
  if (patch.history) out.history = patch.history.map(({ role, content }) => ({ role, content }));
  if (patch.expectedFacts) out.expectedFacts = patch.expectedFacts.map(factPattern);
  if (patch.expectKpis) out.expectKpis = patch.expectKpis.map(kpiExpectation);
  if (patch.expectTools) {
    const t = patch.expectTools;
    out.expectTools = {
      ...(t.mustCall && { mustCall: [...t.mustCall] }),
      ...(t.mustNotCall && { mustNotCall: [...t.mustNotCall] }),
      ...(t.before && { before: t.before.map(([a, b]): [string, string] => [a, b]) }),
      ...(t.sqlMustMatch && { sqlMustMatch: t.sqlMustMatch.map(sqlPattern) }),
    };
  }
  if (patch.judgeRubric !== undefined) out.judgeRubric = patch.judgeRubric;
  if (patch.weight !== undefined) out.weight = patch.weight;
  if (patch.passThreshold !== undefined) out.passThreshold = patch.passThreshold;
  return out;
}

/** A repo entry's fields in patch form, and the ones it can't be overridden in, with why. */
export interface RepoPatchForm {
  /** The entry's value of each patchable field it has, as a patch would hold it. */
  values: Partial<Record<OverrideField, unknown>>;
  /** Fields (patchable or not) whose repo value can't be edited here: "<field> is written as code in <file>; …". */
  locked: Partial<Record<string, string>>;
}

/** The entry's fields as a patch would hold them, so the editor starts from them and a patch can be compared to them. */
export function repoPatchForm(entry: RepoCatalogEntry): RepoPatchForm {
  const values: RepoPatchForm['values'] = {};
  const locked: RepoPatchForm['locked'] = {};
  const asCode = (field: string) => `${field} is written as code in ${entry.file}; edit it in the repo`;

  if (entry.prompt !== undefined) values.prompt = entry.prompt;
  if (entry.history) values.history = entry.history;
  if (entry.expectedFacts) values.expectedFacts = entry.expectedFacts;
  if (entry.expectKpis) {
    values.expectKpis = entry.expectKpis.map((k) => ({
      name: k.name,
      column: k.column,
      ...(k.value !== undefined && { value: k.value }),
      ...(k.referenceSql && { referenceSql: { sql: k.referenceSql.sql, ...(k.referenceSql.connection !== undefined && { connection: k.referenceSql.connection }) } }),
      // With neither bound set the graders use a relative DEFAULT_TOLERANCE (kpi.ts).
      tolerance: k.tolerance?.rel ?? DEFAULT_KPI_TOLERANCE,
      ...(k.unit !== undefined && { unit: k.unit }),
      ...(k.ratio && { ratio: k.ratio }),
    }));
    if (entry.expectKpis.some((k) => k.referenceSql?.extract === 'code')) locked.expectKpis = asCode('expectKpis');
    else if (entry.expectKpis.some((k) => k.tolerance?.abs !== undefined)) {
      locked.expectKpis = `expectKpis uses an absolute tolerance in ${entry.file}, which an override can't hold; edit it in the repo`;
    }
  }
  if (entry.expectTools) values.expectTools = entry.expectTools;
  if (entry.judgeRubric !== undefined) values.judgeRubric = entry.judgeRubric;
  values.weight = entry.weight ?? DEFAULT_CASE_WEIGHT;
  values.passThreshold = entry.passThreshold ?? DEFAULT_PASS_THRESHOLD;
  // Not patchable at all; named so a patch that tries gets the reason rather than "unknown key".
  if (entry.expectWidgets?.custom?.length) locked.expectWidgets = asCode('expectWidgets');
  if (entry.referenceSql?.extract === 'code') locked.referenceSql = asCode('referenceSql');
  return { values, locked };
}

export interface OverrideIssue {
  path: string;
  message: string;
}

export type ValidatedOverride = { ok: true; patch: OverridePatch } | { ok: false; error: string; issues?: OverrideIssue[] };

/** Whether the case, with the patch applied, still checks anything (evals.yaml's rule, plus the checks only code can write). */
function hasCheck(entry: RepoCatalogEntry, patch: OverridePatch): boolean {
  const facts = patch.expectedFacts ?? entry.expectedFacts;
  const kpis = patch.expectKpis ?? entry.expectKpis;
  const tools = patch.expectTools ?? entry.expectTools;
  const rubric = patch.judgeRubric ?? entry.judgeRubric;
  return (
    Boolean(facts?.length || kpis?.length) ||
    Boolean(tools?.mustCall?.length || tools?.mustNotCall?.length || tools?.before?.length || tools?.sqlMustMatch?.length) ||
    rubric !== undefined ||
    entry.expectWidgets !== undefined ||
    entry.expectWorkflow !== undefined ||
    entry.referenceSql !== undefined
  );
}

/**
 * A patch for `entry`, validated: refused for a dashboard mirror (overrides
 * are saved on its chat case and apply to both), a case that isn't editable,
 * and any field the repo writes as code; then the field rules, and the case
 * must still have a check.
 */
export function validateOverridePatch(entry: RepoCatalogEntry, raw: unknown): ValidatedOverride {
  if (entry.mirrorOf !== undefined) {
    return { ok: false, error: `${entry.id} is the dashboard mirror of ${entry.mirrorOf}: edit ${entry.mirrorOf}, whose override applies to its mirrors too.` };
  }
  if (!entry.editable) return { ok: false, error: `${entry.id} can't be edited here: ${entry.notEditableReason ?? 'it is not editable'}.` };
  const { locked } = repoPatchForm(entry);
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const field = Object.keys(raw).find((key) => locked[key]);
    if (field) return { ok: false, error: `${locked[field]}.` };
  }
  const parsed = OverridePatchSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, error: 'Invalid override', issues: parsed.error.issues.map((i) => ({ path: i.path.map(String).join('.'), message: i.message })) };
  }
  if (!hasCheck(entry, parsed.data)) {
    return { ok: false, error: 'The case would check nothing: keep at least one of expectedFacts, expectKpis, expectTools or judgeRubric.' };
  }
  return { ok: true, patch: parsed.data };
}
