import { isMap, isScalar, LineCounter, parseDocument, type Document } from 'yaml';
import { z } from 'zod';
// Relative: org-config/loader.ts imports this module, and vitest.eval.config.ts loads that before "@/" resolves.
import { CONNECTION_ID_PATTERN } from '../org-config/connections-schema';
import { DIALECTS } from '../warehouse/dialects';
import { checkReadOnlySql } from '../warehouse/read-only';
import type { SqlDialect } from '../warehouse/types';
import { columnPattern, parseRegexLiteral, sqlPattern } from './matchers';

// evals.yaml: an org's own eval cases, written as plain data in Settings →
// Config files (stored as org_config_versions.evals_yaml). This module is the
// format's contract: the config loader validates with it on save, and the
// in-app runner reads stored files with parseEvalsYaml.
//
// It is the serializable subset of the TypeScript harness's EvalCase
// (evals/harness/types.ts), analytics mode only, so the graders can be shared.
// Field mapping, evals.yaml → EvalCase:
//
//   id                           → id
//   question                     → prompt (mode is always 'analytics')
//   history                      → history
//   expect.facts                 → expectedFacts (plain substrings only)
//   expect.kpis[].name           → expectKpis[].name
//   expect.kpis[].column         → expectKpis[].column: kpiColumnPattern() turns a
//                                  name into an exact, case-insensitive RegExp
//   expect.kpis[].value          → expectKpis[].value
//   expect.kpis[].referenceSql   → expectKpis[].referenceSql.sql, with no extract:
//                                  the first row's column matching `column`, else
//                                  its first column (kpi.ts defaultKpiExtract)
//   expect.kpis[].connection     → expectKpis[].referenceSql.connection: the org
//                                  connection it runs on (none: the default)
//   expect.kpis[].tolerance      → expectKpis[].tolerance.rel
//   expect.tools.mustCall        → expectTools.mustCall
//   expect.tools.mustNotCall     → expectTools.mustNotCall
//   expect.tools.sqlMustMatch    → expectTools.sqlMustMatch (graded as sqlPattern())
//   rubric                       → judgeRubric
//   weight                       → weight
//   passThreshold                → passThreshold
//
// Regexes are written as strings: "/pattern/flags", or for sqlMustMatch a bare
// pattern too. Only the i, m, s and u flags: g and y make RegExp.test stateful.

/** Defaults shared with the harness (evals/config.ts DEFAULT_TOLERANCE, DEFAULT_PASS_THRESHOLD; a test keeps them equal). */
export const DEFAULT_KPI_TOLERANCE = 0.01;
export const DEFAULT_PASS_THRESHOLD = 0.7;
export const DEFAULT_CASE_WEIGHT = 1;

export const EVALS_MAX_CASES = 200;
/** The most cases one run takes (the parent plan's per-run limit); settings.maxCasesPerRun may only lower it. */
export const EVALS_MAX_CASES_PER_RUN = 25;
export const EVAL_QUESTION_MAX_CHARS = 4_000;
export const EVAL_HISTORY_MAX_TURNS = 20;
export const EVAL_HISTORY_TURN_MAX_CHARS = 8_000;
export const EVAL_RUBRIC_MAX_CHARS = 4_000;
export const EVAL_REFERENCE_SQL_MAX_CHARS = 20_000;
export const EVAL_KPIS_MAX = 10;
const LIST_MAX = 20;
const SHORT_TEXT_MAX = 500;

