import { readFileSync } from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { parseOrgConfigFiles } from '@/lib/org-config/loader';
import { KNOWLEDGE_MAX_CHARS, STARTER_QUESTION_MAX_CHARS } from '@/lib/org-config/schema';
import { ACME_MANIFEST, acmeWarehouse } from './__fixtures__/acme';
import { collectWarehouseMetadata } from './collect';
import { parseDbtManifest } from './dbt-manifest';
import { applySuggestions, draftFromMetadata, finishDraft, guessMetricKind, skipsColumns, type DraftSuggestions } from './draft';
import type { DraftResult } from './draft';
import type { MetadataTable, WarehouseMetadata } from './types';
import type { ConnectionType } from '@/lib/warehouse/settings/spec';

const DRAFTED_AT = new Date('2026-11-02T12:00:00Z');
const manifest = parseDbtManifest(JSON.stringify(ACME_MANIFEST));
let acme: WarehouseMetadata;

beforeAll(async () => {
  acme = await collectWarehouseMetadata(acmeWarehouse().run, { skipColumnsOf: skipsColumns });
});

/** A fresh copy, since drafting reads but tests below edit it. */
const metadata = (): WarehouseMetadata => structuredClone(acme);

const SUGGESTIONS: DraftSuggestions = {
  cubes: [
    {
      name: 'SV_REVENUE',
      description: 'ignored: the view has a comment',
      requiredFilters: [
        { column: 'currency', values: ['USD'] },
        { column: 'REGION', values: ['EMEA'] },
        { column: 'NOT_A_DIMENSION', values: ['x'] },
        { column: 'ORDER_CHANNEL', values: ['phone'] },
      ],
    },
    { name: 'ANALYTICS.MARTS.SV_MISSING', description: 'no such view' },
  ],
  metrics: [
    { name: 'active_customers', kind: 'level' },
    { name: 'RENTAL_HOURS', kind: 'flow', description: 'Hours bikes were rented' },
    { name: 'GROSS_REVENUE', kind: 'unknown', description: 'ignored: it has one' },
    { name: 'MADE_UP', kind: 'flow' },
  ],
  routingRules: [
    { when: 'order or revenue questions', prefer: 'fct_orders', avoid: ['RAW_SHOPIFY.ORDERS', 'MARTS.DIM_CUSTOMERS'], note: 'order lines' },
    { when: 'revenue', prefer: 'ANALYTICS.MARTS.SV_REVENUE' },
    { when: 'raw', prefer: 'RAW_SHOPIFY.ORDERS' },
  ],
  knowledge: '# Acme Bikes\n\nAcme sells and rents bikes (unconfirmed).',
};

function files(result: DraftResult) {
  return { org: parse(result.files.orgYaml), semantic: parse(result.files.semanticYaml) };
}

function getIn(root: unknown, at: (string | number)[]): unknown {
  return at.reduce<unknown>((node, key) => (node as Record<string | number, unknown>)?.[key], root);
}

/** Every annotation points at a value that is in the drafted file. */
function expectAnnotationsResolve(result: DraftResult) {
  const { org, semantic } = files(result);
  for (const a of result.annotations.items) {
    const value = a.file === 'org.yaml' ? getIn(org, a.path) : a.file === 'semantic.yaml' ? getIn(semantic, a.path) : result.files.knowledgeMd;
    expect(value, `${a.file} ${a.path.join('.')}`).toBeDefined();
  }
}

const annotation = (result: DraftResult, file: string, at: (string | number)[]) =>
  result.annotations.items.find((a) => a.file === file && a.path.join('.') === at.join('.'));

