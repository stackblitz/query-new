import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConnectionType } from '../settings';
import { CONNECTION_FORMS, formValuesToSettings, initialFormValues, settingsToFormValues, type ConnectionFormDefinition, type FormValues, type PastedConnection } from '.';

// What the admin still types after a paste: every required field of each engine, for the parse's values to override.
const REST: { [T in ConnectionType]: FormValues } = {
  snowflake: { account: 'other-account', username: 'SVC_QUERY', warehouse: 'WH', database: 'DB', schema: 'S', 'auth.mode': 'pat', 'auth.secretRef': 'secret:DB_FINANCE_TOKEN' },
  postgres: { host: 'other.example.com', database: 'other', user: 'other', schemas: ['public'], 'auth.secretRef': 'secret:DB_APP_PASSWORD' },
  redshift: { host: 'other.example.com', user: 'other', schemas: ['public'], 'auth.secretRef': 'secret:DB_RS_PASSWORD' },
  mysql: { host: 'other.example.com', databases: ['other'], user: 'other', 'auth.secretRef': 'secret:DB_MY_PASSWORD' },
  databricks: { host: 'other.cloud.databricks.com', httpPath: '/sql/1.0/warehouses/0', catalog: 'main', schemas: ['analytics'], 'auth.mode': 'pat', 'auth.clientId': 'other', 'auth.secretRef': 'secret:DB_LAKE_TOKEN' },
  bigquery: { projectId: 'other-project', location: 'US', datasets: ['marts'], 'auth.secretRef': 'secret:DB_MARKETING_KEY' },
  clickhouse: { url: 'https://other.example.com:8443', databases: ['default'], username: 'other', 'auth.secretRef': 'secret:DB_EVENTS_PASSWORD' },
  spreadsheet: { sheetRef: 'secret:DB_SALES_SHEET' },
  motherduck: { database: 'analytics', 'auth.secretRef': 'secret:DB_DUCKS_TOKEN' },
};

const KEY_FILE = JSON.stringify(
  {
    type: 'service_account',
    project_id: 'acme-analytics',
    private_key_id: 'abc123',
    private_key: '-----BEGIN PRIVATE KEY-----\nMIIEv...\n-----END PRIVATE KEY-----\n',
    client_email: 'query-reader@acme-analytics.iam.gserviceaccount.com',
    client_id: '1234567890',
    token_uri: 'https://oauth2.googleapis.com/token',
  },
  null,
  2,
);

type Case = [ConnectionType, string, PastedConnection];

