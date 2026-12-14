import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SINGLE_ORG_ID } from '@/lib/db/schema';

let onChange: ((version: number) => void) | null = null;
const subscribe = vi.fn((cb: (version: number) => void) => {
  onChange = cb;
  return () => {};
});

vi.mock('@/lib/db/pg-notify', () => ({ subscribeToOrgConfigChanges: subscribe }));

const ORG = SINGLE_ORG_ID;

type Row = { version: number; orgYaml: string; semanticYaml: string; knowledgeMd: string; schemaVersion?: number };
let latest: Row | null = null;
// Rows default to schema 1, as the column does.
const withSchema = (row: Row | null) => row && { schemaVersion: 1, ...row };
const getLatest = vi.fn(async (_orgId: string) => withSchema(latest));
vi.mock('./store', () => ({ getLatestOrgConfigVersion: getLatest }));

const { getOrgBrandingSections, getOrgConfig, getOrgConfigSource, getOrgAuthSections, getOrgLlmSection, getOrgSection, getPromptConfig, getPromptSemantic, getStoredOrgConfig, invalidateOrgConfigCache } = await import('./current');
const { ORG_CONFIG_SCHEMA_VERSION } = await import('./schema');
const { getDeclaredPackConfig } = await import('./pack');

/** ORG_CONFIG_PACK=example, the neutral fixture pack, which configures dbt among its integrations. */
const declareExamplePack = () => {
  vi.stubEnv('QN_PACKS_DIR', 'src/lib/org-config/__fixtures__/packs');
  vi.stubEnv('ORG_CONFIG_PACK', 'example');
};

beforeEach(() => {
  latest = null;
  getLatest.mockReset().mockImplementation(async (_orgId: string) => withSchema(latest));
  invalidateOrgConfigCache();
  // Each test starts unsubscribed, so the subscription counts are its own.
  globalThis._orgConfigCache!.subscribed = false;
  subscribe.mockClear();
  onChange = null;
});

describe('getOrgConfig', () => {
  it('returns the empty config, not an error, when nothing is saved', async () => {
    const config = await getOrgConfig(ORG);
    expect(config.knowledge).toBe('');
    expect(await getOrgConfigSource(ORG)).toBe('empty');
  });

  it('subscribes to changes once per process', async () => {
    await getOrgConfig(ORG);
    await getOrgConfig(ORG);
    invalidateOrgConfigCache();
    await getOrgConfig(ORG);
    expect(subscribe).toHaveBeenCalledTimes(1);
  });

  it('still follows NOTIFYs after its first subscribe throws', async () => {
    subscribe.mockImplementationOnce(() => {
      throw new Error('subscribe failed');
    });
    await expect(getOrgConfig(ORG)).rejects.toThrow('subscribe failed');

    latest = { version: 1, orgYaml: '', semanticYaml: '', knowledgeMd: 'v1' };
    expect((await getOrgConfig(ORG)).knowledge).toBe('v1');
    latest = { version: 2, orgYaml: '', semanticYaml: '', knowledgeMd: 'v2' };
    onChange!(2);
    expect((await getOrgConfig(ORG)).knowledge).toBe('v2');
  });

  it('serves repeat reads from the cache', async () => {
    latest = { version: 1, orgYaml: '', semanticYaml: '', knowledgeMd: 'v1' };
    expect((await getOrgConfig(ORG)).knowledge).toBe('v1');
    expect(await getOrgConfigSource(ORG)).toBe('db');
    await getOrgConfig(ORG);
    expect(getLatest).toHaveBeenCalledTimes(1);
  });

  it('reloads after a NOTIFY from another process', async () => {
    latest = { version: 1, orgYaml: '', semanticYaml: '', knowledgeMd: 'v1' };
    expect((await getOrgConfig(ORG)).knowledge).toBe('v1');

    latest = { version: 2, orgYaml: '', semanticYaml: '', knowledgeMd: 'v2' };
    expect((await getOrgConfig(ORG)).knowledge).toBe('v1');

    onChange!(2);
    expect((await getOrgConfig(ORG)).knowledge).toBe('v2');
    expect(getLatest).toHaveBeenCalledTimes(2);
  });

  it('does not cache a load that a NOTIFY overtook', async () => {
    let resolveV1!: (row: Row) => void;
    getLatest.mockImplementationOnce(() => new Promise<ReturnType<typeof withSchema>>((resolve) => (resolveV1 = (row) => resolve(withSchema(row)))));
    const stale = getOrgConfig(ORG);
    // load() awaits its dynamic import before querying.
    await vi.waitFor(() => expect(getLatest).toHaveBeenCalledTimes(1));

    // v2 is saved and NOTIFYs while the v1 query is still in flight.
    latest = { version: 2, orgYaml: '', semanticYaml: '', knowledgeMd: 'v2' };
    onChange!(2);
    resolveV1({ version: 1, orgYaml: '', semanticYaml: '', knowledgeMd: 'v1' });
    expect((await stale).knowledge).toBe('v1');

    expect((await getOrgConfig(ORG)).knowledge).toBe('v2');
    expect(getLatest).toHaveBeenCalledTimes(2);
  });
});