const CASE_ID = /^[a-z0-9][a-z0-9_-]*$/;
const TOOL_NAME = /^[A-Za-z0-9_.:-]+$/;
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@-]*$/;
const REGEX_FLAGS = /^[imsu]*$/;
// A channel ID (public C…, private G…) or a #name as Slack allows it.
const SLACK_CHANNEL = /^(?:[CG][A-Z0-9]{6,20}|#[a-z0-9][a-z0-9_-]{0,79})$/;

/** The UTC hour a nightly schedule starts from when evals.yaml doesn't say. */
export const DEFAULT_SCHEDULE_HOUR_UTC = 4;

// One reading of the string forms, shared with the graders (matchers.ts).
export { parseRegexLiteral, sqlPattern };

/** Why `source` / `flags` don't make a usable RegExp; null when they do. */
function regexProblem(source: string, flags: string): string | null {
  if (!REGEX_FLAGS.test(flags)) return `Unsupported regex flags "${flags}": use i, m, s or u`;
  try {
    new RegExp(source, flags);
    return null;
  } catch (err) {
    return `Invalid regex: ${err instanceof Error ? err.message : String(err)}`;
  }
}

/** A KPI's column as the graders match it: a "/regex/flags" as written, a name exactly and case-insensitively. */
export function kpiColumnPattern(column: string): RegExp {
  return columnPattern(column);
}

const text = (max: number) => z.string().trim().min(1, 'Must not be empty').max(max, `At most ${max.toLocaleString('en-US')} characters`);
const list = <T extends z.ZodType>(item: T, max = LIST_MAX) => z.array(item).max(max, `At most ${max} entries`);

/** The field rules, for the overrides of repo cases (override-schema.ts). */
export { list as evalList, text as evalText, SHORT_TEXT_MAX as EVAL_SHORT_TEXT_MAX };

/** A name, or a "/regex/flags" whose source and flags compile. */
export const ColumnSchema = text(SHORT_TEXT_MAX).superRefine((column, ctx) => {
  const literal = parseRegexLiteral(column);
  const problem = literal && regexProblem(literal.source, literal.flags);
  if (problem) ctx.addIssue({ code: 'custom', message: problem });
});

const SqlPatternSchema = text(SHORT_TEXT_MAX).superRefine((pattern, ctx) => {
  const literal = parseRegexLiteral(pattern);
  const problem = regexProblem(literal?.source ?? pattern, literal?.flags ?? '');
  if (problem) ctx.addIssue({ code: 'custom', message: problem });
});

export const ToolNameSchema = z.string().trim().regex(TOOL_NAME, 'Must be a tool name, e.g. run_sql').max(100);

export const EvalHistoryTurnSchema = z.strictObject({
  role: z.enum(['user', 'assistant']),
  content: text(EVAL_HISTORY_TURN_MAX_CHARS),
});

const REFERENCE_SQL_MESSAGE = 'Must be a single read-only query (SELECT or WITH)';

/** Whether `sql` is one read-only SELECT or WITH in `dialect`. The shared validator also lets SHOW / DESCRIBE / EXPLAIN through; their first cell isn't a figure. */
export function isReferenceQuery(sql: string, dialect: SqlDialect): boolean {
  const verdict = checkReadOnlySql(sql, DIALECTS[dialect], { quiet: true });
  return verdict.ok && /^(SELECT|WITH)\b/i.test(verdict.scan.masked.trim());
}

/**
 * A reference query's text, read-only in `dialect`; without one, in some
 * dialect: a KPI's connection, and so its engine, isn't known to the
 * field, so parseEvalsYaml checks it in its connection's dialect.
 */
export const referenceSqlSchema = (dialect?: SqlDialect) =>
  text(EVAL_REFERENCE_SQL_MAX_CHARS).refine(
    (sql) => (dialect ? isReferenceQuery(sql, dialect) : (Object.keys(DIALECTS) as SqlDialect[]).some((d) => isReferenceQuery(sql, d))),
    REFERENCE_SQL_MESSAGE,
  );

export const EvalKpiSchema = z
  .strictObject({
    name: text(SHORT_TEXT_MAX).describe('What the figure is, for the report.'),
    column: ColumnSchema.describe('The result column holding the figure: a name (matched exactly, any case) or "/regex/flags".'),
    value: z.number().finite().optional().describe('The expected value. Exactly one of value and referenceSql.'),
    referenceSql: referenceSqlSchema()
      .optional()
      .describe("A read-only query run at grade time; the first row's column matching `column` (else its first column) is the expected value."),
    connection: z
      .string()
      .trim()
      .regex(CONNECTION_ID_PATTERN, 'Must be a connection id, e.g. warehouse')
      .optional()
      .describe("The id of the org connection referenceSql runs on; the org's default connection when absent."),
    tolerance: z
      .number()
      .min(0)
      .max(1)
      .default(DEFAULT_KPI_TOLERANCE)
      .describe('Relative tolerance: 0.01 accepts within 1% of the expected value.'),
  })
  .superRefine((kpi, ctx) => {
    const problem = kpiSourceProblem(kpi);
    if (problem) ctx.addIssue({ code: 'custom', message: problem });
    if (kpi.connection !== undefined && kpi.referenceSql === undefined) {
      ctx.addIssue({ code: 'custom', path: ['connection'], message: 'Only with referenceSql: it names where that query runs' });
    }
  });

/** Why a KPI's expected value is ill-defined, or null: it needs exactly one of value and referenceSql. */
export function kpiSourceProblem(kpi: { value?: unknown; referenceSql?: unknown }): string | null {
  return (kpi.value === undefined) === (kpi.referenceSql === undefined) ? 'Needs exactly one of value and referenceSql' : null;
}

export const EvalToolExpectationsSchema = z
  .strictObject({
    mustCall: list(ToolNameSchema).optional(),
    mustNotCall: list(ToolNameSchema).optional(),
    sqlMustMatch: list(SqlPatternSchema).optional().describe('Each pattern must match the SQL of at least one query the run made.'),
  })
  .superRefine((tools, ctx) => {
    const banned = new Set(tools.mustNotCall ?? []);
    tools.mustCall?.forEach((name, i) => {
      if (banned.has(name)) ctx.addIssue({ code: 'custom', path: ['mustCall', i], message: `"${name}" is in mustNotCall too` });
    });
  });

export const EvalExpectSchema = z.strictObject({
  facts: list(text(SHORT_TEXT_MAX)).optional().describe('Substrings the answer must contain.'),
  kpis: list(EvalKpiSchema, EVAL_KPIS_MAX).optional(),
  tools: EvalToolExpectationsSchema.optional(),
});

export const EvalCaseSchema = z
  .strictObject({
    id: z
      .string()
      .trim()
      .max(64, 'At most 64 characters')
      .regex(CASE_ID, 'Must be a slug: lowercase letters, digits, - and _, starting with a letter or digit'),
    question: text(EVAL_QUESTION_MAX_CHARS),
    history: list(EvalHistoryTurnSchema, EVAL_HISTORY_MAX_TURNS).optional(),
    expect: EvalExpectSchema.optional(),
    rubric: text(EVAL_RUBRIC_MAX_CHARS).optional().describe('What the LLM judge grades the answer on.'),
    weight: z.number().positive().max(100).default(DEFAULT_CASE_WEIGHT),
    passThreshold: z.number().min(0).max(1).default(DEFAULT_PASS_THRESHOLD),
  })
  .superRefine((c, ctx) => {
    const tools = c.expect?.tools;
    const hasCheck =
      Boolean(c.expect?.facts?.length) ||
      Boolean(c.expect?.kpis?.length) ||
      Boolean(tools?.mustCall?.length || tools?.mustNotCall?.length || tools?.sqlMustMatch?.length) ||
      c.rubric !== undefined;
    if (!hasCheck) ctx.addIssue({ code: 'custom', message: 'Needs at least one check: expect.facts, expect.kpis, expect.tools or rubric' });
  });

export const EvalsScheduleSchema = z.strictObject({
  nightly: z.boolean().describe('true: a scheduled run of every case (up to maxCasesPerRun) each day.'),
  hourUtc: z
    .number()
    .int()
    .min(0)
    .max(23)
    .default(DEFAULT_SCHEDULE_HOUR_UTC)
    .describe('The UTC hour it starts from; a run that can\'t start then is tried on the next hours of the same day.'),
});

export const EvalsSettingsSchema = z.strictObject({
  judgeModel: z
    .string()
    .trim()
    .max(200)
    .regex(MODEL_ID, 'Must be a model id, e.g. claude-sonnet-5-5')
    .optional()
    .describe("The LLM judge's model; it must be one of the org's llm.models when a run starts."),
  maxCasesPerRun: z.number().int().min(1).max(EVALS_MAX_CASES_PER_RUN).optional(),
  schedule: EvalsScheduleSchema.optional().describe('Runs the cases on their own once a day.'),
  notifySlackChannel: z
    .string()
    .trim()
    .regex(SLACK_CHANNEL, 'Must be a Slack channel ID (e.g. C0123456789) or #name')
    .optional()
    .describe("Where a scheduled run's newly failing cases are posted, through the org's Slack app; admins are told in the app either way."),
});

export const EvalsYamlSchema = z
  .strictObject({
    settings: EvalsSettingsSchema.optional(),
    cases: list(EvalCaseSchema, EVALS_MAX_CASES).default([]),
  })
  .superRefine((file, ctx) => {
    const seen = new Set<string>();
    file.cases.forEach((c, i) => {
      if (seen.has(c.id)) ctx.addIssue({ code: 'custom', path: ['cases', i, 'id'], message: `Duplicate case id "${c.id}"` });
      seen.add(c.id);
    });
  });

export type EvalsYaml = z.output<typeof EvalsYamlSchema>;
export type EvalsSettings = z.output<typeof EvalsSettingsSchema>;
export type EvalCaseSpec = z.output<typeof EvalCaseSchema>;
export type EvalKpiSpec = z.output<typeof EvalKpiSchema>;
export type EvalToolExpectationsSpec = z.output<typeof EvalToolExpectationsSchema>;
export type EvalHistoryTurn = z.output<typeof EvalHistoryTurnSchema>;

export interface EvalsYamlIssue {
  /** Dotted path into the file, e.g. "cases[2].expect.kpis[0].column"; "" for the file itself. */
  path: string;
  /** 1-based source line, when the path (or its nearest parent) exists in the YAML. */
  line?: number;
  message: string;
}

export type ParseEvalsYamlResult = { ok: true; value: EvalsYaml } | { ok: false; issues: EvalsYamlIssue[] };

export interface ParseEvalsYamlOptions {
  /**
   * The SQL dialect of the org connection a KPI names, or undefined when the
   * org has no such connection: what a save checks that KPI's referenceSql in,
   * from the org.yaml it saves with. Without it (a stored file read
   * back), or for a connection org.yaml lacks, a KPI's that names a connection
   * is checked in no particular dialect: its connection's adapter checks it
   * again before it runs, and a save refuses the missing connection itself
   * (evalCaseConnectionIssues).
   */
  dialectOf?: (connection: string) => SqlDialect | undefined;
}

/**
 * Each KPI's referenceSql checked in its connection's dialect, when org.yaml
 * has it. Not in Snowflake's for a connection it lacks: the save refuses that
 * connection, and checking the SQL first would refuse the KPI twice,
 * once for its SQL and again for its connection. Never stricter read back than
 * at save, since a stored file that doesn't parse stops every run: a KPI that
 * names a connection passes some dialect when it passes its own, and one
 * without `connection` is Snowflake SQL both ways: read back, the default's
 * dialect isn't known. On a default of another engine, its adapter checks it
 * again before it runs.
 */
function referenceSqlIssues(file: EvalsYaml, dialectOf: ParseEvalsYamlOptions['dialectOf'], at: (path: PropertyKey[]) => number | undefined): EvalsYamlIssue[] {
  return file.cases.flatMap((c, i) =>
    (c.expect?.kpis ?? []).flatMap((k, j): EvalsYamlIssue[] => {
      if (k.referenceSql === undefined) return [];
      const dialect = k.connection === undefined ? 'snowflake' : dialectOf?.(k.connection);
      if (!dialect || isReferenceQuery(k.referenceSql, dialect)) return [];
      const path = ['cases', i, 'expect', 'kpis', j, 'referenceSql'];
      const why = k.connection === undefined ? ': a KPI without connection runs on the Snowflake default connection' : `, the dialect of connection "${k.connection}"`;
      return [{ path: formatPath(path), line: at(path), message: dialectOf ? `${REFERENCE_SQL_MESSAGE} in ${DIALECTS[dialect].label} SQL${why}` : REFERENCE_SQL_MESSAGE }];
    }),
  );
}

function formatPath(path: PropertyKey[]): string {
  return path.map((seg, i) => (typeof seg === 'number' ? `[${seg}]` : i === 0 ? String(seg) : `.${String(seg)}`)).join('');
}

/** Line of the deepest node along `path` that exists in the document. */
function lineOf(doc: Document, lines: LineCounter, path: PropertyKey[]): number | undefined {
  for (let depth = path.length; depth >= 0; depth--) {
    const node = doc.getIn(path.slice(0, depth), true) as { range?: [number, number, number] } | undefined;
    if (node?.range) return lines.linePos(node.range[0]).line;
  }
  return undefined;
}

/** Line of `key` itself inside the mapping at `parentPath`, falling back to the parent's line. */
function keyLineOf(doc: Document, lines: LineCounter, parentPath: PropertyKey[], key: string): number | undefined {
  const parent = parentPath.length === 0 ? doc.contents : doc.getIn(parentPath, true);
  if (isMap(parent)) {
    const pair = parent.items.find((p) => isScalar(p.key) && p.key.value === key);
    const range = isScalar(pair?.key) ? pair.key.range : undefined;
    if (range) return lines.linePos(range[0]).line;
  }
  return lineOf(doc, lines, parentPath);
}

// A key that is absent reads as "expected string, received undefined" by default.
const requiredErrorMap: z.core.$ZodErrorMap = (iss) => (iss.code === 'invalid_type' && iss.input === undefined ? 'Required' : undefined);

/**
 * Parses and validates evals.yaml. An empty file (or only comments) is valid
 * and has no cases. Strict: unknown keys are errors. Every issue carries its
 * dotted path and source line.
 */
export function parseEvalsYaml(source: string, { dialectOf }: ParseEvalsYamlOptions = {}): ParseEvalsYamlResult {
  const lines = new LineCounter();
  const doc = parseDocument(source, { lineCounter: lines });
  if (doc.errors.length > 0) {
    return {
      ok: false,
      // yaml appends " at line L, column C:" and a source excerpt; the line is reported separately.
      issues: doc.errors.map((err) => ({ path: '', line: err.linePos?.[0].line, message: err.message.split('\n')[0].replace(/ at line \d+, column \d+:?$/, '') })),
    };
  }
  let value: unknown;
  try {
    value = doc.toJS() ?? {};
  } catch (err) {
    // Unresolved aliases and the alias-count guard throw here instead of landing in doc.errors.
    return { ok: false, issues: [{ path: '', message: (err instanceof Error ? err.message : String(err)).split('\n')[0] }] };
  }
  if (typeof value !== 'object' || Array.isArray(value)) return { ok: false, issues: [{ path: '', line: 1, message: 'Top level must be a mapping' }] };

  const result = EvalsYamlSchema.safeParse(value, { error: requiredErrorMap });
  if (result.success) {
    const issues = referenceSqlIssues(result.data, dialectOf, (path) => lineOf(doc, lines, path));
    return issues.length > 0 ? { ok: false, issues } : { ok: true, value: result.data };
  }
  const issues = result.error.issues.flatMap((issue): EvalsYamlIssue[] =>
    issue.code === 'unrecognized_keys'
      ? // Zod reports these once, on the parent object; each key gets its own line.
        issue.keys.map((key) => ({ path: formatPath([...issue.path, key]), line: keyLineOf(doc, lines, issue.path, key), message: `Unknown key "${key}"` }))
      : [{ path: formatPath(issue.path), line: lineOf(doc, lines, issue.path), message: issue.message }],
  );
  return { ok: false, issues };
}
