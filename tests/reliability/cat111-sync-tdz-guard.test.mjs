import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Linter } from "eslint";
import {
  canonicalizePath,
  isRealPulseAppRoot,
  readJsonCacheSafe,
  writeJsonCacheAtomic,
} from "../../scripts/lib/verificationCacheUtils.mjs";

const THIS_FILE = fileURLToPath(import.meta.url);
const ROOT = canonicalizePath(path.resolve(path.dirname(THIS_FILE), "../.."));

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

export function scanSyncTdzViolations(dirs, { rootDir = ROOT, useCache = true } = {}) {
  const canonicalRoot = canonicalizePath(rootDir);
  const files = [];
  function walk(d) {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (/\.(js|jsx|mjs)$/.test(entry.name)) files.push(p);
    }
  }
  for (const d of dirs) {
    const absDir = path.join(canonicalRoot, d);
    if (fs.existsSync(absDir)) walk(absDir);
  }

  const canUseCache =
    useCache &&
    isRealPulseAppRoot(canonicalRoot) &&
    process.env.PULSE_DISABLE_TDZ_CACHE !== "1";
  const cachePath = path.join(canonicalRoot, ".next", "cache", "sync-tdz-v1.json");
  let ruleStamp = "";
  let prevEntries = {};
  let nextEntries = {};
  let cacheDirty = false;
  if (canUseCache) {
    try {
      const ruleSt = fs.statSync(THIS_FILE);
      ruleStamp = `${Math.trunc(ruleSt.mtimeMs)}:${ruleSt.size}`;
    } catch {
      ruleStamp = "";
    }
    const parsed = readJsonCacheSafe(cachePath);
    if (
      parsed &&
      parsed.v === 1 &&
      parsed.appRoot === canonicalRoot &&
      parsed.ruleStamp === ruleStamp &&
      parsed.entries &&
      typeof parsed.entries === "object"
    ) {
      prevEntries = parsed.entries;
      nextEntries = { ...prevEntries };
    } else {
      cacheDirty = true;
    }
  }

  let linter = null;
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
    const rel = path.relative(canonicalRoot, f).replace(/\\/g, "/");
    let mtimeMs = 0;
    let size = 0;
    if (canUseCache && ruleStamp) {
      try {
        const st = fs.statSync(f);
        mtimeMs = Math.trunc(st.mtimeMs);
        size = st.size;
        const cached = prevEntries[rel];
        if (cached && cached.mtimeMs === mtimeMs && cached.size === size && Array.isArray(cached.violations)) {
          violations.push(...cached.violations);
          nextEntries[rel] = cached;
          continue;
        }
      } catch {
        // fall through to lint
      }
      cacheDirty = true;
    }

    if (!linter) linter = new Linter({ configType: "flat" });
    const src = fs.readFileSync(f, "utf8");
    const msgs = linter
      .verify(src, config, { filename: f })
      .filter((m) => m.ruleId === "local/sync-tdz");
    const fileViolations = msgs.map((m) => `${rel}:${m.line}:${m.column} ${m.message}`);
    violations.push(...fileViolations);
    if (canUseCache && ruleStamp && size >= 0) {
      nextEntries[rel] = { mtimeMs, size, violations: fileViolations };
    }
  }

  if (canUseCache && ruleStamp && cacheDirty) {
    writeJsonCacheAtomic(cachePath, { v: 1, appRoot: canonicalRoot, ruleStamp, entries: nextEntries });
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
