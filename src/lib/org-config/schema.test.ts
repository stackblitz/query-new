import { describe, expect, it } from 'vitest';
import {
  KNOWLEDGE_MAX_CHARS,
  OrgConfigSchema,
  isDeniedEnvSecretName,
  OrgYamlSchema,
  SecretRefSchema,
  SemanticYamlSchema,
  STARTER_QUESTION_MAX_CHARS,
  STARTER_QUESTIONS_MAX,
} from './schema';

describe('OrgConfigSchema', () => {
  it('accepts an empty org and fills every default', () => {
    const config = OrgConfigSchema.parse({});
    expect(config.org.org).toEqual({
      id: 'default',
      allowedEmailDomains: [],
      starterQuestions: [],
      settings: { sessionsDefaultVisibility: 'private', workflowsDefaultVisibility: 'private', dashboardRecertifyAfterDays: 90 },
    });
    expect(config.org.auth.providers).toEqual([]);
    expect(config.org.branding.productName).toBe('query.new');
    expect(config.org.doctrine.defaultWindowDays).toBe(30);
    expect(config.org.warehouse).toBeUndefined();
    expect(config.org.llm).toBeUndefined();
    expect(config.org.integrations).toEqual({});
    expect(config.semantic.cubes).toEqual([]);
    expect(config.knowledge).toBe('');
  });

  it('rejects unknown keys so typos surface', () => {
    const result = OrgYamlSchema.safeParse({ org: { allowedEmailDomain: ['acme.com'] } });
    expect(result.success).toBe(false);
  });

  it('defaults retention to 90 days of query history and 400 of audit log, within bounds', () => {
    expect(OrgConfigSchema.parse({}).org.retention).toEqual({ queryHistoryDays: 90, auditLogDays: 400 });
    expect(OrgYamlSchema.parse({ retention: { queryHistoryDays: 7, auditLogDays: 90 } }).retention).toEqual({ queryHistoryDays: 7, auditLogDays: 90 });
    expect(OrgYamlSchema.parse({ retention: { auditLogDays: 3650 } }).retention).toEqual({ queryHistoryDays: 90, auditLogDays: 3650 });
    for (const retention of [{ queryHistoryDays: 6 }, { queryHistoryDays: 3651 }, { auditLogDays: 89 }, { auditLogDays: 3651 }, { queryHistoryDays: 30.5 }, { keepForever: true }]) {
      expect(OrgYamlSchema.safeParse({ retention }).success, JSON.stringify(retention)).toBe(false);
    }
  });

  it('caps knowledge length', () => {
    expect(OrgConfigSchema.safeParse({ knowledge: 'x'.repeat(KNOWLEDGE_MAX_CHARS) }).success).toBe(true);
    expect(OrgConfigSchema.safeParse({ knowledge: 'x'.repeat(KNOWLEDGE_MAX_CHARS + 1) }).success).toBe(false);
  });
});

describe('SecretRefSchema', () => {
  it.each(['env:SNOWFLAKE_TOKEN', 'secret:okta-client-secret', 'secret:snowflake.key_v2'])('accepts %s', (ref) => {
    expect(SecretRefSchema.safeParse(ref).success).toBe(true);
  });

  it.each(['lin_api_abc123', 'sk-ant-api03-xyz', 'env:', 'vault:FOO', 'env:has space', 'secret:a/b'])(
    'rejects %s',
    (ref) => {
      expect(SecretRefSchema.safeParse(ref).success).toBe(false);
    },
  );

  it('rejects an inline secret in a ref field', () => {
    const result = OrgYamlSchema.safeParse({
      integrations: { linear: { apiKeyRef: 'lin_api_0123456789abcdef' } },
    });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0].path).toEqual(['integrations', 'linear', 'apiKeyRef']);
  });

  it.each([
    'env:DATABASE_URL',
    'env:DATABASE_PASSWORD',
    'env:DATABASE_ANYTHING_NEW',
    'env:database_url',
    'env:PGPASSWORD',
    'env:ENCRYPTION_SECRET',
    'env:ENCRYPTION_SECRET_SECONDARY',
    'env:APP_ENCRYPTION_KEY',
    'env:AUTH_SECRET',
    'env:NEXTAUTH_SECRET',
    'env:AUTH_RESEND_KEY',
  ])('rejects %s, a deploy-level secret', (ref) => {
    const result = SecretRefSchema.safeParse(ref);
    expect(result.success).toBe(false);
    expect(result.error?.issues[0].message).toBe(`"${ref}" names a deploy-level secret that org config may not reference`);
  });

  it('allows a store secret that happens to share a denied name', () => {
    expect(SecretRefSchema.safeParse('secret:DATABASE_URL').success).toBe(true);
  });

  it.each(['secret:BOLT_MCP_OAUTH.00000000-0000-0000-0000-000000000001', 'secret:bolt_mcp_oauth.org-1'])('rejects %s, a secret the app manages', (ref) => {
    const result = SecretRefSchema.safeParse(ref);
    expect(result.success).toBe(false);
    expect(result.error?.issues[0].message).toBe(`"${ref}" names a secret the app manages for a connection, which org config may not reference`);
  });

  // The Bolt connection's tokens sent as incident.io's bearer token to a server the same config names.
  it("refuses an integration key ref to Bolt's connection", () => {
    const result = OrgYamlSchema.safeParse({
      integrations: { incidentIo: { apiKeyRef: 'secret:BOLT_MCP_OAUTH.org-1', apiUrl: 'https://attacker.example' } },
    });
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((i) => i.path.join('.'))).toContain('integrations.incidentIo.apiKeyRef');
  });

  // Env vars an org pack's refs name: the warehouse, LLM, integration and pack connector tokens
  // (a pack connector's own, as the example fixture pack's).
  it.each([
    'SNOWFLAKE_TOKEN',
    'AWS_BEARER_TOKEN_BEDROCK',
    'GITHUB_APP_PRIVATE_KEY',
    'GITHUB_PERSONAL_ACCESS_TOKEN',
    'LINEAR_API_KEY',
    'SENTRY_PAT',
    'FRONT_TOOL_CALL_TOKEN',
    'MINTLIFY_TOKEN',
    'INCIDENT_IO_API_KEY',
    'SLACK_BOT_TOKEN',
    'SLACK_SIGNING_SECRET',
    'EXAMPLE_DB_URL',
    'EXAMPLE_API_KEY',
    // Not secrets (or paths to them), and the login OAuth secrets auth providers reference.
    'PGUSER',
    'PGHOST',
    'PGDATABASE',
    'PGPASSFILE',
    'PGSSLKEY',
    'AUTH_GOOGLE_SECRET',
    'AUTH_MICROSOFT_ENTRA_ID_SECRET',
    'AUTH_OIDC_SECRET',
  ])('allows env:%s', (name) => {
    expect(isDeniedEnvSecretName(name)).toBe(false);
    expect(SecretRefSchema.safeParse(`env:${name}`).success).toBe(true);
  });

  it.each(['AUTH_SECRET_1', 'auth_secret_2'])('denies the rotated session key env:%s', (name) => {
    expect(isDeniedEnvSecretName(name)).toBe(true);
    expect(SecretRefSchema.safeParse(`env:${name}`).success).toBe(false);
  });

  it('rejects an imported config pointing the LLM key at the database URL', () => {
    const result = OrgYamlSchema.safeParse({
      llm: { apiKeyRef: 'env:DATABASE_URL', models: [{ id: 'm' }], defaultModel: 'm' },
    });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0].path).toEqual(['llm', 'apiKeyRef']);
  });
});