const PARSED: Case[] = [
  // postgres:// and postgresql:// URLs.
  ['postgres', 'postgres://reader:s3cr%40t@db.example.com:6543/app?sslmode=require', { values: { host: 'db.example.com', port: 6543, database: 'app', user: 'reader', 'ssl.mode': 'require' }, secret: 's3cr@t' }],
  ['postgres', 'postgresql://alex:AbC123dEf@ep-cool-darkness-123456.us-east-2.aws.neon.tech/neondb?sslmode=require&channel_binding=require', { values: { host: 'ep-cool-darkness-123456.us-east-2.aws.neon.tech', database: 'neondb', user: 'alex', 'ssl.mode': 'require' }, secret: 'AbC123dEf' }],
  // Supabase's copy button keeps a placeholder for the password: not a secret.
  ['postgres', 'postgresql://postgres:[YOUR-PASSWORD]@db.abcdefghijklmnop.supabase.co:5432/postgres', { values: { host: 'db.abcdefghijklmnop.supabase.co', port: 5432, database: 'postgres', user: 'postgres' } }],
  // sslmode=verify-ca or prefer keep the form's verify-full; disable is what was asked.
  ['postgres', ' postgres://reader@10.0.0.5/app?sslmode=verify-ca \n', { values: { host: '10.0.0.5', database: 'app', user: 'reader' } }],
  // JDBC properties after the path aren't a database name.
  ['postgres', 'jdbc:postgresql://db.example.com/app;password=Sup3rSecret', { values: { host: 'db.example.com' } }],
  // An @ in a user or password parameter is the value's own.
  ['postgres', 'jdbc:postgresql://db.example.com/app?user=me@corp&password=p@ss', { values: { host: 'db.example.com', database: 'app' } }],
  ['postgres', 'jdbc:postgresql://db.example.com/app;user=me@corp;password=p@ss', { values: { host: 'db.example.com' } }],
  ['postgres', 'postgres://reader@db.internal:5432/app?sslmode=disable', { values: { host: 'db.internal', port: 5432, database: 'app', user: 'reader', 'ssl.mode': 'disable' } }],
  // mysql:// URLs, and mariadb:// for the flavor.
  ['mysql', 'mysql://reader:pw@db.example.com:3307/app?ssl-mode=VERIFY_IDENTITY', { values: { host: 'db.example.com', port: 3307, databases: ['app'], user: 'reader', 'ssl.mode': 'verify-full' }, secret: 'pw' }],
  ['mysql', 'mysql://u1:pscale_pw_abc@aws.connect.psdb.cloud/mydb?sslaccept=strict', { values: { host: 'aws.connect.psdb.cloud', databases: ['mydb'], user: 'u1' }, secret: 'pscale_pw_abc' }],
  ['mysql', 'jdbc:mariadb://reader@maria.example.com/shop?sslMode=required', { values: { flavor: 'mariadb', host: 'maria.example.com', databases: ['shop'], user: 'reader', 'ssl.mode': 'require' } }],
  // Redshift cluster and Serverless endpoints, as the console shows them, and its JDBC URL.
  ['redshift', 'analytics.abc123xyz.us-east-1.redshift.amazonaws.com:5439/dev', { values: { host: 'analytics.abc123xyz.us-east-1.redshift.amazonaws.com', port: 5439, database: 'dev' } }],
  ['redshift', 'default-workgroup.123456789012.us-east-1.redshift-serverless.amazonaws.com:5439/dev', { values: { host: 'default-workgroup.123456789012.us-east-1.redshift-serverless.amazonaws.com', port: 5439, database: 'dev' } }],
  ['redshift', 'analytics.abc123xyz.eu-west-1.redshift.amazonaws.com', { values: { host: 'analytics.abc123xyz.eu-west-1.redshift.amazonaws.com' } }],
  ['redshift', 'jdbc:redshift://analytics.abc123xyz.us-east-1.redshift.amazonaws.com:5439/prod', { values: { host: 'analytics.abc123xyz.us-east-1.redshift.amazonaws.com', port: 5439, database: 'prod' } }],
  // AWS's documented JDBC 2.x URL, its properties after the database or in the query, and bare.
  ['redshift', 'jdbc:redshift://examplecluster.abc123xyz789.us-west-2.redshift.amazonaws.com:5439/dev;UID=amazon;PWD=Sup3rSecret', { values: { host: 'examplecluster.abc123xyz789.us-west-2.redshift.amazonaws.com', port: 5439, database: 'dev', user: 'amazon' }, secret: 'Sup3rSecret' }],
  ['redshift', 'jdbc:redshift://examplecluster.abc123xyz789.us-west-2.redshift.amazonaws.com:5439/dev;UID=me@corp;PWD=Sup3r@Secret', { values: { host: 'examplecluster.abc123xyz789.us-west-2.redshift.amazonaws.com', port: 5439, database: 'dev', user: 'me@corp' }, secret: 'Sup3r@Secret' }],
  ['redshift', 'analytics.abc123xyz.us-east-1.redshift.amazonaws.com:5439/dev;uid=amazon;pwd=Sup3rSecret', { values: { host: 'analytics.abc123xyz.us-east-1.redshift.amazonaws.com', port: 5439, database: 'dev', user: 'amazon' }, secret: 'Sup3rSecret' }],
  ['redshift', 'jdbc:redshift://analytics.abc123xyz.us-east-1.redshift.amazonaws.com:5439/dev?ssl=true&UID=amazon&PWD=Sup3r%25Secret', { values: { host: 'analytics.abc123xyz.us-east-1.redshift.amazonaws.com', port: 5439, database: 'dev', user: 'amazon' }, secret: 'Sup3r%Secret' }],
  ['redshift', 'postgres://reader:pw@redshift.acme.internal:5439/prod?sslmode=disable', { values: { host: 'redshift.acme.internal', port: 5439, database: 'prod', user: 'reader' }, secret: 'pw' }],
  // Databricks HTTP paths and JDBC URLs.
  ['databricks', '/sql/1.0/warehouses/1234567890abcdef', { values: { httpPath: '/sql/1.0/warehouses/1234567890abcdef' } }],
  ['databricks', '/sql/1.0/endpoints/abc123', { values: { httpPath: '/sql/1.0/endpoints/abc123' } }],
  [
    'databricks',
    'jdbc:databricks://dbc-1234abcd-5678.cloud.databricks.com:443/default;transportMode=http;ssl=1;AuthMech=3;httpPath=/sql/1.0/warehouses/abc123;UID=token;PWD=dapi0123456789abcdef',
    { values: { host: 'dbc-1234abcd-5678.cloud.databricks.com', httpPath: '/sql/1.0/warehouses/abc123', 'auth.mode': 'pat' }, secret: 'dapi0123456789abcdef' },
  ],
  // The console's copy keeps <personal-access-token>: the mode, not a secret.
  [
    'databricks',
    'jdbc:databricks://adb-123456789.12.azuredatabricks.net:443/default;transportMode=http;ssl=1;httpPath=/sql/1.0/warehouses/abc123;AuthMech=3;UID=token;PWD=<personal-access-token>',
    { values: { host: 'adb-123456789.12.azuredatabricks.net', httpPath: '/sql/1.0/warehouses/abc123', 'auth.mode': 'pat' } },
  ],
  [
    'databricks',
    'jdbc:databricks://dbc-1234abcd-5678.cloud.databricks.com:443;httpPath=/sql/1.0/warehouses/abc123;AuthMech=11;Auth_Flow=1;OAuth2ClientId=sp-client-1;OAuth2Secret=dose0123==;ConnCatalog=main;ConnSchema=analytics',
    {
      values: { host: 'dbc-1234abcd-5678.cloud.databricks.com', httpPath: '/sql/1.0/warehouses/abc123', catalog: 'main', schemas: ['analytics'], 'auth.mode': 'oauth-m2m', 'auth.clientId': 'sp-client-1' },
      secret: 'dose0123==',
    },
  ],
  // AuthMech=11's browser sign-in (Auth_Flow=2) and token passthrough (Auth_Flow=0) aren't a service principal.
  ['databricks', 'jdbc:databricks://dbc-1234abcd-5678.cloud.databricks.com:443;httpPath=/sql/1.0/warehouses/abc123;AuthMech=11;Auth_Flow=2', { values: { host: 'dbc-1234abcd-5678.cloud.databricks.com', httpPath: '/sql/1.0/warehouses/abc123' } }],
  ['databricks', 'jdbc:databricks://dbc-1234abcd-5678.cloud.databricks.com:443;httpPath=/sql/1.0/warehouses/abc123;AuthMech=11;Auth_Flow=0;Auth_AccessToken=eyJSup3rSecret', { values: { host: 'dbc-1234abcd-5678.cloud.databricks.com', httpPath: '/sql/1.0/warehouses/abc123' } }],
  ['databricks', 'jdbc:spark://dbc-1234abcd-5678.cloud.databricks.com:443/default;httpPath=/sql/1.0/warehouses/abc123', { values: { host: 'dbc-1234abcd-5678.cloud.databricks.com', httpPath: '/sql/1.0/warehouses/abc123' } }],
  // A BigQuery service-account key: the whole file is the secret.
  ['bigquery', KEY_FILE, { values: { projectId: 'acme-analytics', 'auth.mode': 'service-account-json' }, secret: KEY_FILE }],
  // ClickHouse's https://host:8443.
  ['clickhouse', 'https://abc123.us-east-1.aws.clickhouse.cloud:8443', { values: { url: 'https://abc123.us-east-1.aws.clickhouse.cloud:8443' } }],
  ['clickhouse', 'https://default:pa%3Ass@abc123.us-east-1.aws.clickhouse.cloud:8443/analytics', { values: { url: 'https://abc123.us-east-1.aws.clickhouse.cloud:8443', username: 'default', databases: ['analytics'] }, secret: 'pa:ss' }],
  ['clickhouse', 'http://ch.internal:8123/?database=events', { values: { url: 'http://ch.internal:8123', databases: ['events'] } }],
  // JDBC properties in ?database= (URLSearchParams splits only on "&"): the name before them, and the password as the secret.
  ['clickhouse', 'https://abc123.us-east-1.aws.clickhouse.cloud:8443/?database=analytics;password=Sup3rSecret', { values: { url: 'https://abc123.us-east-1.aws.clickhouse.cloud:8443', databases: ['analytics'] }, secret: 'Sup3rSecret' }],
  ['clickhouse', 'http://ch.internal:8123/?database=events;ssl=true', { values: { url: 'http://ch.internal:8123', databases: ['events'] } }],
  ['clickhouse', 'https://abc123.us-east-1.aws.clickhouse.cloud:8443/?database=analytics;user=me@corp;password=p@ss', { values: { url: 'https://abc123.us-east-1.aws.clickhouse.cloud:8443', databases: ['analytics'] }, secret: 'p@ss' }],
  ['clickhouse', 'http://ch.internal:8123/?database=user=reader;PASSWORD=Sup3rSecret', { values: { url: 'http://ch.internal:8123' }, secret: 'Sup3rSecret' }],
  // A Snowflake account URL: the account identifier is derived from it.
  ['snowflake', 'https://acme-xy12345.snowflakecomputing.com', { values: { account: 'acme-xy12345' } }],
  ['snowflake', 'https://xy12345.us-east-2.aws.snowflakecomputing.com/console/login#/', { values: { account: 'xy12345.us-east-2.aws' } }],
  ['snowflake', 'acme-xy12345.snowflakecomputing.com', { values: { account: 'acme-xy12345' } }],
  ['snowflake', 'jdbc:snowflake://xy12345.us-east-1.privatelink.snowflakecomputing.com/?user=SVC', { values: { account: 'xy12345.us-east-1.privatelink' } }],
];

