import nextCoreWebVitals from "eslint-config-next/core-web-vitals";
import globals from "globals";

const config = [
  {
    ignores: [".next/**", "node_modules/**", "vendor/**", "scratch/**"],
  },
  ...(Array.isArray(nextCoreWebVitals) ? nextCoreWebVitals : [nextCoreWebVitals]),
  {
    files: ["**/*.{js,jsx,mjs}"],
    linterOptions: {
      reportUnusedDisableDirectives: "off",
    },
    languageOptions: {
      globals: {
        ...globals.browser,
        ...globals.node,
        ...globals.es2021,
      },
    },
    rules: {
      "no-undef": "error",
      "no-unreachable": "error",
      "no-dupe-keys": "error",
      "no-duplicate-case": "error",
      "no-self-compare": "error",
      "no-constant-binary-expression": "error",
      "valid-typeof": "error",
      "no-loss-of-precision": "error",
      "no-template-curly-in-string": "error",
      // Pulse does not enable React Compiler. Keep classic Hooks rules active
      // while disabling React Compiler v7-only rules bundled in eslint-config-next@16.
      "react-hooks/set-state-in-effect": "off",
      "react-hooks/refs": "off",
      "react-hooks/preserve-manual-memoization": "off",
      "react-hooks/immutability": "off",
      "react-hooks/purity": "off",
      "react-hooks/static-components": "off",
      // OAuth /api/integrations/*/connect navigations intentionally perform full browser redirects.
      "@next/next/no-location-assign-relative-destination": "off",
    },
  },
  {
    // Reliability tests frequently assert exact template-literal snippets via src.includes("${...}").
    files: ["tests/**/*.{js,jsx,mjs}"],
    rules: {
      "no-template-curly-in-string": "off",
    },
  },
];

export default config;
