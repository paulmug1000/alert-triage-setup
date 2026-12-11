import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";

resetOfflineHarness();

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const { buildReconPlAddsFromBundle_ } = await import("../../services/nativeMasterComparisonService.js");
const {
  buildPlAddsGridFromAdjustments,
  rebuildReconPlAddsGridFromPeriods,
} = await import("../../services/relationalReconService.js");
const { ymdToSerial } = await import("../../services/utils/sheetPrimitives.js");

test("Cat80.1: buildReconPlAddsFromBundle_ preserves fallback PLAdds rows against all-zero adjustments (no blank vs 0 PLComp drift)", () => {
  const zeroCats = [
    "Advertising & Marketing",
    "Audit & Accountancy fees",
    "Bank Fees",
    "Consulting",
    "Depreciation Expense",
    "Insurance",
    "Travel and Subsistence (on jobs only)",
  ];
  const plAdjustments = [];
  for (const [mk, ym] of [
    ["2607", "2026-07"],
    ["2608", "2026-08"],
    ["2609", "2026-09"],
    ["2610", "2026-10"],
    ["2611", "2026-11"],
  ]) {
    for (const acct of [...zeroCats, "IT Software and Information"]) {
      plAdjustments.push({ month_key: mk, period_ym: ym, account_name: acct, amount: 0, raw_amount: 0 });
    }
  }

  const reconBundle = {
    config: {
      pl_adds_grid: [
        [
          "Category",
          ymdToSerial(2026, 7, 1),
          ymdToSerial(2026, 8, 1),
          ymdToSerial(2026, 9, 1),
          ymdToSerial(2026, 10, 1),
          ymdToSerial(2026, 11, 1),
        ],
        ["IT Software and Information", 0, 0, 0, 0, 0],
        ["[Total for month]", 0, 0, 0, 0, 0],
      ],
      data_grid: [],
    },
    periods: [
      { month_key: "2607", col_count: 119, pl_adds_json: [] },
      { month_key: "2608", col_count: 119, pl_adds_json: [] },
      { month_key: "2609", col_count: 119, pl_adds_json: [] },
      { month_key: "2610", col_count: 119, pl_adds_json: [] },
      { month_key: "2611", col_count: 119, pl_adds_json: [] },
    ],
    plAdjustments,
  };

  const result = buildReconPlAddsFromBundle_(reconBundle);
  assert.equal(result.length, 3, "All-zero adjustments must not inflate the 3-row fallback grid with zero-only categories");
  assert.equal(result[0][0], "Category");
  assert.equal(result[1][0], "IT Software and Information");
  assert.equal(result[2][0], "[Total for month]");
});

test("Cat80.2: buildReconPlAddsFromBundle_ inserts a non-zero category and updates [Total for month]", () => {
  const reconBundle = {
    config: {
      pl_adds_grid: [
        ["Category", ymdToSerial(2026, 10, 1), ymdToSerial(2026, 11, 1)],
        ["IT Software and Information", 0, 0],
        ["[Total for month]", 0, 0],
      ],
      data_grid: [],
    },
    periods: [
      { month_key: "2610", col_count: 119, pl_adds_json: [] },
      { month_key: "2611", col_count: 119, pl_adds_json: [] },
    ],
    plAdjustments: [
      { month_key: "2610", period_ym: "2026-10", account_name: "IT Software and Information", amount: 150, raw_amount: 150 },
      { month_key: "2611", period_ym: "2026-11", account_name: "Advertising & Marketing", amount: 245.5, raw_amount: 245.5 },
      { month_key: "2611", period_ym: "2026-11", account_name: "Consulting", amount: 0, raw_amount: 0 },
    ],
  };

  const result = buildReconPlAddsFromBundle_(reconBundle);
  assert.equal(result.length, 4);
  assert.equal(result[1][0], "IT Software and Information");
  assert.equal(result[1][1], 150);
  assert.equal(result[2][0], "Advertising & Marketing");
  assert.equal(result[2][2], 245.5);
  assert.deepEqual(result[3], ["[Total for month]", 150, 245.5]);
});

test("Cat80.3: buildReconPlAddsFromBundle_ delegates to rebuildReconPlAddsGridFromPeriods when plAdjustments is empty", () => {
  const reconBundle = {
    config: {
      pl_adds_grid: [
        ["Category", ymdToSerial(2026, 10, 1)],
        ["IT Software and Information", 0],
        ["[Total for month]", 0],
      ],
      data_grid: [],
    },
    periods: [
      {
        month_key: "2610",
        col_count: 119,
        pl_adds_json: [{ accountName: "Bank Fees", amount: 42.25 }],
      },
    ],
    plAdjustments: [],
  };

  const result = buildReconPlAddsFromBundle_(reconBundle);
  assert.equal(result.length, 4);
  assert.equal(result[2][0], "Bank Fees");
  assert.equal(result[2][1], 42.25);
  assert.deepEqual(result[3], ["[Total for month]", 42.25]);
});

