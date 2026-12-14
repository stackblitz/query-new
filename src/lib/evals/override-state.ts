import { isDeepStrictEqual } from 'node:util';
// Relative imports: the eval harness reads these.
import type { RepoCatalogEntry } from './catalog';
import { columnPattern, factPattern, sqlPattern } from './matchers';
import { OVERRIDE_FIELDS, OverridePatchSchema, repoPatchForm, type KpiPatch, type OverrideField, type OverridePatch } from './override-schema';

/**
 * Where an override of a repo eval case stands against the repo, first match wins:
 *
 *   orphaned  the case is gone from the catalog. Nothing runs.
 *   in_repo   not disabled, and every patched field equals the repo's (the edit
 *             was copied into the repo, or never changed anything): doesn't
 *             apply, whatever its hash. Discard it.
 *   stale     the repo changed the case since the override was saved (base_hash
 *             isn't the case's hash): the repo version runs. A disabled one too:
 *             the case runs again until the override is re-applied or discarded.
 *   off       disabled, hash current: the case is skipped.
 *   active    hash current, not disabled: the case runs with the patch applied.
 */
export type OverrideState = 'active' | 'stale' | 'in_repo' | 'orphaned' | 'off';

export interface OverrideLike {
  baseHash: string;
  patch: OverridePatch;
  disabled: boolean;
}

/** Whether every field the patch holds equals the entry's (read through the same field rules); vacuously true for an empty patch. */
export function patchInRepo(entry: RepoCatalogEntry, patch: OverridePatch): boolean {
  const { values } = repoPatchForm(entry);
  return (Object.keys(patch) as OverrideField[]).every((field) => {
    if (patch[field] === undefined) return true;
    const repo = values[field];
    const read = OverridePatchSchema.shape[field].safeParse(repo);
    return isDeepStrictEqual(patch[field], read.success ? read.data : repo);
  });
}

/** The override's state against `entry`, the case's catalog entry (undefined: not in the catalog). See OverrideState. */
export function overrideState(override: OverrideLike, entry: RepoCatalogEntry | undefined): OverrideState {
  if (!entry) return 'orphaned';
  if (!override.disabled && patchInRepo(entry, override.patch)) return 'in_repo';
  if (override.baseHash !== entry.hash) return 'stale';
  return override.disabled ? 'off' : 'active';
}

// ---- "Copy as code": the patch as the fields of the case object in its .eval.ts file.

function stringLiteral(s: string): string {
  if (s.includes('\n')) return `\`${s.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${')}\``;
  return `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\r/g, '\\r').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')}'`;
}

const regexLiteral = (r: RegExp) => String(r);
const list = (items: string[]) => `[${items.join(', ')}]`;

function kpiCode(k: KpiPatch): string {
  const parts = [
    `name: ${stringLiteral(k.name)}`,
    // The harness's KPI column is always a RegExp (evals/harness/types.ts).
    `column: ${regexLiteral(columnPattern(k.column))}`,
    k.referenceSql
      ? `referenceSql: { sql: ${stringLiteral(k.referenceSql.sql)}${k.referenceSql.connection !== undefined ? `, connection: ${stringLiteral(k.referenceSql.connection)}` : ''} }`
      : `value: ${k.value}`,
    `tolerance: { rel: ${k.tolerance} }`,
    ...(k.unit !== undefined ? [`unit: ${stringLiteral(k.unit)}`] : []),
    ...(k.ratio ? ['ratio: true'] : []),
  ];
  return `{ ${parts.join(', ')} }`;
}

function fieldCode(field: OverrideField, patch: OverridePatch): string | null {
  switch (field) {
    case 'prompt':
    case 'judgeRubric':
      return patch[field] === undefined ? null : stringLiteral(patch[field]);
    case 'weight':
    case 'passThreshold':
      return patch[field] === undefined ? null : String(patch[field]);
    case 'history':
      if (!patch.history) return null;
      return patch.history.length === 0 ? '[]' : `[\n${patch.history.map((t) => `  { role: '${t.role}', content: ${stringLiteral(t.content)} },\n`).join('')}]`;
    case 'expectedFacts':
      if (!patch.expectedFacts) return null;
      return list(patch.expectedFacts.map((f) => {
        const p = factPattern(f);
        return typeof p === 'string' ? stringLiteral(p) : regexLiteral(p);
      }));
    case 'expectKpis':
      if (!patch.expectKpis) return null;
      return patch.expectKpis.length === 0 ? '[]' : `[\n${patch.expectKpis.map((k) => `  ${kpiCode(k)},\n`).join('')}]`;
    case 'expectTools': {
      const t = patch.expectTools;
      if (!t) return null;
      const parts = [
        ...(t.mustCall ? [`mustCall: ${list(t.mustCall.map(stringLiteral))}`] : []),
        ...(t.mustNotCall ? [`mustNotCall: ${list(t.mustNotCall.map(stringLiteral))}`] : []),
        ...(t.before ? [`before: ${list(t.before.map(([a, b]) => `[${stringLiteral(a)}, ${stringLiteral(b)}]`))}`] : []),
        ...(t.sqlMustMatch ? [`sqlMustMatch: ${list(t.sqlMustMatch.map((p) => regexLiteral(sqlPattern(p))))}`] : []),
      ];
      return parts.length === 0 ? '{}' : `{ ${parts.join(', ')} }`;
    }
  }
}

/**
 * The patch as TypeScript, for "copy as code": a comment naming the case and
 * its file, then one `field: value,` line (or block) per patched field, in
 * the case object's usual order, ready to replace those fields in the case.
 * Patterns are RegExp literals; KPI tolerances relative.
 */
export function patchToCode(entry: RepoCatalogEntry, patch: OverridePatch): string {
  const lines = [`// ${entry.file}: in the case with id ${stringLiteral(entry.id)}, replace these fields.`];
  for (const field of OVERRIDE_FIELDS) {
    const code = fieldCode(field, patch);
    if (code !== null) lines.push(`${field}: ${code},`);
  }
  return `${lines.join('\n')}\n`;
}
