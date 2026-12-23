import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  CASH_SCENARIO_OPTIONS,
  CASH_PIPELINE_BASIS_OPTIONS,
  buildAvailableCashHorizons,
} from "../../utils/cashflowHorizonAndBasisHelper.js";

const ROOT = path.resolve(import.meta.dirname, "../..");

test("Cat162.1: buildAvailableCashHorizons returns only Rolling 7m and Rolling 13m with tooltip descriptions", () => {
  const longData = {
    allMonths: Array.from({ length: 36 }, (_, i) => `M${i + 1}`),
    allMonthKeys: Array.from({ length: 36 }, (_, i) => {
      const y = 2026 + Math.floor((3 + i) / 12);
      const m = ((3 + i) % 12) + 1;
      return `${y}-${String(m).padStart(2, "0")}`;
    }),
  };
  const longHorizons = buildAvailableCashHorizons(longData);
  assert.deepEqual(
    longHorizons.map((h) => h.key),
    ["7m", "13m"]
  );
  assert.deepEqual(
    longHorizons.map((h) => h.label),
    ["Rolling 7m", "Rolling 13m"]
  );
  for (const h of longHorizons) {
    assert.ok(h.title && h.description, `Horizon ${h.key} should include title and description tooltip`);
  }

  const shortData = { allMonths: ["M1", "M2", "M3", "M4", "M5", "M6", "M7"] };
  assert.deepEqual(
    buildAvailableCashHorizons(shortData).map((h) => h.key),
    ["7m"]
  );

  const cashflowSrc = readModuleFamilySource(ROOT, "components/portal/CashflowView.jsx");
  assert.ok(!cashflowSrc.includes("/^fy[1-5]$/.test(rawHorizon)"), "stale FY URL params must fall back safely to Rolling 7m");
});

test("Cat162.2: Compact selector labels and styled hover tooltips cover every cashflow option", () => {
  assert.deepEqual(
    CASH_SCENARIO_OPTIONS.map((o) => o.label),
    ["Excl pipeline", "Incl pipeline", "Incl NB"]
  );
  for (const opt of [...CASH_SCENARIO_OPTIONS, ...CASH_PIPELINE_BASIS_OPTIONS]) {
    assert.ok(opt.title && opt.description, `Option ${opt.key} should include title and description tooltip`);
  }

  const src = readModuleFamilySource(ROOT, "components/portal/CashflowView.jsx");

  const viewIdx = src.indexOf('aria-label="Forecast view"');
  const scenarioIdx = src.indexOf('aria-label="Forecast scenario"');
  const termsIdx = src.indexOf('aria-label="Payment terms mode"');
  const periodIdx = src.indexOf('aria-label="Time period"');
  assert.ok(viewIdx > 0 && scenarioIdx > 0 && termsIdx > 0 && periodIdx > 0);
  assert.ok(viewIdx < scenarioIdx && scenarioIdx < termsIdx && termsIdx < periodIdx);

  assert.ok(src.includes('label: "Monthly"'));
  assert.ok(src.includes('label: "Weekly"'));
  assert.ok(src.includes('label: "Default terms"'));
  assert.ok(src.includes('label: "Historical terms"'));
  assert.ok(src.includes("showToolbarTip"));
  assert.ok(src.includes('role="tooltip"'));
  assert.ok(src.includes("const isOverlayActive = Boolean(sandboxOpen || habitOverlayActive);"));
  assert.ok(src.includes("invoiceShiftsById: effectiveInvoiceShiftsById"));
});

test("Cat162.3: Client Users hide Control Row 1 and see What-if planner directly left of Rolling 7m", () => {
  const src = readModuleFamilySource(ROOT, "components/portal/CashflowView.jsx");

  assert.ok(src.includes("const showManagerActionsRow = Boolean(canManageCash && (clientId || clientName));"));
  assert.ok(src.includes("{showManagerActionsRow && ("));

  const clientBlockIdx = src.indexOf("{(!showManagerActionsRow || subTab === \"monthly\") && (");
  const periodIdx = src.indexOf('aria-label="Time period"');
  assert.ok(clientBlockIdx > 0 && periodIdx > clientBlockIdx);
  const clientCluster = src.slice(clientBlockIdx, periodIdx);
  assert.ok(clientCluster.includes("{!showManagerActionsRow && ("), "Client User What-if planner button sits inside right cluster");
  assert.ok(clientCluster.includes("What-if planner"), "Client User What-if planner button sits directly left of Time period selector");
});

test("Cat162.4: Help text reflects updated compact labels with zero emojis or spreadsheet jargon", () => {
  const helpSrc = fs.readFileSync(path.join(ROOT, "config/portalHelpContent.js"), "utf8");
  const cashflowSrc = readModuleFamilySource(ROOT, "components/portal/CashflowView.jsx");

  assert.ok(helpSrc.includes("Monthly (Rolling 7m and Rolling 13m views) and Weekly"));
  assert.ok(helpSrc.includes("Excl pipeline, Incl pipeline (Weighted or All 75%+), and Incl NB"));
  assert.ok(helpSrc.includes("Default terms and Historical terms"));

  const emojiRe = /[\u{1F300}-\u{1FAFF}]/u;
  assert.equal(emojiRe.test(helpSrc), false);
  assert.equal(emojiRe.test(cashflowSrc), false);
});
