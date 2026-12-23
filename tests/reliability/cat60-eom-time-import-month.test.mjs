import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import "./helpers/offline-harness.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const {
  getPreviousCalendarMonthKey_,
  resolveTimeImportTargetMonth_,
  handleProcessTimeDocument,
} = await import("../../services/importTools.js");

test("Cat60.1: getPreviousCalendarMonthKey_ computes previous calendar month without 31st-day rollover bugs", () => {
  assert.equal(getPreviousCalendarMonthKey_(new Date(2026, 11, 9)), "2026-11");
  assert.equal(getPreviousCalendarMonthKey_(new Date(2026, 0, 15)), "2025-12");
  assert.equal(getPreviousCalendarMonthKey_(new Date(2026, 2, 31)), "2026-02");
});

test("Cat60.2: resolveTimeImportTargetMonth_ defaults to previous month and honours explicit task-list / confirmed overrides", () => {
  const dec9 = new Date(2026, 11, 9);

  // Default fallback (no explicit month) -> previous calendar month
  const defRes = resolveTimeImportTargetMonth_({ now: dec9 });
  assert.deepEqual(defRes, {
    ok: true,
    targetMonthKey: "2026-11",
    targetMonthStr: "Nov 2026",
    source: "default_previous_month",
  });

  // Explicit targetMonthKey (e.g. chosen on Time import selector or task list target)
  const targetRes = resolveTimeImportTargetMonth_({ targetMonthKey: "2026-10", now: dec9 });
  assert.deepEqual(targetRes, {
    ok: true,
    targetMonthKey: "2026-10",
    targetMonthStr: "Oct 2026",
    source: "targetMonthKey",
  });

  // Explicit workMonthKey (e.g. Nov 2026 task list -> Oct 2026 target month)
  const workRes = resolveTimeImportTargetMonth_({ workMonthKey: "2026-11", now: dec9 });
  assert.deepEqual(workRes, {
    ok: true,
    targetMonthKey: "2026-10",
    targetMonthStr: "Oct 2026",
    source: "workMonthKey",
  });

  // confirmedMonth takes precedence over targetMonthKey (both MMM YYYY and YYYY-MM)
  const confStrRes = resolveTimeImportTargetMonth_({
    confirmedMonth: "Sep 2026",
    targetMonthKey: "2026-10",
    now: dec9,
  });
  assert.deepEqual(confStrRes, {
    ok: true,
    targetMonthKey: "2026-09",
    targetMonthStr: "Sep 2026",
    source: "confirmedMonth",
  });

  const confKeyRes = resolveTimeImportTargetMonth_({
    confirmedMonth: "2026-08",
    targetMonthKey: "2026-10",
    now: dec9,
  });
  assert.deepEqual(confKeyRes, {
    ok: true,
    targetMonthKey: "2026-08",
    targetMonthStr: "Aug 2026",
    source: "confirmedMonth",
  });

  // Malformed inputs fail cleanly
  assert.equal(resolveTimeImportTargetMonth_({ targetMonthKey: "2026-13", now: dec9 }).ok, false);
  assert.equal(resolveTimeImportTargetMonth_({ workMonthKey: "bad", now: dec9 }).ok, false);
  assert.equal(resolveTimeImportTargetMonth_({ confirmedMonth: "not-a-month", now: dec9 }).ok, false);
});

test("Cat60.3: Time import backend and UI wire previous-month default and task-list month context end-to-end", () => {
  const importSrc = fs.readFileSync(path.join(ROOT, "services/importTools.js"), "utf8");
  const useEomSrc = fs.readFileSync(path.join(ROOT, "hooks/useEoM.js"), "utf8");
  const useToolsSrc = fs.readFileSync(path.join(ROOT, "hooks/useTools.js"), "utf8");
  const toolsViewSrc = readModuleFamilySource(ROOT, "components/ToolsView.jsx");

  assert.equal(typeof handleProcessTimeDocument, "function");

  // Backend uses deterministic resolver and does not fall back to AI-extracted period
  const timeHandlerBlock = importSrc.slice(importSrc.indexOf("export async function handleProcessTimeDocument"));
  assert.ok(timeHandlerBlock.includes("resolveTimeImportTargetMonth_({ confirmedMonth, targetMonthKey, workMonthKey })"));
  assert.ok(timeHandlerBlock.includes("if (!resolvedMonth.ok)"));
  assert.ok(!timeHandlerBlock.includes("confirmedMonth || extractedData.period"));
  assert.ok(!timeHandlerBlock.includes('status: "CONFIRM_PERIOD"'));
  assert.ok(timeHandlerBlock.includes('set mappedName to "NEW_STARTER"'));
  assert.ok(timeHandlerBlock.includes("CRITICAL: Do NOT create entries for names in the list"));

  // useEoM initializes eomTimeMonthKey to previous calendar month via eomWorkMonthToTargetMonth
  assert.ok(useEomSrc.includes("const [eomTimeMonthKey, setEomTimeMonthKey] = useState"));
  assert.ok(useEomSrc.includes("const [eomTimeSourceWorkMonthKey, setEomTimeSourceWorkMonthKey] = useState"));
  assert.ok(useEomSrc.includes("eomWorkMonthToTargetMonth(currentWorkMonthKey)"));

  // useTools passes targetMonthKey in process_time_document payload
  assert.ok(useToolsSrc.includes("timeTargetMonthKey"));
  assert.ok(useToolsSrc.includes("targetMonthKey: effectiveTimeTargetMonthKey"));

  // ToolsView wires both task-list buttons, top tab, and Import period selector
  const taskListMatches = toolsViewSrc.match(/openTimeImportFromTaskList\(eomMonthKey\)/g) || [];
  assert.equal(taskListMatches.length, 2, "Both overview and client-detail Import time buttons pass eomMonthKey");
  assert.ok(toolsViewSrc.includes("openTimeImportDefault()"));
  assert.ok(toolsViewSrc.includes("Import period"));
  assert.ok(toolsViewSrc.includes("Default: previous month"));
});