const REFUSED: [ConnectionType, string][] = [
  ['postgres', 'db.example.com'],
  ['postgres', 'mysql://reader@db.example.com/app'],
  ['postgres', 'postgres://h1:5432,h2:5432/app'],
  ['postgres', 'postgres://reader:pw@'],
  ['postgres', 'postgres://reader:pw@db.example.com:99999/app'],
  ['mysql', 'postgres://reader@db.example.com/app'],
  ['redshift', 'db.example.com:5439/dev'],
  ['redshift', 'not an endpoint'],
  ['databricks', 'https://dbc-1234abcd-5678.cloud.databricks.com/'],
  ['databricks', 'jdbc:postgresql://db.example.com/app'],
  ['bigquery', 'not json'],
  ['bigquery', '[]'],
  ['bigquery', '{"type":"authorized_user","client_id":"x","client_secret":"y","refresh_token":"z"}'],
  ['bigquery', '{"type":"service_account","project_id":"acme-analytics"}'],
  ['clickhouse', 'abc123.clickhouse.cloud:8443'],
  ['clickhouse', 'clickhouse://abc123.clickhouse.cloud:9440'],
  ['snowflake', 'acme-xy12345'],
  ['snowflake', 'https://app.snowflake.com/us-east-1/xy12345/'],
  ['snowflake', 'https://evil.example.com/acme.snowflakecomputing.com'],
  ['motherduck', 'postgresql://user:token@pg.us-east-1-aws.motherduck.com:5432/analytics'],
  // A password with an unescaped /, ? or # ends the authority early: its head would be the host or port, its tail the path or query.
  ['postgres', 'postgres://reader:12/Pg-Leak@db.example.com/app'],
  ['postgres', 'postgres://reader:12?Pg-Leak@db.example.com/app'],
  ['postgres', 'postgres://reader:12#Pg-Leak@db.example.com/app'],
  ['postgres', 'postgres://reader:pw@db.example.com/app?options=Pg-Leak@x'],
  ['postgres', 'jdbc:postgresql://db.example.com/app;options=Pg-Leak@x'],
  ['mysql', 'mysql://reader:3306/My-Leak@db.example.com/app'],
  ['redshift', 'jdbc:redshift://reader:5439/Rs-Leak@analytics.abc123xyz.us-east-1.redshift.amazonaws.com:5439/dev'],
  ['clickhouse', 'https://reader:8443/Ch-Leak@ch.example.com'],
  ['clickhouse', 'https://ch.example.com:8443/?database=analytics;options=Ch-Leak@x'],
  ['snowflake', 'jdbc:snowflake://acme-xy12345.snowflakecomputing.com/?user=SVC&x=Sf-Leak@y'],
];

