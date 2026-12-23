import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import { registerHooks } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !path.extname(specifier) &&
      context.parentURL?.startsWith("file:") &&
      !context.parentURL.includes("/node_modules/")
    ) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL));
      const jsCandidate = path.resolve(parentDir, `${specifier}.js`);
      if (fs.existsSync(jsCandidate)) {
        return nextResolve(pathToFileURL(jsCandidate).href, context);
      }
    }
    return nextResolve(specifier, context);
  },
});

await import("./helpers/offline-harness.mjs");

const { formatOutgoingsAssignmentMonth } = await import("../../utils/helpers.js");

const appRoot = fs.existsSync(path.join(process.cwd(), "utils"))
  ? process.cwd()
  : path.join(process.cwd(), "pulse-management-system");
const readRel = (rel) => readModuleFamilySource(appRoot, rel);

test("Cat164.1: formatOutgoingsAssignmentMonth formats target month using writeOutgoingsExpense precedence", () => {
  assert.equal(formatOutgoingsAssignmentMonth({ expenseMonth: "2026-12" }), "Dec 2026");
  assert.equal(formatOutgoingsAssignmentMonth({ expenseMonth: "", recDate: "16-Dec-26" }), "Dec 2026");
  assert.equal(formatOutgoingsAssignmentMonth({ expenseMonth: "Jan-27" }), "Jan 2027");

  // Precedence: expenseMonth > recDate > fallbackDate
  assert.equal(
    formatOutgoingsAssignmentMonth({ expenseMonth: "2026-11", recDate: "16-Dec-26" }, "01-Jan-27"),
    "Nov 2026"
  );
  assert.equal(
    formatOutgoingsAssignmentMonth({ expenseMonth: "", recDate: "05-Oct-26" }, "01-Jan-27"),
    "Oct 2026"
  );

  // Fallback date when both expenseMonth and recDate are empty
  assert.equal(formatOutgoingsAssignmentMonth({ expenseMonth: "", recDate: "" }, "14-Feb-27"), "Feb 2027");

  // Unparseable raw expenseMonth returns trimmed string without throwing
  assert.equal(formatOutgoingsAssignmentMonth({ expenseMonth: "  unparsed-month  " }), "unparsed-month");

  // Empty / invalid inputs return ""
  assert.equal(formatOutgoingsAssignmentMonth(null), "");
  assert.equal(formatOutgoingsAssignmentMonth(undefined), "");
  assert.equal(formatOutgoingsAssignmentMonth({}), "");
});

test("Cat164.2: Source contract check for Assigned month display in TriageAnalysisView and triageAnalyzerService", () => {
  const triageViewSrc = readRel("components/TriageAnalysisView.jsx");
  assert.ok(triageViewSrc.includes("formatOutgoingsAssignmentMonth"));
  assert.ok(triageViewSrc.includes("option.matchType === \"category\" && option.outgoingsData"));
  assert.ok(triageViewSrc.includes("assignedMonthLabel"));
  assert.ok(triageViewSrc.includes("Assigned month:"));

  const analyzerSrc = readRel("services/triageAnalyzerService.js");
  assert.ok(analyzerSrc.includes("formatOutgoingsAssignmentMonth"));
  assert.ok(analyzerSrc.includes("const expMonthDisplay = formatOutgoingsAssignmentMonth("));
  assert.ok(analyzerSrc.includes("Will be assigned to ${expMonthDisplay}."));
  assert.ok(analyzerSrc.includes("this expense will be assigned to ${expMonthDisplay}"));
  // 1 in formatOutgoingsAssignmentMonth({ expenseMonth: expMonthIso, ... }) + 2 in outgoingsData blocks
  assert.equal((analyzerSrc.match(/expenseMonth:\s*expMonthIso/g) || []).length, 3);
});