test("Cat80.4: PLAdds month header serials are exact integer ymdToSerial values across BST summer and GMT winter months", () => {
  const testMonths = [
    ["2601", 1, ymdToSerial(2026, 1, 1)],
    ["2604", 4, ymdToSerial(2026, 4, 1)],
    ["2607", 7, ymdToSerial(2026, 7, 1)],
    ["2608", 8, ymdToSerial(2026, 8, 1)],
    ["2609", 9, ymdToSerial(2026, 9, 1)],
    ["2610", 10, ymdToSerial(2026, 10, 1)],
    ["2611", 11, ymdToSerial(2026, 11, 1)],
  ];

  // 1) buildPlAddsGridFromAdjustments without fallback
  const noFb = buildPlAddsGridFromAdjustments({
    plAdjustments: testMonths.map(([mk]) => ({
      month_key: mk,
      account_name: "IT Software and Information",
      amount: 10,
      raw_amount: 10,
    })),
    periods: testMonths.map(([mk]) => ({ month_key: mk, col_count: 119 })),
  });
  for (let i = 0; i < testMonths.length; i++) {
    const serial = noFb[0][i + 1];
    assert.equal(Number.isInteger(serial), true, `Expected integer serial for ${testMonths[i][0]}, got ${serial}`);
    assert.equal(serial, testMonths[i][2]);
  }

  // 2) rebuildReconPlAddsGridFromPeriods missing-month append path
  const appended = rebuildReconPlAddsGridFromPeriods({
    plAddsGrid: [
      ["Category", ymdToSerial(2026, 1, 1)],
      ["IT Software and Information", 10],
      ["[Total for month]", 10],
    ],
    periods: testMonths.slice(1).map(([mk]) => ({
      month_key: mk,
      col_count: 119,
      pl_adds_json: [{ accountName: "IT Software and Information", amount: 15 }],
    })),
  });
  for (let i = 0; i < testMonths.length; i++) {
    const serial = appended[0][i + 1];
    assert.equal(Number.isInteger(serial), true, `Expected integer appended serial for ${testMonths[i][0]}, got ${serial}`);
    assert.equal(serial, testMonths[i][2]);
  }

  // 3) rebuildReconPlAddsGridFromPeriods empty-header synthesis path
  const synthesized = rebuildReconPlAddsGridFromPeriods({
    plAddsGrid: [],
    periods: testMonths.map(([mk]) => ({
      month_key: mk,
      col_count: 119,
      pl_adds_json: [{ accountName: "IT Software and Information", amount: 25 }],
    })),
  });
  for (let i = 0; i < testMonths.length; i++) {
    const serial = synthesized[0][i + 1];
    assert.equal(Number.isInteger(serial), true, `Expected integer synthesized serial for ${testMonths[i][0]}, got ${serial}`);
    assert.equal(serial, testMonths[i][2]);
  }
});

test("Cat80.5: Source contracts prevent unaligned buildPlAddsGridFromAdjustments calls and UTC dateToSerial drift", () => {
  const nativeCompSrc = fs.readFileSync(
    path.join(ROOT, "services/nativeMasterComparisonService.js"),
    "utf8"
  );
  const helperBodyStart = nativeCompSrc.indexOf("export function buildReconPlAddsFromBundle_");
  const helperBodyEnd = nativeCompSrc.indexOf("export async function evaluateNativeMasterComparisonsInMemory");
  assert.ok(helperBodyStart >= 0 && helperBodyEnd > helperBodyStart);
  const outsideHelperSrc =
    nativeCompSrc.slice(0, helperBodyStart) + nativeCompSrc.slice(helperBodyEnd);
  assert.equal(
    outsideHelperSrc.includes("buildPlAddsGridFromAdjustments("),
    false,
    "nativeMasterComparisonService.js must route all PLAdds reconstruction through buildReconPlAddsFromBundle_"
  );

  const reconSrc = fs.readFileSync(
    path.join(ROOT, "services/relationalReconService.js"),
    "utf8"
  );
  assert.equal(
    reconSrc.includes("dateToSerial(new Date(Date.UTC("),
    false,
    "relationalReconService.js must use timezone-independent ymdToSerial(fullYear, mm, 1) for month headers"
  );
});
