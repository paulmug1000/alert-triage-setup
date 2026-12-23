import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import "./helpers/offline-harness.mjs";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");

function readRel(relPath) { return readModuleFamilySource(REPO_ROOT, relPath); }

const { computePortalMakingUpCosRow } = await import("../../utils/portalDirectCostsHelpers.js");
const { extendPortalKeyDataFromSeries } = await import("../../services/metricSeriesService.js");

describe("Cat106: Portal Contractors Making up CoS row", () => {
  it("hides Making up CoS when target % is 0 and all months are 0", () => {
    const res = computePortalMakingUpCosRow({
      outgoingsMeta: {
        makingUpCosPct: 0,
        makingUpCosBase: [new Array(12).fill(0), new Array(12).fill(0)],
        makingUpCosHardZero: [new Array(12).fill(false), new Array(12).fill(false)],
      },
      selectedYear: 1,
      monthCount: 12,
    });
    assert.equal(res.shouldShow, false);
    assert.equal(res.hasAnyActiveMakingUpCos, false);
    assert.equal(res.targetPct, 0);
    assert.equal(res.targetPctLabel, "0%");
    assert.equal(res.fyTotal, 0);
    assert.equal(res.monthlyAmounts.length, 12);
    assert.ok(res.monthlyAmounts.every((v) => v === 0));
  });

  it("strips IEEE-754 float noise from target % and formats decimal percentages cleanly", () => {
    const res55 = computePortalMakingUpCosRow({
      outgoingsMeta: {
        makingUpCosPct: 0.55,
        makingUpCosBase: [[1000, 2000, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]],
        makingUpCosHardZero: [new Array(12).fill(false)],
      },
      selectedYear: 1,
      monthCount: 12,
    });
    assert.equal(res55.shouldShow, true);
    assert.equal(res55.hasAnyActiveMakingUpCos, true);
    assert.equal(res55.targetPct, 55);
    assert.equal(res55.targetPctLabel, "55%");
    assert.equal(res55.monthlyAmounts[0], 1000);
    assert.equal(res55.monthlyAmounts[1], 2000);
    assert.equal(res55.fyTotal, 3000);

    const resDec = computePortalMakingUpCosRow({
      outgoingsMeta: {
        makingUpCosPct: 0.425,
        makingUpCosBase: [new Array(12).fill(0)],
      },
      selectedYear: 1,
    });
    assert.equal(resDec.shouldShow, true);
    assert.equal(resDec.targetPct, 42.5);
    assert.equal(resDec.targetPctLabel, "42.5%");
    assert.equal(resDec.fyTotal, 0);

    const resStr = computePortalMakingUpCosRow({
      outgoingsMeta: {
        makingUpCosPct: "55%",
        makingUpCosBase: [new Array(12).fill(0)],
      },
      selectedYear: 1,
    });
    assert.equal(resStr.targetPct, 55);
    assert.equal(resStr.targetPctLabel, "55%");
  });

  it("handles multi-year indexing, hard-zero overrides, target=0 with non-zero month, and EUR formatting", () => {
    const outgoingsMeta = {
      makingUpCosPct: 0.5,
      makingUpCosBase: [
        new Array(12).fill(100),
        new Array(12).fill(200),
        new Array(12).fill(300),
        [400, 500, 600, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      ],
      makingUpCosHardZero: [
        new Array(12).fill(false),
        new Array(12).fill(false),
        new Array(12).fill(false),
        [false, true, false, false, false, false, false, false, false, false, false, false],
      ],
    };

    const y2 = computePortalMakingUpCosRow({ outgoingsMeta, selectedYear: 2 });
    assert.equal(y2.fyTotal, 2400);
    assert.ok(y2.monthlyAmounts.every((v) => v === 200));

    const y4 = computePortalMakingUpCosRow({ outgoingsMeta, selectedYear: 4 });
    assert.equal(y4.shouldShow, true);
    assert.equal(y4.monthlyAmounts[0], 400);
    assert.equal(y4.monthlyAmounts[1], 0); // hard-zeroed
    assert.equal(y4.hardZeroMonths[1], true);
    assert.equal(y4.monthlyAmounts[2], 600);
    assert.equal(y4.fyTotal, 1000);

    // Target 0% but non-zero month in FY1 still shows
    const zeroPctNonZeroVal = computePortalMakingUpCosRow({
      outgoingsMeta: {
        makingUpCosPct: 0,
        makingUpCosBase: [[0, 250.5, ...new Array(10).fill(0)]],
      },
      selectedYear: 1,
    });
    assert.equal(zeroPctNonZeroVal.shouldShow, true);
    assert.equal(zeroPctNonZeroVal.targetPctLabel, "0%");
    assert.equal(zeroPctNonZeroVal.fyTotal, 250.5);

    // EUR string inputs
    const eurRes = computePortalMakingUpCosRow({
      outgoingsMeta: {
        makingUpCosPct: 0.5,
        makingUpCosBase: [["€1.250", "€2.500", ...new Array(10).fill("€0")]],
      },
      selectedYear: 1,
      thousandsSeparator: ".",
    });
    assert.equal(eurRes.monthlyAmounts[0], 1250);
    assert.equal(eurRes.monthlyAmounts[1], 2500);
    assert.equal(eurRes.fyTotal, 3750);
  });

  it("extendPortalKeyDataFromSeries propagates R112HardZero across 4+ FYs and falls back makingUpCosPct from outRes.a112", () => {
    const fyCount = 4;
    const months = [];
    for (let y = 0; y < fyCount; y++) {
      for (let m = 0; m < 12; m++) {
        const calYear = 2025 + y + (m >= 9 ? 1 : 0);
        const calMonth = ((3 + m) % 12) + 1;
        months.push({ ym: `${calYear}-${String(calMonth).padStart(2, "0")}` });
      }
    }
    const r111 = new Array(48).fill(0);
    r111[0] = 500;
    r111[36] = 750;
    r111[37] = 0;
    const r112HardZero = new Array(48).fill(false);
    r112HardZero[37] = true;

    const extended = extendPortalKeyDataFromSeries(
      {
        fyCount,
        bridgeOffsetYears: 1,
        fyCalendar: { months, monthByYm: new Map(months.map((x, idx) => [x.ym, { fyIndex: Math.floor(idx / 12) + 1 }])) },
        inputs: { outgoingItems: [], vatPeriodActuals: [], outgoingPeriodTransactions: [] },
        outgoingsResult: {
          a112: 0.55,
          R111: r111,
          R112HardZero: r112HardZero,
          R245: new Array(48).fill(0),
          R6: new Array(48).fill(0),
          R7: new Array(48).fill(0),
          R235: new Array(48).fill(0),
          R236: new Array(48).fill(0),
        },
        nbToFindResult: {},
        salariesResult: {},
        tenantKeyInfo: {},
      },
      {
        outgoingsMeta: { makingUpCosPct: 0 },
        outgoings: { currentYear: 1, contractors: [], dividends: [], expenses: [] },
        nbtofind: {},
        salaries: { staff: [] },
      }
    );

    assert.equal(extended.outgoingsMeta.makingUpCosPct, 0.55);
    assert.equal(extended.outgoingsMeta.makingUpCosBase[3][0], 750);
    assert.equal(extended.outgoingsMeta.makingUpCosHardZero[3][1], true);
    assert.equal(extended.outgoingsMeta.makingUpCosHardZero[0][0], false);
  });

  it("PortalOutgoingsView renders non-editable Making up CoS row above Total, includes it in Total & CSV, and obeys Rules 11/13", () => {
    const src = readRel("components/portal/PortalOutgoingsView.jsx");

    const cosRowIdx = src.indexOf('data-testid="portal-making-up-cos-row"');
    const totalRowIdx = src.indexOf("{/* Total Row */}");
    assert.ok(cosRowIdx > -1, "PortalOutgoingsView must render portal-making-up-cos-row");
    assert.ok(totalRowIdx > -1, "PortalOutgoingsView must render Total Row");
    assert.ok(cosRowIdx < totalRowIdx, "Making up CoS row must render above Total row");

    // Target pill must be a non-editable span (no button/input inside the Making up CoS row block)
    const cosBlock = src.slice(cosRowIdx, totalRowIdx);
    assert.ok(cosBlock.includes('data-testid="making-up-cos-target-pct"'));
    assert.ok(cosBlock.includes("Making up CoS"));
    assert.ok(cosBlock.includes("Target:"));
    assert.equal(/<button\b|<input\b|onClick\s*=/.test(cosBlock), false, "Making up CoS row must be strictly non-editable");

    // KPI cards remain scoped to named contractors only
    assert.ok(src.includes("if (!outgoingsData || category !== \"contractors\" || !hasNamedMonthlyContractors) return null;"));
    assert.ok(src.includes("contractors: itemsList,"));

    // CSV export includes Making up CoS before Total
    assert.ok(src.includes("Making up CoS (Target: ${makingUpCosRow.targetPctLabel})"));

    // Rule 11 sentence case check (must not use Title Case "Making Up CoS")
    assert.equal(src.includes("Making Up CoS"), false);
  });
});
