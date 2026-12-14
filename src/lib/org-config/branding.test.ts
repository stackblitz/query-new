import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OrgConfig } from './schema';
import { SINGLE_ORG_ID } from '@/lib/db/schema';

const ORG = SINGLE_ORG_ID;

let saved: { config: OrgConfig; source: 'db' | 'empty' } | Error | null = null;
// As in ./current: the saved config, undefined with nothing saved.
const getOrgBrandingSections = vi.fn(async () => {
  if (saved instanceof Error) throw saved;
  return saved!.source === 'db' ? saved!.config.org : undefined;
});
vi.mock('./current', () => ({ getOrgBrandingSections }));

const {
  BRAND_ICON_PATH,
  DEFAULT_BRANDING,
  brandingStyleSheet,
  capitalize,
  companyAudience,
  orgAudience,
  resolveBranding,
  userAgent,
} = await import('./branding');
type Branding = import('./branding').Branding;
const { parseOrgConfigFiles, OrgConfigError } = await import('./loader');
const { OrgYamlSchema } = await import('./schema');

const ACME_ORG_YAML = `
org:
  displayName: Acme
  allowedEmailDomains: [acme.com, acme.co.uk]
branding:
  productName: Acme Insights
  logoUrl: https://cdn.acme.com/logo.svg
  faviconUrl: https://cdn.acme.com/favicon.png
  fontFamily: '"Inter", system-ui, sans-serif'
  websiteUrl: https://insights.acme.com
  theme:
    light: { primary: "#0B5FFF", ring: "oklch(0.6 0.2 260)" }
    dark: { primary: "#7AA7FF" }
  chartPalette: ["#111111", "#222222"]
`;
const acme = () => parseOrgConfigFiles({ orgYaml: ACME_ORG_YAML });
/** ORG_CONFIG_PACK=example, the neutral fixture pack (Example Co). */
const declareExamplePack = () => {
  vi.stubEnv('QN_PACKS_DIR', 'src/lib/org-config/__fixtures__/packs');
  vi.stubEnv('ORG_CONFIG_PACK', 'example');
};
const empty = () => parseOrgConfigFiles({});