describe('draftFromMetadata + finishDraft (the Acme fixture warehouse)', () => {
  it('maps the warehouse and dbt manifest to a catalog and semantic layer that validate', () => {
    const result = finishDraft(draftFromMetadata(metadata(), manifest), '', DRAFTED_AT);
    expect(() => parseOrgConfigFiles(result.files)).not.toThrow();
    const { org, semantic } = files(result);

    expect(org).toEqual({
      catalog: {
        answerSurface: { database: 'ANALYTICS', defaultSchema: 'MARTS', schemas: ['MARTS'] },
        dbtOnlyLayers: ['int_'],
        excludeSchemas: ['SANDBOX', 'SNAPSHOTS'],
        excludeSchemaPrefixes: ['DBT_'],
        calendarTable: 'ANALYTICS.MARTS.DIM_DATE',
        joins: [{ from: 'fct_orders.customer_id', to: 'dim_customers.customer_id' }],
        upstreamSources: [{ name: 'shopify', description: 'Shopify store' }],
      },
    });
    expect(semantic).toEqual({
      cubes: [
        {
          name: 'ANALYTICS.MARTS.SV_REVENUE',
          description: 'Order revenue by channel, currency and customer region',
          inputTables: ['ANALYTICS.MARTS.FCT_ORDERS', 'ANALYTICS.MARTS.DIM_CUSTOMERS'],
          dimensions: [
            { name: 'ORDER_CHANNEL', description: 'Sales channel', values: ['web', 'store', 'marketplace'] },
            { name: 'CURRENCY', description: 'ISO currency of the order amount', values: ['EUR', 'USD'] },
            { name: 'REGION', description: 'Sales region' },
          ],
        },
      ],
      metrics: [
        { name: 'GROSS_REVENUE', kind: 'flow', cube: 'ANALYTICS.MARTS.SV_REVENUE', description: 'Order amount before refunds' },
        { name: 'NEW_CUSTOMERS', kind: 'flow', cube: 'ANALYTICS.MARTS.SV_REVENUE' },
        { name: 'ACTIVE_CUSTOMERS', kind: 'level', cube: 'ANALYTICS.MARTS.SV_REVENUE' },
        { name: 'rental_hours', kind: 'unknown', description: 'Rental hours' },
      ],
    });
    expect(result.files.knowledgeMd).toBe('');
    expect(result.files.semanticYaml).toMatch(/^# Drafted from warehouse metadata \(ANALYTICS\) on 2026-11-02\. Review before applying\.\n/);
  });

  it('annotates each drafted item with its source and confidence', () => {
    const result = finishDraft(draftFromMetadata(metadata(), manifest), '', DRAFTED_AT);
    expectAnnotationsResolve(result);
    expect(annotation(result, 'org.yaml', ['catalog', 'answerSurface', 'schemas', 0])).toMatchObject({ source: 'dbt_manifest', confidence: 'high' });
    expect(annotation(result, 'org.yaml', ['catalog', 'excludeSchemaPrefixes'])).toMatchObject({ source: 'information_schema', confidence: 'high', note: '2 personal dbt schema(s), e.g. DBT_AKIM' });
    expect(annotation(result, 'org.yaml', ['catalog', 'excludeSchemas'])).toMatchObject({ confidence: 'guess' });
    expect(annotation(result, 'org.yaml', ['catalog', 'dbtOnlyLayers', 0])).toMatchObject({ source: 'dbt_manifest', confidence: 'high', note: 'ephemeral models' });
    expect(annotation(result, 'org.yaml', ['catalog', 'joins', 0])).toMatchObject({ source: 'dbt_manifest', note: 'dbt relationships test' });
    expect(annotation(result, 'semantic.yaml', ['cubes', 0])).toMatchObject({ source: 'semantic_view', confidence: 'high' });
    expect(annotation(result, 'semantic.yaml', ['cubes', 0, 'inputTables', 0])).toMatchObject({ source: 'semantic_view', note: 'base table of logical table ORDERS' });
    expect(annotation(result, 'semantic.yaml', ['cubes', 0, 'dimensions', 0, 'values'])).toMatchObject({ source: 'dbt_manifest', note: 'dbt accepted_values test' });
    expect(annotation(result, 'semantic.yaml', ['cubes', 0, 'dimensions', 1, 'values'])).toMatchObject({ source: 'semantic_view', note: 'all 2 distinct values, profiled' });
    // Every metric kind is a guess an admin has to confirm.
    for (const i of [0, 1, 2, 3]) {
      expect(annotation(result, 'semantic.yaml', ['metrics', i, 'kind'])).toMatchObject({ confidence: 'guess', note: 'guessed from the metric name; needs confirmation' });
    }
    expect(annotation(result, 'semantic.yaml', ['metrics', 3])).toMatchObject({ source: 'dbt_manifest' });
    for (const a of result.annotations.items) {
      expect(['information_schema', 'semantic_view', 'dbt_manifest', 'llm']).toContain(a.source);
      expect(['high', 'guess']).toContain(a.confidence);
    }
  });

  it('without a dbt manifest, drafts from the warehouse alone', () => {
    const result = finishDraft(draftFromMetadata(metadata(), null), '', DRAFTED_AT);
    const { org, semantic } = files(result);
    expect(org.catalog).toEqual({
      answerSurface: { database: 'ANALYTICS', defaultSchema: 'MARTS', schemas: ['MARTS'] },
      excludeSchemas: ['SANDBOX', 'SNAPSHOTS'],
      excludeSchemaPrefixes: ['DBT_'],
      calendarTable: 'ANALYTICS.MARTS.DIM_DATE',
    });
    expect(annotation(result, 'org.yaml', ['catalog', 'answerSurface', 'schemas', 0])).toMatchObject({ source: 'semantic_view', note: 'holds semantic views' });
    expect(semantic.cubes[0].dimensions[0].values).toEqual(['store', 'web']);
    expect(semantic.metrics.map((m: { name: string }) => m.name)).toEqual(['GROSS_REVENUE', 'NEW_CUSTOMERS', 'ACTIVE_CUSTOMERS']);
  });

  it('without semantic views or dbt, guesses the answer surface from schema names', () => {
    const m = { ...metadata(), semanticViews: [], profiles: [] };
    const result = finishDraft(draftFromMetadata(m, null), '', DRAFTED_AT);
    expect(files(result).org.catalog.answerSurface.schemas).toEqual(['MARTS']);
    expect(annotation(result, 'org.yaml', ['catalog', 'answerSurface', 'schemas', 0])).toMatchObject({ confidence: 'guess', note: 'picked by its name' });
    expect(result.files.semanticYaml).not.toContain('cubes');

    // No reporting-like name: every schema with tables that is not raw data or a sandbox.
    const renamed = { ...m, schemas: m.schemas.map((s) => (s.name === 'MARTS' ? { ...s, name: 'BIKES' } : s)), tables: m.tables.map((t) => (t.schema === 'MARTS' ? { ...t, schema: 'BIKES' } : t)) };
    expect(files(finishDraft(draftFromMetadata(renamed, null), '', DRAFTED_AT)).org.catalog.answerSurface.schemas).toEqual(['BIKES']);
  });

  it('with nothing in the warehouse, drafts an empty config that still validates', () => {
    const empty: WarehouseMetadata = { database: 'EMPTY', defaultSchema: null, schemas: [{ name: 'PUBLIC', comment: null }], tables: [], semanticViews: [], profiles: [], notes: [], queries: 4 };
    const result = finishDraft(draftFromMetadata(empty, null), '', DRAFTED_AT);
    expect(() => parseOrgConfigFiles(result.files)).not.toThrow();
    expect(files(result).org).toEqual({ catalog: {} });
    expect(result.annotations.items).toEqual([]);
    expect(result.annotations.notes).toEqual(['No answer surface drafted: no schema with tables looked like reporting data.']);
  });

  it('keeps the collector notes', () => {
    const m = { ...metadata(), notes: ['Only the first 3 tables (by schema and name) were read.'] };
    expect(finishDraft(draftFromMetadata(m, null), '', DRAFTED_AT).annotations.notes).toContain('Only the first 3 tables (by schema and name) were read.');
  });
});

describe('applySuggestions', () => {
  it('keeps what the metadata supports and drops the rest with a reason', () => {
    const draft = draftFromMetadata(metadata(), manifest);
    applySuggestions(draft, SUGGESTIONS);
    const result = finishDraft(draft, '', DRAFTED_AT);
    expectAnnotationsResolve(result);
    const { semantic } = files(result);

    const cube = semantic.cubes[0];
    expect(cube.description).toBe('Order revenue by channel, currency and customer region');
    expect(cube.requiredFilters).toEqual([{ column: 'CURRENCY', values: ['USD'] }]);
    expect(annotation(result, 'semantic.yaml', ['cubes', 0, 'requiredFilters', 0])).toMatchObject({ source: 'llm', confidence: 'guess' });

    const metric = (name: string) => semantic.metrics.find((m: { name: string }) => m.name === name);
    expect(metric('ACTIVE_CUSTOMERS').kind).toBe('level');
    expect(metric('rental_hours')).toEqual({ name: 'rental_hours', kind: 'flow', description: 'Rental hours' });
    expect(metric('GROSS_REVENUE')).toMatchObject({ kind: 'flow', description: 'Order amount before refunds' });
    expect(annotation(result, 'semantic.yaml', ['metrics', 3, 'kind'])).toMatchObject({ source: 'llm', note: 'needs confirmation' });

    expect(semantic.routingRules).toEqual([
      { when: 'order or revenue questions', prefer: 'MARTS.FCT_ORDERS', avoid: ['MARTS.DIM_CUSTOMERS'], note: 'order lines' },
      { when: 'revenue', prefer: 'MARTS.SV_REVENUE' },
    ]);
    expect(result.files.knowledgeMd).toBe('# Acme Bikes\n\nAcme sells and rents bikes (unconfirmed).\n');
    expect(annotation(result, 'knowledge.md', [])).toMatchObject({ source: 'llm', confidence: 'guess' });

    expect(result.annotations.dropped).toEqual([
      { file: 'semantic.yaml', item: 'cubes: "ANALYTICS.MARTS.SV_REVENUE" requiredFilters REGION', reason: 'its values are not among the profiled values of that dimension' },
      { file: 'semantic.yaml', item: 'cubes: "ANALYTICS.MARTS.SV_REVENUE" requiredFilters NOT_A_DIMENSION', reason: 'not a dimension of the semantic view' },
      { file: 'semantic.yaml', item: 'cubes: "ANALYTICS.MARTS.SV_REVENUE" requiredFilters ORDER_CHANNEL', reason: 'its values are not among the profiled values of that dimension' },
      { file: 'semantic.yaml', item: 'cubes: "ANALYTICS.MARTS.SV_MISSING"', reason: 'not a semantic view in the warehouse' },
      { file: 'semantic.yaml', item: 'metrics: "MADE_UP"', reason: 'not a metric of any semantic view or the dbt manifest' },
      { file: 'semantic.yaml', item: 'routingRules: prefer "RAW_SHOPIFY.ORDERS"', reason: 'not a table, view or semantic view in the answer surface' },
    ]);
  });

  it('fills a missing description, and cuts knowledge.md at the limit on a paragraph break', () => {
    const m = metadata();
    m.semanticViews[0].comment = null;
    const draft = draftFromMetadata(m, null);
    const paragraph = `${'x'.repeat(999)}\n\n`;
    applySuggestions(draft, { cubes: [{ name: 'SV_REVENUE', description: 'Revenue by channel' }], metrics: [], routingRules: [], knowledge: paragraph.repeat(25) });
    const result = finishDraft(draft, '', DRAFTED_AT);
    expect(files(result).semantic.cubes[0].description).toBe('Revenue by channel');
    expect(annotation(result, 'semantic.yaml', ['cubes', 0, 'description'])).toMatchObject({ source: 'llm' });
    expect(result.files.knowledgeMd.length).toBeLessThanOrEqual(KNOWLEDGE_MAX_CHARS);
    expect(result.files.knowledgeMd.endsWith('x\n')).toBe(true);
    expect(result.annotations.dropped).toEqual([{ file: 'knowledge.md', item: 'the end of knowledge.md', reason: 'longer than 20,000 characters' }]);
  });
});

describe('finishDraft', () => {
  it('drops items the strict schema rejects instead of failing the draft', () => {
    const m = metadata();
    // A second view publishing a metric of the same name, and a dimension name used by two logical tables.
    m.semanticViews.push({ ...structuredClone(m.semanticViews[0]), name: 'SV_REVENUE_EU' });
    m.semanticViews[0].dimensions.push({ name: 'REGION', table: 'ORDERS', dataType: 'VARCHAR', comment: 'Ship-to region', expression: null });
    const result = finishDraft(draftFromMetadata(m, null), '', DRAFTED_AT);
    expect(() => parseOrgConfigFiles(result.files)).not.toThrow();
    expectAnnotationsResolve(result);
    const { semantic } = files(result);
    expect(semantic.metrics.map((x: { cube: string }) => x.cube)).toEqual(Array(3).fill('ANALYTICS.MARTS.SV_REVENUE'));
    expect(semantic.cubes[0].dimensions.map((d: { name: string }) => d.name)).toEqual(['ORDER_CHANNEL', 'CURRENCY', 'REGION']);
    expect(result.annotations.dropped).toEqual([
      { file: 'semantic.yaml', item: 'cubes.0.dimensions.3 "REGION"', reason: 'Duplicate name "REGION"' },
      { file: 'semantic.yaml', item: 'metrics.3 "GROSS_REVENUE"', reason: 'Duplicate name "GROSS_REVENUE"' },
      { file: 'semantic.yaml', item: 'metrics.4 "NEW_CUSTOMERS"', reason: 'Duplicate name "NEW_CUSTOMERS"' },
      { file: 'semantic.yaml', item: 'metrics.5 "ACTIVE_CUSTOMERS"', reason: 'Duplicate name "ACTIVE_CUSTOMERS"' },
    ]);
  });

  it('takes a profile from the dimension of the same logical table, not another with its name', () => {
    const m = metadata();
    m.semanticViews[0].dimensions.push(
      { name: 'STATUS', table: 'ORDERS', dataType: 'VARCHAR', comment: 'Order status', expression: null },
      { name: 'STATUS', table: 'CUSTOMERS', dataType: 'VARCHAR', comment: 'Customer status', expression: null },
    );
    // Only CUSTOMERS.STATUS was profiled (ORDERS.STATUS had too many values).
    m.profiles.push({ semanticView: 'ANALYTICS.MARTS.SV_REVENUE', table: 'CUSTOMERS', dimension: 'STATUS', values: ['active', 'churned'] });
    const result = finishDraft(draftFromMetadata(m, null), '', DRAFTED_AT);
    const status = files(result).semantic.cubes[0].dimensions.find((d: { name: string }) => d.name === 'STATUS');
    expect(status).toEqual({ name: 'STATUS', description: 'Order status' });
  });

  it("takes a dbt-built view's input tables from its dependencies' own schema, not a same-named dev copy", () => {
    const m = metadata();
    m.semanticViews[0].tables = [];
    const sv = { ...manifest.models.find((x) => x.name === 'fct_orders')!, name: 'sv_revenue', relation: 'sv_revenue', dependsOn: ['fct_orders'] };
    const withView = { ...manifest, models: [...manifest.models, sv] };
    // DBT_JSMITH.FCT_ORDERS sorts before MARTS.FCT_ORDERS.
    const result = finishDraft(draftFromMetadata(m, withView), '', DRAFTED_AT);
    expect(files(result).semantic.cubes[0].inputTables).toEqual(['ANALYTICS.MARTS.FCT_ORDERS']);
  });

  it("writes the catalog into the stored org.yaml and keeps the rest of it as written (Example Co pack)", () => {
    const pack = readFileSync(path.join(process.cwd(), 'src/lib/org-config/__fixtures__/packs/example/org.yaml'), 'utf8');
    const result = finishDraft(draftFromMetadata(metadata(), manifest), pack, DRAFTED_AT);
    expect(() => parseOrgConfigFiles(result.files)).not.toThrow();
    const before = parse(pack);
    const after = parse(result.files.orgYaml);
    const { catalog: _old, ...rest } = before;
    const { catalog, ...keptAfter } = after;
    expect(keptAfter).toEqual(rest);
    expect(catalog.answerSurface.database).toBe('ANALYTICS');
    // The text around the catalog is byte for byte the pack's, comments and long lines included.
    const start = pack.indexOf('\ncatalog:');
    const end = start + 1 + pack.slice(start + 1).search(/\n[a-z]\w*:/);
    expect(end).toBeGreaterThan(start);
    expect(result.files.orgYaml.startsWith(pack.slice(0, start))).toBe(true);
    expect(result.files.orgYaml.endsWith(pack.slice(end))).toBe(true);
    expect(annotation(result, 'org.yaml', ['catalog', 'answerSurface', 'schemas', 0])).toBeDefined();
    // Every stored catalog key the draft doesn't produce is listed as lost on apply.
    const lost = Object.keys(before.catalog).filter((k) => !(k in catalog));
    expect(lost.length).toBeGreaterThan(0);
    expect(result.annotations.dropped.filter((d) => d.item.startsWith('catalog.'))).toEqual(
      lost.map((k) => ({ file: 'org.yaml', item: `catalog.${k}`, reason: 'in the stored catalog but not drafted; applying this draft removes it' })),
    );
  });

  it('does not refold a long line in a kept section', () => {
    const base = '# Acme\norg:\n  starterQuestions: [What was revenue last month by channel?, How many bikes were rented last week?]\n';
    const result = finishDraft(draftFromMetadata(metadata(), null), base, DRAFTED_AT);
    expect(result.files.orgYaml.startsWith(base)).toBe(true);
  });

  it('refuses a stored org.yaml it cannot edit', () => {
    const draft = draftFromMetadata(metadata(), null);
    expect(() => finishDraft(draft, 'a: [', DRAFTED_AT)).toThrow("The stored org.yaml isn't valid YAML");
    expect(() => finishDraft(draftFromMetadata(metadata(), null), '- a list', DRAFTED_AT)).toThrow("isn't a mapping");
  });

  it('fails when the kept part of the stored org.yaml does not validate', () => {
    expect(() => finishDraft(draftFromMetadata(metadata(), null), `branding:\n  productName: ${'x'.repeat(61)}\n`, DRAFTED_AT)).toThrow('Invalid org config');
  });

  it('leaves out, and lists, keys of the stored org.yaml saved by a newer build', () => {
    const base = '# Acme\norg:\n  id: acme\n  newerSetting: true\nbranding:\n  productName: Acme\n  newerColor: red\n';
    const result = finishDraft(draftFromMetadata(metadata(), null), base, DRAFTED_AT);
    expect(() => parseOrgConfigFiles(result.files)).not.toThrow();
    const { org } = files(result);
    expect(org.org).toEqual({ id: 'acme' });
    expect(org.branding).toEqual({ productName: 'Acme' });
    expect(result.annotations.dropped).toEqual([
      { file: 'org.yaml', item: 'org.newerSetting', reason: 'unknown to this build (saved by a newer one); applying this draft removes it' },
      { file: 'org.yaml', item: 'branding.newerColor', reason: 'unknown to this build (saved by a newer one); applying this draft removes it' },
    ]);
  });
});

describe('starter questions', () => {
  const ask = (starterQuestions: string[]): DraftSuggestions => ({ cubes: [], metrics: [], routingRules: [], starterQuestions });
  const draftWith = (starterQuestions: string[]) => {
    const draft = draftFromMetadata(metadata(), null);
    applySuggestions(draft, ask(starterQuestions));
    return draft;
  };

  it('writes the suggested questions to org.starterQuestions as LLM guesses, first in a new org.yaml', () => {
    const result = finishDraft(draftWith(['What was revenue by channel last month?', ' How many  bikes were rented last week? ']), '', DRAFTED_AT);
    expect(() => parseOrgConfigFiles(result.files)).not.toThrow();
    expectAnnotationsResolve(result);
    expect(Object.keys(files(result).org)).toEqual(['org', 'catalog']);
    expect(files(result).org.org).toEqual({
      starterQuestions: ['What was revenue by channel last month?', 'How many bikes were rented last week?'],
    });
    expect(result.files.orgYaml).toMatch(/^org:\n {2}starterQuestions:\n {4}# Drafted from warehouse metadata \(ANALYTICS\)/);
    expect(annotation(result, 'org.yaml', ['org', 'starterQuestions', 1])).toMatchObject({ source: 'llm', confidence: 'guess' });
  });

  it('drops duplicates and over-long questions, and keeps at most six', () => {
    const long = `Why ${'x'.repeat(STARTER_QUESTION_MAX_CHARS)}?`;
    const questions = ['Q1?', 'q1?', long, 'Q2?', 'Q3?', 'Q4?', 'Q5?', 'Q6?', 'Q7?'];
    const result = finishDraft(draftWith(questions), '', DRAFTED_AT);
    expect(files(result).org.org.starterQuestions).toEqual(['Q1?', 'Q2?', 'Q3?', 'Q4?', 'Q5?', 'Q6?']);
    expect(result.annotations.dropped).toEqual([
      { file: 'org.yaml', item: `org.starterQuestions: "${long.slice(0, 60)}…"`, reason: `longer than ${STARTER_QUESTION_MAX_CHARS} characters` },
    ]);
    expect(result.annotations.notes).toContain('Only 6 of 7 suggested starter questions were kept.');
  });

  it("adds them to an org section that has none and keeps the rest as written (Example Co pack)", () => {
    const pack = readFileSync(path.join(process.cwd(), 'src/lib/org-config/__fixtures__/packs/example/org.yaml'), 'utf8');
    const result = finishDraft(draftWith(['What was ARR last month?']), pack, DRAFTED_AT);
    expect(() => parseOrgConfigFiles(result.files)).not.toThrow();
    expectAnnotationsResolve(result);
    const before = parse(pack);
    const { catalog: _old, ...rest } = before;
    const { catalog: _new, ...after } = files(result).org;
    expect(after).toEqual({ ...rest, org: { ...rest.org, starterQuestions: ['What was ARR last month?'] } });
  });

  it("keeps an org.yaml's own questions and leaves the drafted ones out", () => {
    const base = 'org:\n  starterQuestions: [How many orders today?]\n';
    const result = finishDraft(draftWith(['What was revenue last month?']), base, DRAFTED_AT);
    expect(files(result).org.org.starterQuestions).toEqual(['How many orders today?']);
    expect(result.files.orgYaml.startsWith(base)).toBe(true);
    expect(annotation(result, 'org.yaml', ['org', 'starterQuestions', 0])).toBeUndefined();
    expect(result.annotations.notes).toContain('org.yaml already lists 1 starter question(s), kept as written; the 1 drafted were left out.');
  });

  it('fills an empty org: key, and writes nothing without suggestions', () => {
    expect(files(finishDraft(draftWith(['Orders by week?']), '# Acme\norg:\n', DRAFTED_AT)).org.org).toEqual({ starterQuestions: ['Orders by week?'] });
    expect(files(finishDraft(draftWith([]), '', DRAFTED_AT)).org).not.toHaveProperty('org');
  });
});

describe('another engine than Snowflake', () => {
  const table = (schema: string, name: string, extra: Partial<MetadataTable> = {}): MetadataTable => ({
    schema,
    name,
    type: 'BASE TABLE',
    rowCount: null,
    comment: null,
    columns: [{ name: 'id', dataType: 'bigint', comment: null }],
    ...extra,
  });
  const snapshot = (engine: ConnectionType, database: string, tables: MetadataTable[], defaultSchema: string | null = null): WarehouseMetadata => {
    const schemas: WarehouseMetadata['schemas'] = [];
    for (const t of tables) if (!schemas.some((s) => s.name === t.schema && s.database === t.database)) schemas.push({ ...(t.database && { database: t.database }), name: t.schema, comment: null });
    return { engine, database, defaultSchema, schemas, tables, semanticViews: [], profiles: [], notes: [], queries: 1 };
  };

  it.each([
    ['postgres', 'public'],
    ['redshift', 'public'],
    ['databricks', 'default'],
    ['clickhouse', 'default'],
    ['motherduck', 'main'],
  ] as const)("reads %s's default schema %s, and drafts it as the answer surface", (engine, schema) => {
    expect(skipsColumns(schema, engine)).toBe(false);
    const result = finishDraft(draftFromMetadata(snapshot(engine, 'appdb', [table(schema, 'orders'), table(schema, 'dim_date')]), null), '', DRAFTED_AT);
    expect(files(result).org.catalog.answerSurface).toEqual({ database: 'appdb', schemas: [schema] });
    expect(files(result).org.catalog.calendarTable).toBe(engine === 'clickhouse' ? `${schema}.dim_date` : `appdb.${schema}.dim_date`);
  });

  it("keeps Snowflake's PUBLIC a raw schema, and an engine's other raw names", () => {
    expect(skipsColumns('PUBLIC')).toBe(true);
    expect(skipsColumns('public', 'snowflake')).toBe(true);
    expect(skipsColumns('raw', 'postgres')).toBe(true);
    expect(skipsColumns('public_raw', 'postgres')).toBe(true);
    const result = finishDraft(draftFromMetadata(snapshot('postgres', 'appdb', [table('public', 'orders'), table('raw', 'orders')]), null), '', DRAFTED_AT);
    expect(files(result).org.catalog.answerSurface).toEqual({ database: 'appdb', schemas: ['public'] });
  });

  it("names MySQL's tables database.table, never under the first configured database", () => {
    const m = snapshot('mysql', 'shop', [table('reporting', 'dim_date'), table('shop', 'orders')], 'shop');
    const result = finishDraft(draftFromMetadata(m, null), '', DRAFTED_AT);
    expect(files(result).org.catalog.calendarTable).toBe('reporting.dim_date');
    expect(() => parseOrgConfigFiles(result.files)).not.toThrow();
  });

  it("keeps the project of a BigQuery dataset in another project than the billing one", () => {
    // Every dataset in the data project: the surface is there.
    const other = snapshot('bigquery', 'billing-proj', [table('marts', 'dim_date', { database: 'data-proj' }), table('marts', 'fct_orders', { database: 'data-proj' })]);
    const result = finishDraft(draftFromMetadata(other, null), '', DRAFTED_AT);
    expect(files(result).org.catalog.answerSurface).toEqual({ database: 'data-proj', schemas: ['marts'] });
    expect(files(result).org.catalog.calendarTable).toBe('data-proj.marts.dim_date');

    // A same-named dataset in both: the billing project's is the surface, and the other is named, not merged into it.
    const both = snapshot('bigquery', 'billing-proj', [table('marts', 'dim_date', { database: 'other-proj' }), table('marts', 'fct_orders')]);
    const mixed = finishDraft(draftFromMetadata(both, null), '', DRAFTED_AT);
    expect(files(mixed).org.catalog.answerSurface).toEqual({ database: 'billing-proj', schemas: ['marts'] });
    expect(files(mixed).org.catalog).not.toHaveProperty('calendarTable');
    expect(mixed.annotations.notes).toContain(
      'other-proj.marts is not in the answer surface, which has one database (billing-proj): add it to its config by hand if the agent should answer from it.',
    );
  });

  it("checks BigQuery routing rules against the answer surface's project, and names a table of another project with it", () => {
    const rules = (...prefer: string[]): DraftSuggestions => ({ cubes: [], metrics: [], routingRules: prefer.map((p) => ({ when: p, prefer: p })) });
    const route = (m: WarehouseMetadata, suggestions: DraftSuggestions) => {
      const draft = draftFromMetadata(m, null);
      applySuggestions(draft, suggestions);
      const result = finishDraft(draft, '', DRAFTED_AT);
      expect(() => parseOrgConfigFiles(result.files)).not.toThrow();
      return { prefer: (files(result).semantic.routingRules ?? []).map((r: { prefer: string }) => r.prefer), dropped: result.annotations.dropped.map((d) => d.item) };
    };

    // The surface is billing-proj's marts: other-proj's same-named dataset is not in it.
    const mixed = snapshot('bigquery', 'billing-proj', [table('marts', 'orders'), table('marts', 'customers', { database: 'other-proj' })]);
    expect(route(mixed, rules('marts.orders', 'billing-proj.marts.orders', 'marts.customers', 'other-proj.marts.customers'))).toEqual({
      prefer: ['marts.orders', 'marts.orders'],
      dropped: ['routingRules: prefer "marts.customers"', 'routingRules: prefer "other-proj.marts.customers"'],
    });

    // Every dataset in data-proj, billed to billing-proj: the rule keeps the project a two-part name would lose.
    const data = snapshot('bigquery', 'billing-proj', [table('marts', 'orders', { database: 'data-proj' })]);
    expect(route(data, rules('data-proj.marts.orders', '`data-proj.marts.orders`', 'marts.orders', 'billing-proj.marts.orders'))).toEqual({
      prefer: ['data-proj.marts.orders', 'data-proj.marts.orders', 'data-proj.marts.orders'],
      dropped: ['routingRules: prefer "billing-proj.marts.orders"'],
    });
  });
});

describe('guessMetricKind', () => {
  it.each([
    ['METRIC_MRR', 'level'],
    ['ARR', 'level'],
    ['ACTIVE_CUSTOMERS', 'level'],
    ['DAU', 'level'],
    ['NEW_MRR', 'flow'],
    ['CHURNED_ARR', 'flow'],
    ['GROSS_REVENUE', 'flow'],
    ['SIGNUPS', 'flow'],
    ['order_count_total', 'flow'],
    ['CONVERSION_RATE', 'unknown'],
  ])('%s -> %s', (name, kind) => {
    expect(guessMetricKind(name)).toBe(kind);
  });
});

describe('descriptions from dbt docs', () => {
  /** Acme's manifest with docs on fct_orders' columns, a metric and the semantic view's model. */
  function documented() {
    const raw = structuredClone(ACME_MANIFEST) as typeof ACME_MANIFEST & { nodes: Record<string, unknown> };
    Object.assign(raw.nodes['model.acme.fct_orders'], {
      columns: { order_date: { name: 'order_date', description: 'Day the order was placed' }, currency: { name: 'currency', description: 'dbt: currency' } },
    });
    raw.nodes['model.acme.sv_revenue'] = { resource_type: 'model', name: 'sv_revenue', schema: 'marts', fqn: ['acme', 'marts', 'sv_revenue'], description: 'Revenue view, from dbt', config: { materialized: 'semantic_view' } };
    (raw.metrics as Record<string, unknown>)['metric.acme.new_customers'] = { name: 'new_customers', description: 'First-time buyers', type: 'simple' };
    return parseDbtManifest(JSON.stringify(raw));
  }
  const ORDER_DATE = { name: 'ORDER_DATE', table: 'ORDERS', dataType: 'DATE', comment: null, expression: 'orders.order_date' };

  it('fills a dimension, metric and cube without a warehouse comment from dbt, marked as such', () => {
    const meta = metadata();
    meta.semanticViews[0].comment = null;
    meta.semanticViews[0].dimensions = meta.semanticViews[0].dimensions.map((d) => (d.name === 'ORDER_DATE' ? ORDER_DATE : d));
    const result = finishDraft(draftFromMetadata(meta, documented()), '', DRAFTED_AT);
    const cube = files(result).semantic.cubes[0];
    expect(cube.description).toBe('Revenue view, from dbt');
    expect(cube.dimensions.find((d: { name: string }) => d.name === 'ORDER_DATE')).toEqual({ name: 'ORDER_DATE', description: 'Day the order was placed' });
    expect(files(result).semantic.metrics.find((m: { name: string }) => m.name === 'NEW_CUSTOMERS').description).toBe('First-time buyers');
    const index = cube.dimensions.findIndex((d: { name: string }) => d.name === 'ORDER_DATE');
    expect(annotation(result, 'semantic.yaml', ['cubes', 0, 'dimensions', index, 'description'])).toMatchObject({ source: 'dbt_manifest', confidence: 'high', note: 'dbt docs of fct_orders.order_date' });
    expect(annotation(result, 'semantic.yaml', ['cubes', 0, 'description'])).toMatchObject({ source: 'dbt_manifest', note: 'dbt docs of model sv_revenue' });
  });

  it("reads a dimension's docs from the model in its base table's schema", () => {
    const raw = structuredClone(ACME_MANIFEST) as typeof ACME_MANIFEST & { nodes: Record<string, unknown> };
    // Listed first, with the same relation in another schema.
    raw.nodes = {
      'model.acme.stg_fct_orders': { resource_type: 'model', name: 'stg_fct_orders', alias: 'fct_orders', schema: 'staging', fqn: ['acme', 'staging', 'stg_fct_orders'], columns: { order_date: { name: 'order_date', description: 'Staging date' } } },
      ...raw.nodes,
    };
    Object.assign(raw.nodes['model.acme.fct_orders'], { columns: { order_date: { name: 'order_date', description: 'Day the order was placed' } } });
    const meta = metadata();
    meta.semanticViews[0].dimensions = meta.semanticViews[0].dimensions.map((d) => (d.name === 'ORDER_DATE' ? ORDER_DATE : d));
    const cube = files(finishDraft(draftFromMetadata(meta, parseDbtManifest(JSON.stringify(raw))), '', DRAFTED_AT)).semantic.cubes[0];
    expect(cube.dimensions.find((d: { name: string }) => d.name === 'ORDER_DATE').description).toBe('Day the order was placed');
  });

  it("leaves a dimension without the docs of its own table's column when its expression reads another table", () => {
    const raw = structuredClone(ACME_MANIFEST) as typeof ACME_MANIFEST & { nodes: Record<string, unknown> };
    Object.assign(raw.nodes['model.acme.dim_customers'], { columns: { tier: { name: 'tier', description: 'Customer tier' } } });
    const meta = metadata();
    meta.semanticViews[0].dimensions.push({ name: 'TIER', table: 'CUSTOMERS', dataType: 'TEXT', comment: null, expression: 'orders.tier' });
    const cube = files(finishDraft(draftFromMetadata(meta, parseDbtManifest(JSON.stringify(raw))), '', DRAFTED_AT)).semantic.cubes[0];
    expect(cube.dimensions.find((d: { name: string }) => d.name === 'TIER')).toBeUndefined();
  });

  it('notes a manifest whose models sit in other schemas than the tables of the semantic views, as one compiled against a dev target', () => {
    const raw = structuredClone(ACME_MANIFEST) as unknown as { nodes: Record<string, { resource_type: string; schema?: string }> };
    for (const node of Object.values(raw.nodes)) if (node.resource_type === 'model') node.schema = 'dbt_akim';
    const result = finishDraft(draftFromMetadata(metadata(), parseDbtManifest(JSON.stringify(raw))), '', DRAFTED_AT);
    expect(result.annotations.notes).toContain(
      'The dbt manifest has models for ANALYTICS.MARTS.FCT_ORDERS, ANALYTICS.MARTS.DIM_CUSTOMERS only in other schemas (dbt_akim), so their dbt docs and accepted_values were not used. Was it compiled against a dev target? Upload one built against production.',
    );
  });

  it('adds no dev-target note when the manifest matches the warehouse', () => {
    const result = finishDraft(draftFromMetadata(metadata(), manifest), '', DRAFTED_AT);
    expect(result.annotations.notes.filter((n) => n.includes('dev target'))).toEqual([]);
  });

  it("keeps the warehouse's comment over dbt's", () => {
    const result = finishDraft(draftFromMetadata(metadata(), documented()), '', DRAFTED_AT);
    const cube = files(result).semantic.cubes[0];
    expect(cube.description).toBe('Order revenue by channel, currency and customer region');
    expect(cube.dimensions.find((d: { name: string }) => d.name === 'CURRENCY').description).toBe('ISO currency of the order amount');
  });
});