// Pastes holding a secret, named up front: a parser that misses it must not put it in values either.
const SECRET_PASTES: [ConnectionType, string, string][] = [
  ['redshift', 'jdbc:redshift://examplecluster.abc123xyz789.us-west-2.redshift.amazonaws.com:5439/dev;UID=amazon;PWD=Sup3rSecret', 'Sup3rSecret'],
  ['redshift', 'analytics.abc123xyz.us-east-1.redshift.amazonaws.com:5439/dev;UID=amazon;PWD=Sup3rSecret', 'Sup3rSecret'],
  ['redshift', 'jdbc:redshift://analytics.abc123xyz.us-east-1.redshift.amazonaws.com:5439/dev?ssl=true;UID=amazon;PWD=Sup3rSecret', 'Sup3rSecret'],
  ['postgres', 'jdbc:postgresql://db.example.com/app;password=Sup3rSecret', 'Sup3rSecret'],
  ['postgres', 'postgres://db.example.com/app;user=reader;password=Sup3rSecret', 'Sup3rSecret'],
  ['mysql', 'jdbc:mysql://db.example.com/app;password=Sup3rSecret', 'Sup3rSecret'],
  ['clickhouse', 'https://abc123.us-east-1.aws.clickhouse.cloud:8443/analytics;password=Sup3rSecret', 'Sup3rSecret'],
  ['clickhouse', 'https://abc123.us-east-1.aws.clickhouse.cloud:8443/?database=analytics;password=Sup3rSecret', 'Sup3rSecret'],
  ['databricks', 'jdbc:databricks://dbc-1234abcd-5678.cloud.databricks.com:443;httpPath=/sql/1.0/warehouses/abc123;AuthMech=11;Auth_Flow=0;Auth_AccessToken=eyJSup3rSecret', 'Sup3rSecret'],
  ['postgres', 'postgres://reader:12/Pg-Leak@db.example.com/app', '12/Pg-Leak'],
  ['clickhouse', 'https://reader:8443/Ch-Leak@ch.example.com', '8443/Ch-Leak'],
];

