import { describe, it, expect, afterEach, vi } from 'vitest';
import { parseDbtManifest } from '@/lib/onboarding/dbt-manifest';
import { resolveCatalogScope, type CatalogScope } from '@/lib/org-config/catalog';
import { metricsDocSynonyms } from './metrics-docs';
import {
  checkDataAvailabilitySchema,
  buildVerdict,
  executeCheckDataAvailability,
  freshnessColumn,
  synonymNeedles,
  MAX_FRESHNESS_TABLES,
  DBT_CHECKED_NOTE,
  DBT_NOT_CHECKED_CAVEAT,
  UPSTREAM_REASON,
  type AdapterCatalog,
  type CatalogSnapshot,
  type MartsConfig,
} from './scoping';
import { WarehouseLimitError } from '@/lib/warehouse/query-errors';
import { QueryTimeoutError } from '@/lib/warehouse/errors';
import { QUERY_FAILED_MESSAGE } from '@/lib/warehouse/query-failure';
import type { ColumnInfo, QueryResult, TableDescription, TableInfo, TableRef } from '@/lib/warehouse/types';

// ---------------------------------------------------------------------------
// Test helpers — plain fakes (no vi.mock), matching this repo's low-mock ethos.
// ---------------------------------------------------------------------------

const CONFIG: MartsConfig = { database: 'REPORTING', schemas: ['marts', 'sales', 'marketing'] };

type Row = Record<string, unknown>;

/**
 * A fake `runShow` that dispatches by SHOW-statement kind. Each slot is either
 * an array of rows to resolve, or an Error to throw (to simulate a failing call
 * independently of the others). Records every SQL string it receives in `calls`.
 */
function fakeRunShow(slots: {
  objects?: Row[] | Error;
  semanticViews?: Row[] | Error;
  columns?: Row[] | Error;
}): { fn: (sql: string) => Promise<Row[]>; calls: string[] } {
  const calls: string[] = [];
  const fn = async (sql: string): Promise<Row[]> => {
    calls.push(sql);
    const upper = sql.trim().toUpperCase();
    let slot: Row[] | Error | undefined;
    if (upper.startsWith('SHOW OBJECTS')) slot = slots.objects ?? [];
    else if (upper.startsWith('SHOW SEMANTIC VIEWS')) slot = slots.semanticViews ?? [];
    else if (upper.startsWith('SHOW COLUMNS')) slot = slots.columns ?? [];
    else throw new Error(`unexpected SHOW statement: ${sql}`);
    if (slot instanceof Error) throw slot;
    // Model `... IN SCHEMA <db>.<schema>` scoping: a per-schema SHOW returns
    // only that schema's rows (mirrors Snowflake, and prevents a single call
    // from ever returning the whole database — the point of the per-schema fix).
    const inSchema = upper.match(/IN SCHEMA\s+[^.\s]+\.([^.\s]+)/);
    if (inSchema) {
      const schema = inSchema[1];
      return slot.filter(
        (r) => String(r['schema_name'] ?? '').trim().toUpperCase() === schema,
      );
    }
    return slot;
  };
  return { fn, calls };
}

function fakeInsert(id = 'draft-uuid-1') {
  const calls: Array<{
    runId: string;
    userId: string;
    title: string;
    description: string;
    expiresAt: Date;
  }> = [];
  const fn = async (row: {
    runId: string;
    userId: string;
    title: string;
    description: string;
    expiresAt: Date;
  }) => {
    calls.push(row);
    return { id };
  };
  return { fn, calls };
}

/** A runShow that must never be called (fails the test if it is). */
function forbiddenRunShow(): (sql: string) => Promise<Row[]> {
  return async (sql: string) => {
    throw new Error(`runShow should not have been called, got: ${sql}`);
  };
}

