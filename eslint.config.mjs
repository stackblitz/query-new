import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  {
    // Where eslint-config-next registers the react-hooks plugin: naming its
    // rules for a .cjs file (desktop/'s preload and server entry) fails the run.
    files: ["**/*.{js,jsx,mjs,ts,tsx,mts,cts}"],
    rules: {
      // Older code breaks these React Compiler rules in many files; warnings
      // keep them visible without failing `npm run lint` on a fresh clone.
      "react-hooks/set-state-in-effect": "warn",
      "react-hooks/refs": "warn",
      "react-hooks/preserve-manual-memoization": "warn",
      "react-hooks/immutability": "warn",
    },
  },
  {
    rules: {
      "@typescript-eslint/no-unused-vars": [
        "warn",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          destructuredArrayIgnorePattern: "^_",
        },
      ],
    },
  },
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // Runs inside a WebContainer with its own deps (React 18, Recharts 2);
    // shipped to the browser as strings via template.generated.ts.
    "webcontainer-template/**",
    // The desktop app's assembled Next build (desktop/scripts/build-server.js).
    "desktop/server/**",
    // Vendored agent skills (skills-lock.json); kept byte-identical to upstream.
    ".claude/skills/**",
  ]),
]);

export default eslintConfig;