const formOf = (type: ConnectionType) => CONNECTION_FORMS[type] as ConnectionFormDefinition;

describe('paste parsers', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each(PARSED)('%s reads %j', (type, pasted, expected) => {
    expect(formOf(type).parse(pasted)).toEqual(expected);
  });

  it.each(PARSED)('%s: %j passes formValuesToSettings once the rest is filled in', (type, pasted) => {
    const form = formOf(type);
    const parsed = form.parse(pasted)!;
    // The secret is stored as an org secret and the field holds its reference, as the editor does on save.
    const values = { ...initialFormValues(form), ...REST[type], ...parsed.values };
    const result = formValuesToSettings(form, values);
    expect(result).toMatchObject({ success: true });
    if (!result.success) return;
    // Every pasted value is saved as read.
    const saved = settingsToFormValues(form, result.settings as Record<string, unknown>);
    for (const [key, value] of Object.entries(parsed.values)) expect(saved[key], key).toEqual(value);
  });

  it.each(REFUSED)('%s refuses %j', (type, pasted) => {
    expect(formOf(type).parse(pasted)).toBeNull();
  });

  it('keeps the secret out of the values, and logs nothing', () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) => vi.spyOn(console, method).mockImplementation(() => {}));
    for (const [type, pasted, expected] of PARSED) {
      const parsed = formOf(type).parse(pasted)!;
      if (expected.secret) expect(JSON.stringify(parsed.values), pasted).not.toContain(expected.secret);
    }
    for (const [type, pasted] of REFUSED) formOf(type).parse(pasted);
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  it.each(SECRET_PASTES)('%s keeps the secret in %j out of the values', (type, pasted, secret) => {
    expect(JSON.stringify(formOf(type).parse(pasted)?.values ?? {})).not.toContain(secret);
  });

  it("says what each engine's parser reads, for the paste box; MotherDuck and file uploads offer no box", () => {
    for (const [type, form] of Object.entries(CONNECTION_FORMS)) expect(Boolean(form.pasteHint), type).toBe(type !== 'motherduck' && type !== 'spreadsheet');
  });

  it('only fills fields the form has', () => {
    for (const [type, pasted] of PARSED) {
      const keys = formOf(type).fields.map((f) => f.key);
      for (const key of Object.keys(formOf(type).parse(pasted)!.values)) expect(keys, `${type} ${key}`).toContain(key);
    }
  });
});
