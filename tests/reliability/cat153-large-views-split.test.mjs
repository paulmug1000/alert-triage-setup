import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const APP_ROOT = path.resolve(process.cwd());
const MAX_COMPONENT_BYTES = 450 * 1024;

function walkJsx(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkJsx(full, out);
    else if (ent.name.endsWith(".jsx")) out.push(full);
  }
  return out;
}

export const name = "cat153-large-views-split";

export async function run() {
  // 1. Confirm all 6 split files exist and are balanced well below Babel's 500 KB threshold
  const splitFiles = [
    "components/portal/PortalJobsView.jsx",
    "components/portal/PortalJobEditModal.jsx",
    "components/portal/PortalJobModalItemsSection.jsx",
    "components/BudgetView.jsx",
    "components/budget/BudgetLowerSectionsAndModals.jsx",
    "components/budget/BudgetEditableCells.jsx",
  ];
  const sizes = {};
  for (const rel of splitFiles) {
    const full = path.join(APP_ROOT, rel);
    assert.ok(fs.existsSync(full), `Missing split module: ${rel}`);
    const bytes = fs.statSync(full).size;
    sizes[rel] = `${(bytes / 1024).toFixed(1)} KB`;
    assert.ok(bytes < MAX_COMPONENT_BYTES, `${rel} (${sizes[rel]}) must be under 450 KB`);
  }

  // 2. Guard against any future component/page growing past 450 KB (Babel >500 KB deoptimization ceiling)
  const allJsx = [...walkJsx(path.join(APP_ROOT, "components")), ...walkJsx(path.join(APP_ROOT, "pages"))];
  const oversized = [];
  for (const full of allJsx) {
    const bytes = fs.statSync(full).size;
    if (bytes >= MAX_COMPONENT_BYTES) {
      oversized.push(`${path.relative(APP_ROOT, full).replace(/\\/g, "/")} (${(bytes / 1024).toFixed(1)} KB)`);
    }
  }
  assert.deepEqual(oversized, [], `Oversized JSX files (>= 450 KB): ${oversized.join(", ")}`);

  // 3. Verify named re-exports remain intact on BudgetView.jsx
  const bvSrc = fs.readFileSync(path.join(APP_ROOT, "components/BudgetView.jsx"), "utf8");
  assert.ok(bvSrc.includes("export { parseSheetDate, isBudgetCellEditable }"), "BudgetView must re-export parseSheetDate and isBudgetCellEditable");

  // 4. Verify classic JSX React import is present on split files used by SSR/esbuild render tests
  for (const rel of [
    "components/portal/PortalJobsView.jsx",
    "components/portal/PortalJobEditModal.jsx",
    "components/portal/PortalJobModalItemsSection.jsx",
    "components/BudgetView.jsx",
    "components/budget/BudgetLowerSectionsAndModals.jsx",
    "components/budget/BudgetEditableCells.jsx",
  ]) {
    const src = fs.readFileSync(path.join(APP_ROOT, rel), "utf8");
    assert.match(src, /^import React[\s,]/m, `${rel} must import React for classic JSX/SSR test compatibility`);
  }

  return { passed: true, sizes };
}

if (import.meta.url === `file://${process.argv[1].replace(/\\/g, "/")}` || process.argv[1]?.endsWith("cat153-large-views-split.test.mjs")) {
  run()
    .then((res) => {
      console.log(`PASS ${name}:`, JSON.stringify(res));
    })
    .catch((err) => {
      console.error(`FAIL ${name}:`, err);
      process.exit(1);
    });
}
