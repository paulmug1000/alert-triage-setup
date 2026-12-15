import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function collectFiles(dir, predicate) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectFiles(fullPath, predicate));
    } else if (predicate(fullPath)) {
      out.push(fullPath);
    }
  }
  return out;
}

test("Cat112.1: Pulse UI never prompts users about automatic placeholder creation", () => {
  const pulseDirs = [
    path.join(ROOT, "components", "portal"),
    path.join(ROOT, "pages", "pulse"),
    path.join(ROOT, "pages", "portal"),
  ];
  const pulseFiles = pulseDirs.flatMap((dir) =>
    collectFiles(dir, (fullPath) => /\.(js|jsx)$/.test(path.basename(fullPath)))
  );
  assert.ok(pulseFiles.length >= 30, `Expected at least 30 Pulse files, found ${pulseFiles.length}`);

  const forbiddenPatterns = [
    /underAllocationPrompt/,
    /bypassUnderAllocationWarning/,
    /Confirm placeholder allocation/i,
    /New automatic placeholders will be created/i,
  ];

  for (const filePath of pulseFiles) {
    const src = fs.readFileSync(filePath, "utf8");
    const rel = path.relative(ROOT, filePath).replace(/\\/g, "/");
    for (const pattern of forbiddenPatterns) {
      assert.equal(
        pattern.test(src),
        false,
        `${rel} still contains forbidden placeholder prompt pattern: ${pattern}`
      );
    }
  }
});

test("Cat112.2: PortalJobsView keeps over-allocation guards and submits directly to /api/portal/save-job", () => {
  const src = fs.readFileSync(
    path.join(ROOT, "components", "portal", "PortalJobsView.jsx"),
    "utf8"
  );

  assert.match(src, /nonAutoInvoicesTotal\s*>\s*totalBillable\s*\+\s*0\.01/);
  assert.match(src, /nonAutoExpensesTotal\s*>\s*jobDirectCosts\s*\+\s*0\.01/);
  assert.match(src, /fetch\("\/api\/portal\/save-job"/);
});

test("Cat112.3: /api/portal/save-job creates automatic PLACE-INV and PLACE-EXP placeholders behind the scenes", () => {
  const src = fs.readFileSync(
    path.join(ROOT, "pages", "api", "portal", "save-job.js"),
    "utf8"
  );

  assert.match(src, /generateAutoPlaceholderRef_\("PLACE-INV"\)/);
  assert.match(src, /generateAutoPlaceholderRef_\("PLACE-EXP"\)/);
});
