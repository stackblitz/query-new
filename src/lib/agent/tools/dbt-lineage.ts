import { z } from 'zod';
import { findModel, qualifiedRelation, type DbtManifest, type DbtModel } from '@/lib/onboarding/dbt-manifest';

// get_model_lineage: a dbt model's structure and lineage from the
// project's manifest in one call, instead of reading ref() calls file by file
// over the GitHub API. Pure over a parsed manifest; the connector loads it
// (tools/github.ts: getDbtManifest).

const MAX_DEPTH = 5;
// Caps on what one answer lists, so a hub model (hundreds of children) or a wide
// table can't flood the conversation. Each cut is named in `truncated`.
const MAX_NODES = 100;
const MAX_COLUMNS = 200;
const MAX_CANDIDATES = 10;
const MAX_ACCEPTED_VALUES = 10;

export const getModelLineageSchema = z.object({
  model: z.string().trim().min(1).max(300),
  depth: z.number().int().min(1).max(MAX_DEPTH).optional(),
});

export const modelLineageTools = [
  {
    name: 'get_model_lineage',
    description: `Look up a dbt model in the dbt project's manifest: its upstream models and sources, the models built from it (downstream), materialization, warehouse relation, file path, description, documented columns with their descriptions, and its data tests. One call answers "how is this table built", "where does this data come from", "what uses this model" and "what does this column mean"; use it before reading model files with get_dbt_file, which you only need for the SQL logic itself. Also takes a source ("source_name.table").`,
    input_schema: {
      type: 'object' as const,
      properties: {
        model: {
          type: 'string',
          description: 'Model name (e.g. "int_stripe__subscriptions"), or its warehouse table, bare or qualified ("analytics.marts.dim_customers").',
        },
        depth: {
          type: 'integer',
          description: `How many levels of upstream and downstream dependencies to list (1-${MAX_DEPTH}, default 1: direct parents and children).`,
        },
      },
      required: ['model'],
    },
  },
];

export interface LineageNode {
  name: string;
  type: 'model' | 'source';
  /** 1 = a direct parent or child. */
  depth: number;
  relation?: string;
  materialized?: string | null;
  path?: string | null;
}

export interface LineageColumn {
  name: string;
  description: string | null;
  tests: string[];
}

export type ModelLineage =
  | {
      found: true;
      type: 'model';
      model: string;
      relation: string;
      materialized: string | null;
      description: string | null;
      path: string | null;
      folders: string[];
      columns: LineageColumn[];
      /** Model-level tests (not on one column). */
      tests: string[];
      upstream: LineageNode[];
      downstream: LineageNode[];
      truncated?: string;
    }
  | { found: true; type: 'source'; source: string; description: string | null; downstream: LineageNode[]; truncated?: string }
  | { found: false; model: string; candidates: string[]; note: string };

const lower = (s: string) => s.toLowerCase();

/** Upstream or downstream of the node `start` (a unique_id), breadth first, up to `depth` levels and MAX_NODES nodes. */
function walk(start: string, depth: number, next: (id: string) => string[]): { ids: { id: string; depth: number }[]; cut: boolean } {
  const seen = new Set([start]);
  const ids: { id: string; depth: number }[] = [];
  let frontier = [start];
  for (let level = 1; level <= depth && frontier.length > 0; level++) {
    const following: string[] = [];
    for (const id of frontier) {
      for (const n of next(id)) {
        if (seen.has(n)) continue;
        seen.add(n);
        if (ids.length === MAX_NODES) return { ids, cut: true };
        ids.push({ id: n, depth: level });
        following.push(n);
      }
    }
    frontier = following;
  }
  return { ids, cut: false };
}