describe('per org', () => {
  const rows: Record<string, Row> = {
    'org-a': { version: 1, orgYaml: 'org:\n  displayName: Acme\n', semanticYaml: '', knowledgeMd: 'a' },
    'org-b': { version: 2, orgYaml: 'org:\n  displayName: Beta\n', semanticYaml: '', knowledgeMd: 'b' },
  };
  beforeEach(() => getLatest.mockImplementation(async (orgId: string) => withSchema(rows[orgId] ?? null)));

  it('loads and caches each org on its own', async () => {
    expect((await getOrgConfig('org-a')).knowledge).toBe('a');
    expect((await getOrgConfig('org-b')).knowledge).toBe('b');
    expect((await getOrgSection('org-b', 'org'))?.displayName).toBe('Beta');
    expect((await getOrgSection('org-a', 'org'))?.displayName).toBe('Acme');
    expect(await getOrgConfigSource('org-c')).toBe('empty');
    expect(getLatest.mock.calls.map(([orgId]) => orgId)).toEqual(['org-a', 'org-b', 'org-c']);
  });

  it('drops every org on a NOTIFY', async () => {
    await getOrgConfig('org-a');
    await getOrgConfig('org-b');
    rows['org-b'] = { ...rows['org-b'], version: 3, knowledgeMd: 'b2' };
    onChange!(3);
    expect((await getOrgConfig('org-b')).knowledge).toBe('b2');
    expect((await getOrgConfig('org-a')).knowledge).toBe('a');
    expect(getLatest).toHaveBeenCalledTimes(4);
  });
});

describe('getOrgLlmSection', () => {
  it('is undefined when nothing is saved', async () => {
    expect(await getOrgLlmSection(ORG)).toBeUndefined();
  });

  it('serves the llm section when the rest of the stored version does not validate', async () => {
    latest = { version: 1, orgYaml: 'llm:\n  defaultModel: m\n', semanticYaml: 'cubes: notAList\n', knowledgeMd: '' };
    await expect(getOrgConfig(ORG)).rejects.toThrow(/semantic\.yaml/);
    expect(await getOrgLlmSection(ORG)).toMatchObject({ provider: 'anthropic', defaultModel: 'm' });
    // One load serves both, failure included.
    await expect(getOrgConfig(ORG)).rejects.toThrow(/semantic\.yaml/);
    expect(getLatest).toHaveBeenCalledTimes(1);
  });

  it('throws when the llm section itself is invalid', async () => {
    latest = { version: 1, orgYaml: 'llm:\n  provider: vertex\n  defaultModel: m\n', semanticYaml: '', knowledgeMd: '' };
    await expect(getOrgLlmSection(ORG)).rejects.toThrow(/llm\.provider/);
  });

  it('still rejects on a database error, uncached', async () => {
    getLatest.mockRejectedValueOnce(new Error('connection refused'));
    await expect(getOrgLlmSection(ORG)).rejects.toThrow('connection refused');
    expect(await getOrgLlmSection(ORG)).toBeUndefined();
  });
});

describe('getStoredOrgConfig', () => {
  it('is undefined when nothing is saved, so callers take their fallback', async () => {
    expect(await getStoredOrgConfig(ORG)).toBeUndefined();
  });

  it('is the saved config once a version exists, even an empty one', async () => {
    latest = { version: 1, orgYaml: '', semanticYaml: '', knowledgeMd: '' };
    expect(await getStoredOrgConfig(ORG)).toEqual(await getOrgConfig(ORG));
  });

  it('throws when the saved version does not validate', async () => {
    latest = { version: 1, orgYaml: '', semanticYaml: 'cubes: notAList\n', knowledgeMd: '' };
    await expect(getStoredOrgConfig(ORG)).rejects.toThrow(/semantic\.yaml/);
  });
});