function emptyCatalog(overrides: Partial<CatalogSnapshot> = {}): CatalogSnapshot {
  return { objects: [], semanticViews: [], columns: [], ...overrides };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

// ===========================================================================
// Behavior 1 — candidate/concept matching, case-insensitive, kind distinction,
// fully-qualified prefix stripping (D30).
// ===========================================================================
describe('buildVerdict — candidate matching (behavior 1)', () => {
  it('matches case-insensitively, strips a db.schema. prefix, and distinguishes kinds', () => {
    const catalog = emptyCatalog({
      objects: [
        { name: 'DIM_CUSTOMERS', schema_name: 'MARTS', kind: 'TABLE' },
        { name: 'VW_REVENUE', schema_name: 'MARTS', kind: 'VIEW' },
        { name: 'CUBE_ACCOUNTS_DAILY', schema_name: 'MARTS', kind: 'VIEW' },
      ],
      semanticViews: [{ name: 'CUBE_ACCOUNTS_DAILY', schema_name: 'MARTS' }],
    });

    const result = buildVerdict(
      {
        question: 'customer stuff',
        // fully-qualified, lowercase, and a semantic view
        candidate_tables: ['REPORTING.MARTS.dim_customers', 'vw_revenue', 'cube_accounts_daily'],
      },
      catalog,
      CONFIG,
    );

    expect(result.verdict).toBe('available');
    const byTable = Object.fromEntries(result.matched.map((m) => [m.table, m]));
    expect(byTable['DIM_CUSTOMERS'].kind).toBe('table');
    expect(byTable['VW_REVENUE'].kind).toBe('view');
    expect(byTable['CUBE_ACCOUNTS_DAILY'].kind).toBe('semantic_view');
    expect(result.missing).toHaveLength(0);
  });
});

// ===========================================================================
// Behavior 2 — concept matching against table name / column name / comment,
// including the comment-only recall path (D30/D36).
// ===========================================================================
describe('buildVerdict — concept matching (behavior 2)', () => {
  const catalog = emptyCatalog({
    objects: [
      {
        name: 'FACT_MARKETING_COSTS',
        schema_name: 'MARKETING',
        kind: 'TABLE',
        comment: 'Tracks ad spend by campaign and keyword',
      },
    ],
    columns: [
      { table_name: 'FACT_MARKETING_COSTS', schema_name: 'MARKETING', column_name: 'CAMPAIGN_ID' },
    ],
  });

  it('matches a concept via table-name substring', () => {
    const result = buildVerdict({ question: 'q', concepts: ['marketing'] }, catalog, CONFIG);
    expect(result.verdict).toBe('available');
    expect(result.matched[0].table).toBe('FACT_MARKETING_COSTS');
  });

  it('matches a concept via column-name substring', () => {
    const result = buildVerdict({ question: 'q', concepts: ['campaign'] }, catalog, CONFIG);
    expect(result.verdict).toBe('available');
    expect(result.matched[0].table).toBe('FACT_MARKETING_COSTS');
  });

  it('matches a concept via comment text ONLY (name does not overlap) — the D36 recall case', () => {
    const result = buildVerdict({ question: 'q', concepts: ['ad spend'] }, catalog, CONFIG);
    expect(result.verdict).toBe('available');
    expect(result.matched).toHaveLength(1);
    expect(result.matched[0].table).toBe('FACT_MARKETING_COSTS');
    expect(result.matched[0].matched_on).toBe('ad spend');
  });
});

// ===========================================================================
// Behavior 3 — matched[].description populated from the comment field when
// present, omitted (not empty string) when absent.
// ===========================================================================
describe('buildVerdict — description from comment (behavior 3)', () => {
  it('populates description when a comment exists and omits the key entirely when absent', () => {
    const catalog = emptyCatalog({
      objects: [
        { name: 'DIM_A', schema_name: 'MARTS', kind: 'TABLE', comment: 'Customer dimension' },
        { name: 'DIM_B', schema_name: 'MARTS', kind: 'TABLE' }, // no comment field
        { name: 'DIM_C', schema_name: 'MARTS', kind: 'TABLE', comment: '' }, // empty comment
      ],
    });

    const result = buildVerdict(
      { question: 'q', candidate_tables: ['DIM_A', 'DIM_B', 'DIM_C'] },
      catalog,
      CONFIG,
    );

    const byTable = Object.fromEntries(result.matched.map((m) => [m.table, m]));
    expect(byTable['DIM_A'].description).toBe('Customer dimension');
    expect('description' in byTable['DIM_B']).toBe(false);
    expect('description' in byTable['DIM_C']).toBe(false); // empty string is treated as absent
  });
});

// ===========================================================================
// Behavior 4 — `available` verdict shape; filing machinery (draft_id /
// data_team_request) MUST be absent, and no draft row is inserted (D8).
// ===========================================================================
describe('executeCheckDataAvailability — available verdict (behavior 4)', () => {
  it('returns available with no data_team_request / draft_id, and inserts no draft row', async () => {
    vi.stubEnv('ANSWER_SURFACE_DATABASE', 'REPORTING');
    vi.stubEnv('ANSWER_SURFACE_SCHEMAS', 'marts,sales,marketing');

    const runShow = fakeRunShow({
      objects: [{ name: 'DIM_CUSTOMERS', schema_name: 'MARTS', kind: 'TABLE' }],
    });
    const insert = fakeInsert();

    const { data } = await executeCheckDataAvailability(
      { question: 'q', candidate_tables: ['DIM_CUSTOMERS'] },
      { userId: 'u1', runId: 'r1', runShow: runShow.fn, insertDraft: insert.fn, catalogScope: resolveCatalogScope(undefined, true) },
    );

    expect(data.verdict).toBe('available');
    expect('data_team_request' in data).toBe(false);
    expect(insert.calls).toHaveLength(0);
  });
});

// ===========================================================================
// Behavior 5 — `partial` verdict: answer the covered slice, offer a draft for
// the gap (D12). A missing whole *table* carries no related_table.
// ===========================================================================
describe('buildVerdict — partial verdict (behavior 5)', () => {
  it('produces matched + missing + a draft when some candidates match and some do not', () => {
    const catalog = emptyCatalog({
      objects: [{ name: 'DIM_CUSTOMERS', schema_name: 'MARTS', kind: 'TABLE' }],
    });

    const result = buildVerdict(
      { question: 'customers and widgets', candidate_tables: ['DIM_CUSTOMERS', 'DIM_WIDGETS'] },
      catalog,
      CONFIG,
    );

    expect(result.verdict).toBe('partial');
    expect(result.matched.map((m) => m.table)).toEqual(['DIM_CUSTOMERS']);
    expect(result.missing).toHaveLength(1);
    expect(result.missing[0].concept_or_table).toBe('DIM_WIDGETS');
    // A whole missing table is "doesn't exist at all", not a missing dimension.
    expect(result.missing[0].related_table).toBeUndefined();
    // The gap offer: a draft is assembled.
    expect(result.draft).toBeDefined();
    expect(result.draft?.title.length ?? 0).toBeGreaterThan(0);
    expect(result.draft?.description.length ?? 0).toBeGreaterThan(0);
  });
});

// ===========================================================================
// Behavior 6 — multi-grain partial (D35): matched base table + a missing
// breakdown dimension whose missing entry names the base table via related_table.
// ===========================================================================
describe('buildVerdict — multi-grain partial (behavior 6)', () => {
  it('names the matched base table as related_table for a missing dimension concept', () => {
    const catalog = emptyCatalog({
      objects: [{ name: 'FACT_CHURN', schema_name: 'MARTS', kind: 'TABLE' }],
      columns: [
        { table_name: 'FACT_CHURN', schema_name: 'MARTS', column_name: 'CHURN_DATE' },
        { table_name: 'FACT_CHURN', schema_name: 'MARTS', column_name: 'CUSTOMER_ID' },
        { table_name: 'FACT_CHURN', schema_name: 'MARTS', column_name: 'MRR_LOST' },
      ],
    });

    const result = buildVerdict(
      {
        question: 'churn overall, and churn by acquisition channel',
        candidate_tables: ['FACT_CHURN'],
        concepts: ['acquisition channel'],
      },
      catalog,
      CONFIG,
    );

    expect(result.verdict).toBe('partial');
    // Base entity still present and usable independently.
    expect(result.matched.map((m) => m.table)).toEqual(['FACT_CHURN']);
    // The missing dimension points back at the base table, not left blank.
    const miss = result.missing.find((m) => m.concept_or_table === 'acquisition channel');
    expect(miss).toBeDefined();
    expect(miss?.related_table).toBe('FACT_CHURN');
  });
});

// ===========================================================================
// Behavior 6b — related_table over-attribution guard (D35): exactly one table
// matched but MORE THAN ONE concept missing → related_table must stay
// unpopulated on every miss. With 2+ misses there is no safe 1:1 signal for
// which (if any) the matched table is a base for, so guessing an attribution
// (and rendering "aws costs (a breakdown of the existing FACT_CHURN)") is worse
// than leaving it blank.
// ===========================================================================
describe('buildVerdict — related_table 1:1 guard (behavior 6b)', () => {
  it('leaves related_table unset on all misses when one table matches but two concepts miss', () => {
    const catalog = emptyCatalog({
      objects: [{ name: 'FACT_CHURN', schema_name: 'MARTS', kind: 'TABLE' }],
      columns: [
        { table_name: 'FACT_CHURN', schema_name: 'MARTS', column_name: 'CHURN_DATE' },
        { table_name: 'FACT_CHURN', schema_name: 'MARTS', column_name: 'CUSTOMER_ID' },
        { table_name: 'FACT_CHURN', schema_name: 'MARTS', column_name: 'MRR_LOST' },
      ],
    });

    const result = buildVerdict(
      {
        question: 'churn by acquisition channel, and our aws costs',
        candidate_tables: ['FACT_CHURN'],
        // one concept is plausibly a breakdown of churn; one is clearly unrelated.
        concepts: ['acquisition channel', 'aws costs'],
      },
      catalog,
      CONFIG,
    );

    expect(result.verdict).toBe('partial');
    expect(result.matched.map((m) => m.table)).toEqual(['FACT_CHURN']);
    // Two misses → no 1:1 attribution → neither carries related_table.
    expect(result.missing).toHaveLength(2);
    for (const miss of result.missing) {
      expect(miss.related_table).toBeUndefined();
    }
  });
});

// ===========================================================================
// Behavior 7 — `unavailable` verdict + deterministic draft assembly (title /
// description incl. the dbt-not-checked caveat, D31) + DB insert side effect.
// ===========================================================================
describe('executeCheckDataAvailability — unavailable + draft assembly (behavior 7)', () => {
  it('assembles a draft, inserts it, and returns a matching data_team_request with draft_id', async () => {
    vi.stubEnv('ANSWER_SURFACE_DATABASE', 'REPORTING');
    vi.stubEnv('ANSWER_SURFACE_SCHEMAS', 'marts,sales,marketing');

    const runShow = fakeRunShow({
      objects: [{ name: 'DIM_CUSTOMERS', schema_name: 'MARTS', kind: 'TABLE' }],
    });
    const insert = fakeInsert('draft-xyz');

    const { data } = await executeCheckDataAvailability(
      { question: 'weather data for our users', concepts: ['weather data'] },
      { userId: 'u1', runId: 'r1', runShow: runShow.fn, insertDraft: insert.fn, catalogScope: resolveCatalogScope(undefined, true) },
    );

    expect(data.verdict).toBe('unavailable');
    expect(data.matched).toHaveLength(0);
    expect(data.missing.map((m) => m.concept_or_table)).toContain('weather data');

    // data_team_request present, deterministic, with the returned draft id.
    expect(data.data_team_request).toBeDefined();
    expect(data.data_team_request?.draft_id).toBe('draft-xyz');
    expect(data.data_team_request?.title.length ?? 0).toBeGreaterThan(0);
    expect(data.data_team_request?.description).toContain(DBT_NOT_CHECKED_CAVEAT);

    // Exactly one row inserted, with fields matching the returned request verbatim.
    expect(insert.calls).toHaveLength(1);
    expect(insert.calls[0].runId).toBe('r1');
    expect(insert.calls[0].userId).toBe('u1');
    expect(insert.calls[0].title).toBe(data.data_team_request?.title);
    expect(insert.calls[0].description).toBe(data.data_team_request?.description);
    expect(insert.calls[0].expiresAt).toBeInstanceOf(Date);
    expect(insert.calls[0].expiresAt.getTime()).toBeGreaterThan(Date.now());
  });
});

// ===========================================================================
// Behavior 8 — `error` verdict when the catalog call throws (distinct from
// zero matches); filing machinery absent; no insert (D8).
// ===========================================================================
describe('executeCheckDataAvailability — error verdict (behavior 8)', () => {
  it('returns error (not unavailable) when SHOW OBJECTS throws, with no draft inserted', async () => {
    vi.stubEnv('ANSWER_SURFACE_DATABASE', 'REPORTING');
    vi.stubEnv('ANSWER_SURFACE_SCHEMAS', 'marts,sales,marketing');

    const runShow = fakeRunShow({
      objects: new Error('SQL compilation error: Database does not exist or not authorized'),
    });
    const insert = fakeInsert();

    const { data } = await executeCheckDataAvailability(
      { question: 'q', candidate_tables: ['DIM_CUSTOMERS'] },
      { userId: 'u1', runId: 'r1', runShow: runShow.fn, insertDraft: insert.fn, catalogScope: resolveCatalogScope(undefined, true) },
    );

    expect(data.verdict).toBe('error');
    expect('data_team_request' in data).toBe(false);
    expect(insert.calls).toHaveLength(0);
  });

  // The result reaches the run's events, which every viewer of the session reads.
  it("never returns a failed SHOW's account or host: plain words for a network failure, the SQL's own error redacted, and the code logged", async () => {
    vi.stubEnv('ANSWER_SURFACE_DATABASE', 'REPORTING');
    vi.stubEnv('ANSWER_SURFACE_SCHEMAS', 'marts');
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const run = async (error: Error) =>
      (await executeCheckDataAvailability({ question: 'q', candidate_tables: ['DIM_CUSTOMERS'] }, { runShow: fakeRunShow({ objects: error }).fn, catalogScope: resolveCatalogScope(undefined, true) })).data;
    const network = new Error('Network error. Could not reach Snowflake at xy12345.us-east-1.snowflakecomputing.com', { cause: Object.assign(new Error('ECONNRESET'), { code: 'ECONNRESET' }) });
    expect(await run(network)).toEqual({ verdict: 'error', matched: [], missing: [], error: QUERY_FAILED_MESSAGE });
    const missing = new Error("SQL compilation error: Schema 'REPORTING.MARTS' does not exist or not authorized for account 'XY12345'.", {
      cause: Object.assign(new Error('missing'), { sqlState: '02000', code: '002003' }),
    });
    expect((await run(missing)).error).toBe("SQL compilation error: Schema 'REPORTING.MARTS' does not exist or not authorized for account '[redacted]'.");
    expect(logged.mock.calls).toEqual([
      ['[check_data_availability] catalog listing failed: code ECONNRESET'],
      ['[check_data_availability] catalog listing failed: SQLSTATE 02000'],
    ]);
    logged.mockRestore();
  });

  it('stops, with no verdict and no draft, when the run is stopped during SHOW OBJECTS', async () => {
    vi.stubEnv('ANSWER_SURFACE_DATABASE', 'REPORTING');
    vi.stubEnv('ANSWER_SURFACE_SCHEMAS', 'marts');
    const insert = fakeInsert();
    await expect(
      executeCheckDataAvailability(
        { question: 'q', concepts: ['nothing like it'] },
        { userId: 'u1', runId: 'r1', runShow: fakeRunShow({ objects: new QueryTimeoutError('aborted', 60_000) }).fn, insertDraft: insert.fn, catalogScope: resolveCatalogScope(undefined, true) },
      ),
    ).rejects.toBeInstanceOf(QueryTimeoutError);
    expect(insert.calls).toHaveLength(0);
  });

  it('gives an error verdict when SHOW OBJECTS times out and the run is not stopped', async () => {
    vi.stubEnv('ANSWER_SURFACE_DATABASE', 'REPORTING');
    vi.stubEnv('ANSWER_SURFACE_SCHEMAS', 'marts');
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const insert = fakeInsert();
    const { data } = await executeCheckDataAvailability(
      { question: 'q', candidate_tables: ['DIM_CUSTOMERS'] },
      { userId: 'u1', runId: 'r1', runShow: fakeRunShow({ objects: new QueryTimeoutError('timeout', 60_000) }).fn, insertDraft: insert.fn, catalogScope: resolveCatalogScope(undefined, true) },
    );
    expect(data.verdict).toBe('error');
    expect(insert.calls).toHaveLength(0);
    logged.mockRestore();
  });

  // A catalog saved before the save rule, a Snowflake connection's settings or the env can hold such a name.
  it.each([
    ['database', { source: 'org-config' as const, database: 'REPORTING; DROP TABLE users; --', schemas: ['marts'] }, 'catalog.answerSurface'],
    ['schema', { source: 'org-config' as const, database: 'REPORTING', schemas: ['marts', "sales' OR '1'='1"] }, 'catalog.answerSurface'],
    ['env schema', { schemas: ['marts', 'sales-2'] }, 'ANSWER_SURFACE_DATABASE / ANSWER_SURFACE_SCHEMAS'],
  ])('sends no SHOW, gives an error verdict, and logs where it is set, when a %s name is not a Snowflake name', async (_, names, namesFrom) => {
    vi.stubEnv('ANSWER_SURFACE_DATABASE', 'REPORTING');
    vi.stubEnv('ANSWER_SURFACE_SCHEMAS', 'marts');
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const runShow = fakeRunShow({});
    const insert = fakeInsert();
    const { data } = await executeCheckDataAvailability(
      { question: 'q', concepts: ['nothing like it'] },
      { userId: 'u1', runId: 'r1', runShow: runShow.fn, insertDraft: insert.fn, catalogScope: { ...resolveCatalogScope(undefined, true), ...names } },
    );
    expect(runShow.calls).toEqual([]);
    expect(data).toEqual({ verdict: 'error', matched: [], missing: [], error: QUERY_FAILED_MESSAGE });
    expect(insert.calls).toHaveLength(0);
    const logs = [...warned.mock.calls, ...logged.mock.calls].flat().join('\n');
    expect(warned).toHaveBeenCalledWith(`[check_data_availability] SHOW OBJECTS not sent: the database or a schema set in ${namesFrom} is not a Snowflake name`);
    expect(logs).not.toMatch(/DROP|OR '1'|sales-2/);
    warned.mockRestore();
    logged.mockRestore();
  });

  // From review: Snowflake takes $ in an unquoted name, as assertObjectName does.
  it('sends SHOW for a database and schema with $ in them', async () => {
    vi.stubEnv('ANSWER_SURFACE_DATABASE', 'REPORTING');
    vi.stubEnv('ANSWER_SURFACE_SCHEMAS', 'marts');
    const runShow = fakeRunShow({});
    const { data } = await executeCheckDataAvailability(
      { question: 'q', candidate_tables: ['DIM_CUSTOMERS'] },
      { runShow: runShow.fn, insertDraft: fakeInsert().fn, catalogScope: { ...resolveCatalogScope(undefined, true), database: 'MY$DB', schemas: ['MY$SCHEMA'] } },
    );
    expect(data.verdict).not.toBe('error');
    expect(runShow.calls[0]).toBe('SHOW OBJECTS IN SCHEMA MY$DB.MY$SCHEMA');
  });
});

// ===========================================================================
// Behavior 9 — column evidence is gathered per configured schema via
// `SHOW COLUMNS IN SCHEMA <db>.<schema>` (D24), one call per schema rather than
// a single whole-database call (which risks Snowflake's 10,000-row SHOW cap and
// scans excluded schemas before any client-side filter). Matching still spans
// all configured schemas, filtered to the requested candidates.
// ===========================================================================
describe('executeCheckDataAvailability — per-schema SHOW COLUMNS (behavior 9)', () => {
  it('issues one SHOW COLUMNS call per configured schema, each scoped IN SCHEMA, and matches across schemas', async () => {
    vi.stubEnv('ANSWER_SURFACE_DATABASE', 'REPORTING');
    vi.stubEnv('ANSWER_SURFACE_SCHEMAS', 'marts,sales,marketing');

    const runShow = fakeRunShow({
      objects: [
        { name: 'DIM_A', schema_name: 'MARTS', kind: 'TABLE' },
        { name: 'DIM_B', schema_name: 'SALES', kind: 'TABLE' },
        { name: 'DIM_C', schema_name: 'MARKETING', kind: 'TABLE' },
        // present in the schema but never requested — must be filtered out of matched[].
        { name: 'DIM_OTHER', schema_name: 'MARTS', kind: 'TABLE' },
      ],
      columns: [
        { table_name: 'DIM_A', schema_name: 'MARTS', column_name: 'A1' },
        { table_name: 'DIM_B', schema_name: 'SALES', column_name: 'B1' },
        { table_name: 'DIM_C', schema_name: 'MARKETING', column_name: 'C1' },
        { table_name: 'DIM_OTHER', schema_name: 'MARTS', column_name: 'O1' },
      ],
    });

    const { data } = await executeCheckDataAvailability(
      { question: 'q', candidate_tables: ['DIM_A', 'DIM_B', 'DIM_C'] },
      { userId: 'u1', runId: 'r1', runShow: runShow.fn, insertDraft: fakeInsert().fn, catalogScope: resolveCatalogScope(undefined, true) },
    );

    // One SHOW COLUMNS call per configured schema (IN SCHEMA <db>.<schema>) —
    // not a single whole-database call, and not a per-candidate loop.
    const columnCalls = runShow.calls.filter((s) => s.trim().toUpperCase().startsWith('SHOW COLUMNS'));
    expect(columnCalls).toHaveLength(CONFIG.schemas.length);
    // Each configured schema is targeted exactly once, scoped via IN SCHEMA.
    for (const schema of CONFIG.schemas) {
      expect(columnCalls).toContain(`SHOW COLUMNS IN SCHEMA ${CONFIG.database}.${schema}`);
    }

    // matched[] is scoped to the requested candidates only, not every object in the schema.
    const matchedTables = data.matched.map((m) => m.table).sort();
    expect(matchedTables).toEqual(['DIM_A', 'DIM_B', 'DIM_C']);
    expect(matchedTables).not.toContain('DIM_OTHER');
  });
});

// ===========================================================================
// Behavior 10 — SHOW SEMANTIC VIEWS failing independently of a successful
// SHOW OBJECTS surfaces as enrichment_degraded, NOT an error verdict (D17/D23).
// ===========================================================================
describe('executeCheckDataAvailability — degraded enrichment (behavior 10)', () => {
  it('flags enrichment_degraded when SHOW SEMANTIC VIEWS throws but SHOW OBJECTS succeeds', async () => {
    vi.stubEnv('ANSWER_SURFACE_DATABASE', 'REPORTING');
    vi.stubEnv('ANSWER_SURFACE_SCHEMAS', 'marts,sales,marketing');

    const runShow = fakeRunShow({
      objects: [{ name: 'DIM_CUSTOMERS', schema_name: 'MARTS', kind: 'TABLE' }],
      semanticViews: new Error('SQL compilation error: insufficient privileges on semantic views'),
    });

    const { data } = await executeCheckDataAvailability(
      { question: 'q', candidate_tables: ['DIM_CUSTOMERS'] },
      { userId: 'u1', runId: 'r1', runShow: runShow.fn, insertDraft: fakeInsert().fn, catalogScope: resolveCatalogScope(undefined, true) },
    );

    expect(data.verdict).toBe('available'); // not coerced into 'error'
    expect(data.enrichment_degraded).toBe(true);
    expect(data.degraded_reasons).toEqual(['SHOW SEMANTIC VIEWS failed: semantic views were not checked.']);
  });

  // A degraded check's draft must not file "Not available" as fact.
  it('drafts a request that says the check was incomplete, and why, when SHOW COLUMNS fails', async () => {
    vi.stubEnv('ANSWER_SURFACE_DATABASE', 'REPORTING');
    vi.stubEnv('ANSWER_SURFACE_SCHEMAS', 'marts,sales,marketing');
    const runShow = fakeRunShow({
      objects: [{ name: 'DIM_CUSTOMERS', schema_name: 'MARTS', kind: 'TABLE' }],
      columns: new Error('SQL access control error: insufficient privileges for user "SVC_READER" on account xy12345'),
    });
    const insert = fakeInsert();

    const { data } = await executeCheckDataAvailability(
      { question: 'weather data for our users', concepts: ['weather data'] },
      { userId: 'u1', runId: 'r1', runShow: runShow.fn, insertDraft: insert.fn, catalogScope: resolveCatalogScope(undefined, true) },
    );

    const reason = 'SHOW COLUMNS failed: no column names or comments were checked.';
    expect(data).toMatchObject({ verdict: 'unavailable', enrichment_degraded: true, degraded_reasons: [reason] });
    const description = data.data_team_request?.description ?? '';
    expect(description).toContain(
      [
        '**The check was incomplete**',
        'Part of the prod marts catalog was not read, so some of what is listed below as not found may already exist. Check for it before building anything new:',
        `- ${reason}`,
        '',
        '**Not found in prod marts (the check was incomplete)**',
      ].join('\n'),
    );
    expect(description).not.toContain('**Not available in prod marts**');
    // The persisted draft is the one returned; the driver's text (user, account) reaches neither.
    expect(insert.calls[0].description).toBe(description);
    expect(JSON.stringify(data)).not.toMatch(/SVC_READER|xy12345/);
  });
});

// ===========================================================================
// Snowflake returns at most 10,000 rows for a SHOW and drops the
// rest without an error. A schema's SHOW that fills the cap may have been cut:
// the verdict is degraded and degraded_reasons names the SHOW; one row fewer
// is the whole schema.
// ===========================================================================
describe('executeCheckDataAvailability — a SHOW at Snowflake\'s 10,000-row cap', () => {
  const filler = {
    objects: (i: number): Row => ({ name: `T_${i}`, schema_name: 'MARTS', kind: 'TABLE' }),
    semanticViews: (i: number): Row => ({ name: `SV_${i}`, schema_name: 'MARTS' }),
    columns: (i: number): Row => ({ table_name: 'DIM_CUSTOMERS', schema_name: 'MARTS', column_name: `C_${i}` }),
  };
  const COMMAND = { objects: 'SHOW OBJECTS', semanticViews: 'SHOW SEMANTIC VIEWS', columns: 'SHOW COLUMNS' } as const;

  /** DIM_CUSTOMERS in MARTS, and `n` rows of the `slot` SHOW in MARTS (DIM_CUSTOMERS among them for SHOW OBJECTS). */
  function check(slot: keyof typeof filler, n: number) {
    vi.stubEnv('ANSWER_SURFACE_DATABASE', 'REPORTING');
    vi.stubEnv('ANSWER_SURFACE_SCHEMAS', 'marts,sales,marketing');
    const customers: Row = { name: 'DIM_CUSTOMERS', schema_name: 'MARTS', kind: 'TABLE' };
    const rows = Array.from({ length: n }, (_, i) => filler[slot](i));
    if (slot === 'objects') rows[0] = customers;
    const runShow = fakeRunShow({ objects: [customers], [slot]: rows });
    return executeCheckDataAvailability(
      { question: 'ad spend by keyword', candidate_tables: ['DIM_CUSTOMERS'], concepts: ['ad spend by keyword'] },
      { userId: 'u1', runId: 'r1', runShow: runShow.fn, insertDraft: fakeInsert().fn, catalogScope: resolveCatalogScope(undefined, true) },
    );
  }

  it.each(['columns', 'objects', 'semanticViews'] as const)('degrades the verdict, naming the SHOW, when %s returns 10,000 rows for a schema', async (slot) => {
    const { data } = await check(slot, 10_000);
    // The verdict on the rows read stands (not an error), flagged as provisional, with the SHOW that was cut.
    expect(data).toMatchObject({ verdict: 'partial', matched: [{ table: 'DIM_CUSTOMERS' }], missing: [{ concept_or_table: 'ad spend by keyword' }], enrichment_degraded: true });
    const reason = `\`${COMMAND[slot]} IN SCHEMA REPORTING.marts\` returned 10,000 rows, the most Snowflake returns for a SHOW: anything past them was not checked.`;
    expect(data.degraded_reasons).toEqual([reason]);
    // The drafted request says the check was cut, and where.
    expect(data.data_team_request?.description).toContain(`**The check was incomplete**`);
    expect(data.data_team_request?.description).toContain(`- ${reason}`);
    expect(data.data_team_request?.description).toContain('**Not found in prod marts (the check was incomplete)**');
    expect(data.data_team_request?.description).not.toContain('**Not available in prod marts**');
  });

  it.each(['columns', 'objects', 'semanticViews'] as const)('is not degraded when %s returns 9,999 rows for a schema', async (slot) => {
    const { data } = await check(slot, 9_999);
    expect(data).toMatchObject({ verdict: 'partial', matched: [{ table: 'DIM_CUSTOMERS' }] });
    expect(data).not.toHaveProperty('enrichment_degraded');
    expect(data).not.toHaveProperty('degraded_reasons');
    expect(data.data_team_request?.description).toContain('**Not available in prod marts**');
    expect(data.data_team_request?.description).not.toContain('incomplete');
  });

  // A SHOW that then fails on a later schema threw its rows away, the cut ones too: only the failure is named.
  it.each(['columns', 'semanticViews'] as const)('names only the failure when %s fills the cap for one schema and fails on the next', async (slot) => {
    vi.stubEnv('ANSWER_SURFACE_DATABASE', 'REPORTING');
    vi.stubEnv('ANSWER_SURFACE_SCHEMAS', 'marts,sales,marketing');
    const customers: Row = { name: 'DIM_CUSTOMERS', schema_name: 'MARTS', kind: 'TABLE' };
    const fake = fakeRunShow({ objects: [customers], [slot]: Array.from({ length: 10_000 }, (_, i) => filler[slot](i)) });
    const runShow = async (sql: string) => {
      if (sql === `${COMMAND[slot]} IN SCHEMA REPORTING.sales`) throw new Error('boom');
      return fake.fn(sql);
    };
    const { data } = await executeCheckDataAvailability(
      { question: 'ad spend by keyword', concepts: ['ad spend by keyword'] },
      { userId: 'u1', runId: 'r1', runShow, insertDraft: fakeInsert().fn, catalogScope: resolveCatalogScope(undefined, true) },
    );
    const failed = { columns: 'SHOW COLUMNS failed: no column names or comments were checked.', semanticViews: 'SHOW SEMANTIC VIEWS failed: semantic views were not checked.' }[slot];
    expect(data).toMatchObject({ enrichment_degraded: true, degraded_reasons: [failed] });
    expect(data.data_team_request?.description).not.toContain('10,000');
  });
});

// ===========================================================================
// Behavior 11 — input validation bounds (D25/D30).
// ===========================================================================
describe('checkDataAvailabilitySchema — input validation (behavior 11)', () => {
  it('rejects an empty question (.min(1))', () => {
    expect(() => checkDataAvailabilitySchema.parse({ question: '', concepts: ['x'] })).toThrow();
  });

  it('rejects a question over 2000 chars (.max(2000))', () => {
    expect(() =>
      checkDataAvailabilitySchema.parse({ question: 'a'.repeat(2001), concepts: ['x'] }),
    ).toThrow();
  });

  it('rejects when both candidate_tables and concepts are omitted (.refine)', () => {
    expect(() => checkDataAvailabilitySchema.parse({ question: 'valid' })).toThrow();
  });

  it('rejects an empty candidate_tables array (treated as equivalent to omitted)', () => {
    expect(() =>
      checkDataAvailabilitySchema.parse({ question: 'valid', candidate_tables: [] }),
    ).toThrow();
  });

  it('rejects a 21st candidate_tables entry (.max(20))', () => {
    expect(() =>
      checkDataAvailabilitySchema.parse({
        question: 'valid',
        candidate_tables: Array.from({ length: 21 }, (_, i) => `t${i}`),
      }),
    ).toThrow();
  });

  it('rejects a 21st concepts entry (.max(20))', () => {
    expect(() =>
      checkDataAvailabilitySchema.parse({
        question: 'valid',
        concepts: Array.from({ length: 21 }, (_, i) => `c${i}`),
      }),
    ).toThrow();
  });

  it('accepts a valid input with at least one candidate table', () => {
    const parsed = checkDataAvailabilitySchema.parse({
      question: 'valid',
      candidate_tables: ['dim_customers'],
    });
    expect(parsed.question).toBe('valid');
  });
});

// ===========================================================================
// Behavior 12 — marts config missing → fails closed with a clear config error
// (symmetric to Task 3's LINEAR_DATA_TEAM_KEY test).
// ===========================================================================
describe('executeCheckDataAvailability — missing config (behavior 12)', () => {
  it('throws a clear config error and makes no Snowflake call when ANSWER_SURFACE_DATABASE is unset', async () => {
    vi.stubEnv('ANSWER_SURFACE_DATABASE', '');
    vi.stubEnv('ANSWER_SURFACE_SCHEMAS', 'marts,sales');

    await expect(
      executeCheckDataAvailability(
        { question: 'q', candidate_tables: ['DIM_CUSTOMERS'] },
        { userId: 'u1', runId: 'r1', runShow: forbiddenRunShow(), insertDraft: fakeInsert().fn, catalogScope: resolveCatalogScope(undefined, true) },
      ),
    ).rejects.toThrow(/ANSWER_SURFACE/);
  });

  it('throws a clear config error when ANSWER_SURFACE_SCHEMAS is unset', async () => {
    vi.stubEnv('ANSWER_SURFACE_DATABASE', 'REPORTING');
    vi.stubEnv('ANSWER_SURFACE_SCHEMAS', '');

    await expect(
      executeCheckDataAvailability(
        { question: 'q', candidate_tables: ['DIM_CUSTOMERS'] },
        { userId: 'u1', runId: 'r1', runShow: forbiddenRunShow(), insertDraft: fakeInsert().fn, catalogScope: resolveCatalogScope(undefined, true) },
      ),
    ).rejects.toThrow(/ANSWER_SURFACE/);
  });
});

// ===========================================================================
// Concepts also match ignoring separators, then with metrics-doc
// synonyms, both on whole words.
// ===========================================================================
describe('synonymNeedles', () => {
  const SYNONYMS = [['ARR', 'Annual Recurring Revenue'], ['DAU', 'Daily Active Users']];

  it('swaps an acronym in the concept for its long form, as padded words', () => {
    expect(synonymNeedles('ARR by plan', SYNONYMS)).toEqual([' ANNUAL RECURRING REVENUE BY PLAN ']);
  });

  it('swaps a long form in the concept for its acronym', () => {
    expect(synonymNeedles('daily active users by country', SYNONYMS)).toEqual([' DAU BY COUNTRY ']);
  });

  it('gives nothing for a concept that holds no synonym', () => {
    expect(synonymNeedles('carrier costs', SYNONYMS)).toEqual([]);
  });
});

describe('buildVerdict — separator-insensitive and synonym concept matching', () => {
  const SYNONYMS = [['ARR', 'Annual Recurring Revenue'], ['DAU', 'Daily Active Users']];
  const catalog = emptyCatalog({
    objects: [
      { name: 'CUBE_ACCOUNTS_DAILY', schema_name: 'MARTS', kind: 'VIEW' },
      { name: 'DIM_CARRIERS', schema_name: 'MARTS', kind: 'TABLE' },
    ],
    columns: [{ table_name: 'CUBE_ACCOUNTS_DAILY', schema_name: 'MARTS', column_name: 'METRIC_ARR' }],
  });

  it('matches a concept through a synonym when the concept itself matches nothing, and says which', () => {
    const result = buildVerdict({ question: 'q', concepts: ['annual recurring revenue'] }, catalog, CONFIG, { synonyms: SYNONYMS });
    expect(result.verdict).toBe('available');
    expect(result.matched).toEqual([{ table: 'CUBE_ACCOUNTS_DAILY', matched_on: 'annual recurring revenue', matched_via: 'ARR', kind: 'view' }]);
  });

  it('matches a synonym only on whole words', () => {
    const carriers = emptyCatalog({ objects: [{ name: 'DIM_CARRIERS', schema_name: 'MARTS', kind: 'TABLE' }] });
    const result = buildVerdict({ question: 'q', concepts: ['annual recurring revenue'] }, carriers, CONFIG, { synonyms: SYNONYMS });
    expect(result.verdict).toBe('unavailable');
  });

  it('matches a concept written with spaces against an underscored column, before trying synonyms', () => {
    const channels = emptyCatalog({
      objects: [{ name: 'DIM_USERS', schema_name: 'MARTS', kind: 'TABLE' }],
      columns: [{ table_name: 'DIM_USERS', schema_name: 'MARTS', column_name: 'ACQUISITION_CHANNEL' }],
    });
    const result = buildVerdict({ question: 'q', concepts: ['acquisition channel'] }, channels, CONFIG, { synonyms: SYNONYMS });
    expect(result.matched).toEqual([{ table: 'DIM_USERS', matched_on: 'acquisition channel', kind: 'table' }]);
  });

  it('does not match one metric against a sibling the doc lists in the same heading', () => {
    const synonyms = metricsDocSynonyms('#### 4.2 Active Users (DAU / WAU / MAU)');
    const mauOnly = emptyCatalog({ objects: [{ name: 'FACT_MAU_MONTHLY', schema_name: 'MARTS', kind: 'TABLE' }] });
    const result = buildVerdict({ question: 'q', concepts: ['DAU'] }, mauOnly, CONFIG, { synonyms });
    expect(result.verdict).toBe('unavailable');
  });

  it('matches a concept written with spaces only on whole words', () => {
    const loads = emptyCatalog({ objects: [{ name: 'FACT_LOAD_SPENDING', schema_name: 'MARTS', kind: 'TABLE' }] });
    const result = buildVerdict({ question: 'q', concepts: ['ad spend'] }, loads, CONFIG, { synonyms: SYNONYMS });
    expect(result.verdict).toBe('unavailable');
  });

  it('keeps the plain substring match, with no matched_via, when the concept matches as written', () => {
    const result = buildVerdict({ question: 'q', concepts: ['arr'] }, catalog, CONFIG, { synonyms: SYNONYMS });
    expect(result.matched).toEqual([{ table: 'DIM_CARRIERS', matched_on: 'arr', kind: 'table' }]);
  });
});

// ===========================================================================
// With a dbt manifest, "not in marts but upstream" is told apart
// from "doesn't exist".
// ===========================================================================
const MANIFEST = parseDbtManifest(
  JSON.stringify({
    nodes: {
      'model.p.int_web_sessions': {
        resource_type: 'model',
        name: 'int_web_sessions',
        database: 'INTERMEDIATE',
        schema: 'WEB',
        fqn: ['p', 'intermediate', 'int_web_sessions'],
        config: { materialized: 'table' },
        columns: { session_source: { name: 'session_source', description: 'UTM source of the session' } },
      },
      'model.p.stg_ads': {
        resource_type: 'model',
        name: 'stg_ads',
        database: 'PROD_STAGING',
        schema: 'ADS',
        fqn: ['p', 'staging', 'stg_ads'],
        description: 'Ad clicks by keyword',
        config: { materialized: 'ephemeral' },
      },
      'model.p.dim_widgets': {
        resource_type: 'model',
        name: 'dim_widgets',
        database: 'reporting',
        schema: 'marts',
        fqn: ['p', 'marts', 'dim_widgets'],
        config: { materialized: 'table' },
      },
    },
  }),
);
const WEB_SESSIONS = { model: 'int_web_sessions', relation: 'INTERMEDIATE.WEB.int_web_sessions', materialized: 'table' };

describe('buildVerdict — upstream dbt models', () => {
  const webSessions = () => buildVerdict({ question: 'web sessions', concepts: ['web sessions'] }, emptyCatalog(), CONFIG, { manifest: MANIFEST });

  it('is upstream_only when every missing concept is in a model outside marts, naming the model', () => {
    const result = webSessions();
    expect(result.verdict).toBe('upstream_only');
    expect(result.missing).toEqual([{ concept_or_table: 'web sessions', reason: UPSTREAM_REASON, upstream: [WEB_SESSIONS] }]);
  });

  it('drafts a request for an upstream_only verdict that names the upstream model', () => {
    expect(webSessions().draft?.description).toContain('Upstream: `int_web_sessions` (INTERMEDIATE.WEB.int_web_sessions, table).');
  });

  it('says in the draft that the manifest was checked, instead of the prod-marts-only caveat', () => {
    const description = webSessions().draft?.description;
    expect(description).toContain(DBT_CHECKED_NOTE);
    expect(description).not.toContain(DBT_NOT_CHECKED_CAVEAT);
  });

  it('finds a missing candidate table upstream by model name', () => {
    const result = buildVerdict({ question: 'q', candidate_tables: ['int_web_sessions'] }, emptyCatalog(), CONFIG, { manifest: MANIFEST });
    expect(result.verdict).toBe('upstream_only');
    expect(result.missing[0].upstream).toEqual([WEB_SESSIONS]);
  });

  it('finds a concept in an upstream model description or column', () => {
    const result = buildVerdict({ question: 'q', concepts: ['keyword', 'utm source'] }, emptyCatalog(), CONFIG, { manifest: MANIFEST });
    expect(result.missing.map((m) => m.upstream?.map((u) => u.model))).toEqual([['stg_ads'], ['int_web_sessions']]);
  });

  it('finds a model upstream whose name, description and columns hold every word of the concept', () => {
    const result = buildVerdict({ question: 'q', concepts: ['session sources by web'] }, emptyCatalog(), CONFIG, { manifest: MANIFEST });
    expect(result.missing[0].upstream).toEqual([WEB_SESSIONS]);
  });

  it('needs every word of the concept for that looser upstream match', () => {
    const result = buildVerdict({ question: 'q', concepts: ['web sessions by device'] }, emptyCatalog(), CONFIG, { manifest: MANIFEST });
    expect(result.missing[0].upstream).toBeUndefined();
  });

  it('finds a one-word plural concept upstream by its singular, through the all-words match', () => {
    // "sessions" is not in "int_session_starts" as written: only the all-words match (singular "session" from "sessions") finds it.
    const manifest = parseDbtManifest(
      JSON.stringify({ nodes: { 'model.p.int_session_starts': { resource_type: 'model', name: 'int_session_starts', database: 'INTERMEDIATE', schema: 'WEB', fqn: ['p', 'int_session_starts'] } } }),
    );
    const result = buildVerdict({ question: 'q', concepts: ['sessions'] }, emptyCatalog(), CONFIG, { manifest });
    expect(result.missing[0].upstream?.map((u) => u.model)).toEqual(['int_session_starts']);
  });

  it('does not find a concept upstream inside a longer word of a model name', () => {
    const manifest = parseDbtManifest(
      JSON.stringify({ nodes: { 'model.p.stg_carriers': { resource_type: 'model', name: 'stg_carriers', database: 'PROD_STAGING', schema: 'OPS', fqn: ['p', 'stg_carriers'] } } }),
    );
    const result = buildVerdict({ question: 'q', concepts: ['ARR'] }, emptyCatalog(), CONFIG, { manifest });
    expect(result.verdict).toBe('unavailable');
  });

  it('needs whole words, not word starts, for the all-words upstream match', () => {
    const manifest = parseDbtManifest(
      JSON.stringify({
        nodes: {
          'model.p.stg_flights': {
            resource_type: 'model',
            name: 'stg_flights',
            database: 'PROD_STAGING',
            schema: 'OPS',
            fqn: ['p', 'stg_flights'],
            columns: { arrival_time: { name: 'arrival_time' }, plan_id: { name: 'plan_id' } },
          },
        },
      }),
    );
    const result = buildVerdict({ question: 'q', concepts: ['ARR by plan'] }, emptyCatalog(), CONFIG, { manifest });
    expect(result.verdict).toBe('unavailable');
  });

  it.each([
    ['customer address', 'dim_customer_addresses'],
    ['business status', 'int_business_statuses'],
  ])('matches "%s" against the "es" plural in %s for the all-words upstream match', (concept, name) => {
    const manifest = parseDbtManifest(
      JSON.stringify({ nodes: { [`model.p.${name}`]: { resource_type: 'model', name, database: 'INTERMEDIATE', schema: 'CORE', fqn: ['p', name] } } }),
    );
    const result = buildVerdict({ question: 'q', concepts: [concept] }, emptyCatalog(), CONFIG, { manifest });
    expect(result.missing[0].upstream?.map((u) => u.model)).toEqual([name]);
  });

  it('matches a singular concept word against its plural in a model for the all-words upstream match', () => {
    const result = buildVerdict({ question: 'q', concepts: ['web session'] }, emptyCatalog(), CONFIG, { manifest: MANIFEST });
    expect(result.missing[0].upstream).toEqual([WEB_SESSIONS]);
  });

  it('is unavailable when one missing item exists nowhere', () => {
    const result = buildVerdict({ question: 'q', concepts: ['web sessions', 'weather'] }, emptyCatalog(), CONFIG, { manifest: MANIFEST });
    expect(result.verdict).toBe('unavailable');
  });

  it('still names the upstream model of a missing item in an unavailable verdict', () => {
    const result = buildVerdict({ question: 'q', concepts: ['web sessions', 'weather'] }, emptyCatalog(), CONFIG, { manifest: MANIFEST });
    expect(result.missing.map((m) => [m.concept_or_table, m.upstream?.length ?? 0])).toEqual([
      ['web sessions', 1],
      ['weather', 0],
    ]);
  });

  it('stays partial when part is in marts, with the upstream model on the missing part', () => {
    const catalog = emptyCatalog({ objects: [{ name: 'DIM_CUSTOMERS', schema_name: 'MARTS', kind: 'TABLE' }] });
    const result = buildVerdict({ question: 'q', candidate_tables: ['DIM_CUSTOMERS'], concepts: ['web sessions'] }, catalog, CONFIG, { manifest: MANIFEST });
    expect(result.verdict).toBe('partial');
    expect(result.missing[0].upstream).toEqual([WEB_SESSIONS]);
  });

  it('does not count a model the manifest builds into a marts schema as upstream', () => {
    const result = buildVerdict({ question: 'q', candidate_tables: ['dim_widgets'] }, emptyCatalog(), CONFIG, { manifest: MANIFEST });
    expect(result.verdict).toBe('unavailable');
    expect(result.missing[0]).toEqual({ concept_or_table: 'dim_widgets', reason: 'Not found in the prod marts catalog.' });
  });

  it('keeps the prod-marts-only caveat without a manifest', () => {
    const result = buildVerdict({ question: 'q', concepts: ['web sessions'] }, emptyCatalog(), CONFIG);
    expect(result.verdict).toBe('unavailable');
    expect(result.draft?.description).toContain(DBT_NOT_CHECKED_CAVEAT);
  });
});

// A degraded check's draft says it was incomplete, even with no reason to name.
describe('buildVerdict — a degraded check', () => {
  it('drafts a degraded verdict with no named reason as incomplete all the same', () => {
    const result = buildVerdict({ question: 'q', concepts: ['web sessions'] }, emptyCatalog({ enrichmentDegraded: true }), CONFIG);
    expect(result.draft?.description).toContain('**The check was incomplete**');
    expect(result.draft?.description).toContain('- Part of the catalog lookup failed or was cut short.');
    expect(result.draft?.description).toContain('**Not found in prod marts (the check was incomplete)**');
    expect(result.draft?.description).not.toContain('**Not available in prod marts**');
  });
});

describe('executeCheckDataAvailability — synonyms and the dbt manifest', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const MARTS_SCOPE: CatalogScope = {
    source: 'org-config',
    database: 'REPORTING',
    schemas: ['marts'],
    defaultDatabase: 'REPORTING',
    defaultSchema: 'MARTS',
    excludeSchemas: [],
    excludeSchemaPrefixes: [],
    dbtOnlyLayers: [],
  };
  const run = (args: Parameters<typeof executeCheckDataAvailability>[0], extra: Partial<Parameters<typeof executeCheckDataAvailability>[1]>, objects: Row[] = []) =>
    executeCheckDataAvailability(args, { runShow: fakeRunShow({ objects }).fn, catalogScope: MARTS_SCOPE, ...extra });

  it('reads the manifest only when something is missing', async () => {
    const manifest = vi.fn(async () => MANIFEST);
    const { data } = await run({ question: 'q', candidate_tables: ['DIM_CUSTOMERS'] }, { manifest }, [{ name: 'DIM_CUSTOMERS', schema_name: 'MARTS', kind: 'TABLE' }]);
    expect(data.verdict).toBe('available');
    expect(manifest).not.toHaveBeenCalled();
    expect('upstream_checked' in data).toBe(false);
  });

  it('returns upstream_only, with upstream_checked, from the manifest', async () => {
    const { data } = await run({ question: 'q', concepts: ['web sessions'] }, { manifest: async () => MANIFEST });
    expect(data).toMatchObject({ verdict: 'upstream_only', upstream_checked: true });
  });

  const unreadable = async (): Promise<never> => Promise.reject(new Error('GitHub API error 403'));

  it('answers from prod marts alone, with upstream_checked: false, when the manifest cannot be read', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { data } = await run({ question: 'q', concepts: ['web sessions'] }, { manifest: unreadable });
    expect(data).toMatchObject({ verdict: 'unavailable', upstream_checked: false });
  });

  it('logs why the manifest could not be read', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await run({ question: 'q', concepts: ['web sessions'] }, { manifest: unreadable });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('GitHub API error 403'));
  });

  it('asks for no synonyms when there are no concepts', async () => {
    const synonyms = vi.fn(async (): Promise<string[][]> => []);
    await run({ question: 'q', candidate_tables: ['X'] }, { synonyms });
    expect(synonyms).not.toHaveBeenCalled();
  });

  it('carries on without synonyms when they cannot be read', async () => {
    const synonyms = vi.fn(async (): Promise<string[][]> => Promise.reject(new Error('no metrics doc')));
    const { data } = await run({ question: 'q', concepts: ['revenue'] }, { synonyms }, [{ name: 'FACT_REVENUE', schema_name: 'MARTS', kind: 'TABLE' }]);
    expect(synonyms).toHaveBeenCalledTimes(1);
    expect(data.verdict).toBe('available');
  });

  it('matches a concept through the synonyms it is given', async () => {
    const { data } = await run(
      { question: 'q', concepts: ['annual recurring revenue'] },
      { synonyms: async () => [['ARR', 'Annual Recurring Revenue']] },
      [{ name: 'FACT_ARR_DAILY', schema_name: 'MARTS', kind: 'TABLE' }],
    );
    expect(data.matched).toEqual([{ table: 'FACT_ARR_DAILY', matched_on: 'annual recurring revenue', matched_via: 'ARR', kind: 'table' }]);
  });
});

