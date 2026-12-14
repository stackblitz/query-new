import { config } from 'dotenv';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { defineConfig, type Plugin } from 'vitest/config';
import { fileURLToPath } from 'node:url';
import { loadEvalPack } from './evals/harness/pack';
import { connectorPackFiles } from './connector-pack.mjs';

const appRoot = fileURLToPath(new URL('.', import.meta.url));

/**
 * A pack anywhere but packs/<name> (QN_PACKS_DIR) imports the app as it does from
 * packs/<name>: a relative import leaving the pack ('../../../../evals/harness')
 * and a package import resolve as if the pack sat there.
 */
function packOutsideApp(dir: string): Plugin {
  // Vite names files by their real path (/tmp is /private/tmp on macOS).
  const packDir = realpathSync(dir);
  const inApp = path.join(appRoot, 'packs', path.basename(dir));
  const within = (root: string, file: string) => file === root || file.startsWith(root + path.sep);
  return {
    name: 'eval-pack-outside-app',
    enforce: 'pre',
    async resolveId(source, importer, options) {
      if (!importer || !within(packDir, importer) || source.startsWith('\0') || path.isAbsolute(source)) return null;
      const asIfInApp = path.join(inApp, path.relative(packDir, importer));
      if (source.startsWith('.')) {
        const target = path.resolve(path.dirname(asIfInApp), source);
        if (within(inApp, target)) return null;
        return this.resolve(target, asIfInApp, { ...options, skipSelf: true });
      }
      return (await this.resolve(source, importer, { ...options, skipSelf: true })) ?? this.resolve(source, path.join(appRoot, 'package.json'), { ...options, skipSelf: true });
    },
  };
}

// Separate from vitest.config.ts: these evals drive the REAL agent loop against
// the dev Postgres + Snowflake + Anthropic API. Slow, networked, paid — run via
// `npm run eval`, never as part of `npm test`.

// The org's cases come from its eval pack (evals/harness/pack.ts). .env.local is
// loaded first: it may set EVAL_PACK / ORG_CONFIG_PACK, or the DB to look in.
// Not in collect mode (`npm run eval:catalog`), which must not depend on the local env.
if (process.env.EVAL_COLLECT !== '1') config({ path: '.env.local', quiet: true });
export default defineConfig(async () => {
  const pack = await loadEvalPack();
  const connectorPack = connectorPackFiles();
  console.log(`[eval] Pack: ${pack.label} (from ${pack.source})`);
  const packDir = path.dirname(pack.dir);
  // Not only outside the app: a packs dir inside it at another depth (config/packs) breaks the same imports.
  const atPacksName = realpathSync(packDir) === path.join(realpathSync(appRoot), 'packs', path.basename(packDir));
  return {
    plugins: atPacksName ? [] : [packOutsideApp(packDir)],
    resolve: {
      alias: [
        { find: /^@org-pack\/connectors$/, replacement: connectorPack.connectors },
        { find: /^@org-pack\/connector-prompts$/, replacement: connectorPack.prompts },
        { find: /^#org-pack\/connector-config$/, replacement: connectorPack.config },
        { find: '@', replacement: fileURLToPath(new URL('./src', import.meta.url)) },
      ],
    },
    test: {
      environment: 'node',
      include: [pack.include],
      provide: { evalPack: pack },
      // A self-contained pack's cases query the warehouse of the saved org config, as the app does (harness/snowflake.ts).
      env: pack.selfContained ? { EVAL_WAREHOUSE: 'org-config' } : {},
      globalSetup: ['evals/harness/global-setup.ts'],
      setupFiles: ['evals/harness/setup-env.ts'],
      testTimeout: 600_000, // a single agent run can take minutes
      hookTimeout: 120_000,
      // Each case seeds/tears down its own session+run rows, so files can run
      // concurrently. Bounded (not unbounded) to stay under Anthropic/Snowflake
      // rate limits — override with EVAL_CONCURRENCY. 'forks' keeps each file's
      // module state (e.g. the cached Snowflake connection) isolated per process.
      pool: 'forks',
      maxWorkers: Number(process.env.EVAL_CONCURRENCY ?? 10),
      // table-routing.eval.ts declares its ~130 cases with test.concurrent so
      // they don't run one-at-a-time within their single file. Same knob caps
      // how many of those run at once.
      maxConcurrency: Number(process.env.EVAL_CONCURRENCY ?? 10),
    },
  };
});