describe('getPromptConfig', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('is undefined with nothing saved and no pack declared', async () => {
    vi.stubEnv('ORG_CONFIG_PACK', '');
    expect(await getPromptConfig(ORG)).toBeUndefined();
  });

  it('falls back to the declared pack when nothing is saved', async () => {
    declareExamplePack();
    expect(await getPromptConfig(ORG)).toBe(getDeclaredPackConfig('example'));
  });

  it('prefers the saved config over the declared pack', async () => {
    declareExamplePack();
    latest = { version: 1, orgYaml: '', semanticYaml: '', knowledgeMd: '' };
    expect(await getPromptConfig(ORG)).toEqual(await getOrgConfig(ORG));
  });
});

describe('getPromptSemantic', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('is undefined with nothing saved and no pack declared', async () => {
    vi.stubEnv('ORG_CONFIG_PACK', '');
    expect(await getPromptSemantic(ORG)).toBeUndefined();
  });

  it("is the declared pack's semantic layer when nothing is saved, like the prompts", async () => {
    declareExamplePack();
    expect(await getPromptSemantic(ORG)).toBe(getDeclaredPackConfig('example')!.semantic);
    expect(await getPromptSemantic(ORG)).toBe((await getPromptConfig(ORG))!.semantic);
  });

  it('is the saved semantic.yaml, not the pack, once a version exists, even an empty one', async () => {
    declareExamplePack();
    latest = { version: 1, orgYaml: '', semanticYaml: '', knowledgeMd: '' };
    expect(await getPromptSemantic(ORG)).toEqual((await getPromptConfig(ORG))!.semantic);
    expect((await getPromptSemantic(ORG))!.cubes).toEqual([]);
  });

  it('serves semantic.yaml when another section does not validate', async () => {
    latest = { version: 1, orgYaml: 'llm:\n  provider: vertex\n', semanticYaml: 'cubes:\n  - name: CUBE_X\n', knowledgeMd: '' };
    await expect(getPromptConfig(ORG)).rejects.toThrow(/llm/);
    expect((await getPromptSemantic(ORG))!.cubes.map((c) => c.name)).toEqual(['CUBE_X']);
  });

  it('throws when the saved semantic.yaml itself is invalid', async () => {
    latest = { version: 1, orgYaml: '', semanticYaml: 'cubes: notAList\n', knowledgeMd: '' };
    await expect(getPromptSemantic(ORG)).rejects.toThrow(/semantic\.yaml/);
  });
});

describe("another org than the deployment's", () => {
  const OTHER_ORG = '00000000-0000-0000-0000-0000000000b2';
  afterEach(() => vi.unstubAllEnvs());

  it('renders its prompts from the empty config, never the declared pack', async () => {
    declareExamplePack();
    const config = await getPromptConfig(OTHER_ORG);
    expect(config).toEqual(await getOrgConfig(OTHER_ORG));
    expect(config).not.toBe(getDeclaredPackConfig('example'));
    // Defined, so nothing that reads env through an undefined config (dbtRepo) can reach it.
    expect(config).toBeDefined();
    expect(config!.org.integrations.dbt).toBeUndefined();
  });

  it('has no semantic layer from the declared pack', async () => {
    declareExamplePack();
    expect(await getPromptSemantic(OTHER_ORG)).toBeUndefined();
  });

  it('renders from what it saved', async () => {
    declareExamplePack();
    latest = { version: 1, orgYaml: 'org:\n  displayName: Beta\n', semanticYaml: '', knowledgeMd: 'beta' };
    expect((await getPromptConfig(OTHER_ORG))?.knowledge).toBe('beta');
  });
});

