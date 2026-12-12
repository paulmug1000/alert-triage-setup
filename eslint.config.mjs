import nextCoreWebVitals from "eslint-config-next/core-web-vitals";
import globals from "globals";

const config = [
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
      // Pulse uses React 18 (without React Compiler). Keep classic Hooks rules active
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
];

export default config;