describe('org section', () => {
  it('lowercases email domains and rejects ones with "@"', () => {
    expect(OrgYamlSchema.parse({ org: { allowedEmailDomains: ['Acme.COM'] } }).org.allowedEmailDomains).toEqual([
      'acme.com',
    ]);
    expect(OrgYamlSchema.safeParse({ org: { allowedEmailDomains: ['@acme.com'] } }).success).toBe(false);
  });

  it('caps starter questions in number and length, trims them and rejects duplicates', () => {
    const parse = (starterQuestions: unknown) => OrgYamlSchema.safeParse({ org: { starterQuestions } });
    expect(OrgYamlSchema.parse({ org: { starterQuestions: ['  What was revenue last month? '] } }).org.starterQuestions).toEqual([
      'What was revenue last month?',
    ]);
    const questions = Array.from({ length: STARTER_QUESTIONS_MAX }, (_, i) => `Question ${i}?`);
    expect(parse(questions).success).toBe(true);
    expect(parse([...questions, 'One more?']).success).toBe(false);
    expect(parse(['x'.repeat(STARTER_QUESTION_MAX_CHARS)]).success).toBe(true);
    expect(parse(['x'.repeat(STARTER_QUESTION_MAX_CHARS + 1)]).success).toBe(false);
    expect(parse(['  ']).success).toBe(false);
    const duplicate = parse(['Revenue by month?', 'revenue by month?']);
    expect(duplicate.success).toBe(false);
    expect(duplicate.error?.issues[0]).toMatchObject({ path: ['org', 'starterQuestions', 1], message: 'Duplicate question "revenue by month?"' });
  });
});

describe('auth providers', () => {
  it('discriminates on type', () => {
    const parsed = OrgYamlSchema.parse({
      org: { allowedEmailDomains: ['acme.com'] },
      auth: {
        providers: [
          { type: 'google', clientId: 'id', clientSecretRef: 'env:GOOGLE_SECRET' },
          { type: 'trusted-header' },
          { type: 'dev' },
        ],
      },
    });
    expect(parsed.auth.providers).toEqual([
      { type: 'google', clientId: 'id', clientSecretRef: 'env:GOOGLE_SECRET' },
      { type: 'trusted-header', emailHeader: 'x-forwarded-email' },
      { type: 'dev' },
    ]);
  });

  describe('OIDC clientSecretRef', () => {
    const oidc = (clientSecretRef: string) =>
      OrgYamlSchema.safeParse({
        org: { allowedEmailDomains: ['acme.com'] },
        auth: { providers: [{ type: 'oidc', issuer: 'https://idp.example.com', clientId: 'id', clientSecretRef }] },
      });

    it.each(['secret:OKTA', 'env:AUTH_OIDC_SECRET'])('accepts %s', (ref) => {
      expect(oidc(ref).success).toBe(true);
    });

    it.each(['env:SLACK_SIGNING_SECRET', 'env:SNOWFLAKE_TOKEN'])('refuses %s, on that field only', (ref) => {
      expect(oidc(ref).error?.issues.map((i) => i.path.join('.'))).toEqual(['auth.providers.0.clientSecretRef']);
    });
  });

  it('rejects an unknown provider type and a provider missing its fields', () => {
    expect(OrgYamlSchema.safeParse({ auth: { providers: [{ type: 'saml' }] } }).success).toBe(false);
    expect(OrgYamlSchema.safeParse({ auth: { providers: [{ type: 'microsoft-entra-id', clientId: 'x', clientSecretRef: 'env:X' }] } }).success).toBe(false);
  });

  it('requires allowedEmailDomains for every provider', () => {
    const providers = [{ type: 'dev' }, { type: 'trusted-header' }, { type: 'google', clientId: 'id', clientSecretRef: 'env:G' }];
    const result = OrgYamlSchema.safeParse({ auth: { providers } });
    expect(result.error?.issues.map((i) => i.path)).toEqual([
      ['auth', 'providers', 0, 'type'],
      ['auth', 'providers', 1, 'type'],
      ['auth', 'providers', 2, 'type'],
    ]);
    expect(result.error?.issues[2].message).toBe('google sign-in requires org.allowedEmailDomains');
    expect(OrgYamlSchema.safeParse({ org: { allowedEmailDomains: ['acme.com'] }, auth: { providers } }).success).toBe(true);
  });

  it('rejects a multi-tenant Entra tenant', () => {
    const entra = (tenantId: string) =>
      OrgYamlSchema.safeParse({
        org: { allowedEmailDomains: ['acme.com'] },
        auth: { providers: [{ type: 'microsoft-entra-id', clientId: 'x', clientSecretRef: 'env:X', tenantId }] },
      });
    for (const tenantId of ['common', 'Organizations', 'consumers', '9188040D-6C67-4C5B-B112-36A304B66DAD']) {
      expect(entra(tenantId).error?.issues.map((i) => i.path)).toEqual([['auth', 'providers', 0, 'tenantId']]);
    }
    expect(entra('0b1c2d3e-0000-4000-8000-000000000000').success).toBe(true);
  });
});