describe('getOrgAuthSections', () => {
  it('is undefined when nothing is saved, so sign-in takes the env fallback', async () => {
    expect(await getOrgAuthSections(ORG)).toBeUndefined();
  });

  it('serves the sign-in sections when the rest of the stored version does not validate', async () => {
    latest = { version: 1, orgYaml: 'org:\n  allowedEmailDomains: [acme.com]\n', semanticYaml: 'cubes: notAList\n', knowledgeMd: '' };
    await expect(getOrgConfig(ORG)).rejects.toThrow(/semantic\.yaml/);
    expect((await getOrgAuthSections(ORG))?.org.allowedEmailDomains).toEqual(['acme.com']);
  });

  it('throws when the sign-in sections themselves are invalid', async () => {
    latest = { version: 1, orgYaml: 'auth:\n  providers: [{ type: dev }]\n', semanticYaml: '', knowledgeMd: '' };
    await expect(getOrgAuthSections(ORG)).rejects.toThrow(/allowedEmailDomains/);
  });
});

describe('getOrgBrandingSections', () => {
  it('is undefined when nothing is saved, so branding takes today\'s values', async () => {
    expect(await getOrgBrandingSections(ORG)).toBeUndefined();
  });

  it('serves the branding sections when the rest of the stored version does not validate', async () => {
    latest = { version: 1, orgYaml: 'org:\n  displayName: Acme\nbranding:\n  productName: Acme Insights\ndoctrine:\n  defaultWindowDays: soon\n', semanticYaml: 'cubes: notAList\n', knowledgeMd: '' };
    await expect(getOrgConfig(ORG)).rejects.toThrow(/semantic\.yaml/);
    const b = await getOrgBrandingSections(ORG);
    expect([b?.org.displayName, b?.branding.productName]).toEqual(['Acme', 'Acme Insights']);
  });

  it('throws when the branding sections themselves are invalid', async () => {
    latest = { version: 1, orgYaml: 'branding:\n  logoUrl: http://insecure.example/logo.png\n', semanticYaml: '', knowledgeMd: '' };
    await expect(getOrgBrandingSections(ORG)).rejects.toThrow(/logoUrl/);
  });
});

describe('getOrgSection', () => {
  it('is undefined for every section when nothing is saved', async () => {
    for (const name of ['org', 'catalog', 'warehouse', 'semantic', 'knowledge'] as const) {
      expect(await getOrgSection(ORG, name)).toBeUndefined();
    }
  });

  it('serves each section of the saved version', async () => {
    latest = { version: 1, orgYaml: 'doctrine:\n  defaultWindowDays: 7\n', semanticYaml: 'cubes: []\n', knowledgeMd: 'Facts.' };
    expect(await getOrgSection(ORG, 'doctrine')).toEqual({ defaultWindowDays: 7 });
    expect(await getOrgSection(ORG, 'catalog')).toMatchObject({ excludeSchemas: [] });
    expect(await getOrgSection(ORG, 'warehouse')).toBeUndefined();
    expect(await getOrgSection(ORG, 'semantic')).toMatchObject({ cubes: [] });
    expect(await getOrgSection(ORG, 'knowledge')).toBe('Facts.');
  });

  it('throws for an invalid section only, from the same load', async () => {
    latest = { version: 1, orgYaml: 'doctrine:\n  defaultWindowDays: soon\ncatalog:\n  excludeSchemas: [SANDBOX]\n', semanticYaml: '', knowledgeMd: '' };
    await expect(getOrgSection(ORG, 'doctrine')).rejects.toThrow(/doctrine\.defaultWindowDays/);
    await expect(getOrgConfig(ORG)).rejects.toThrow(/doctrine\.defaultWindowDays/);
    expect((await getOrgSection(ORG, 'catalog'))?.excludeSchemas).toEqual(['SANDBOX']);
    expect(getLatest).toHaveBeenCalledTimes(1);
  });
});

