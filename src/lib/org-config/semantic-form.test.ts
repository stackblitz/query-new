import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse, parseDocument } from 'yaml';
import { TO_STRING } from '@/lib/onboarding/review';
import { OrgConfigError, parseOrgConfigFiles } from './loader';
import { PROMPT_NOTES_MAX_CHARS } from './schema';
import {
  applySemanticEdit,
  SemanticEditSchema,
  SEMANTIC_SECTIONS,
  semanticItems,
  semanticSections,
  type CubeFields,
  type GlossaryFields,
  type MetricFields,
  type ReferenceQueryFields,
  type RetiredTableFields,
  type RoutingRuleFields,
  type SemanticEdit,
} from './semantic-form';
import { OrgYamlEditError } from './warehouse-form';

/** Semantic layer edits over the example pack's semantic.yaml: one item changes, everything else stays as written. */

/** `yaml` with each `find` replaced once; throws when the fixture no longer has one, so a test can't silently lose what it checks. */
function withEdits(yaml: string, edits: [find: string, replace: string][]): string {
  for (const [find, replace] of edits) {
    if (!yaml.includes(find)) throw new Error(`the example pack fixture has no ${JSON.stringify(find)}`);
    yaml = yaml.replace(find, replace);
  }
  return yaml;
}

/** The example pack's semantic.yaml, with comments inside a cube, between routing rules and above a section, as a hand-kept pack has. */
const PACK = withEdits(readFileSync(path.join(process.cwd(), 'src/lib/org-config/__fixtures__/packs/example/semantic.yaml'), 'utf8'), [
  ['    inputTables:\n', "    # The tables this cube reads. Listed here until each is mapped\n    # to the cube it feeds.\n    inputTables:\n"],
  ['    snapshotFlagPrefix: DIM_IS_\n', "    # Wording for the primary-cube guidance.\n    snapshotFlagPrefix: DIM_IS_\n"],
  ['  - when: weekly or monthly active workspaces\n', '  # Docs that point at an intermediate model, and the mart to use instead.\n  - when: weekly or monthly active workspaces\n'],
  ['\ncompositeGuidance:\n', '\n# Optional prompt wording for this pack.\ncompositeGuidance:\n'],
]);
const items = semanticItems(PACK);
const accounts = items.cubes[0];
const arr = items.metrics.find((m) => m.title === 'METRIC_ARR')!;

/** Every comment line of the pack, which an edit must keep. */
const COMMENTS = PACK.split('\n').filter((l) => l.trim().startsWith('#'));

/**
 * The pack as any edit prints it: printing (TO_STRING, lineWidth 0) unfolds the
 * first cube's folded description onto one line, whatever the edit, so the
 * edits below are compared with this rather than with the pack.
 */
const REPRINTED = parseDocument(PACK).toString(TO_STRING);

/** The lines of `after` not in `before`, and the reverse. */
function changedLines(before: string, after: string) {
  const a = before.split('\n');
  const b = after.split('\n');
  return { added: b.filter((l) => !a.includes(l)), removed: a.filter((l) => !b.includes(l)) };
}

const cubeEdit = (fields: Partial<CubeFields>) => ({ list: 'cubes' as const, index: 0, fields: { ...(accounts.fields as CubeFields), ...fields } });
const metricEdit = (fields: Partial<MetricFields>) => ({ list: 'metrics' as const, index: arr.index, fields: { ...(arr.fields as MetricFields), ...fields } });

describe('semanticItems', () => {
  it("lists each list's items with the form's fields and the item's own YAML, comments inside it kept", () => {
    expect(items.cubes.map((c) => c.title)).toEqual(['EXAMPLE_MARTS.MARTS.CUBE_ACCOUNTS_DAILY', 'EXAMPLE_MARTS.METRICS.CUBE_KPI_DAILY']);
    expect(accounts.fields).toMatchObject({ requiredFilters: [{ column: 'DIM_SOURCE', values: ['billing'] }], inputTables: expect.arrayContaining(['fact_invoice_lines_daily']) });
    expect(accounts.yaml).toContain("# The tables this cube reads.");
    expect(parse(accounts.yaml)).toMatchObject({ name: 'EXAMPLE_MARTS.MARTS.CUBE_ACCOUNTS_DAILY', primary: true });
    expect(arr.fields).toEqual(expect.objectContaining({ kind: 'level', composite: { of: ['METRIC_ARR', 'METRIC_ADDON_ARR'], rule: expect.stringMatching(/^METRIC_ARR \+/) } }));
    expect(items.routingRules[0]).toMatchObject({ title: 'Revenue totals and month-end revenue by region or plan', fields: { prefer: 'EXAMPLE_MARTS.MARTS.CUBE_ACCOUNTS_DAILY', avoid: ['EXAMPLE_MARTS.MARTS.dim_accounts'] } });
  });

  it('refuses a stored file that is not YAML', () => {
    expect(() => semanticItems('cubes: [\n')).toThrow(OrgYamlEditError);
  });
});