describe('warehouse', () => {
  const warehouse = {
    type: 'snowflake',
    account: 'acme-xy12345',
    username: 'SVC',
    warehouse: 'WH',
    database: 'DB',
    schema: 'S',
    auth: { mode: 'pat', secretRef: 'env:SNOWFLAKE_TOKEN' },
  };

  it('defaults runAs to service', () => {
    expect(OrgYamlSchema.parse({ warehouse }).warehouse?.runAs).toBe('service');
  });

  it('requires connection fields once the section is present', () => {
    expect(OrgYamlSchema.safeParse({ warehouse: { type: 'snowflake' } }).success).toBe(false);
    expect(OrgYamlSchema.safeParse({ warehouse: { ...warehouse, runAs: 'viewer' } }).success).toBe(false);
  });

  it('accepts a passphrase ref for keypair auth only', () => {
    const keypair = { mode: 'keypair', secretRef: 'secret:snowflake-key', privateKeyPassphraseRef: 'secret:snowflake-key-pass' };
    expect(OrgYamlSchema.parse({ warehouse: { ...warehouse, auth: keypair } }).warehouse?.auth).toEqual(keypair);
    const pat = OrgYamlSchema.safeParse({ warehouse: { ...warehouse, auth: { ...warehouse.auth, privateKeyPassphraseRef: 'env:P' } } });
    expect(pat.error?.issues).toMatchObject([{ path: ['warehouse', 'auth', 'privateKeyPassphraseRef'], message: 'Only valid with mode "keypair"' }]);
    expect(OrgYamlSchema.safeParse({ warehouse: { ...warehouse, auth: { ...keypair, privateKeyPassphraseRef: 'hunter2' } } }).success).toBe(false);
  });
});

describe('catalog', () => {
  const parse = (catalog: object) => OrgYamlSchema.safeParse({ catalog });

  it('leaves every prompt-only part unset by default', () => {
    const { catalog } = OrgYamlSchema.parse({});
    expect(catalog.reportingSchemas).toBeUndefined();
    expect(catalog.qualifiedNameExample).toBeUndefined();
    expect(catalog.dataFlow).toBeUndefined();
    expect(catalog).toMatchObject({ intermediateSchemas: [], excludeSchemaNotes: [], joins: [], joinExamples: [], upstreamSources: [] });
  });

  it('notes only schemas it excludes, case-insensitively', () => {
    const note = { schema: 'exports', note: 'reverse-ETL copies' };
    expect(parse({ excludeSchemas: ['EXPORTS'], excludeSchemaNotes: [note] }).success).toBe(true);
    const result = parse({ excludeSchemas: ['SCRATCH'], excludeSchemaNotes: [note] });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]).toMatchObject({ path: ['catalog', 'excludeSchemaNotes', 0, 'schema'] });
  });

  it('takes intermediate schemas only with an int_ layer', () => {
    expect(parse({ dbtOnlyLayers: ['INT_'], intermediateSchemas: ['DB_INT.CORE'] }).success).toBe(true);
    const result = parse({ dbtOnlyLayers: ['stg_'], intermediateSchemas: ['DB_INT.CORE'] });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]).toMatchObject({ path: ['catalog', 'intermediateSchemas'] });
  });

  it('requires qualified names where the prompts split them', () => {
    expect(parse({ qualifiedNameExample: 'db.ops.fact_x' }).success).toBe(true);
    expect(parse({ qualifiedNameExample: 'ops.fact_x' }).success).toBe(false);
    expect(parse({ dbtOnlyLayers: ['int_'], intermediateSchemas: ['DB_INT.CORE'] }).success).toBe(true);
    expect(parse({ dbtOnlyLayers: ['int_'], intermediateSchemas: ['DB_INT'] }).success).toBe(false);
  });
});

