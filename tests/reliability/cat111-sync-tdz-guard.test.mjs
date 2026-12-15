import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Linter } from "eslint";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const SYNC_ARRAY_METHODS = new Set([
  "map",
  "filter",
  "reduce",
  "reduceRight",
  "find",
  "findIndex",
  "some",
  "every",
  "forEach",
  "flatMap",
  "sort",
]);

function isSyncCallback(fnNode) {
  const parent = fnNode.parent;
  if (!parent || parent.type !== "CallExpression") return false;
  if (parent.callee === fnNode) return true; // IIFE
  const callee = parent.callee;
  let name = null;
  if (callee.type === "Identifier") {
    name = callee.name;
  } else if (
    callee.type === "MemberExpression" &&
    !callee.computed &&
    callee.property.type === "Identifier"
  ) {
    name = callee.property.name;
  }
  if ((name === "useMemo" || name === "useState") && parent.arguments[0] === fnNode) return true;
  if (SYNC_ARRAY_METHODS.has(name) && parent.arguments[0] === fnNode) return true;
  return false;
}

const syncTdzRule = {
  create(context) {
    const sourceCode = context.sourceCode || context.getSourceCode();
    return {
      "Program:exit"() {
        for (const scope of sourceCode.scopeManager.scopes) {
          for (const ref of scope.references) {
            const def = ref.resolved;
            if (!def || !def.defs || def.defs.length === 0) continue;
            const d = def.defs[0];
            if (d.type === "FunctionName" || d.type === "Parameter" || d.type === "ImportBinding") continue;
            if (d.type === "Variable" && d.parent && d.parent.kind === "var") continue;
            const defNode = d.name;
            const refNode = ref.identifier;
            if (refNode.range[0] >= defNode.range[0]) continue;
            let cur = ref.from;
            let crossedDeferredFn = false;
            while (cur && cur !== def.scope) {
              if (cur.type === "function" && !isSyncCallback(cur.block)) {
                crossedDeferredFn = true;
                break;
              }
              cur = cur.upper;
            }
            if (!crossedDeferredFn) {
              context.report({
                node: refNode,
                message: `Synchronous TDZ: "${refNode.name}" used at L${refNode.loc.start.line} before declaration at L${defNode.loc.start.line}`,
              });
            }
          }
        }
      },
    };
  },
};

function scanSyncTdzViolations(dirs) {
  const files = [];
  function walk(d) {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (/\.(js|jsx|mjs)$/.test(entry.name)) files.push(p);
    }
  }
  for (const d of dirs) {
    const absDir = path.join(ROOT, d);
    if (fs.existsSync(absDir)) walk(absDir);
  }

  const linter = new Linter({ configType: "flat" });
  const config = [
    {
      files: ["**/*.{js,jsx,mjs}"],
      plugins: { local: { rules: { "sync-tdz": syncTdzRule } } },
      languageOptions: {
        ecmaVersion: "latest",
        sourceType: "module",
        parserOptions: { ecmaFeatures: { jsx: true } },
      },
      rules: { "local/sync-tdz": "error" },
    },
  ];

  const violations = [];
  for (const f of files) {
    const src = fs.readFileSync(f, "utf8");
    const msgs = linter
      .verify(src, config, { filename: f })
      .filter((m) => m.ruleId === "local/sync-tdz");
    for (const m of msgs) {
      const rel = path.relative(ROOT, f).replace(/\\/g, "/");
      violations.push(`${rel}:${m.line}:${m.column} ${m.message}`);
    }
  }
  return violations;
}

test("Cat111.1: zero synchronous TDZ (use-before-define) bugs across frontend (components, pages, hooks, contexts)", () => {
  const violations = scanSyncTdzViolations(["components", "pages", "hooks", "contexts"]);
  assert.deepEqual(violations, [], `Expected zero frontend synchronous TDZ bugs, found:\n${violations.join("\n")}`);
});

test("Cat111.2: zero synchronous TDZ (use-before-define) bugs across backend (services, utils, config)", () => {
  const violations = scanSyncTdzViolations(["services", "utils", "config"]);
  assert.deepEqual(violations, [], `Expected zero backend synchronous TDZ bugs, found:\n${violations.join("\n")}`);
});