describe('applySemanticEdit, form fields', () => {
  it("changes only the edited field, keeping the item's other keys and every comment", () => {
    const after = applySemanticEdit(PACK, cubeEdit({ description: 'Daily account metrics.' }));
    // In place, so the folded >- style stays.
    expect(changedLines(PACK, after)).toEqual({
      added: ['      Daily account metrics.'],
      removed: ['      Recurring revenue (ARR and MRR), active and churned accounts and the MRR', '      bridge, sliced by plan or region. One row per calendar day since launch.'],
    });
    expect(COMMENTS.every((c) => after.includes(c))).toBe(true);
    expect(parse(after).cubes[0].snapshotFlags).toEqual(parse(PACK).cubes[0].snapshotFlags);
    expect(() => parseOrgConfigFiles({ semanticYaml: after })).not.toThrow();
  });

  it('returns the file byte for byte when no field changes', () => {
    expect(applySemanticEdit(PACK, cubeEdit({}))).toBe(PACK);
    expect(applySemanticEdit(PACK, metricEdit({}))).toBe(PACK);
  });

  it('keeps the comment on a scalar it edits in place', () => {
    const yaml = 'metrics:\n  - name: M # the metric\n    kind: flow\n';
    expect(applySemanticEdit(yaml, { list: 'metrics', index: 0, fields: { name: 'M2', description: '', kind: 'flow', cube: '', composite: null } })).toBe('metrics:\n  - name: M2 # the metric\n    kind: flow\n');
  });

  it('removes a field the form empties', () => {
    const after = parse(applySemanticEdit(PACK, cubeEdit({ requiredFilters: [], inputTables: [] }))).cubes[0];
    expect(after).not.toHaveProperty('requiredFilters');
    expect(after).not.toHaveProperty('inputTables');
  });

  it("writes kind: unknown only over another kind, never adding the default", () => {
    const yaml = 'metrics:\n  - name: A\n  - name: B\n    kind: flow\n';
    const fields = { description: '', kind: 'unknown' as const, cube: '', composite: null };
    expect(applySemanticEdit(yaml, { list: 'metrics', index: 0, fields: { name: 'A', ...fields } })).toBe(yaml);
    expect(parse(applySemanticEdit(yaml, { list: 'metrics', index: 1, fields: { name: 'B', ...fields } })).metrics[1].kind).toBe('unknown');
  });

  it("edits a composite's columns and rule, keeping its widgetCheck, and removes it whole", () => {
    const edited = parse(applySemanticEdit(PACK, metricEdit({ composite: { of: ['METRIC_ARR', 'METRIC_OVERAGE_ARR'], rule: 'METRIC_ARR + METRIC_OVERAGE_ARR' } }))).metrics[arr.index];
    expect(edited.composite).toEqual({ of: ['METRIC_ARR', 'METRIC_OVERAGE_ARR'], rule: 'METRIC_ARR + METRIC_OVERAGE_ARR', widgetCheck: parse(PACK).metrics[arr.index].composite.widgetCheck });
    expect(parse(applySemanticEdit(PACK, metricEdit({ composite: null }))).metrics[arr.index]).not.toHaveProperty('composite');
  });

  it('sets a routing rule\'s when, use and avoid', () => {
    const after = applySemanticEdit(PACK, { list: 'routingRules', index: 0, fields: { ...(items.routingRules[0].fields as RoutingRuleFields), avoid: ['A', 'B'], note: '' } });
    const rule = parse(after).routingRules[0];
    expect(rule.avoid).toEqual(['A', 'B']);
    expect(rule).not.toHaveProperty('note');
    expect(rule.metrics).toEqual(['METRIC_MRR', 'METRIC_ARR']);
  });

  it("reads, sets, keeps and removes the connection of a cube, routing rule, reference query and retired table", () => {
    const yaml = 'cubes:\n  - name: C\nroutingRules:\n  - when: signups\n    prefer: public.users\n    connection: app_db # the app\nreferenceQueries:\n  - question: Q\n    sql: SELECT 1\nretiredTables:\n  - name: old\n';
    const stored = semanticItems(yaml);
    const rule = stored.routingRules[0].fields as RoutingRuleFields;
    expect(rule).toEqual({ when: 'signups', prefer: 'public.users', avoid: [], note: '', connection: 'app_db' });
    expect(stored.cubes[0].fields).toMatchObject({ connection: '' });
    expect(stored.referenceQueries[0].fields).toEqual({ question: 'Q', sql: 'SELECT 1', connection: '' });
    expect(stored.retiredTables[0].fields).toEqual({ name: 'old', replacement: '', connection: '' });

    expect(applySemanticEdit(yaml, { list: 'routingRules', index: 0, fields: { ...rule, connection: 'finance' } })).toBe(yaml.replace('app_db # the app', 'finance # the app'));
    // Left out (the page with fewer than two connections, an agent that doesn't name it), the stored one stays.
    const { connection, ...withoutConnection } = rule;
    expect(connection).toBe('app_db');
    expect(applySemanticEdit(yaml, { list: 'routingRules', index: 0, fields: withoutConnection })).toBe(yaml);
    expect(parse(applySemanticEdit(yaml, { list: 'routingRules', index: 0, fields: { ...rule, connection: '' } })).routingRules[0]).not.toHaveProperty('connection');

    const cube: CubeFields = { name: 'C', description: '', requiredFilters: [], inputTables: [], connection: 'finance' };
    expect(parse(applySemanticEdit(yaml, { list: 'cubes', index: 0, fields: cube })).cubes[0]).toEqual({ name: 'C', connection: 'finance' });
    const query: ReferenceQueryFields = { question: 'Q', sql: 'SELECT 1', connection: 'app_db' };
    expect(parse(applySemanticEdit(yaml, { list: 'referenceQueries', index: 0, fields: query })).referenceQueries[0]).toEqual({ question: 'Q', sql: 'SELECT 1', connection: 'app_db' });
    const retired: RetiredTableFields = { name: 'older', replacement: '', connection: 'app_db' };
    expect(parse(applySemanticEdit(yaml, { list: 'retiredTables', index: null, fields: retired })).retiredTables[1]).toEqual({ name: 'older', connection: 'app_db' });
  });
});