/** The lineage of `name` (a model, its relation, or a source "source_name.table") in `manifest`. */
export function modelLineage(manifest: DbtManifest, name: string, depth = 1): ModelLineage {
  // The graph is keyed by unique_id: model names repeat across versions
  // (dim_customers v1 and v2) and packages (app.orders, pkg.orders).
  const models = new Map(manifest.models.map((m) => [m.id, m]));
  const sources = new Map(manifest.sources.map((s) => [s.id, s]));
  const children = new Map<string, string[]>();
  for (const m of manifest.models) {
    for (const parent of m.parents) children.set(parent, [...(children.get(parent) ?? []), m.id]);
  }
  const sourceName = (id: string) => {
    const source = sources.get(id);
    return source ? `${source.sourceName}.${source.name}` : id.split('.').slice(2).join('.');
  };
  const node = (n: { id: string; depth: number }): LineageNode => {
    const model = models.get(n.id);
    return model
      ? { name: model.name, type: 'model', depth: n.depth, relation: qualifiedRelation(model), materialized: model.materialized, path: model.path }
      : { name: sourceName(n.id), type: 'source', depth: n.depth };
  };
  const downstreamOf = (start: string) => walk(start, depth, (id) => children.get(id) ?? []);

  const byName = manifest.models.filter((m) => lower(m.name) === lower(name));
  const model = findModel(manifest.models, name) ?? (byName.length === 1 ? byName[0] : undefined);
  if (!model) {
    const source = manifest.sources.find((s) => lower(`${s.sourceName}.${s.name}`) === lower(name));
    if (source) {
      const down = downstreamOf(source.id);
      return {
        found: true,
        type: 'source',
        source: sourceName(source.id),
        description: source.description,
        downstream: down.ids.map(node),
        ...(down.cut && { truncated: `downstream cut at ${MAX_NODES} nodes; pass a smaller depth` }),
      };
    }
    const needle = lower(name.split('.').at(-1) ?? name);
    // A name several models share (versions, packages) can't be called again
    // as is: those candidates carry the qualified relation, which findModel resolves.
    const shared = (m: DbtModel) => manifest.models.some((o) => o !== m && lower(o.name) === lower(m.name));
    const candidates = manifest.models
      .filter((m) => lower(m.name).includes(needle) || lower(m.relation).includes(needle))
      .map((m) => (m.relation === m.name && !shared(m) ? m.name : `${m.name} (${qualifiedRelation(m)})`))
      .slice(0, MAX_CANDIDATES);
    return {
      found: false,
      model: name,
      candidates,
      note: candidates.length
        ? 'No single model matches; candidates are the models whose name or relation contains it. Call again with one of their names, or with the qualified relation in parentheses where one is shown.'
        : 'No model or source in the dbt manifest matches. The manifest only has dbt models and sources; check the name with list_tables or search_dbt_code.',
    };
  }

  const testLabel = (test: { name: string; column: string | null }): string => {
    const same = (column: string) => test.column !== null && lower(column) === lower(test.column);
    if (test.name === 'relationships') {
      const rel = manifest.relationships.find((r) => r.modelId === model.id && same(r.column));
      if (rel) return `relationships → ${rel.toModel}.${rel.toColumn}`;
    }
    if (test.name === 'accepted_values') {
      const values = manifest.acceptedValues.find((a) => a.modelId === model.id && same(a.column))?.values;
      if (values) return `accepted_values: ${values.slice(0, MAX_ACCEPTED_VALUES).join(', ')}${values.length > MAX_ACCEPTED_VALUES ? ', …' : ''}`;
    }
    return test.name;
  };
  const tests = manifest.tests.filter((t) => t.modelId === model.id);
  // Documented columns, then any column only a test names.
  const columns: LineageColumn[] = model.columns.map((c) => ({ name: c.name, description: c.description, tests: [] }));
  for (const test of tests) {
    if (test.column === null) continue;
    let column = columns.find((c) => lower(c.name) === lower(test.column!));
    if (!column) columns.push((column = { name: test.column, description: null, tests: [] }));
    column.tests.push(testLabel(test));
  }

  const up = walk(model.id, depth, (id) => models.get(id)?.parents ?? []);
  const down = downstreamOf(model.id);
  const cuts = [
    up.cut && `upstream cut at ${MAX_NODES} nodes`,
    down.cut && `downstream cut at ${MAX_NODES} nodes`,
    columns.length > MAX_COLUMNS && `${columns.length} columns, first ${MAX_COLUMNS} shown`,
  ].filter(Boolean);
  return {
    found: true,
    type: 'model',
    model: model.name,
    relation: qualifiedRelation(model),
    materialized: model.materialized,
    description: model.description,
    path: model.path,
    folders: model.folders,
    columns: columns.slice(0, MAX_COLUMNS),
    tests: tests.filter((t) => t.column === null).map(testLabel),
    upstream: up.ids.map(node),
    downstream: down.ids.map(node),
    ...(cuts.length > 0 && { truncated: `${cuts.join('; ')}${up.cut || down.cut ? '; pass a smaller depth' : ''}` }),
  };
}

/** get_model_lineage: the lineage, with where the manifest came from and when dbt wrote it. */
export async function executeGetModelLineage(
  args: z.infer<typeof getModelLineageSchema>,
  load: () => Promise<{ manifest: DbtManifest; source: string }>,
): Promise<ModelLineage & { manifest: { source: string; generated_at: string | null } }> {
  const { manifest, source } = await load();
  return { ...modelLineage(manifest, args.model, args.depth), manifest: { source, generated_at: manifest.generatedAt } };
}