// ===========================================================================
// Another engine's default connection: the catalog from the
// adapter's listTables / describeTable, and each matched table's freshness.
// ===========================================================================
describe('executeCheckDataAvailability — on another engine', () => {
  const SURFACE: CatalogScope = {
    source: 'org-config',
    database: 'app',
    schemas: ['marts'],
    defaultDatabase: 'app',
    defaultSchema: '',
    excludeSchemas: [],
    excludeSchemaPrefixes: [],
    dbtOnlyLayers: [],
  };
  const col = (name: string, type: string, comment?: string): ColumnInfo => ({ name, type, nullable: true, ...(comment && { comment }) });
  const TABLES: Array<TableInfo & { columns: ColumnInfo[] }> = [
    { schema: 'marts', name: 'orders', kind: 'TABLE', description: 'One row per order', columns: [col('id', 'integer'), col('ordered_at', 'timestamp with time zone'), col('shipped_on', 'date')] },
    { schema: 'marts', name: 'customers', kind: 'VIEW', columns: [col('id', 'integer'), col('acquisition_channel', 'text', 'utm source')] },
    { schema: 'staging', name: 'raw_orders', kind: 'TABLE', columns: [col('loaded_at', 'timestamp')] },
  ];

  function fakeClient(options: { tables?: typeof TABLES; latest?: unknown; query?: (sql: string) => Promise<QueryResult>; describe?: (ref: TableRef) => Promise<TableDescription>; list?: () => Promise<TableInfo[]> } = {}) {
    const tables = options.tables ?? TABLES;
    const queries: Array<{ sql: string; maxRows: number; timeoutMs: number; signal?: AbortSignal }> = [];
    const described: string[] = [];
    const client: AdapterCatalog['client'] = {
      listTables: vi.fn(options.list ?? (async () => tables.map(({ columns: _c, ...t }) => t))),
      describeTable: vi.fn(
        options.describe ??
          (async (ref: TableRef) => {
            described.push(`${ref.schema}.${ref.name}`);
            const t = tables.find((x) => x.schema === ref.schema && x.name === ref.name)!;
            return { table: ref, kind: t.kind, columns: t.columns };
          }),
      ),
      runQuery: vi.fn(async (sql: string, opts) => {
        queries.push({ sql, maxRows: opts.maxRows, timeoutMs: opts.timeoutMs, ...(opts.signal && { signal: opts.signal }) });
        if (options.query) return options.query(sql);
        return { columns: ['latest'], rows: [{ latest: (options.latest ?? '2026-11-27T09:30:00.000Z') as string }], truncated: false, usage: { durationMs: 1 } };
      }),
    };
    return { client, queries, described };
  }

  const on = (client: AdapterCatalog['client'], extra: Partial<AdapterCatalog> = {}, insert = fakeInsert()) => ({
    adapter: { client, type: 'postgres' as const, dialect: 'postgres' as const, deadline: { timeoutMs: 60_000 }, ...extra },
    catalogScope: SURFACE,
    insertDraft: insert.fn,
    userId: 'u1',
    runId: 'r1',
  });

  it("reports a matched table's freshness from its first date or timestamp column, qualified by schema", async () => {
    const { client, queries } = fakeClient();
    const { data } = await executeCheckDataAvailability({ question: 'orders last week', candidate_tables: ['marts.orders'] }, on(client));
    expect(data).toEqual({
      verdict: 'available',
      matched: [
        {
          table: 'marts.orders',
          matched_on: 'marts.orders',
          kind: 'table',
          description: 'One row per order',
          freshness: { column: 'ordered_at', latest: '2026-11-27T09:30:00.000Z' },
        },
      ],
      missing: [],
    });
    // One MAX() over the quoted names, one row, the metadata deadline.
    expect(queries).toEqual([{ sql: 'SELECT MAX("ordered_at") AS latest FROM "marts"."orders"', maxRows: 1, timeoutMs: expect.any(Number) }]);
    expect(queries[0].timeoutMs).toBeLessThanOrEqual(60_000);
  });

  it('reads only the answer-surface schemas, case-insensitively, and never runs a Snowflake SHOW', async () => {
    const { client } = fakeClient();
    const { data } = await executeCheckDataAvailability(
      { question: 'q', candidate_tables: ['raw_orders', 'orders'] },
      { ...on(client), catalogScope: { ...SURFACE, schemas: ['MARTS'] }, runShow: forbiddenRunShow() },
    );
    expect(data.verdict).toBe('partial');
    expect(data.matched.map((m) => m.table)).toEqual(['marts.orders']);
    expect(data.missing.map((m) => m.concept_or_table)).toEqual(['raw_orders']);
    expect(data.data_team_request?.draft_id).toBe('draft-uuid-1');
  });

  it('matches concepts on column names and comments from describeTable, and gives a table without a date column no freshness', async () => {
    const { client, queries, described } = fakeClient();
    const { data } = await executeCheckDataAvailability({ question: 'q', concepts: ['utm source'] }, on(client));
    expect(data).toMatchObject({ verdict: 'available', matched: [{ table: 'marts.customers', matched_on: 'utm source', kind: 'view' }] });
    expect(data.matched[0]).not.toHaveProperty('freshness');
    expect(queries).toEqual([]);
    // Each surface table described once, the staging one never.
    expect(described.sort()).toEqual(['marts.customers', 'marts.orders']);
  });

  it('describes no columns for concepts that match table names or descriptions, only the matched table for its freshness', async () => {
    const { client, described } = fakeClient();
    const { data } = await executeCheckDataAvailability({ question: 'q', concepts: ['one row per order'] }, on(client));
    expect(data).toMatchObject({ verdict: 'available', matched: [{ table: 'marts.orders', freshness: { column: 'ordered_at' } }] });
    expect(described).toEqual(['marts.orders']);
  });

  it('describes nothing for candidate tables beyond the matched ones it reads freshness for', async () => {
    const { client, described } = fakeClient();
    await executeCheckDataAvailability({ question: 'q', candidate_tables: ['orders'] }, on(client));
    expect(described).toEqual(['marts.orders']);
  });

  it('says in plain words when the freshness query fails, never the driver text, and keeps the verdict', async () => {
    const { client } = fakeClient({ query: async () => Promise.reject(new Error('permission denied for table orders; password=hunter2')) });
    const { data } = await executeCheckDataAvailability({ question: 'q', candidate_tables: ['orders'] }, on(client));
    expect(data.verdict).toBe('available');
    expect(data.matched[0].freshness).toEqual({ column: 'ordered_at', error: 'Not read: the query failed.' });
    expect(JSON.stringify(data)).not.toContain('hunter2');
  });

  it('says a freshness query timed out', async () => {
    const { client } = fakeClient({ query: async () => Promise.reject(new QueryTimeoutError('timeout', 1000)) });
    const { data } = await executeCheckDataAvailability({ question: 'q', candidate_tables: ['orders'] }, on(client));
    expect(data.matched[0].freshness).toEqual({ column: 'ordered_at', error: 'Not read: the query timed out.' });
  });

  // A MAX() reads the customer's table, unlike the lookups.
  it("runs each freshness query, and only those, through the run's query log", async () => {
    const { client, queries } = fakeClient();
    const logged: string[] = [];
    const queryLog: AdapterCatalog['queryLog'] = async (sql, run) => (logged.push(sql), run());
    const { data } = await executeCheckDataAvailability({ question: 'q', candidate_tables: ['orders', 'customers'] }, on(client, { queryLog }));
    expect(data.matched[0].freshness).toEqual({ column: 'ordered_at', latest: '2026-11-27T09:30:00.000Z' });
    expect(logged).toEqual(['SELECT MAX("ordered_at") AS latest FROM "marts"."orders"']);
    expect(queries.map((q) => q.sql)).toEqual(logged);
  });

  it("says a freshness query was refused by the org's warehouse limit, tries no more, and keeps the verdict", async () => {
    const message = 'Your organization has run 1,000 warehouse queries in the last hour, its limit of 1,000 an hour. Try again in a few minutes.';
    const two = [TABLES[0], { ...TABLES[0], name: 'refunds' }];
    const { client, queries } = fakeClient({ tables: two });
    const queryLog = vi.fn<NonNullable<AdapterCatalog['queryLog']>>(async () => Promise.reject(new WarehouseLimitError('warehouseQueriesPerHour', message)));
    const { data } = await executeCheckDataAvailability({ question: 'q', candidate_tables: ['orders', 'refunds'] }, on(client, { queryLog }));
    expect(data.verdict).toBe('available');
    expect(data.matched.map((m) => m.freshness)).toEqual([
      { column: 'ordered_at', error: `Not read: ${message}` },
      { column: 'ordered_at', error: `Not read: ${message}` },
    ]);
    expect(queryLog).toHaveBeenCalledTimes(1);
    expect(queries).toEqual([]);
  });

  it('reports a null latest for an empty table', async () => {
    const { client } = fakeClient({ query: async () => ({ columns: ['latest'], rows: [{ latest: null }], truncated: false, usage: { durationMs: 1 } }) });
    const { data } = await executeCheckDataAvailability({ question: 'q', candidate_tables: ['orders'] }, on(client));
    expect(data.matched[0].freshness).toEqual({ column: 'ordered_at', latest: null });
  });

  it('reads freshness for at most MAX_FRESHNESS_TABLES matched tables', async () => {
    const many = Array.from({ length: MAX_FRESHNESS_TABLES + 2 }, (_, i) => ({ schema: 'marts', name: `t${i}`, kind: 'TABLE' as const, columns: [col('day', 'date')] }));
    const { client, queries } = fakeClient({ tables: many });
    const { data } = await executeCheckDataAvailability({ question: 'q', candidate_tables: many.map((t) => t.name) }, on(client));
    expect(data.matched).toHaveLength(many.length);
    expect(queries).toHaveLength(MAX_FRESHNESS_TABLES);
    expect(data.matched.filter((m) => m.freshness).length).toBe(MAX_FRESHNESS_TABLES);
  });

  it('returns error, drafting nothing, when the tables cannot be listed', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const insert = fakeInsert();
    const { client } = fakeClient({ list: async () => Promise.reject(new Error('connection refused')) });
    const { data } = await executeCheckDataAvailability({ question: 'q', candidate_tables: ['orders'] }, on(client, {}, insert));
    expect(data).toEqual({ verdict: 'error', matched: [], missing: [], error: QUERY_FAILED_MESSAGE });
    expect(insert.calls).toHaveLength(0);
    logged.mockRestore();
  });

  // The result reaches the run's events, which every viewer of the session reads.
  it("never returns a failed listing's host, login or driver text: plain words, and the code is logged", async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failures = [
      Object.assign(new Error('password authentication failed for user "svc_reader" on db-zz.internal:5432'), { code: '28P01' }),
      Object.assign(new Error('connect ECONNREFUSED 10.0.0.7:5432'), { code: 'ECONNREFUSED' }),
    ];
    for (const failure of failures) {
      const { client } = fakeClient({ list: async () => Promise.reject(failure) });
      const { data } = await executeCheckDataAvailability({ question: 'q', candidate_tables: ['orders'] }, on(client));
      expect(data).toEqual({ verdict: 'error', matched: [], missing: [], error: QUERY_FAILED_MESSAGE });
    }
    expect(logged.mock.calls).toEqual([
      ['[check_data_availability] catalog listing failed: SQLSTATE 28P01'],
      ['[check_data_availability] catalog listing failed: code ECONNREFUSED'],
    ]);
    logged.mockRestore();
  });

  it("keeps the engine's own error for the listing readable, without the user it names", async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const denied = Object.assign(new Error('permission denied for schema marts: user "svc_reader"'), { code: '42501' });
    const { client } = fakeClient({ list: async () => Promise.reject(denied) });
    const { data } = await executeCheckDataAvailability({ question: 'q', candidate_tables: ['orders'] }, on(client));
    expect(data.error).toBe('permission denied for schema marts: user "[redacted]"');
    expect(logged).toHaveBeenCalledWith('[check_data_availability] catalog listing failed: SQLSTATE 42501');
    logged.mockRestore();
  });

  it('flags enrichment_degraded when a table cannot be described', async () => {
    const { client } = fakeClient({ describe: async (ref) => (ref.name === 'customers' ? Promise.reject(new Error('no access')) : { table: ref, columns: [col('ordered_at', 'date')] }) });
    const { data } = await executeCheckDataAvailability({ question: 'q', concepts: ['utm source'] }, on(client));
    expect(data).toMatchObject({ verdict: 'unavailable', enrichment_degraded: true });
    // The draft says the check was incomplete.
    expect(data.data_team_request?.description).toContain('**Not found in prod marts (the check was incomplete)**');
  });

  it('flags enrichment_degraded when a matched table cannot be described for its freshness', async () => {
    const { client, queries } = fakeClient({ describe: async () => Promise.reject(new Error('no access')) });
    const { data } = await executeCheckDataAvailability({ question: 'q', candidate_tables: ['orders'] }, on(client));
    expect(data).toMatchObject({ verdict: 'available', matched: [{ table: 'marts.orders' }], enrichment_degraded: true });
    expect(data.matched[0]).not.toHaveProperty('freshness');
    expect(queries).toEqual([]);
  });

  it('flags enrichment_degraded, and describes no more, once the describe budget is spent', async () => {
    let t = 0;
    const { client, described } = fakeClient();
    // Each call to now() moves the clock past the budget.
    const { data } = await executeCheckDataAvailability({ question: 'q', concepts: ['utm source'] }, on(client, { now: () => (t += 61_000) }));
    expect(data.enrichment_degraded).toBe(true);
    expect(described).toEqual([]);
  });

  it('stops, filing no draft, when the run is stopped during a lookup', async () => {
    const insert = fakeInsert();
    const run = new AbortController();
    const { client } = fakeClient({
      describe: async () => {
        run.abort();
        throw new QueryTimeoutError('aborted', 60_000);
      },
    });
    await expect(executeCheckDataAvailability({ question: 'q', concepts: ['nothing like it'] }, on(client, { deadline: { timeoutMs: 60_000, signal: run.signal } }, insert))).rejects.toBeInstanceOf(QueryTimeoutError);
    expect(insert.calls).toHaveLength(0);
  });

  it('stops, with no verdict and no draft, when the run is stopped during the listing', async () => {
    const insert = fakeInsert();
    const run = new AbortController();
    const { client } = fakeClient({
      list: async () => {
        run.abort();
        throw new QueryTimeoutError('aborted', 60_000);
      },
    });
    await expect(executeCheckDataAvailability({ question: 'q', concepts: ['nothing like it'] }, on(client, { deadline: { timeoutMs: 60_000, signal: run.signal } }, insert))).rejects.toBeInstanceOf(QueryTimeoutError);
    expect(insert.calls).toHaveLength(0);
  });

  it('stops, with no verdict and no draft, when the run signal is aborted even if listTables throws a plain error', async () => {
    const insert = fakeInsert();
    const run = new AbortController();
    const boom = new Error('connection reset');
    const { client } = fakeClient({
      list: async () => {
        run.abort();
        throw boom;
      },
    });
    await expect(executeCheckDataAvailability({ question: 'q', concepts: ['nothing like it'] }, on(client, { deadline: { timeoutMs: 60_000, signal: run.signal } }, insert))).rejects.toBe(boom);
    expect(insert.calls).toHaveLength(0);
  });

  it('gives an error verdict when the listing times out and the run is not stopped', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const insert = fakeInsert();
    const { client } = fakeClient({ list: async () => Promise.reject(new QueryTimeoutError('timeout', 60_000)) });
    const { data } = await executeCheckDataAvailability({ question: 'q', candidate_tables: ['orders'] }, on(client, {}, insert));
    expect(data.verdict).toBe('error');
    expect(insert.calls).toHaveLength(0);
    logged.mockRestore();
  });

  it("quotes each part of a BigQuery table's name, project included, and matches it by its full name", async () => {
    const tables = [{ catalog: 'bigquery-public-data', schema: 'samples', name: 'events', kind: 'TABLE' as const, columns: [col('ts', 'TIMESTAMP')] }];
    const { client, queries } = fakeClient({ tables });
    const { data } = await executeCheckDataAvailability(
      { question: 'q', candidate_tables: ['bigquery-public-data.samples.events'] },
      { ...on(client, { dialect: 'bigquery' }), catalogScope: { ...SURFACE, database: 'my-billing', schemas: ['samples'] } },
    );
    expect(data.matched).toMatchObject([{ table: 'bigquery-public-data.samples.events', freshness: { column: 'ts' } }]);
    expect(queries[0].sql).toBe('SELECT MAX(`ts`) AS latest FROM `bigquery-public-data`.`samples`.`events`');
  });

  describe('with a same-named table in two surface schemas', () => {
    const TWO: typeof TABLES = [
      { schema: 'marts', name: 'orders', kind: 'TABLE', columns: [col('id', 'integer'), col('ordered_at', 'timestamp')] },
      { schema: 'finance', name: 'orders', kind: 'TABLE', columns: [col('id', 'integer'), col('booked_on', 'date'), col('gl_account', 'text', 'general ledger account')] },
    ];
    const BOTH = { ...SURFACE, schemas: ['marts', 'finance'] };

    it('matches a qualified candidate to the table of its schema, and reads that one\'s freshness', async () => {
      for (const candidate of ['finance.orders', 'app.finance.orders', 'FINANCE.ORDERS']) {
        const { client, queries } = fakeClient({ tables: TWO });
        const { data } = await executeCheckDataAvailability({ question: 'q', candidate_tables: [candidate] }, { ...on(client), catalogScope: BOTH });
        expect(data.matched, candidate).toMatchObject([{ table: 'finance.orders', freshness: { column: 'booked_on' } }]);
        expect(queries.map((q) => q.sql), candidate).toEqual(['SELECT MAX("booked_on") AS latest FROM "finance"."orders"']);
      }
    });

    it('does not match a qualified candidate to a same-named table of another surface schema', async () => {
      for (const candidate of ['finance.orders', 'app.finance.orders']) {
        const { client, queries } = fakeClient({ tables: TWO.filter((t) => t.schema === 'marts') });
        const { data } = await executeCheckDataAvailability({ question: 'q', candidate_tables: [candidate] }, { ...on(client), catalogScope: BOTH });
        expect(data, candidate).toMatchObject({ verdict: 'unavailable', matched: [], missing: [{ concept_or_table: candidate }] });
        expect(queries, candidate).toEqual([]);
      }
    });

    it('matches a concept found in a column to the table that has the column', async () => {
      const { client } = fakeClient({ tables: TWO });
      const { data } = await executeCheckDataAvailability({ question: 'q', concepts: ['general ledger'] }, { ...on(client), catalogScope: BOTH });
      expect(data.matched).toMatchObject([{ table: 'finance.orders', matched_on: 'general ledger', freshness: { column: 'booked_on' } }]);
    });
  });

  describe('with the same dataset.table in two BigQuery projects', () => {
    // The configured datasets [other.shared, shared], listed in that order: the billing project's comes second.
    const PROJECTS: typeof TABLES = [
      { catalog: 'other', schema: 'shared', name: 'events', kind: 'TABLE', columns: [col('id', 'INT64'), col('other_ts', 'TIMESTAMP')] },
      { catalog: 'proj', schema: 'shared', name: 'events', kind: 'TABLE', columns: [col('proj_ts', 'TIMESTAMP'), col('gl', 'STRING', 'general ledger account')] },
    ];
    const SHARED = { ...SURFACE, database: 'proj', schemas: ['shared'] };
    const bq = (client: AdapterCatalog['client']) => ({ ...on(client, { dialect: 'bigquery' }), catalogScope: SHARED });
    const describeIn = async (ref: TableRef) => ({ table: ref, columns: PROJECTS.find((t) => t.catalog === ref.catalog && t.schema === ref.schema && t.name === ref.name)!.columns });

    it("matches a full name to that project's table, and reads that one's freshness", async () => {
      const { client, queries } = fakeClient({ tables: PROJECTS, describe: describeIn });
      const { data } = await executeCheckDataAvailability({ question: 'q', candidate_tables: ['proj.shared.events'] }, bq(client));
      expect(data.matched).toMatchObject([{ table: 'proj.shared.events', freshness: { column: 'proj_ts' } }]);
      expect(queries.map((q) => q.sql)).toEqual(['SELECT MAX(`proj_ts`) AS latest FROM `proj`.`shared`.`events`']);
    });

    it('keeps both tables when both are asked for', async () => {
      const { client } = fakeClient({ tables: PROJECTS, describe: describeIn });
      const { data } = await executeCheckDataAvailability({ question: 'q', candidate_tables: ['other.shared.events', 'proj.shared.events'] }, bq(client));
      expect(data.matched.map((m) => [m.table, m.matched_on])).toEqual([
        ['other.shared.events', 'other.shared.events'],
        ['proj.shared.events', 'proj.shared.events'],
      ]);
    });

    it("does not give the billing project's name to another project's table", async () => {
      const { client, queries } = fakeClient({ tables: PROJECTS.filter((t) => t.catalog === 'other'), describe: describeIn });
      const { data } = await executeCheckDataAvailability({ question: 'q', candidate_tables: ['proj.shared.events'] }, bq(client));
      expect(data).toMatchObject({ verdict: 'unavailable', matched: [], missing: [{ concept_or_table: 'proj.shared.events' }] });
      expect(queries).toEqual([]);
    });

    it("matches a concept found in a column to that column's project", async () => {
      const { client } = fakeClient({ tables: PROJECTS, describe: describeIn });
      const { data } = await executeCheckDataAvailability({ question: 'q', concepts: ['general ledger'] }, bq(client));
      expect(data.matched).toMatchObject([{ table: 'proj.shared.events', matched_on: 'general ledger', freshness: { column: 'proj_ts' } }]);
    });
  });
});