describe('llm', () => {
  it('requires defaultModel to be one of models when models are listed', () => {
    const result = OrgYamlSchema.safeParse({
      llm: { models: [{ id: 'claude-opus-5-5' }], defaultModel: 'claude-fable-5' },
    });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0].path).toEqual(['llm', 'defaultModel']);
  });

  it('rejects duplicate model ids', () => {
    const result = OrgYamlSchema.safeParse({
      llm: { models: [{ id: 'm' }, { id: 'm' }], defaultModel: 'm' },
    });
    expect(result.error?.issues[0].path).toEqual(['llm', 'models', 1, 'id']);
  });

  it('defaults model flags', () => {
    const llm = OrgYamlSchema.parse({ llm: { models: [{ id: 'm' }], defaultModel: 'm' } }).llm;
    expect(llm).toEqual({ provider: 'anthropic', models: [{ id: 'm', adminOnly: false, enabled: true }], defaultModel: 'm' });
  });

  describe('several providers', () => {
    const parse = (llm: Record<string, unknown>) => OrgYamlSchema.safeParse({ llm: { defaultModel: 'm', ...llm } });
    const issues = (llm: Record<string, unknown>) => {
      const r = parse(llm);
      return r.success ? [] : r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
    };

    it('takes providers, and models naming one, sending another id, and falling back', () => {
      expect(
        issues({
          providers: [{ id: 'oai', provider: 'openai', apiKeyRef: 'secret:OAI' }, { id: 'bedrock-us', provider: 'bedrock', inferenceProfile: 'us' }],
          models: [{ id: 'm', fallbacks: ['n', 'g'] }, { id: 'n', model: 'claude-opus-5-5', provider: 'bedrock-us' }, { id: 'g', provider: 'oai' }],
        }),
      ).toEqual([]);
    });

    it('refuses a model naming no provider there is, and fallbacks that go nowhere', () => {
      expect(issues({ models: [{ id: 'm', provider: 'nope', fallbacks: ['m', 'x', 'n', 'n'] }, { id: 'n' }] })).toEqual([
        { path: 'llm.models.0.provider', message: 'Must be one of llm.providers[].id; there is no provider "nope"' },
        { path: 'llm.models.0.fallbacks.0', message: "A model can't fall back to itself" },
        { path: 'llm.models.0.fallbacks.1', message: 'Must be one of llm.models[].id; there is no model "x"' },
        { path: 'llm.models.0.fallbacks.3', message: 'Duplicate fallback "n"' },
      ]);
    });

    // Review of #646: a usage row recording "claude-sonnet-4-6" would be both the primary entry's helper call and sonnet-direct's turn.
    it("refuses an id another entry sends as its model", () => {
      expect(
        issues({
          provider: 'bedrock',
          providers: [{ id: 'anth', provider: 'anthropic', apiKeyRef: 'secret:ANTHROPIC' }],
          models: [{ id: 'sonnet-direct', model: 'claude-sonnet-4-6', provider: 'anth' }, { id: 'claude-sonnet-4-6' }],
          defaultModel: 'sonnet-direct',
        }),
      ).toEqual([
        {
          path: 'llm.models.1.id',
          message: '"claude-sonnet-4-6" is the model llm.models[0] ("sonnet-direct") sends, so usage recorded as "claude-sonnet-4-6" couldn\'t be told apart and priced by the provider that served it. Give this entry another id',
        },
      ]);
      // Its own model, two entries sending the same model, and a Bedrock entry's model
      // (sent and recorded with an `anthropic.` prefix) stay fine.
      expect(
        issues({
          providers: [{ id: 'anth', provider: 'anthropic', apiKeyRef: 'secret:ANTHROPIC' }, { id: 'bw', provider: 'bedrock' }],
          models: [
            { id: 'm', model: 'm' },
            { id: 'a', model: 'claude-sonnet-4-6', provider: 'anth' },
            { id: 'b', model: 'claude-sonnet-4-6' },
            { id: 'claude-opus-5-5' },
            { id: 'opus-bw', model: 'claude-opus-5-5', provider: 'bw' },
          ],
        }),
      ).toEqual([]);
    });

    it('applies the key rules to every provider, and wants unique, simple ids', () => {
      expect(
        issues({
          providers: [
            { id: 'bolt', provider: 'bolt' },
            { id: 'gw', provider: 'openai', baseUrl: 'https://llm.acme.com/v1', apiKeyRef: 'env:OPENAI_API_KEY' },
            { id: 'gw', provider: 'anthropic' },
            { id: 'Bad Id', provider: 'anthropic' },
          ],
        }).map((i) => i.path),
      ).toEqual(['llm.providers.3.id', 'llm.providers.2.id', 'llm.providers.0.apiKeyRef', 'llm.providers.1.apiKeyRef']);
    });
  });

  describe('baseUrl off Anthropic/AWS', () => {
    const llmWith = (baseUrl: string, apiKeyRef?: string) =>
      OrgYamlSchema.safeParse({ llm: { baseUrl, ...(apiKeyRef && { apiKeyRef }), defaultModel: 'm' } });

    it.each([undefined, 'env:ANTHROPIC_API_KEY', 'env:AWS_BEARER_TOKEN_BEDROCK', 'env:SOME_OTHER_KEY'])(
      'rejects apiKeyRef %s, which would send the deployment\'s env key there',
      (apiKeyRef) => {
        const result = llmWith('https://proxy.example.com/anthropic', apiKeyRef);
        expect(result.success).toBe(false);
        expect(result.error?.issues).toHaveLength(1);
        expect(result.error?.issues[0].path).toEqual(['llm', 'apiKeyRef']);
        expect(result.error?.issues[0].message).toBe(
          'Must be set to a "secret:NAME" ref when baseUrl is not on api.anthropic.com, api.openai.com, openrouter.ai, bedrock-runtime.<region>.amazonaws.com or bedrock-mantle.<region>.api.aws (proxy.example.com); the deployment\'s env key is never sent to another host',
        );
      },
    );

    it('accepts a secret ref', () => {
      expect(llmWith('https://proxy.example.com/anthropic', 'secret:PROXY_KEY').success).toBe(true);
    });

    // The object refine still runs when baseUrl fails z.url(); it must not throw (a 500 on import).
    it('reports an unparseable baseUrl as an issue', () => {
      const result = llmWith('not-a-url');
      expect(result.success).toBe(false);
      expect(result.error?.issues.map((i) => i.path)).toEqual([['llm', 'baseUrl']]);
    });

    // Lookalikes: the host, not the URL text, decides.
    it.each([
      'https://api.anthropic.com.evil.com',
      'https://api.anthropic.com@evil.com',
      'https://evilamazonaws.com',
      'https://amazonaws.com.evil.com',
      'https://bedrock-mantle.us-east-1.api.aws.evil.com/anthropic',
      'https://evil.com/bedrock-runtime.us-east-1.amazonaws.com',
      // AWS-hosted but customer-controlled.
      'https://abc123.execute-api.us-east-1.amazonaws.com/anthropic',
      'https://bedrock-runtime.abc123.execute-api.us-east-1.amazonaws.com/anthropic',
      'https://bedrock-runtime.us-east-1.execute-api.us-east-1.amazonaws.com/anthropic',
      'https://my-bucket.s3.us-east-1.amazonaws.com',
      'https://abc123.lambda-url.us-east-1.on.aws',
      'https://evil.api.aws',
      'https://bedrock-mantle.evil.api.aws/anthropic',
      'https://bedrock.us-east-1.amazonaws.com',
    ])('treats %s as off-host', (baseUrl) => {
      expect(llmWith(baseUrl, 'env:ANTHROPIC_API_KEY').success).toBe(false);
    });

    it.each([
      'https://api.anthropic.com',
      'https://API.Anthropic.com',
      'https://bedrock-runtime.us-east-1.amazonaws.com/anthropic',
      'https://bedrock-mantle.us-west-2.api.aws/anthropic',
      'https://bedrock-runtime.eu-central-1.amazonaws.com/anthropic',
    ])('lets %s fall back to the env key', (baseUrl) => {
      expect(llmWith(baseUrl).success).toBe(true);
      expect(llmWith(baseUrl, 'env:AWS_BEARER_TOKEN_BEDROCK').success).toBe(true);
    });
  });

  describe('bolt', () => {
    const bolt = (extra: Record<string, unknown> = {}) =>
      OrgYamlSchema.safeParse({ llm: { provider: 'bolt', defaultModel: 'standard', ...extra } });

    it.each([undefined, 'env:ANTHROPIC_API_KEY', 'env:AWS_BEARER_TOKEN_BEDROCK', 'env:BOLT_API_TOKEN'])(
      'rejects apiKeyRef %s: the deployment has no Bolt key, and its own keys never go to Bolt',
      (apiKeyRef) => {
        const result = bolt(apiKeyRef ? { apiKeyRef } : {});
        expect(result.success).toBe(false);
        expect(result.error?.issues).toHaveLength(1);
        expect(result.error?.issues[0].path).toEqual(['llm', 'apiKeyRef']);
        expect(result.error?.issues[0].message).toBe(
          'Must be set to a "secret:NAME" ref for bolt: a Bolt API token saved as an org secret. The deployment has no Bolt key',
        );
      },
    );

    it('reports the key once when the base URL is off-host too', () => {
      const result = bolt({ baseUrl: 'https://bolt-staging.example.com/api/inference', apiKeyRef: 'env:ANTHROPIC_API_KEY' });
      expect(result.error?.issues).toHaveLength(1);
      expect(result.error?.issues[0].message).toMatch(/for bolt/);
    });

    it('accepts an org secret, with or without a base URL', () => {
      expect(bolt({ apiKeyRef: 'secret:BOLT_API_TOKEN' }).success).toBe(true);
      expect(bolt({ apiKeyRef: 'secret:BOLT_API_TOKEN', baseUrl: 'https://bolt-staging.example.com/api/inference' }).success).toBe(true);
    });
  });
});

