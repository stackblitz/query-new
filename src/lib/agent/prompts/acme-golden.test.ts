/**
 * Golden prompts for the Acme Freight pack (packs/acme): the system prompt
 * each agent mode sends for an org with a saved config, frozen under
 * __golden__/acme/. The generic evals run against this text; review
 * any diff, then update with
 * `npx vitest run src/lib/agent/prompts/acme-golden.test.ts -u`.
 * example-golden.test.ts covers the other config sources.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseOrgConfigFiles } from '@/lib/org-config/loader';
import { builderSystemPrompt } from '../builder-prompt';
import { certificationReviewSystemPrompt } from '../certification-prompt';
import { dashboardDrilldownSystemPrompt, dashboardSystemPrompt } from '../dashboard-prompt';
import { withCodemodeSection } from '../zidane/codemode';
import { composeSystemPrompt } from '../zidane/system-prompt';
import { enabledConnectors } from '../connectors/setup';
import { analyticsSystemPrompt } from './chat';
import { monitorSystemPrompt } from './monitor';
import { STORY_PROMPT_SECTION } from './story';

const packDir = new URL('../../../../packs/acme/', import.meta.url);
const readPack = (file: string) => readFileSync(fileURLToPath(new URL(file, packDir)), 'utf8');
const ACME_PACK = parseOrgConfigFiles({
  orgYaml: readPack('org.yaml'),
  semanticYaml: readPack('semantic.yaml'),
  knowledgeMd: readPack('knowledge.md'),
});

// Another org's deployment env: with a config given, none of it may reach the
// text.
const OTHER_ORG_ENV = {
  GITHUB_DBT_REPO: 'other-org/dbt',
  ANSWER_SURFACE_DATABASE: 'OTHER_DB',
  ANSWER_SURFACE_SCHEMAS: 'marts,sales,cx,marketing,product,finance,usage',
  SNOWFLAKE_DATABASE: 'OTHER_DB',
  SNOWFLAKE_SCHEMA: 'MARTS',
  LINEAR_DATA_TEAM_KEY: 'DAT',
};

const MODES = ['chat', 'drilldown', 'dashboard', 'certification', 'builder', 'monitor'] as const;
// The monitor prompt's extra variants: codemode off, and story blocks on.
const MONITOR_VARIANTS = ['monitor.codemode-off.txt', 'monitor.story.txt'];
const GOLDEN_NAMES = [...MODES.map((mode) => `${mode}.txt`), ...MONITOR_VARIANTS];

async function composeAll(now: Date): Promise<Record<string, string>> {
  const connectors = await enabledConnectors(ACME_PACK.org, true);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now);
  const modePrompts: Record<(typeof MODES)[number], string> = {
    chat: analyticsSystemPrompt(ACME_PACK, connectors),
    drilldown: dashboardDrilldownSystemPrompt(ACME_PACK, connectors),
    dashboard: dashboardSystemPrompt(ACME_PACK, connectors),
    certification: certificationReviewSystemPrompt(ACME_PACK, connectors),
    builder: builderSystemPrompt(ACME_PACK),
    monitor: monitorSystemPrompt(ACME_PACK, connectors),
  };
  const variant = (mode: (typeof MODES)[number]) => (mode === 'builder' ? 'builder' : mode === 'monitor' ? 'analysis' : 'default');
  return {
    ...Object.fromEntries(MODES.map((mode) => [`${mode}.txt`, composeSystemPrompt(withCodemodeSection(modePrompts[mode], 'only', variant(mode)), [])])),
    'monitor.codemode-off.txt': composeSystemPrompt(withCodemodeSection(modePrompts.monitor, 'off', 'analysis'), []),
    'monitor.story.txt': composeSystemPrompt(`${withCodemodeSection(modePrompts.monitor, 'only', 'analysis')}\n\n${STORY_PROMPT_SECTION}`, []),
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('golden system prompts from the Acme pack', () => {
  it.each(GOLDEN_NAMES)('%s matches its golden file', async (name) => {
    await expect((await composeAll(new Date('2026-01-15T12:00:00Z')))[name]).toMatchFileSnapshot(`./__golden__/acme/${name}`);
  });

  it('the monitor prompt asks for a short report and leaves out what an unattended run must not do', async () => {
    const prompts = await composeAll(new Date('2026-01-15T12:00:00Z'));
    for (const name of ['monitor.txt', ...MONITOR_VARIANTS]) {
      expect(prompts[name], name).toContain('what changed');
      expect(prompts[name], name).toContain('Ask nothing');
      for (const absent of ['Do NOT skip phases', '/memories', 'Offering', 'tools.spawn', 'memory writes']) {
        expect(prompts[name], `${name}: ${absent}`).not.toContain(absent);
      }
    }
  });

  it('does not depend on the date or the deployment env', async () => {
    const plain = await composeAll(new Date('2026-01-15T12:00:00Z'));
    for (const [key, value] of Object.entries(OTHER_ORG_ENV)) vi.stubEnv(key, value);
    expect(await composeAll(new Date('2031-07-04T03:21:00Z'))).toEqual(plain);
  });
});