describe('freshnessColumn', () => {
  const c = (type: string, name = type) => ({ name, type, nullable: true });
  it("takes the first date or timestamp column in any engine's words", () => {
    for (const type of ['date', 'timestamp without time zone', 'timestamptz', 'DATETIME', 'Nullable(DateTime64(3))', 'TIMESTAMP_NTZ', 'Date32', 'TIMESTAMP']) {
      expect(freshnessColumn([c('integer'), c(type, 'when')]), type).toBe('when');
    }
  });
  it('skips intervals, times, text and arrays of dates', () => {
    expect(freshnessColumn([c('interval'), c('time without time zone'), c('text'), c('Array(Date)'), c('date[]'), c('ARRAY<DATE>')])).toBeUndefined();
  });
  it("skips BigQuery ranges and a STRUCT's fields, which BigQuery lists as parent.child", () => {
    expect(
      freshnessColumn([
        c('RANGE<DATE>', 'valid'),
        c('STRUCT<ts TIMESTAMP>', 'meta'),
        c('TIMESTAMP', 'meta.ts'),
        c('ARRAY<STRUCT<at DATETIME>>', 'events'),
        c('DATETIME', 'events.at'),
        c('TIMESTAMP', 'created_at'),
      ]),
    ).toBe('created_at');
  });
});