describe('applySemanticEdit, YAML, adds and deletes', () => {
  it('replaces the item with its YAML, the comments in it kept', () => {
    const after = applySemanticEdit(PACK, { list: 'metrics', index: arr.index, yaml: '# ours\nname: METRIC_ARR\nkind: level # stock\nmonthToDate: false\n' });
    expect(parse(after).metrics[arr.index]).toEqual({ name: 'METRIC_ARR', kind: 'level', monthToDate: false });
    expect(after).toContain('kind: level # stock');
    expect(after).toContain('# ours');
    expect(changedLines(PACK, after).removed.every((l) => !l.startsWith('cubes:'))).toBe(true);
  });

  it.each(['cubes', 'metrics', 'routingRules'] as const)('returns the file byte for byte when the YAML of one of its %s is saved unchanged', (list) => {
    const [item] = items[list];
    expect(applySemanticEdit(PACK, { list, index: item.index, yaml: item.yaml })).toBe(PACK);
  });

  it("keeps a comment at the end of the item's YAML", () => {
    const after = applySemanticEdit('cubes:\n  - name: C1\n    description: x\n', { list: 'cubes', index: 0, yaml: 'name: C1 # n\ndescription: y\n# tail comment\n' });
    expect(after).toBe('cubes:\n  - name: C1 # n\n    description: y\n    # tail comment\n');
  });

  it("keeps a comment set apart above a new item's first key", () => {
    const after = applySemanticEdit('cubes:\n  - name: C1\n', { list: 'cubes', index: null, yaml: '# head\n\nname: C2\n' });
    expect(after).toBe('cubes:\n  - name: C1\n  # head\n  - name: C2\n');
  });

  it('refuses YAML that does not parse or is not one mapping', () => {
    expect(() => applySemanticEdit(PACK, { list: 'metrics', index: 0, yaml: 'name: [' })).toThrow(/^Not valid YAML/);
    expect(() => applySemanticEdit(PACK, { list: 'metrics', index: 0, yaml: '- name: A\n' })).toThrow('The item must be a YAML mapping ("key: value" lines)');
  });

  it('adds an item at the end of its list, leaving out unset fields', () => {
    const after = applySemanticEdit(PACK, { list: 'metrics', index: null, fields: { name: 'METRIC_SEATS', description: '', kind: 'unknown', cube: '', composite: null } });
    const pack = parse(PACK);
    expect(parse(after)).toEqual({ ...pack, metrics: [...pack.metrics, { name: 'METRIC_SEATS' }] });
    expect(COMMENTS.every((c) => after.includes(c))).toBe(true);
  });

  it('adds a list the file lacks, and turns an empty flow list into a block one', () => {
    const rule = { when: 'seats', prefer: 'fact_seats', avoid: [], note: '' };
    expect(applySemanticEdit('# none\n', { list: 'routingRules', index: null, fields: rule })).toBe('# none\n\nroutingRules:\n  - when: seats\n    prefer: fact_seats\n');
    expect(applySemanticEdit('routingRules: []\n', { list: 'routingRules', index: null, yaml: 'when: seats\nprefer: fact_seats\n' })).toBe('routingRules:\n  - when: seats\n    prefer: fact_seats\n');
  });

  it('deletes an item', () => {
    const after = parse(applySemanticEdit(PACK, { list: 'routingRules', index: 0, delete: true }));
    expect(after.routingRules).toEqual(parse(PACK).routingRules.slice(1));
  });

  it('refuses an index that is not in the list, and a list that is not a list', () => {
    expect(() => applySemanticEdit(PACK, { list: 'cubes', index: 9, delete: true })).toThrow('cubes[9] is not in the config any more; reload');
    expect(() => applySemanticEdit('cubes: none\n', { list: 'cubes', index: null, yaml: 'name: A\n' })).toThrow(/cubes in the stored semantic.yaml isn't a list/);
  });
});

describe('applySemanticEdit, YAML aliases', () => {
  /** A metric on the non-primary cube by alias, and a cube sharing another's input tables by alias. */
  const ALIASED = [
    'cubes:',
    '  - name: &orders ANALYTICS.MARTS.SV_ORDERS',
    '    inputTables: &tables [ANALYTICS.MARTS.FCT_ORDERS]',
    '  - name: ANALYTICS.MARTS.SV_REVENUE',
    '    primary: true',
    '    inputTables: *tables',
    'metrics:',
    '  - name: M',
    '    kind: flow',
    '    cube: *orders',
    '',
  ].join('\n');
  const aliased = semanticItems(ALIASED);
  const metric = aliased.metrics[0].fields as MetricFields;
  const revenue = aliased.cubes[1].fields as CubeFields;

  it('reads an alias as the value it stands for', () => {
    expect(metric.cube).toBe('ANALYTICS.MARTS.SV_ORDERS');
    expect(revenue.inputTables).toEqual(['ANALYTICS.MARTS.FCT_ORDERS']);
  });

  it('keeps an aliased field the form leaves as it is', () => {
    const afterMetric = applySemanticEdit(ALIASED, { list: 'metrics', index: 0, fields: { ...metric, description: 'Monthly' } });
    expect(afterMetric).toContain('    cube: *orders\n');
    expect(parse(afterMetric).metrics[0]).toEqual({ name: 'M', kind: 'flow', cube: 'ANALYTICS.MARTS.SV_ORDERS', description: 'Monthly' });
    const afterCube = applySemanticEdit(ALIASED, { list: 'cubes', index: 1, fields: { ...revenue, description: 'Revenue' } });
    expect(afterCube).toContain('    inputTables: *tables\n');
  });

  it.each([
    ['changes', 'ANALYTICS.MARTS.SV_REVENUE'],
    ['clears', ''],
  ])('refuses a form edit that %s an aliased field, pointing at the YAML', (_name, cube) => {
    expect(() => applySemanticEdit(ALIASED, { list: 'metrics', index: 0, fields: { ...metric, cube } })).toThrow(
      new OrgYamlEditError("metrics[0].cube uses the YAML alias *orders, which the form can't change without replacing it. Edit the item as YAML instead."),
    );
  });

  it('refuses, as an edit error, deleting an item whose anchor another item uses', () => {
    expect(() => applySemanticEdit(ALIASED, { list: 'cubes', index: 0, delete: true })).toThrow(
      new OrgYamlEditError('This edit would leave *tables without its anchor &tables, which another item uses. Change the items using *tables first.'),
    );
  });

  it('refuses, as an edit error, replacing an anchored field another item uses', () => {
    const orders = aliased.cubes[0].fields as CubeFields;
    expect(() => applySemanticEdit(ALIASED, { list: 'cubes', index: 0, fields: { ...orders, inputTables: ['ANALYTICS.MARTS.FCT_RETURNS'] } })).toThrow(OrgYamlEditError);
  });

  it("keeps an item's own anchors in its YAML, so saving it unchanged keeps the aliases to them", () => {
    expect(aliased.cubes[0].yaml).toBe('name: &orders ANALYTICS.MARTS.SV_ORDERS\ninputTables: &tables [ANALYTICS.MARTS.FCT_ORDERS]\n');
    expect(applySemanticEdit(ALIASED, { list: 'cubes', index: 0, yaml: aliased.cubes[0].yaml })).toBe(ALIASED);
  });

  it("changes an anchored field through the item's YAML, the aliases to it following", () => {
    const yaml = aliased.cubes[0].yaml.replace('FCT_ORDERS', 'FCT_RETURNS');
    expect(parse(applySemanticEdit(ALIASED, { list: 'cubes', index: 0, yaml })).cubes[1].inputTables).toEqual(['ANALYTICS.MARTS.FCT_RETURNS']);
  });

  it("expands, in an item's YAML, an alias to another item's anchor", () => {
    expect(aliased.metrics[0].yaml).toBe('name: M\nkind: flow\ncube: ANALYTICS.MARTS.SV_ORDERS\n');
  });

  it("saves an item's YAML that adds an alias to another item's anchor", () => {
    const stored = 'cubes:\n  - name: &c orders\nmetrics:\n  - name: m\n    cube: orders\n';
    const out = applySemanticEdit(stored, { list: 'metrics', index: 0, yaml: 'name: m\ncube: *c\n' });
    expect(out).toBe('cubes:\n  - name: &c orders\nmetrics:\n  - name: m\n    cube: *c\n');
    expect(parse(out).metrics[0].cube).toBe('orders');
  });
});

describe('applySemanticEdit, YAML aliases in a composite', () => {
  /** B's composite is A's by alias; C's columns are A's by alias; D's composite isn't a mapping. */
  const COMPOSITES = [
    'metrics:',
    '  - name: A',
    '    composite: &comp',
    '      of: &cols [A, B]',
    '      rule: A + B',
    '  - name: B',
    '    composite: *comp',
    '  - name: C',
    '    composite:',
    '      of: *cols',
    '      rule: A',
    '  - name: D',
    '    composite: yes',
    '',
  ].join('\n');
  const metrics = semanticItems(COMPOSITES).metrics.map((m) => m.fields as MetricFields);
  const edit = (index: number, fields: Partial<MetricFields>) => applySemanticEdit(COMPOSITES, { list: 'metrics', index, fields: { ...metrics[index], ...fields } });

  it('keeps an aliased composite the form leaves as it is', () => {
    const after = edit(1, { description: 'Bookings' });
    expect(after).toContain('    composite: *comp\n');
    expect(parse(after).metrics[1]).toEqual({ name: 'B', composite: { of: ['A', 'B'], rule: 'A + B' }, description: 'Bookings' });
  });

  it('refuses, as an edit error, a form edit that changes an aliased composite', () => {
    expect(() => edit(1, { composite: { of: ['A', 'B'], rule: 'A - B' } })).toThrow(
      new OrgYamlEditError("metrics[1].composite uses the YAML alias *comp, which the form can't change without replacing it. Edit the item as YAML instead."),
    );
  });

  it("keeps an alias inside a composite the form leaves as it is", () => {
    expect(edit(2, { composite: { of: ['A', 'B'], rule: 'A + B' } })).toContain('      of: *cols\n      rule: A + B\n');
  });

  it('refuses a form edit that changes an alias inside a composite', () => {
    expect(() => edit(2, { composite: { of: ['A'], rule: 'A' } })).toThrow(
      new OrgYamlEditError("metrics[2].composite.of uses the YAML alias *cols, which the form can't change without replacing it. Edit the item as YAML instead."),
    );
  });

  it("refuses, as an edit error, setting a composite's fields under one that isn't a mapping", () => {
    expect(() => edit(3, { composite: { of: ['D'], rule: 'D' } })).toThrow(/^metrics\[3\]\.composite\.of can't be set from the form \(.*\)\. Edit the item as YAML instead\.$/);
    expect(() => edit(3, { composite: { of: ['D'], rule: 'D' } })).toThrow(OrgYamlEditError);
  });
});

describe('the other lists: glossary, reference queries, product and retired tables', () => {
  const glossary = items.glossary;
  const term = (fields: Partial<GlossaryFields>, index = 1) => ({ list: 'glossary' as const, index, fields: { ...(glossary[index].fields as GlossaryFields), ...fields } });

  it("reads each with its form's fields, a title and its line in the file", () => {
    expect(glossary.map((g) => g.title)).toEqual(['Total ARR', 'Add-on', 'Closed-book']);
    expect(glossary[1]).toMatchObject({ fields: { term: 'Add-on', definition: expect.stringMatching(/^A single extra purchase/) }, description: expect.stringMatching(/^A single extra/) });
    expect(PACK.split('\n')[glossary[0].line - 1]).toBe('  - term: Total ARR');
    expect(PACK.split('\n')[accounts.line - 1]).toMatch(/^ {2}- name: EXAMPLE_MARTS\.MARTS\.CUBE_ACCOUNTS_DAILY/);
    const [daily] = items.referenceQueries;
    expect(daily.title).toBe('Day-by-day revenue (recent days, short trends)');
    expect((daily.fields as ReferenceQueryFields).sql).toMatch(/^SELECT\n {2}"DIM_DATE",[\s\S]*ORDER BY "DIM_DATE" DESC;$/);
    expect(items.retiredTables[0]).toMatchObject({ title: 'ledger_net_new_monthly', description: expect.stringMatching(/^Replaced by METRIC_NET_NEW_MRR/) });
    expect(items.productTables.map((p) => p.fields)).toEqual([
      { name: 'fact_feature_usage_daily', description: 'feature usage events per workspace', shortDescription: 'feature usage' },
      { name: 'dim_workspaces', description: 'workspace metadata', shortDescription: 'workspace data' },
    ]);
  });

  it('edits one field in place, every comment and the rest of the file kept', () => {
    const after = applySemanticEdit(PACK, term({ definition: 'A one-time purchase of extra seats, counted in ARR and MRR.' }));
    expect(changedLines(REPRINTED, after)).toEqual({
      added: ['    definition: A one-time purchase of extra seats, counted in ARR and MRR.'],
      removed: ['    definition: A single extra purchase (seats or usage) on top of a plan. Part of ARR and MRR unless the question says otherwise.'],
    });
    expect(COMMENTS.every((c) => after.includes(c))).toBe(true);
    expect(() => parseOrgConfigFiles({ semanticYaml: after })).not.toThrow();
    expect(applySemanticEdit(PACK, term({}))).toBe(PACK);
  });

  it("edits a reference query's SQL, keeping it a literal block", () => {
    const [daily] = items.referenceQueries;
    const sql = (daily.fields as ReferenceQueryFields).sql.replace('ORDER BY "DIM_DATE" DESC;', 'ORDER BY "DIM_DATE" DESC\nLIMIT 7;');
    const after = applySemanticEdit(PACK, { list: 'referenceQueries', index: 0, fields: { ...(daily.fields as ReferenceQueryFields), sql } });
    expect(changedLines(REPRINTED, after)).toEqual({ added: ['      ORDER BY "DIM_DATE" DESC', '      LIMIT 7;'], removed: ['      ORDER BY "DIM_DATE" DESC;'] });
    expect(after).toContain('  - question: Day-by-day revenue (recent days, short trends)\n    sql: |-\n');
  });

  it('removes an optional field the form empties, and adds an item without unset fields', () => {
    const retired = items.retiredTables[0].fields as RetiredTableFields;
    expect(parse(applySemanticEdit(PACK, { list: 'retiredTables', index: 0, fields: { ...retired, replacement: '' } })).retiredTables).toEqual([{ name: retired.name }]);
    const added = applySemanticEdit(PACK, { list: 'productTables', index: null, fields: { name: 'fact_seats', description: 'seat counts', shortDescription: '' } });
    expect(parse(added).productTables.at(-1)).toEqual({ name: 'fact_seats', description: 'seat counts' });
    expect(COMMENTS.every((c) => added.includes(c))).toBe(true);
    const first = applySemanticEdit('# none\n', { list: 'glossary', index: null, fields: { term: 'GRR', definition: 'Gross revenue retention' } });
    expect(first).toBe('# none\n\nglossary:\n  - term: GRR\n    definition: Gross revenue retention\n');
  });

  it('replaces an item with its YAML and deletes one', () => {
    const after = applySemanticEdit(PACK, { list: 'glossary', index: 0, yaml: '# headline\nterm: Total ARR\ndefinition: Subscription plus add-on ARR. # same row\n' });
    expect(parse(after).glossary[0]).toEqual({ term: 'Total ARR', definition: 'Subscription plus add-on ARR.' });
    expect(after).toContain('# same row');
    expect(parse(applySemanticEdit(PACK, { list: 'productTables', index: 1, delete: true })).productTables).toEqual([parse(PACK).productTables[0]]);
  });

  it.each(['glossary', 'referenceQueries', 'retiredTables', 'productTables'] as const)('returns the file byte for byte when the YAML of one of its %s is saved unchanged', (list) => {
    const [item] = items[list];
    expect(applySemanticEdit(PACK, { list, index: item.index, yaml: item.yaml })).toBe(PACK);
  });

  it('refuses a form edit that changes an aliased field, and keeps it when unchanged', () => {
    const yaml = 'glossary:\n  - term: A\n    definition: &d Same thing\n  - term: B\n    definition: *d\n';
    const b = semanticItems(yaml).glossary[1].fields as GlossaryFields;
    expect(b.definition).toBe('Same thing');
    expect(applySemanticEdit(yaml, { list: 'glossary', index: 1, fields: { ...b, term: 'B2' } })).toContain('    definition: *d\n');
    expect(() => applySemanticEdit(yaml, { list: 'glossary', index: 1, fields: { ...b, definition: 'Other' } })).toThrow(
      new OrgYamlEditError("glossary[1].definition uses the YAML alias *d, which the form can't change without replacing it. Edit the item as YAML instead."),
    );
  });
});

describe('sections: compositeGuidance and the lists of strings', () => {
  const sections = semanticSections(PACK);
  const guidance = sections.compositeGuidance.fields;

  it('reads each, with its YAML and the line of its key', () => {
    expect(guidance.heading).toBe('Add-ons Count Toward ARR and MRR');
    expect(guidance.body).toMatch(/^\*\*IMPORTANT\*\*/);
    expect(PACK.split('\n')[sections.compositeGuidance.line! - 1]).toBe('compositeGuidance:');
    expect(sections.metricExamples).toMatchObject({ set: true, fields: ['seats'], yaml: '[seats]\n' });
    expect(sections.metricsDocTopics.fields).toContain('revenue (ARR, MRR)');
    expect(sections.dashboardSourceNotes.fields).toHaveLength(1);
    expect(parse(sections.siblingTables.yaml)).toEqual(parse(PACK).siblingTables);
    expect(semanticSections('cubes: []\n').compositeGuidance).toEqual({ set: false, fields: { heading: '', body: '' }, yaml: '', line: null });
    expect(semanticSections('metricExamples:\n').metricExamples).toMatchObject({ set: false, fields: [] });
  });

  it("edits composite guidance's heading in place, its body block and the comments above it kept", () => {
    const after = applySemanticEdit(PACK, { section: 'compositeGuidance', fields: { ...guidance, heading: 'Add-ons' } });
    expect(changedLines(REPRINTED, after)).toEqual({ added: ['  heading: Add-ons'], removed: ['  heading: Add-ons Count Toward ARR and MRR'] });
    expect(COMMENTS.every((c) => after.includes(c))).toBe(true);
    expect(applySemanticEdit(PACK, { section: 'compositeGuidance', fields: guidance })).toBe(PACK);
  });

  it('adds composite guidance to a file without it, and removes it when the form is emptied', () => {
    const yaml = 'metrics:\n  - name: A\n    composite:\n      of: [A, B]\n      rule: A + B\n';
    const added = applySemanticEdit(yaml, { section: 'compositeGuidance', fields: { heading: 'Totals', body: 'Add B.' } });
    expect(added).toBe(`${yaml}compositeGuidance:\n  heading: Totals\n  body: Add B.\n`);
    expect(() => parseOrgConfigFiles({ semanticYaml: added })).not.toThrow();
    expect(applySemanticEdit(added, { section: 'compositeGuidance', fields: { heading: '', body: '' } })).toBe(yaml);
    expect(applySemanticEdit(yaml, { section: 'compositeGuidance', fields: { heading: '', body: '' } })).toBe(yaml);
  });

  it("is refused by validation over the prompt-notes cap", () => {
    const body = 'x'.repeat(PROMPT_NOTES_MAX_CHARS + 1);
    expect(() => parseOrgConfigFiles({ semanticYaml: applySemanticEdit(PACK, { section: 'compositeGuidance', fields: { ...guidance, body } }) })).toThrow(OrgConfigError);
    const notes = ['y'.repeat(PROMPT_NOTES_MAX_CHARS / 2), 'z'.repeat(PROMPT_NOTES_MAX_CHARS / 2 + 1)];
    expect(() => parseOrgConfigFiles({ semanticYaml: applySemanticEdit(PACK, { section: 'dashboardSourceNotes', fields: notes }) })).toThrow(OrgConfigError);
  });

  it('sets a list of strings entry by entry: kept ones keep their node, a changed one keeps its style, commas stay whole', () => {
    const topics = sections.metricsDocTopics.fields;
    const next = [...topics.filter((t) => t !== 'accounts'), 'seats, by plan'];
    const after = applySemanticEdit(PACK, { section: 'metricsDocTopics', fields: next });
    expect(parse(after).metricsDocTopics).toEqual(next);
    expect(changedLines(REPRINTED, after).removed).toEqual(['  - accounts']);
    expect(COMMENTS.every((c) => after.includes(c))).toBe(true);

    const [note] = sections.dashboardSourceNotes.fields;
    const edited = applySemanticEdit(PACK, { section: 'dashboardSourceNotes', fields: [note.replace('no tool serves them', 'no tool exists for them')] });
    // Folded as written.
    expect(edited).toContain('dashboardSourceNotes:\n  - >-\n');
    expect(parse(edited).dashboardSourceNotes[0]).toMatch(/no tool exists for them/);

    expect(applySemanticEdit(PACK, { section: 'metricExamples', fields: ['seats', 'tokens'] })).toContain('metricExamples: [seats, tokens]\n');
    expect(applySemanticEdit(PACK, { section: 'siblingTables', fields: sections.siblingTables.fields })).toBe(PACK);
  });

  it('removes a list of strings that is emptied, and adds one the file lacks', () => {
    expect(parse(applySemanticEdit(PACK, { section: 'metricExamples', fields: [] }))).not.toHaveProperty('metricExamples');
    expect(applySemanticEdit('# none\n', { section: 'metricExamples', fields: ['seats'] })).toBe('# none\n\nmetricExamples:\n  - seats\n');
  });

  it('replaces a section with its YAML, comments kept; blank YAML or delete removes it', () => {
    const after = applySemanticEdit(PACK, { section: 'metricExamples', yaml: '# the org says\n- tokens\n- seats # per plan\n' });
    expect(parse(after).metricExamples).toEqual(['tokens', 'seats']);
    expect(after).toContain('# per plan');
    expect(parse(applySemanticEdit(PACK, { section: 'siblingTables', yaml: '  \n' }))).not.toHaveProperty('siblingTables');
    expect(parse(applySemanticEdit(PACK, { section: 'compositeGuidance', delete: true }))).not.toHaveProperty('compositeGuidance');
    expect(applySemanticEdit('cubes: []\n', { section: 'compositeGuidance', delete: true })).toBe('cubes: []\n');
  });

  it.each(SEMANTIC_SECTIONS)('returns the file byte for byte when the YAML of %s is saved unchanged', (section) => {
    expect(applySemanticEdit(PACK, { section, yaml: sections[section].yaml })).toBe(PACK);
  });

  it('refuses section YAML of the wrong shape, or that does not parse', () => {
    expect(() => applySemanticEdit(PACK, { section: 'compositeGuidance', yaml: '- a\n' })).toThrow('compositeGuidance must be a YAML mapping ("key: value" lines)');
    expect(() => applySemanticEdit(PACK, { section: 'metricExamples', yaml: 'a: b\n' })).toThrow('metricExamples must be a YAML list ("- entry" lines)');
    expect(() => applySemanticEdit(PACK, { section: 'metricExamples', yaml: '[a' })).toThrow(/^Not valid YAML/);
  });

  describe('aliases', () => {
    const ALIASED = 'metricExamples:\n  - &t tokens\nmetricsDocTopics:\n  - *t\n  - customers\n';

    it('keeps an alias entry the form leaves, and refuses dropping one', () => {
      expect(applySemanticEdit(ALIASED, { section: 'metricsDocTopics', fields: ['tokens', 'customers', 'seats'] })).toContain('  - *t\n  - customers\n  - seats\n');
      expect(() => applySemanticEdit(ALIASED, { section: 'metricsDocTopics', fields: ['customers'] })).toThrow(
        new OrgYamlEditError("metricsDocTopics[0] uses the YAML alias *t, which the form can't change without replacing it. Edit the item as YAML instead."),
      );
    });

    it("doesn't change an anchored entry in place, and refuses dropping an anchor an alias uses", () => {
      expect(() => applySemanticEdit(ALIASED, { section: 'metricExamples', fields: ['seats'] })).toThrow(
        new OrgYamlEditError('This edit would leave *t without its anchor &t, which another item uses. Change the items using *t first.'),
      );
    });

    it('refuses a form edit of a whole section that is an alias', () => {
      const yaml = 'metricExamples: &ex [tokens]\nmetricsDocTopics: *ex\n';
      expect(applySemanticEdit(yaml, { section: 'metricsDocTopics', fields: ['tokens'] })).toBe(yaml);
      expect(() => applySemanticEdit(yaml, { section: 'metricsDocTopics', fields: ['seats'] })).toThrow(/^metricsDocTopics uses the YAML alias \*ex/);
    });
  });
});

describe('anchors in pasted YAML', () => {
  /** retiredTables[0].replacement reads glossary[0].definition through *d. */
  const SHARED = 'glossary:\n  - term: A\n    definition: &d one\nretiredTables:\n  - name: t\n    replacement: *d\n';
  const clash = (name: string) =>
    new OrgYamlEditError(`The YAML defines the anchor &${name}, which semantic.yaml already defines elsewhere; aliases after it would change. Rename it (e.g. &${name}_2).`);

  it("refuses a section's YAML that redefines an anchor used elsewhere, which would change another item", () => {
    expect(() => applySemanticEdit(SHARED, { section: 'metricsDocTopics', yaml: '- &d two\n- *d\n' })).toThrow(clash('d'));
  });

  it("refuses an item's YAML, new or replacing another, that redefines an anchor defined outside it", () => {
    expect(() => applySemanticEdit(SHARED, { list: 'retiredTables', index: 0, yaml: 'name: &d t\nreplacement: *d\n' })).toThrow(clash('d'));
    expect(() => applySemanticEdit(SHARED, { list: 'glossary', index: null, yaml: 'term: &d B\ndefinition: x\n' })).toThrow(clash('d'));
  });

  it('allows an anchor defined only in the node being replaced, or a new name', () => {
    const renamed = applySemanticEdit(SHARED, { list: 'glossary', index: 0, yaml: 'term: A\ndefinition: &d uno\n' });
    expect(parse(renamed).retiredTables[0].replacement).toBe('uno');
    const fresh = applySemanticEdit(SHARED, { section: 'metricsDocTopics', yaml: '- &topic two\n- *topic\n' });
    expect(parse(fresh)).toMatchObject({ metricsDocTopics: ['two', 'two'], retiredTables: [{ replacement: 'one' }] });
    const own = 'metricExamples:\n  - &e a\n  - *e\n';
    expect(parse(applySemanticEdit(own, { section: 'metricExamples', yaml: '- &e b\n- *e\n' })).metricExamples).toEqual(['b', 'b']);
  });
});

describe('SemanticEditSchema caps on lists of strings', () => {
  it('allows 200 entries, not 201, and no more than a whole file of text in all', () => {
    const edit = (fields: string[]) => SemanticEditSchema.safeParse({ section: 'siblingTables', fields }).success;
    expect(edit(Array.from({ length: 200 }, (_, i) => `t${i}`))).toBe(true);
    expect(edit(Array.from({ length: 201 }, (_, i) => `t${i}`))).toBe(false);
    expect(edit(Array.from({ length: 11 }, () => 'x'.repeat(20_000)))).toBe(false);
  });
});

describe('semanticItems lengths', () => {
  it("counts each stored list's entries, ones that aren't mappings included", () => {
    const read = semanticItems('glossary:\n  - stray\n  - term: A\n    definition: x\n');
    expect(read.glossary.map((g) => g.index)).toEqual([1]);
    expect(read.lengths).toMatchObject({ glossary: 2, cubes: 0 });
  });
});

describe('a section whose whole value is an alias', () => {
  const WHOLE = 'metricExamples: &ex [tokens]\nmetricsDocTopics: *ex\n';

  it('reads as the value it stands for, without the anchor, and saves unchanged as nothing', () => {
    expect(() => parseOrgConfigFiles({ semanticYaml: WHOLE })).not.toThrow();
    const sections = semanticSections(WHOLE);
    expect(sections.metricsDocTopics).toMatchObject({ set: true, fields: ['tokens'], yaml: '[tokens]\n', line: 2 });
    expect(applySemanticEdit(WHOLE, { section: 'metricsDocTopics', yaml: sections.metricsDocTopics.yaml })).toBe(WHOLE);
    // Replaced by YAML, it stops following the anchor; the anchored section is untouched.
    expect(parse(applySemanticEdit(WHOLE, { section: 'metricsDocTopics', yaml: '- seats\n' }))).toEqual({ metricExamples: ['tokens'], metricsDocTopics: ['seats'] });
  });
});

describe('removing a section never re-points an alias', () => {
  /** Two anchors named t: *t reads the later one, siblingTables' "customers". */
  const TWICE = 'metricExamples: [&t tokens]\nsiblingTables: [&t customers]\nmetricsDocTopics: [*t]\n';
  const refusal = new OrgYamlEditError('This edit would leave *t without its anchor &t, which another item uses. Change the items using *t first.');

  it('reads the later anchor to begin with', () => {
    expect(parse(TWICE).metricsDocTopics).toEqual(['customers']);
  });

  it.each([
    ['deleting it', { section: 'siblingTables', delete: true }],
    ['saving blank YAML', { section: 'siblingTables', yaml: '\n' }],
    ['emptying its form', { section: 'siblingTables', fields: [] }],
    ['dropping the anchored entry', { section: 'siblingTables', fields: ['orders'] }],
    ['replacing it with YAML that lacks the anchor', { section: 'siblingTables', yaml: '- customers\n' }],
  ] as const)('refuses %s', (_name, edit) => {
    expect(() => applySemanticEdit(TWICE, edit as SemanticEdit)).toThrow(refusal);
  });

  it('refuses emptying composite guidance that holds an anchor in use, and an item delete likewise', () => {
    // *h reads the &h before it, composite guidance's.
    const guided = 'glossary:\n  - term: &h T\n    definition: d\ncompositeGuidance:\n  heading: &h Totals\n  body: x\nmetricExamples: [*h]\n';
    expect(() => applySemanticEdit(guided, { section: 'compositeGuidance', fields: { heading: '', body: '' } })).toThrow(OrgYamlEditError);
    // Here it reads the glossary's, so composite guidance's &h can go.
    const other = 'compositeGuidance:\n  heading: &h Totals\n  body: x\nglossary:\n  - term: &h T\n    definition: d\nmetricExamples: [*h]\n';
    expect(parse(applySemanticEdit(other, { section: 'compositeGuidance', fields: { heading: '', body: '' } }))).toEqual({ glossary: [{ term: 'T', definition: 'd' }], metricExamples: ['T'] });
    const items = 'glossary:\n  - term: &g A\n    definition: x\n  - term: &g B\n    definition: y\nmetricExamples: [*g]\n';
    expect(() => applySemanticEdit(items, { list: 'glossary', index: 1, delete: true })).toThrow(OrgYamlEditError);
  });

  it('still removes a section whose anchors nothing uses', () => {
    expect(parse(applySemanticEdit(TWICE, { section: 'metricsDocTopics', delete: true }))).not.toHaveProperty('metricsDocTopics');
  });
});

describe('an unchanged empty section', () => {
  it.each(['metricExamples: [] # intentionally empty\n', 'metricExamples: # intentionally empty\n'])('is saved as nothing: %j', (yaml) => {
    expect(applySemanticEdit(yaml, { section: 'metricExamples', fields: [] })).toBe(yaml);
  });

  it('as is empty composite guidance', () => {
    const yaml = 'compositeGuidance: # later\n';
    expect(applySemanticEdit(yaml, { section: 'compositeGuidance', fields: { heading: '', body: '' } })).toBe(yaml);
  });
});

describe('an alias inside an aliased section', () => {
  /** *t inside &s means the first &t; a clone resolved outside the file would find the last. */
  const NESTED = 'metricExamples: [&t first]\nsiblingTables: &s [*t]\ndashboardSourceNotes: [&t second]\nmetricsDocTopics: *s\n';

  it('reads, shows and saves the value the file means', () => {
    expect(parse(NESTED).metricsDocTopics).toEqual(['first']);
    const topics = semanticSections(NESTED).metricsDocTopics;
    expect(topics).toMatchObject({ fields: ['first'], yaml: '[first]\n' });
    const appended = applySemanticEdit(NESTED, { section: 'metricsDocTopics', yaml: topics.yaml.replace(']', ', added]') });
    expect(parse(appended)).toMatchObject({ metricsDocTopics: ['first', 'added'], siblingTables: ['first'], dashboardSourceNotes: ['second'] });
    expect(semanticSections(appended).metricsDocTopics.fields).toEqual(['first', 'added']);
  });

  it("expands an item's alias to another item's nested alias the same way", () => {
    const yaml = 'glossary:\n  - term: &t first\n    definition: &d [*t]\n  - term: &t second\n    definition: x\nretiredTables:\n  - name: n\n    replacement: *d\n';
    expect(parse(yaml).retiredTables[0].replacement).toEqual(['first']);
    expect(semanticItems(yaml).retiredTables[0].yaml).toBe('name: n\nreplacement: [first]\n');
  });
});

describe("clearing a metric's composite from the form", () => {
  it('refuses when an anchor in it is the one an alias elsewhere reads', () => {
    const yaml = [
      'metrics:',
      '  - name: A',
      '    composite: &c { of: [X, A], rule: rA }',
      '  - name: B',
      '    composite: &c { of: [Y, B], rule: rB }',
      '  - name: C',
      '    composite: *c',
      '',
    ].join('\n');
    expect(parse(yaml).metrics[2].composite).toEqual({ of: ['Y', 'B'], rule: 'rB' });
    const b = semanticItems(yaml).metrics[1].fields as MetricFields;
    expect(() => applySemanticEdit(yaml, { list: 'metrics', index: 1, fields: { ...b, composite: null } })).toThrow(
      new OrgYamlEditError('This edit would leave *c without its anchor &c, which another item uses. Change the items using *c first.'),
    );
    // A's, which nothing reads, still clears.
    const a = semanticItems(yaml).metrics[0].fields as MetricFields;
    expect(parse(applySemanticEdit(yaml, { list: 'metrics', index: 0, fields: { ...a, composite: null } })).metrics[0]).toEqual({ name: 'A' });
  });
});
