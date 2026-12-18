import type { NextConfig } from "next";
import { appNodeModules, connectorPackFiles, externalsFromAppRoot } from "./connector-pack.mjs";

const connectorPack = connectorPackFiles();

const nextConfig: NextConfig = {
  output: "standalone",
  outputFileTracingIncludes: {
    // pyodide is loaded by the Python worker at runtime via require(), which
    // file tracing cannot see; the Dockerfile also copies it explicitly.
    // zidane's codemode starts its sandbox as a worker thread from a file next
    // to its bundle and loads quickjs-wasi's wasm by path; neither is an import
    // file tracing can follow.
    // packs/ holds org config packs that ORG_CONFIG_PACK seeds at startup
    // (src/lib/org-config/bootstrap.ts), read from disk by name.
    '/**': [
      './packs/**',
      './node_modules/pyodide/**',
      // The read-only spreadsheet worker imports SQLite and its wasm by path.
      './src/lib/warehouse/adapters/spreadsheet-worker.mjs',
      './node_modules/@sqlite.org/sqlite-wasm/**',
      './node_modules/zidane/dist/codemode-worker.js',
      './node_modules/quickjs-wasi/**',
    ],
    // The docs Settings serves (src/lib/docs/customer-docs.ts), read from disk by slug.
    '/settings/admin/docs/\\[doc\\]': ['./docs/EVALS_YAML.md', './docs/customer/ORG_CONFIG.md', './docs/customer/BIGQUERY_SETUP.md'],
  },
  experimental: {
    serverActions: {
      bodySizeLimit: '2mb',
    },
    // Setting webpack() below turns Next's build worker off unless asked for;
    // keep it, so the build compiles out of the main process as before.
    webpackBuildWorker: true,
    // A QN_PACKS_DIR outside the app root puts the pack connectors there too.
    ...(connectorPack.external ? { externalDir: true } : {}),
  },
  // zidane and quickjs-wasi stay unbundled so codemode finds its worker and
  // wasm in node_modules (they are resolved relative to the package files).
  // yjs stays unbundled so the server has one copy of it: paper routes and the
  // agent's paper tools (src/lib/paper) pass Yjs types between modules, and a
  // second copy breaks its instanceof checks.
  serverExternalPackages: ['snowflake-sdk', 'pg', 'node-cron', 'zidane', 'quickjs-wasi', 'yjs'],
  // The org pack connectors this build compiles in (connector-pack.mjs).
  webpack(config) {
    config.resolve.alias = {
      ...config.resolve.alias,
      '@org-pack/connectors': connectorPack.connectors,
      '@org-pack/connector-prompts': connectorPack.prompts,
      '#org-pack/connector-config': connectorPack.config,
    };
    if (connectorPack.external) {
      config.resolve.modules = [...(config.resolve.modules ?? ['node_modules']), appNodeModules];
      if (Array.isArray(config.externals)) config.externals = externalsFromAppRoot(config.externals);
    }
    return config;
  },
  // WebContainers need SharedArrayBuffer, i.e. a cross-origin-isolated page.
  // Applied to every page, not just the workbench ones: isolation is fixed
  // when a document loads, and the app navigates client-side, so a builder
  // reached from any other page must already be isolated (scoping it forced
  // a reload per visit). `credentialless` (not `require-corp`) so public
  // cross-origin images still load; the app has no cross-origin iframes or
  // popups for COOP to break. Safari lacks `credentialless` and falls back to
  // chat-only (see src/lib/webcontainer/runtime.ts).
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          // Chat's speech input needs the microphone in the host document.
          { key: 'Permissions-Policy', value: 'camera=(), microphone=(self), geolocation=()' },
        ],
      },
      {
        // Public view pages remain embeddable; the dashboard list and other
        // host pages do not. This does not restrict child WebContainer frames.
        source: '/((?!api(?:/|$)|(?:share|dashboard|paper)/[^/]+(?:/|$)).*)',
        headers: [
          { key: 'Content-Security-Policy', value: "frame-ancestors 'self'" },
          { key: 'X-Frame-Options', value: 'SAMEORIGIN' },
        ],
      },
      {
        source: '/((?!api/).*)',
        headers: [
          { key: 'Cross-Origin-Embedder-Policy', value: 'credentialless' },
          { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
        ],
      },
    ];
  },
};

export default nextConfig;