afterEach(() => {
  saved = null;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('resolveBranding', () => {
  it('falls back to neutral strings that name no company when nothing is saved', () => {
    const b = resolveBranding();
    expect(b).toEqual(DEFAULT_BRANDING);
    expect(b.productName).toBe('query.new');
    expect(b.description).toBe('Analytics agent for exploring and visualizing Snowflake data');
    expect(capitalize(orgAudience(b))).toBe('Everyone in your organization');
    expect(capitalize(companyAudience(b))).toBe('Anyone in your organization');
    expect(userAgent(b)).toBe('Mozilla/5.0 (compatible; query-new/1.0; +https://query.new)');
    expect(brandingStyleSheet(b)).toBe('');
  });

  it('returns a copy callers may not mutate into the default', () => {
    resolveBranding().theme.light.primary = 'red';
    expect(DEFAULT_BRANDING.theme.light).toEqual({});
  });

  it('the fallback product name is the schema default', () => {
    expect(OrgYamlSchema.parse({}).branding.productName).toBe(DEFAULT_BRANDING.productName);
  });

  it('reads every field from a saved config', () => {
    const b = resolveBranding(acme());
    expect(b).toEqual({
      source: 'org-config',
      productName: 'Acme Insights',
      companyName: 'Acme',
      description: 'Analytics agent for exploring and visualizing data',
      websiteUrl: 'https://insights.acme.com',
      logoUrl: 'https://cdn.acme.com/logo.svg',
      faviconUrl: 'https://cdn.acme.com/favicon.png',
      fontFamily: '"Inter", system-ui, sans-serif',
      theme: { light: { primary: '#0B5FFF', ring: 'oklch(0.6 0.2 260)' }, dark: { primary: '#7AA7FF' } },
      chartPalette: ['#111111', '#222222'],
    });
    expect(capitalize(orgAudience(b))).toBe('Everyone at Acme');
    expect(capitalize(companyAudience(b))).toBe('Anyone at Acme');
    expect(userAgent(b)).toBe('Mozilla/5.0 (compatible; acme-insights/1.0; +https://insights.acme.com)');
  });

  it("a saved config that names no company shows none, not another org's", () => {
    const b = resolveBranding(empty());
    expect(b).toMatchObject({ source: 'org-config', productName: 'query.new', companyName: null, websiteUrl: null });
    expect(b.description).not.toContain('Snowflake');
    expect(capitalize(orgAudience(b))).toBe('Everyone in your organization');
    expect(capitalize(companyAudience(b))).toBe('Anyone in your organization');
    expect(userAgent(b)).toBe('Mozilla/5.0 (compatible; query-new/1.0)');
    expect(JSON.stringify(b)).not.toMatch(/acme/i);
  });

  it('names Snowflake in the description when a warehouse is configured', () => {
    const cfg = parseOrgConfigFiles({
      orgYaml: 'warehouse: { type: snowflake, account: a, username: u, warehouse: w, database: d, schema: s, auth: { mode: pat, secretRef: "env:T" } }',
    });
    expect(resolveBranding(cfg).description).toBe(DEFAULT_BRANDING.description);
  });

  it('names Snowflake for a connections-only org only when its default is Snowflake', () => {
    const settings = 'account: a, username: u, warehouse: w, database: d, schema: s, auth: { mode: pat, secretRef: "env:T" }';
    const snowflake = parseOrgConfigFiles({ orgYaml: `connections: { finance: { type: snowflake, label: F, default: true, ${settings} } }` });
    expect(resolveBranding(snowflake).description).toBe(DEFAULT_BRANDING.description);
    expect(resolveBranding({ org: snowflake.org.org, branding: snowflake.org.branding, connections: snowflake.org.connections }).description).toBe(
      DEFAULT_BRANDING.description,
    );
    const postgres = parseOrgConfigFiles({
      orgYaml: 'connections: { app: { type: postgres, label: A, default: true, host: h.example.com, database: d, user: u, schemas: [public], auth: { mode: password, secretRef: "secret:P" } } }',
    });
    expect(resolveBranding(postgres).description).not.toContain('Snowflake');
  });
});

describe('brandingStyleSheet', () => {
  it('writes the font and both themes, outranking globals.css without relying on order', () => {
    expect(brandingStyleSheet(resolveBranding(acme())).split('\n')).toEqual([
      'html { --font-org-sans: "Inter", system-ui, sans-serif; }',
      'html:not(.dark):not(.vibe) { --primary: #0B5FFF; --ring: oklch(0.6 0.2 260); }',
      'html.dark { --primary: #7AA7FF; }',
    ]);
  });

  it('globals.css reads the org font between the user-chosen font and Geist', async () => {
    const { readFileSync } = await import('node:fs');
    const css = readFileSync(new URL('../../app/globals.css', import.meta.url), 'utf8');
    expect(css).toContain('--font-sans: var(--font-app-sans, var(--font-org-sans, var(--font-geist-sans)));');
  });

  it.each([
    ['a theme value', 'branding: { theme: { light: { primary: "red; } body { display: none" } } }'],
    ['a theme value closing the element', 'branding: { theme: { dark: { primary: "</style><script>" } } }'],
    ['the font', 'branding: { fontFamily: "x} html{color:red" }'],
    ['a palette colour', 'branding: { chartPalette: ["#fff;"] }'],
    ['an unbalanced double quote', `branding: { fontFamily: '"Inter, sans-serif' }`],
    ['an unbalanced single quote', `branding: { theme: { light: { primary: "'red" } } }`],
    ['an open comment', 'branding: { theme: { light: { primary: "red /* x" } } }'],
    ['a closing comment', 'branding: { fontFamily: "x */ sans-serif" }'],
    ['a newline', 'branding: { theme: { dark: { primary: "red\\nblue" } } }'],
    ['a carriage return', 'branding: { fontFamily: "Inter\\r, serif" }'],
    ['a backslash', 'branding: { theme: { light: { primary: "\\\\3b red" } } }'],
  ])('the schema rejects CSS that could escape: %s', (_label, orgYaml) => {
    expect(() => parseOrgConfigFiles({ orgYaml })).toThrow(OrgConfigError);
  });

  it.each([
    ['an unclosed function', 'branding: { fontFamily: "var(" }'],
    ['an unclosed bracket', 'branding: { theme: { light: { primary: "[x" } } }'],
    ['a stray closing bracket', 'branding: { theme: { dark: { primary: "red)" } } }'],
    ['an external url()', 'branding: { theme: { light: { primary: "url(https://evil.example/x.png)" } } }'],
    ['image-set()', 'branding: { chartPalette: ["image-set(\\"a.png\\" 1x)"] }'],
    ['an @import', 'branding: { fontFamily: "@import x" }'],
  ])('the schema rejects CSS that swallows the rest of the element or loads a resource: %s', (_label, orgYaml) => {
    expect(() => parseOrgConfigFiles({ orgYaml })).toThrow(OrgConfigError);
  });

  // The schema and brandingStyleSheet share ./css-value; this pins them to the same answer.
  it.each([
    ['"Foo (Bar)", sans-serif', true],
    ['calc(1px + 2px)', true],
    ['rgb(0 0 0 / 50%)', true],
    ['oklch(0.7 0.1 250)', true],
    ['var(', false],
    ['url(https://x.example/a.png)', false],
    ['red)', false],
    ['[x', false],
    ['red; }', false],
    ['"Inter', false],
  ])('schema and stylesheet agree on %s', (value, safe) => {
    const accepted = (() => {
      try {
        parseOrgConfigFiles({ orgYaml: `branding: { fontFamily: ${JSON.stringify(value)} }` });
        return true;
      } catch {
        return false;
      }
    })();
    const written = brandingStyleSheet({ ...resolveBranding(acme()), fontFamily: value, theme: { light: {}, dark: {} } }).includes(value);
    expect([accepted, written]).toEqual([safe, safe]);
  });

  it('stores URLs normalised, so they are safe in a header', () => {
    const b = resolveBranding(
      parseOrgConfigFiles({
        orgYaml: 'branding: { logoUrl: "https://example.com/数据", faviconUrl: "https://example.com/i.png", websiteUrl: "https://数据.example" }',
      }),
    );
    expect(b.logoUrl).toBe('https://example.com/%E6%95%B0%E6%8D%AE');
    expect(b.websiteUrl).toBe('https://xn--vxup8b.example');
    expect(() => new Headers({ 'user-agent': userAgent(b), location: b.logoUrl! })).not.toThrow();
  });

  it('keeps a bare origin without a trailing slash, and keeps the User-Agent comment closed', () => {
    const b = resolveBranding(parseOrgConfigFiles({ orgYaml: 'branding: { websiteUrl: "https://acme.example" }' }));
    expect(b.websiteUrl).toBe('https://acme.example');
    const paren = resolveBranding(parseOrgConfigFiles({ orgYaml: 'branding: { productName: Acme, websiteUrl: "https://acme.example/a(b)" }' }));
    expect(userAgent(paren)).toBe('Mozilla/5.0 (compatible; acme/1.0; +https://acme.example/a%28b%29)');
  });

  it('caps the product name', () => {
    expect(() => parseOrgConfigFiles({ orgYaml: `branding: { productName: ${'x'.repeat(61)} }` })).toThrow(OrgConfigError);
  });

  it('the schema accepts quotes that are closed, including one kind inside the other', () => {
    const b = resolveBranding(parseOrgConfigFiles({ orgYaml: `branding: { fontFamily: '"Acme''s Sans", "Inter", sans-serif' }` }));
    expect(b.fontFamily).toBe(`"Acme's Sans", "Inter", sans-serif`);
    expect(brandingStyleSheet(b)).toBe(`html { --font-org-sans: "Acme's Sans", "Inter", sans-serif; }`);
  });

  it.each([
    ['a semicolon', 'red; } body { display: none'],
    ['an unbalanced quote', '"Inter'],
    ['an open comment', 'red /*'],
    ['a closing comment', '*/ red'],
    ['a newline', 'red\nblue'],
    ['a backslash', '\\3b red'],
    ['a closing tag', '</style><script>'],
  ])('skips a value the schema would reject: %s', (_label, bad) => {
    // A Branding that bypassed the schema (defence in depth).
    const b: Branding = {
      ...resolveBranding(acme()),
      fontFamily: bad,
      theme: { light: { primary: bad, ring: 'red' }, dark: { primary: bad, 'x;y': 'red' } },
    };
    expect(brandingStyleSheet(b)).toBe('html:not(.dark):not(.vibe) { --ring: red; }');
  });

  it("light overrides skip the vibe theme useTheme sets on <html>", async () => {
    const { readFileSync } = await import('node:fs');
    const hook = readFileSync(new URL('../../hooks/useTheme.tsx', import.meta.url), 'utf8');
    expect(hook).toContain("root.classList.add('vibe')");
  });
});

describe('logoUrl and faviconUrl', () => {
  it.each(['/org-assets/logo.svg', 'http://cdn.acme.com/logo.svg', '//cdn.acme.com/logo.svg', 'javascript:alert(1)'])(
    'the schema rejects %s: an https URL or an uploaded asset only',
    (url) => {
      expect(() => parseOrgConfigFiles({ orgYaml: `branding: { logoUrl: "${url}" }` })).toThrow(OrgConfigError);
      expect(() => parseOrgConfigFiles({ orgYaml: `branding: { faviconUrl: "${url}" }` })).toThrow(OrgConfigError);
    },
  );

  it('accepts each kind\'s uploaded asset, served from /brand-icon', () => {
    const cfg = parseOrgConfigFiles({ orgYaml: 'branding: { logoUrl: "asset:logo", faviconUrl: "asset:favicon" }' });
    expect(cfg.org.branding).toMatchObject({ logoUrl: 'asset:logo', faviconUrl: 'asset:favicon' });
    const b = resolveBranding(cfg);
    expect(b.logoUrl).toBe('/brand-icon?asset=logo');
    expect(b.faviconUrl).toBe(BRAND_ICON_PATH);
  });

  it.each([
    ['logoUrl', 'asset:favicon'],
    ['faviconUrl', 'asset:logo'],
    ['logoUrl', 'asset:other'],
    ['faviconUrl', 'asset:'],
  ])('the schema rejects %s: %s', (field, value) => {
    expect(() => parseOrgConfigFiles({ orgYaml: `branding: { ${field}: "${value}" }` })).toThrow(/asset:/);
  });
});

describe('readiness audit §3.6 strings', () => {
  // Every user-facing product/company name the audit listed now comes from
  // branding. Comments may still name the product; code may not.
  const FILES = [
    'src/app/layout.tsx',
    'src/app/settings/page.tsx',
    'src/app/share/[id]/page.tsx',
    'src/app/workflows/[id]/page.tsx',
    'src/components/apps/ShareAppDialog.tsx',
    'src/components/auth/AuthForm.tsx',
    'src/components/chat/ChatPanel.tsx',
    'src/components/chat/InviteModal.tsx',
    'src/components/chat/MessageList.tsx',
    'src/components/chat/ParticipantList.tsx',
    'src/components/dashboard/DashboardHeader.tsx',
    'src/components/dashboard/MyDashboardsTab.tsx',
    'src/components/layout/AppHeader.tsx',
    'src/components/workbench/PreviewPane.tsx',
    'src/lib/agent/tools/web.ts',
    'src/lib/mcp-server/auth.ts',
    'src/lib/slack/notify-run.ts',
  ];

  it.each(FILES)('%s names no product or company itself', async (file) => {
    const { readFileSync } = await import('node:fs');
    const code = readFileSync(new URL(`../../../${file}`, import.meta.url), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    expect(code).not.toMatch(/query\.new/i);
  });

  // The token's org's branding, once the token resolves; src/app/mcp/route.test.ts runs it.
  it('the MCP server takes its name from branding', async () => {
    const { readFileSync } = await import('node:fs');
    const route = readFileSync(new URL('../../app/mcp/route.ts', import.meta.url), 'utf8');
    expect(route).toMatch(/authenticateMcpRequest\(request\)/);
    expect(route).toMatch(/getBranding\(orgId\)/);
  });
});

describe('getBranding', () => {
  // Fresh module per test: getBranding keeps the last good read and a backoff.
  let getBranding: typeof import('./get-branding').getBranding;
  beforeEach(async () => {
    vi.resetModules();
    getOrgBrandingSections.mockClear();
    ({ getBranding } = await import('./get-branding'));
  });
  afterEach(() => vi.useRealTimers());

  it('uses the saved config when its source is the DB', async () => {
    saved = { config: acme(), source: 'db' };
    expect((await getBranding(ORG)).productName).toBe('Acme Insights');
  });

  it('falls back to the defaults when nothing is saved and no pack is declared', async () => {
    vi.stubEnv('ORG_CONFIG_PACK', '');
    saved = { config: empty(), source: 'empty' };
    expect(await getBranding(ORG)).toEqual(DEFAULT_BRANDING);
  });

  it("names the declared pack's company when nothing is saved", async () => {
    declareExamplePack();
    saved = { config: empty(), source: 'empty' };
    expect(await getBranding(ORG)).toEqual({ ...DEFAULT_BRANDING, companyName: 'Example Co' });
  });

  it("never names the declared pack's company for another org", async () => {
    declareExamplePack();
    saved = { config: empty(), source: 'empty' };
    expect(await getBranding('00000000-0000-0000-0000-0000000000b2')).toEqual(DEFAULT_BRANDING);
  });

  it('picks up a newly saved config on the next call', async () => {
    vi.stubEnv('ORG_CONFIG_PACK', '');
    saved = { config: empty(), source: 'empty' };
    expect((await getBranding(ORG)).companyName).toBeNull();
    saved = { config: acme(), source: 'db' };
    expect((await getBranding(ORG)).companyName).toBe('Acme');
  });

  it('reads config and source in one read', async () => {
    saved = { config: acme(), source: 'db' };
    await getBranding(ORG);
    expect(getOrgBrandingSections).toHaveBeenCalledTimes(1);
  });

  it('never throws: an unreadable config renders neutral branding', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    saved = new Error('stored version no longer validates');
    const b = await getBranding(ORG);
    expect(b).toEqual({ ...resolveBranding(empty()), source: 'fallback' });
    expect(b.companyName).toBeNull();
  });

  it('keeps the last good branding through a failed read', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    saved = { config: acme(), source: 'db' };
    expect((await getBranding(ORG)).productName).toBe('Acme Insights');
    saved = new Error('connection refused');
    expect(await getBranding(ORG)).toEqual(resolveBranding(acme()));
  });

  it('backs off after a failure instead of reloading and logging on every request', async () => {
    vi.useFakeTimers();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    saved = new Error('connection refused');
    await getBranding(ORG);
    await getBranding(ORG);
    await getBranding(ORG);
    expect(getOrgBrandingSections).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledTimes(1);

    saved = { config: acme(), source: 'db' };
    vi.advanceTimersByTime(29_000);
    expect((await getBranding(ORG)).source).toBe('fallback');
    vi.advanceTimersByTime(2_000);
    expect((await getBranding(ORG)).productName).toBe('Acme Insights');
    expect(getOrgBrandingSections).toHaveBeenCalledTimes(2);
  });

  it('returns copies callers may not mutate into the cache', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    saved = { config: acme(), source: 'db' };
    (await getBranding(ORG)).theme.light.primary = 'red';
    saved = new Error('connection refused');
    (await getBranding(ORG)).theme.light.primary = 'blue';
    expect((await getBranding(ORG)).theme.light.primary).toBe('#0B5FFF');
  });
});