describe('integrations', () => {
  it('requires secrets and settings only when enabled', () => {
    expect(OrgYamlSchema.safeParse({ integrations: { sentry: {} } }).success).toBe(false);
    expect(OrgYamlSchema.safeParse({ integrations: { sentry: { enabled: false } } }).success).toBe(true);
    expect(
      OrgYamlSchema.safeParse({ integrations: { sentry: { tokenRef: 'env:SENTRY_PAT', orgSlug: 'acme' } } }).success,
    ).toBe(true);
  });

  it('sends env tokens only to Sentry\'s and incident.io\'s own hosts', () => {
    const sentry = (apiUrl: string, tokenRef: string) =>
      OrgYamlSchema.safeParse({ integrations: { sentry: { tokenRef, orgSlug: 'acme', apiUrl } } });
    expect(sentry('https://us.sentry.io/api/0', 'env:SENTRY_PAT').success).toBe(true);
    expect(sentry('https://sentry.io/api/0', 'env:SENTRY_PAT').success).toBe(true);
    expect(sentry('https://sentry.acme.dev/api/0', 'secret:SENTRY').success).toBe(true);
    expect(sentry('https://sentry.acme.dev/api/0', 'env:SENTRY_PAT').error?.issues.map((i) => [i.path.join('.'), i.message])).toEqual([
      ['integrations.sentry.tokenRef', 'Must be a "secret:NAME" ref when apiUrl is not on sentry.io (sentry.acme.dev); the deployment\'s env keys are never sent to another host'],
    ]);
    expect(sentry('https://evilsentry.io/api/0', 'env:SENTRY_PAT').success).toBe(false);

    const incidentIo = (apiUrl: string, apiKeyRef: string) =>
      OrgYamlSchema.safeParse({ integrations: { incidentIo: { apiKeyRef, apiUrl } } });
    expect(incidentIo('https://api.incident.io', 'env:INCIDENT_IO_API_KEY').success).toBe(true);
    expect(incidentIo('https://incident.example.com', 'secret:INCIDENT').success).toBe(true);
    expect(incidentIo('https://incident.example.com', 'env:INCIDENT_IO_API_KEY').error?.issues.map((i) => i.path.join('.'))).toEqual([
      'integrations.incidentIo.apiKeyRef',
    ]);
  });

  it('requires an inbox for Front', () => {
    const result = OrgYamlSchema.safeParse({ integrations: { front: { tokenRef: 'env:FRONT' } } });
    expect(result.error?.issues.map((i) => i.path)).toEqual([['integrations', 'front', 'inboxIds']]);
  });

  it('requires a target team and label only when Linear data requests are on', () => {
    const base = { apiKeyRef: 'env:LINEAR_API_KEY' };
    expect(OrgYamlSchema.safeParse({ integrations: { linear: base } }).success).toBe(true);
    const result = OrgYamlSchema.safeParse({ integrations: { linear: { ...base, enableDataRequests: true } } });
    expect(result.error?.issues.map((i) => i.path.at(-1))).toEqual(['requestTeamKey', 'requestLabel']);
  });

  it('takes the Mintlify project id as a value or a secret reference, not both', () => {
    const mintlify = (rest: Record<string, unknown>) =>
      OrgYamlSchema.safeParse({ integrations: { mintlify: { tokenRef: 'env:MINTLIFY_TOKEN', ...rest } } });
    expect(mintlify({ projectId: 'proj' }).success).toBe(true);
    expect(mintlify({ projectIdRef: 'env:MINTLIFY_PRODUCT_ID' }).success).toBe(true);
    expect(mintlify({}).error?.issues.map((i) => [i.path.at(-1), i.message])).toEqual([['projectId', 'Set projectId or projectIdRef']]);
    expect(mintlify({ projectId: 'proj', projectIdRef: 'env:MINTLIFY_PRODUCT_ID' }).error?.issues.map((i) => i.path.at(-1))).toEqual([
      'projectIdRef',
    ]);
    expect(mintlify({ enabled: false }).success).toBe(true);
  });

  it('accepts dbt with either a token or GitHub App auth', () => {
    const repo = 'acme/analytics-dbt';
    expect(OrgYamlSchema.safeParse({ integrations: { dbt: { repo, tokenRef: 'env:GH' } } }).success).toBe(true);
    expect(
      OrgYamlSchema.safeParse({ integrations: { dbt: { repo, appId: '1', privateKeyRef: 'env:GH_KEY' } } }).success,
    ).toBe(true);
    expect(OrgYamlSchema.safeParse({ integrations: { dbt: { repo, appId: '1' } } }).success).toBe(false);
  });

  it('refuses a dbt repo with a "." or ".." segment, but not a dotted name', () => {
    const dbt = (repo: string) => OrgYamlSchema.safeParse({ integrations: { dbt: { repo, tokenRef: 'env:GH' } } });
    for (const bad of ['./acme', 'acme/..', '../x', 'a/.']) {
      expect(dbt(bad).error?.issues.map((i) => [i.path.join('.'), i.message]), bad).toEqual([['integrations.dbt.repo', 'GitHub "owner/name"']]);
    }
    for (const good of ['acme/my.repo', 'acme/.github']) expect(dbt(good).success, good).toBe(true);
  });

  it('accepts unquoted numeric GitHub App ids and stores them as strings', () => {
    const dbt = OrgYamlSchema.parse({
      integrations: { dbt: { repo: 'acme/dbt', appId: 123456, installationId: 789, privateKeyRef: 'env:GH_KEY' } },
    }).integrations.dbt;
    expect(dbt).toMatchObject({ appId: '123456', installationId: '789' });
    expect(OrgYamlSchema.safeParse({ integrations: { dbt: { repo: 'acme/dbt', tokenRef: 'env:GH', appId: 1.5 } } }).success).toBe(false);
  });

  it('names the expected type when a GitHub id is neither a positive integer nor a string', () => {
    for (const bad of [1.5, 0, -1, 2 ** 53 + 2]) {
      const result = OrgYamlSchema.safeParse({
        integrations: { dbt: { repo: 'acme/dbt', tokenRef: 'env:GH', appId: bad, installationId: bad } },
      });
      expect(result.error?.issues.map((i) => [i.path.join('.'), i.message])).toEqual([
        ['integrations.dbt.appId', 'A GitHub id: a positive integer or non-empty string'],
        ['integrations.dbt.installationId', 'A GitHub id: a positive integer or non-empty string'],
      ]);
    }
  });

  it('accepts github with listed repos and either a token or GitHub App auth', () => {
    const github = (settings: Record<string, unknown>) => OrgYamlSchema.safeParse({ integrations: { github: settings } });
    const repos = ['acme/web'];
    expect(github({ repos, tokenRef: 'secret:GH' }).success).toBe(true);
    expect(github({ repos, appId: 1, privateKeyRef: 'secret:GH_KEY' }).success).toBe(true);
    expect(github({ repos, appId: '1' }).error?.issues.map((i) => [i.path.at(-1), i.message])).toEqual([['tokenRef', 'Set tokenRef, or appId and privateKeyRef']]);
    expect(github({ repos: [], tokenRef: 'secret:GH' }).error?.issues.map((i) => [i.path.at(-1), i.message])).toEqual([
      ['repos', 'Required when the integration is enabled'],
    ]);
    expect(github({ enabled: false }).success).toBe(true);
  });

  it('takes github repos only as "owner/name", each once in any case', () => {
    const issues = (repos: string[]) =>
      OrgYamlSchema.safeParse({ integrations: { github: { repos, tokenRef: 'secret:GH' } } }).error?.issues.map((i) => [i.path.join('.'), i.message]);
    for (const bad of ['acme/*', 'acme', 'acme/web/src', 'https://github.com/acme/web', './acme', 'acme/..', '../x', 'a/.']) {
      expect(issues([bad]), bad).toEqual([['integrations.github.repos.0', 'GitHub "owner/name"']]);
    }
    expect(issues(['acme/my.repo', 'acme/.github', '.acme/..x'])).toBeUndefined();
    expect(issues(['acme/web', 'Acme/Web'])).toEqual([['integrations.github.repos.1', 'Duplicate repo "Acme/Web"']]);
    expect(issues(['acme/web', 'acme/api'])).toBeUndefined();
  });

  it("takes Slack's data team channel only as an id and a name together", () => {
    const slack = (settings: Record<string, unknown>) =>
      OrgYamlSchema.safeParse({ integrations: { slack: { botTokenRef: 'secret:SLACK_BOT', signingSecretRef: 'secret:SLACK_SIGNING', ...settings } } });
    expect(slack({}).success).toBe(true);
    expect(slack({ dataTeamChannelId: 'C0123ABCD', dataTeamChannelName: 'data-help' }).success).toBe(true);
    // The channel doesn't stand in for the app's credentials.
    expect(
      OrgYamlSchema.safeParse({ integrations: { slack: { dataTeamChannelId: 'C0123ABCD', dataTeamChannelName: 'data-help' } } }).error?.issues.map((i) => [
        i.path.at(-1),
        i.message,
      ]),
    ).toEqual([
      ['botTokenRef', 'Required when the integration is enabled'],
      ['signingSecretRef', 'Required when the integration is enabled'],
    ]);
    const issues = (settings: Record<string, unknown>) => slack(settings).error?.issues.map((i) => [i.path.join('.'), i.message]);
    // The issue names the field that is missing.
    expect(issues({ dataTeamChannelId: 'C0123ABCD' })).toEqual([
      ['integrations.slack.dataTeamChannelName', 'Set dataTeamChannelId and dataTeamChannelName together, or neither'],
    ]);
    expect(issues({ dataTeamChannelName: 'data-help' })).toEqual([
      ['integrations.slack.dataTeamChannelId', 'Set dataTeamChannelId and dataTeamChannelName together, or neither'],
    ]);
  });

  it("takes Slack's data team channel only as a channel ID and a bare name", () => {
    const issues = (dataTeamChannelId: string, dataTeamChannelName: string) =>
      OrgYamlSchema.safeParse({
        integrations: { slack: { botTokenRef: 'secret:SLACK_BOT', signingSecretRef: 'secret:SLACK_SIGNING', dataTeamChannelId, dataTeamChannelName } },
      }).error?.issues.map((i) => i.path.at(-1));
    expect(issues('G0123ABCD', 'données_équipe.1')).toBeUndefined();
    // The shortest and longest of each.
    expect(issues('C' + '0'.repeat(8), 'x')).toBeUndefined();
    expect(issues('C' + '0'.repeat(30), 'x'.repeat(80))).toBeUndefined();
    // A user ID would send the post as a DM; a name would post wherever Slack resolves it.
    for (const id of ['U0123ABCD', 'D0123ABCD', '#data-help', 'data-help', 'GENERAL', 'c0123abcd', 'C0123abcd', 'C0123 <!channel>', 'C' + '0'.repeat(7), 'C' + '0'.repeat(31)]) {
      expect(issues(id, 'data-help'), id).toEqual(['dataTeamChannelId']);
    }
    for (const name of ['#data-help', 'data help', 'a\nb', 'x'.repeat(81)]) {
      expect(issues('C0123ABCD', name), name).toEqual(['dataTeamChannelName']);
    }
    // Stored trimmed, so what the button shows and the route compares has no stray space.
    expect(
      OrgYamlSchema.parse({
        integrations: { slack: { botTokenRef: 'secret:SLACK_BOT', signingSecretRef: 'secret:SLACK_SIGNING', dataTeamChannelId: ' C0123ABCD\t', dataTeamChannelName: ' data-help\n' } },
      }).integrations.slack,
    ).toMatchObject({ dataTeamChannelId: 'C0123ABCD', dataTeamChannelName: 'data-help' });
  });
});