describe('a version saved by a newer build', () => {
  const newer = {
    version: 7,
    schemaVersion: ORG_CONFIG_SCHEMA_VERSION + 1,
    orgYaml: 'llm:\n  defaultModel: m\n  newKnob: hush\nnewSection:\n  token: hush\n',
    semanticYaml: 'cubes: []\n',
    knowledgeMd: '',
  };
  // A spy left in place is what the next vi.spyOn returns, calls and all: each test spies afresh.
  afterEach(() => vi.mocked(console.warn).mockRestore());

  it('is read whole, ignoring what this build does not know', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    // Another version than the next test's: warnings are once per version per process.
    latest = { ...newer, version: 6 };
    expect((await getStoredOrgConfig(ORG))?.org.llm?.defaultModel).toBe('m');
    expect(await getPromptConfig(ORG)).toEqual(await getOrgConfig(ORG));
    expect(await getOrgLlmSection(ORG)).toEqual(expect.not.objectContaining({ newKnob: expect.anything() }));
  });

  it('warns once per version and key, naming keys and never values', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    latest = newer;
    await getOrgConfig(ORG);
    invalidateOrgConfigCache();
    await getOrgConfig(ORG);
    expect(getLatest).toHaveBeenCalledTimes(2);
    const messages = warn.mock.calls.map(([m]) => String(m));
    expect(messages).toEqual([
      expect.stringMatching(/version 7 was saved by a newer build \(schema 2, this build reads 1\)/),
      expect.stringContaining('version 7: ignoring org.yaml llm.newKnob'),
      expect.stringContaining('version 7: ignoring org.yaml newSection'),
    ]);
    expect(messages.join('\n')).not.toContain('hush');

    // The next version is a different row: its keys are named again.
    latest = { ...newer, version: 8 };
    invalidateOrgConfigCache();
    await getOrgConfig(ORG);
    expect(warn).toHaveBeenCalledTimes(6);
  });
});

describe('a version stored before the OIDC secret rule', () => {
  const GOOGLE = '    - type: google\n      clientId: g\n      clientSecretRef: secret:GOOGLE_SECRET\n';
  const OKTA = '    - type: oidc\n      issuer: https://acme.okta.com\n      clientId: o\n      clientSecretRef: env:OKTA_CLIENT_SECRET\n';
  const signIn = 'org:\n  allowedEmailDomains: [acme.com]\nauth:\n  providers:\n' + GOOGLE + OKTA;

  // Silences the warnings these stored versions log; calls start empty for each test.
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {}).mockClear();
  });
  afterEach(() => vi.mocked(console.warn).mockRestore());

  it('keeps the other sign-in methods when an OIDC method names another env secret', async () => {
    latest = { version: 21, orgYaml: signIn, semanticYaml: '', knowledgeMd: '' };
    expect((await getOrgAuthSections(ORG))?.auth.providers.map((p) => p.type)).toEqual(['google']);
  });

  it('keeps the whole config when an OIDC method names another env secret', async () => {
    latest = { version: 22, orgYaml: signIn, semanticYaml: '', knowledgeMd: '' };
    expect((await getOrgConfig(ORG)).org.auth.providers.map((p) => p.type)).toEqual(['google']);
  });

  it('warns that the OIDC method is left out, naming its path and issuer', async () => {
    latest = { version: 23, orgYaml: signIn, semanticYaml: '', knowledgeMd: '' };
    await getOrgAuthSections(ORG);
    expect(vi.mocked(console.warn).mock.calls.map(([m]) => String(m))).toEqual([
      expect.stringMatching(/^\[org-config\] version 23: org\.yaml auth\.providers\[1\] left out \(oidc, issuer https:\/\/acme\.okta\.com\): /),
    ]);
  });

  it('tells how to fix a left-out secret reference, and not a connection of an unknown type', async () => {
    const lake = 'connections:\n  lake:\n    type: trino\n    label: Lake\n    default: true\n';
    latest = { version: 28, orgYaml: signIn + lake, semanticYaml: '', knowledgeMd: '' };
    await getOrgConfig(ORG);
    const messages = vi.mocked(console.warn).mock.calls.map(([m]) => String(m));
    expect(messages).toEqual([
      expect.stringMatching(/^\[org-config\] version 28: org\.yaml connections\.lake left out: type "trino" is unknown to this build$/),
      expect.stringMatching(/^\[org-config\] version 28: org\.yaml auth\.providers\[1\] left out .*; save it with a "secret:NAME" ref$/),
    ]);
  });

  it('warns for each org whose same version number leaves a method out', async () => {
    latest = { version: 27, orgYaml: signIn, semanticYaml: '', knowledgeMd: '' };
    await getOrgAuthSections(ORG);
    await getOrgAuthSections('org-b');
    expect(vi.mocked(console.warn).mock.calls.map(([m]) => String(m))).toEqual([
      expect.stringMatching(/^\[org-config\] version 27: org\.yaml auth\.providers\[1\] left out /),
      expect.stringMatching(/^\[org-config\] version 27: org\.yaml auth\.providers\[1\] left out /),
    ]);
  });
});
