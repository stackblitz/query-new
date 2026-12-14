import type { BigQueryOptions } from '@google-cloud/bigquery';
import { describe, expect, it } from 'vitest';
import { parseOrgConfigFiles } from '@/lib/org-config/loader';
import { createBigQueryAdapter, defaultBigQueryClientFactory, type BigQueryClientFactory } from '@/lib/warehouse/adapters/bigquery';
import { RunConnections, runConnectionList } from '@/lib/warehouse/run-connections';
import { ALL_CONNECTOR_TYPES } from './registry';
import { analyticsSystemPrompt } from '../prompts/chat';
import { snowflakeTools } from '../tools/snowflake';
import { withConnectionTools } from '../tools/connections';
import { snowflakeConnector } from './snowflake';

/**
 * An org whose only connection is BigQuery (W.9), its datasets entry
 * a public dataset in another project than the billing one
 * ("bigquery-public-data.samples"), end to end through the agent's SQL tools:
 * the tool text and prompt, list_tables, describe_table and run_sql, over the
 * real @google-cloud/bigquery client against goccy/bigquery-emulator. Runs only
 * with BIGQUERY_EMULATOR_TESTS=1; start the emulator yourself on its own port,
 * with this suite's fixture (two projects):
 *   bigquery-emulator --host=127.0.0.1 --port=9071 --grpc-port=9072 --project=qn-billing \
 *     --data-from-yaml=src/lib/warehouse/adapters/__fixtures__/bigquery-emulator-public.yaml
 * and run with BIGQUERY_PUBLIC_EMULATOR_URL=http://127.0.0.1:9071 and, as for
 * adapters/bigquery.db.test.ts, env -u GOOGLE_APPLICATION_CREDENTIALS -u
 * GOOGLE_CLOUD_PROJECT -u CLOUDSDK_CONFIG GCE_METADATA_HOST=127.0.0.1:1, so
 * nothing real is contacted.
 *
 * The emulator can't show the dry run's statement type, the bytes cap or
 * table descriptions (adapters/bigquery.test.ts fakes them): the read-only
 * guard is shown refusing before anything is sent.
 */

const URL = process.env.BIGQUERY_PUBLIC_EMULATOR_URL ?? 'http://127.0.0.1:9071';
// Only parsed by the adapter, never signed with: emulatorClient drops it.
const SECRETS = {
  credentials: JSON.stringify({ type: 'service_account', client_email: 'qn-reader@qn-billing.iam.gserviceaccount.com', private_key: 'not-a-key' }),
};
// As in adapters/bigquery.db.test.ts: an auth client that adds no header and fetches no token.
const noAuth = { getRequestHeaders: async () => new Headers() } as unknown as BigQueryOptions['authClient'];
const emulatorClient: BigQueryClientFactory = (options) => defaultBigQueryClientFactory({ ...options, credentials: undefined, authClient: noAuth });

const ORG_YAML = `connections:
  public:
    type: bigquery
    label: Public data
    default: true
    projectId: qn-billing
    location: US
    datasets: [bigquery-public-data.samples]
    auth: { mode: service-account-json, secretRef: secret:BQ_KEY }
`;

describe.runIf(process.env.BIGQUERY_EMULATOR_TESTS === '1')('a BigQuery-only org querying a public dataset in another project', () => {
  const cfg = parseOrgConfigFiles({ orgYaml: ORG_YAML });
  const [entry] = cfg.org.connections ? Object.values(cfg.org.connections) : [];
  const adapter = createBigQueryAdapter({ apiEndpoint: URL, createClient: emulatorClient });
  const list = runConnectionList(cfg.org);

  function tools() {
    // What loadRunConnections does with the stored settings and resolved secret (sql-connections.db.test.ts runs that path).
    const { type: _type, label: _label, default: _default, description: _description, enabled: _enabled, ...settings } = entry as Record<string, unknown>;
    const connections = new RunConnections(list, {
      defaultSnowflake: null,
      connectSnowflake: async () => null,
      connectOther: async () => adapter.connect(adapter.settingsSchema.parse(settings), SECRETS),
    });
    const ctx = { connectors: {} as never, connections };
    return { connections, call: (name: string, input: Record<string, unknown>) => snowflakeConnector.execute(name, input, ctx) };
  }

  it('tells the agent it is BigQuery, and where the data is', () => {
    expect(list).toEqual([{ id: 'public', label: 'Public data', type: 'bigquery', dialect: 'bigquery', default: true, scope: ['bigquery-public-data.samples'] }]);
    const runSql = withConnectionTools(snowflakeTools, list).find((t) => t.name === 'run_sql')!;
    expect(runSql.description).toMatch(/^Execute a read-only SQL query against BigQuery\./);
    expect(runSql.input_schema.properties).not.toHaveProperty('connection');
    const prompt = analyticsSystemPrompt(cfg, new Set([...ALL_CONNECTOR_TYPES].filter((c) => c !== 'scoping')));
    expect(prompt).toContain('The database is BigQuery: write every query in its dialect. Answers from: `bigquery-public-data.samples`.');
    expect(prompt).not.toMatch(/snowflake/i);
  });

  it('lists, describes and queries the public dataset from the billing project, capped and guarded', async () => {
    const { connections, call } = tools();
    try {
      const listed = await call('list_tables', {});
      expect(listed).toMatchObject({
        type: 'data',
        data: { tables: [{ table_name: 'shakespeare', table_schema: 'samples', table_catalog: 'bigquery-public-data', object_type: 'TABLE' }], count: 1 },
        // One project: named once, as for Snowflake's database.
        modelData: { database: 'bigquery-public-data', tables: [{ table_name: 'shakespeare' }] },
      });

      for (const table of ['bigquery-public-data.samples.shakespeare', '`bigquery-public-data.samples.shakespeare`', 'samples.shakespeare', 'shakespeare']) {
        const described = await call('describe_table', { table });
        // The emulator returns no table description (adapters/bigquery.test.ts fakes one).
        expect(described, table).toMatchObject({ type: 'data', data: { table, object_type: 'TABLE' } });
        expect((described as { data: { columns: { column_name: string; data_type: string }[] } }).data.columns.map((c) => `${c.column_name} ${c.data_type}`)).toEqual([
          'word STRING',
          'word_count INT64',
          'corpus STRING',
          'corpus_date INT64',
        ]);
      }

      const sql = 'SELECT corpus, SUM(word_count) AS words FROM `bigquery-public-data.samples.shakespeare` GROUP BY corpus ORDER BY words DESC';
      const top = await call('run_sql', { sql, limit: 2 });
      expect(top).toMatchObject({
        type: 'data',
        data: { columns: ['corpus', 'words'], rows: [{ corpus: 'romeoandjuliet', words: 138 }, { corpus: 'hamlet', words: 38 }], row_count: 2, truncated: true },
      });
      expect((top as { data: object }).data).not.toHaveProperty('connection');
      expect(await call('run_sql', { sql })).toMatchObject({ data: { row_count: 3 } });

      // The refusal is ours, so the agent reads it as it is.
      expect(await call('run_sql', { sql: 'DELETE FROM `bigquery-public-data.samples.shakespeare` WHERE TRUE' })).toEqual({ type: 'error', error: expect.stringMatching(/^Only one read-only statement is allowed: /) });
      expect(await call('run_sql', { sql: 'SELECT COUNT(*) AS n FROM `bigquery-public-data.samples.shakespeare`' })).toMatchObject({ data: { rows: [{ n: 7 }] } });
    } finally {
      await connections.close();
    }
  });
});
