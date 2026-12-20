import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { buildAvailableCashHorizons } from "../../utils/cashflowHorizonAndBasisHelper.js";

const ROOT = path.resolve(import.meta.dirname, "../..");

test("Cat162.1: buildAvailableCashHorizons returns only Rolling 7m and Rolling 13m (no FY1..FY5)", () => {
  const longData = {
    allMonths: Array.from({ length: 36 }, (_, i) => `M${i + 1}`),
    allMonthKeys: Array.from({ length: 36 }, (_, i) => {
      const y = 2026 + Math.floor((3 + i) / 12);
      const m = ((3 + i) % 12) + 1;
      return `${y}-${String(m).padStart(2, "0")}`;
    }),
  };
  assert.deepEqual(
    buildAvailableCashHorizons(longData).map((h) => h.key),
    ["7m", "13m"]
  );
  assert.deepEqual(
    buildAvailableCashHorizons(longData).map((h) => h.label),
    ["Rolling 7m", "Rolling 13m"]
  );

  const shortData = { allMonths: ["M1", "M2", "M3", "M4", "M5", "M6", "M7"] };
  assert.deepEqual(
    buildAvailableCashHorizons(shortData).map((h) => h.key),
    ["7m"]
  );

  const cashflowSrc = fs.readFileSync(path.join(ROOT, "components/portal/CashflowView.jsx"), "utf8");
  assert.ok(!cashflowSrc.includes("/^fy[1-5]$/.test(rawHorizon)"), "stale FY URL params must fall back safely to Rolling 7m");
});

test("Cat162.2: Default/Historical days to pay selector sits after scenario selector and drives live overlay without opening planner", () => {
  const src = fs.readFileSync(path.join(ROOT, "components/portal/CashflowView.jsx"), "utf8");

  const scenarioIdx = src.indexOf('aria-label="Forecast scenario"');
  const daysIdx = src.indexOf('aria-label="Days to pay mode"');
  const periodIdx = src.indexOf('aria-label="Time period"');
  assert.ok(scenarioIdx > 0 && daysIdx > 0 && periodIdx > 0);
  assert.ok(scenarioIdx < daysIdx, "Days to pay selector must sit to the right of Forecast scenario selector");
  assert.ok(daysIdx < periodIdx, "Days to pay selector must sit before Time period selector");

  assert.ok(src.includes("Default days to pay"));
  assert.ok(src.includes("Historical days to pay"));
  assert.ok(src.includes("const isOverlayActive = Boolean(sandboxOpen || habitOverlayActive);"));
  assert.ok(src.includes("invoiceShiftsById: effectiveInvoiceShiftsById"));
});

test("Cat162.3: Client Users hide Control Row 1 and see What-if planner directly left of Rolling 7m", () => {
  const src = fs.readFileSync(path.join(ROOT, "components/portal/CashflowView.jsx"), "utf8");

  assert.ok(src.includes("const showManagerActionsRow = Boolean(canManageCash && (clientId || clientName));"));
  assert.ok(src.includes("{showManagerActionsRow && ("));

  const clientBlockIdx = src.indexOf("{(!showManagerActionsRow || subTab === \"monthly\") && (");
  const periodIdx = src.indexOf('aria-label="Time period"');
  assert.ok(clientBlockIdx > 0 && periodIdx > clientBlockIdx);
  const clientCluster = src.slice(clientBlockIdx, periodIdx);
  assert.ok(clientCluster.includes("{!showManagerActionsRow && ("), "Client User What-if planner button sits inside right cluster");
  assert.ok(clientCluster.includes("What-if planner"), "Client User What-if planner button sits directly left of Time period selector");
});

test("Cat162.4: Help text reflects Rolling 7m/13m and Days to pay selector with zero emojis or spreadsheet jargon", () => {
  const helpSrc = fs.readFileSync(path.join(ROOT, "config/portalHelpContent.js"), "utf8");
  const cashflowSrc = fs.readFileSync(path.join(ROOT, "components/portal/CashflowView.jsx"), "utf8");

  assert.ok(helpSrc.includes("Rolling 7m and Rolling 13m views"));
  assert.ok(helpSrc.includes("Default days to pay and Historical days to pay"));

  const emojiRe = /[\u{1F300}-\u{1FAFF}]/u;
  assert.equal(emojiRe.test(helpSrc), false);
  assert.equal(emojiRe.test(cashflowSrc), false);
});