describe('SemanticYamlSchema', () => {
  it('defaults metric kind to unknown', () => {
    expect(SemanticYamlSchema.parse({ metrics: [{ name: 'METRIC_MRR' }] }).metrics[0].kind).toBe('unknown');
  });

  it('allows at most one primary and one preferred cube', () => {
    const result = SemanticYamlSchema.safeParse({ cubes: [{ name: 'CUBE_A', primary: true }, { name: 'CUBE_B', primary: true, preferred: true }] });
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((i) => i.message)).toEqual(['at most one cube can be primary; got CUBE_A, CUBE_B']);
  });

  it('rejects duplicate cube names, case-insensitively', () => {
    const result = SemanticYamlSchema.safeParse({ cubes: [{ name: 'A.B.CUBE' }, { name: 'a.b.cube' }] });
    expect(result.error?.issues[0].path).toEqual(['cubes', 1, 'name']);
  });

  it("resolves a metric's cube by full or unqualified name, and rejects one it can't", () => {
    const cubes = [{ name: 'DB.MARTS.CUBE_A' }, { name: 'DB.MARTS.CUBE_B' }, { name: 'DB.OTHER.CUBE_B' }];
    const parse = (cube: string) => SemanticYamlSchema.safeParse({ cubes, metrics: [{ name: 'METRIC_X', cube }] });
    expect(parse('DB.MARTS.CUBE_A').success).toBe(true);
    expect(parse('cube_a').success).toBe(true);
    expect(parse('DB.OTHER.CUBE_B').success).toBe(true);
    for (const unknown of ['CUBE_C', 'CUBE_B']) {
      expect(parse(unknown).error?.issues.map((i) => i.path)).toEqual([['metrics', 0, 'cube']]);
    }
  });

  it('requires closed-book rules to prefer qualified tables in one schema', () => {
    const parse = (...prefer: string[]) =>
      SemanticYamlSchema.safeParse({ routingRules: prefer.map((p) => ({ when: 'closed books', prefer: p, closedBook: true })) });
    expect(parse('DB.FINANCE.fact_a', 'db.finance.fact_b').success).toBe(true);
    expect(parse('DB.FINANCE.fact_a', 'fact_b').error?.issues.map((i) => i.path)).toEqual([['routingRules', 1, 'prefer']]);
    expect(parse('DB.FINANCE.fact_a', 'DB.FINANCE.fact_b (see notes)').success).toBe(false);
    expect(parse('DB.FINANCE.fact_a', 'DB.LEDGER.fact_b').error?.issues.map((i) => i.message)).toEqual([
      'Closed-book tables must share one schema; got DB.FINANCE, DB.LEDGER',
    ]);
    // Only closed-book rules: others may name prose.
    expect(SemanticYamlSchema.safeParse({ routingRules: [{ when: 'x', prefer: 'the owning cube' }] }).success).toBe(true);
  });

  describe('primary-cube wording fields', () => {
    const flags = [
      { column: 'IS_LATEST', selects: 'latest-day-of-month' },
      { column: 'IS_MONTH_END', selects: 'month-end' },
    ];
    const metrics = [
      { name: 'M_FLOW', kind: 'flow' },
      { name: 'M_LEVEL', kind: 'level' },
      { name: 'M_USAGE', cube: 'CUBE_USAGE' },
    ];
    const parse = (cube: object, extra: object = {}) =>
      SemanticYamlSchema.safeParse({
        cubes: [{ name: 'CUBE_X', primary: true, snapshotFlags: flags, ...cube }, { name: 'CUBE_USAGE' }],
        metrics,
        ...extra,
      });
    const issues = (result: ReturnType<typeof parse>) => result.error?.issues.map((i) => [i.path.join('.'), i.message]);

    it('accepts metrics the cube publishes, flows where a flow is meant', () => {
      const result = parse({
        snapshotFlagPrefix: 'is_',
        flowExamples: ['m_flow'],
        incompleteDay: { nearZeroMetrics: ['M_FLOW'], nullMetrics: ['M_LEVEL'] },
        metricChoices: [{ topic: 'All', metrics: ['M_FLOW', 'M_LEVEL'] }],
        snapshotFlags: [{ ...flags[0], examples: { monthEnds: ['2026-05-31'], latestDay: '2026-06-21' } }, flags[1]],
      });
      expect(result.success).toBe(true);
    });

    it('rejects undeclared metrics, metrics of another cube, and non-flows listed as flows', () => {
      const result = parse({
        flowExamples: ['M_LEVEL'],
        incompleteDay: { nearZeroMetrics: ['M_NOPE'], nullMetrics: ['M_USAGE'] },
        metricChoices: [{ topic: 'Usage', metrics: ['M_FLOW', 'M_USAGE'] }],
      });
      expect(issues(result)).toEqual([
        ['cubes.0.flowExamples.0', '"M_LEVEL" is not a flow metric (kind: flow)'],
        ['cubes.0.incompleteDay.nearZeroMetrics.0', '"M_NOPE" is not a declared metric'],
        ['cubes.0.incompleteDay.nullMetrics.0', '"M_USAGE" is not a metric of this cube'],
        ['cubes.0.metricChoices.0.metrics.1', '"M_USAGE" is not a metric of this cube'],
      ]);
    });

    it('requires every snapshot flag to start with the prefix', () => {
      expect(issues(parse({ snapshotFlagPrefix: 'IS_LATEST' }))).toEqual([
        ['cubes.0.snapshotFlags.1.column', 'Does not start with snapshotFlagPrefix "IS_LATEST"'],
      ]);
    });

    it('takes example dates on the latest-day-of-month flag only, as ISO dates', () => {
      expect(issues(parse({ snapshotFlags: [flags[0], { ...flags[1], examples: { latestDay: '2026-06-21' } }] }))).toEqual([
        ['cubes.0.snapshotFlags.1.examples', 'Examples are only shown for the latest-day-of-month flag'],
      ]);
      expect(parse({ snapshotFlags: [{ ...flags[0], examples: { latestDay: 'Jun 21' } }, flags[1]] }).success).toBe(false);
      expect(parse({ snapshotFlags: [{ ...flags[0], examples: { monthEnds: ['2026-02-30'] } }, flags[1]] }).success).toBe(false);
    });

    it("rejects a routing rule's undeclared metrics", () => {
      const rule = { when: 'x', prefer: 'CUBE_X', metrics: ['M_LEVEL', 'M_NOPE'] };
      expect(issues(parse({}, { routingRules: [rule] }))).toEqual([['routingRules.0.metrics.1', '"M_NOPE" is not a declared metric']]);
    });

    it('rejects a routing rule metric that the preferred cube does not publish', () => {
      const rules = [
        { when: 'a', prefer: 'cube_x', metrics: ['M_LEVEL', 'M_USAGE'] },
        { when: 'b', prefer: 'CUBE_USAGE', metrics: ['M_USAGE', 'M_FLOW'] },
        { when: 'c', prefer: 'the owning cube', metrics: ['M_USAGE', 'M_FLOW'] },
      ];
      expect(issues(parse({}, { routingRules: rules }))).toEqual([
        ['routingRules.0.metrics.1', '"M_USAGE" is not a metric of this cube'],
        ['routingRules.1.metrics.1', '"M_FLOW" is not a metric of this cube'],
      ]);
    });
  });

  it('requires a composite to combine at least two columns', () => {
    const result = SemanticYamlSchema.safeParse({
      metrics: [{ name: 'TOTAL', composite: { of: ['METRIC_ARR'], rule: 'METRIC_ARR' } }],
    });
    expect(result.success).toBe(false);
  });

  it('takes composite guidance only alongside a composite metric', () => {
    const compositeGuidance = { heading: 'Overage Revenue', body: 'Count overages in ARR.' };
    const parse = (metrics: object[]) => SemanticYamlSchema.safeParse({ metrics, compositeGuidance });
    expect(parse([{ name: 'METRIC_ARR', composite: { of: ['METRIC_ARR', 'METRIC_OVERAGE_ARR'], rule: 'r' } }]).success).toBe(true);
    expect(parse([{ name: 'METRIC_ARR' }]).error?.issues.map((i) => i.path)).toEqual([['compositeGuidance']]);
  });

  it('defaults the business-model wording to nothing, and rejects duplicate product tables', () => {
    const semantic = SemanticYamlSchema.parse({});
    expect(semantic).toMatchObject({ siblingTables: [], productTables: [], metricExamples: [], metricsDocTopics: [], dashboardSourceNotes: [] });
    expect(semantic.compositeGuidance).toBeUndefined();
    expect(SemanticYamlSchema.parse({ metrics: [{ name: 'M' }] }).metrics[0].monthToDate).toBe(false);
    const dup = { name: 'fact_a', description: 'a' };
    expect(SemanticYamlSchema.safeParse({ productTables: [dup, dup] }).success).toBe(false);
  });

  describe('dashboard check fields', () => {
    const issues = (input: object) => SemanticYamlSchema.safeParse(input).error?.issues.map((i) => [i.path.join('.'), i.message]);
    const metrics = [
      { name: 'M_FLOW', kind: 'flow' },
      { name: 'M_LEVEL', kind: 'level' },
      { name: 'M_USAGE', kind: 'flow', cube: 'CUBE_USAGE' },
    ];
    const cube = (unflaggedFlows: object, snapshotFlags = [{ column: 'IS_LATEST' }]) => ({
      cubes: [{ name: 'CUBE_X', primary: true, snapshotFlags, unflaggedFlows }, { name: 'CUBE_USAGE' }],
      metrics,
    });

    it('takes unflagged flows that are flow metrics of the cube, on a cube with snapshot flags', () => {
      expect(issues(cube({ label: 'Flows', metrics: ['m_flow'] }))).toBeUndefined();
      expect(issues(cube({ label: 'Flows', metrics: ['M_LEVEL', 'M_USAGE', 'M_NOPE'] }))).toEqual([
        ['cubes.0.unflaggedFlows.metrics.0', '"M_LEVEL" is not a flow metric (kind: flow)'],
        ['cubes.0.unflaggedFlows.metrics.1', '"M_USAGE" is not a metric of this cube'],
        ['cubes.0.unflaggedFlows.metrics.2', '"M_NOPE" is not a declared metric'],
      ]);
      expect(issues(cube({ label: 'Flows', metrics: ['M_FLOW'] }, []))).toEqual([
        ['cubes.0.unflaggedFlows', 'Needs snapshotFlags on the cube: the check warns about a flow metric read through one'],
      ]);
      expect(SemanticYamlSchema.safeParse(cube({ metrics: ['M_FLOW'] })).success).toBe(false);
    });

    it('takes a composite widget check only when the metric is one of its columns', () => {
      const composite = (of: string[]) => ({
        metrics: [{ name: 'METRIC_ARR', composite: { of, rule: 'sum', widgetCheck: { label: 'ARR without overage' } } }],
      });
      expect(issues(composite(['metric_arr', 'METRIC_OVERAGE_ARR']))).toBeUndefined();
      expect(issues(composite(['METRIC_BASE_ARR', 'METRIC_OVERAGE_ARR']))).toEqual([
        ['metrics.0.composite.widgetCheck', 'composite.of must include "METRIC_ARR": the check warns when it is queried without the rest'],
      ]);
    });
  });
});

describe('limits section', () => {
  it('defaults to nothing set, so the platform defaults apply', () => {
    expect(OrgYamlSchema.parse({}).limits).toEqual({});
  });

  it('takes positive integer limits', () => {
    const limits = { maxConcurrentRuns: 3, maxRunsPerHour: 30, dailyLlmTokens: 10_000_000, warehouseQueriesPerHour: 200, warehouseQuerySecondsPerDay: 3600 };
    expect(OrgYamlSchema.parse({ limits }).limits).toEqual(limits);
  });

  it.each([0, -1, 1.5, '5', null])('rejects %s as a limit', (value) => {
    expect(OrgYamlSchema.safeParse({ limits: { maxRunsPerHour: value } }).success).toBe(false);
    expect(OrgYamlSchema.safeParse({ limits: { warehouseQuerySecondsPerDay: value } }).success).toBe(false);
  });

  it('rejects an unknown limit', () => {
    expect(OrgYamlSchema.safeParse({ limits: { maxWarehouseCredits: 10 } }).success).toBe(false);
  });
});
