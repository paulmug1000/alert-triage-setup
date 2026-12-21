import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { resolveHasNBToFindMenu } from "../../utils/nbToFindFillHelpers.js";
import { buildPortalHomeAndPerformanceFromSeries } from "../../services/metricSeriesService.js";
import { buildPortalPayloadFromGrids } from "../../services/portalDataService.js";
import { computeFyCalendar } from "../../services/tenantKeyInfoService.js";
import {
  getPortalVisibleArticles,
  getPortalContextualArticles,
  searchPortalHelp,
} from "../../config/portalHelpContent.js";

const ROOT = process.cwd();
const APP_ROOT = fs.existsSync(path.join(ROOT, "pages"))
  ? ROOT
  : path.join(ROOT, "pulse-management-system");

const readRel = (rel) => fs.readFileSync(path.join(APP_ROOT, rel), "utf8");

test("Cat179.1: resolveHasNBToFindMenu distinguishes manual all-zero vs manual non-zero vs target modes", () => {
  // Manual mode, all zeros -> false
  assert.equal(
    resolveHasNBToFindMenu({
      nbToFindRow: { use_targets: "No" },
      nbScopeRows: {
        R3: new Array(36).fill(0),
        R5: new Array(36).fill(0),
        R14: new Array(36).fill(""),
        R18: new Array(36).fill(0),
        R23: new Array(36).fill(0),
        R25: new Array(36).fill("Yes"),
      },
      dashNbMonths: new Array(36).fill(0),
      dashNbFyTotals: [0, 0, 0],
      totalMonths: 36,
    }),
    false
  );

  // Manual mode, non-zero in FY2 R18 -> true
  const r18Fy2 = new Array(36).fill(0);
  r18Fy2[18] = 5000;
  assert.equal(
    resolveHasNBToFindMenu({
      nbToFindRow: { use_targets: "No" },
      nbScopeRows: { R18: r18Fy2, R23: new Array(36).fill(0) },
      totalMonths: 36,
    }),
    true
  );

  // Manual mode, non-zero in FY4 (month 40 > 36) -> true when totalMonths covers FY4
  const r18Fy4 = new Array(48).fill(0);
  r18Fy4[40] = 2500;
  assert.equal(
    resolveHasNBToFindMenu({
      nbToFindRow: { use_targets: "No" },
      nbScopeRows: { R18: r18Fy4 },
      totalMonths: 48,
    }),
    true
  );

  // Manual mode, non-zero R23 direct cost -> true
  const r23Dc = new Array(36).fill(0);
  r23Dc[5] = 1000;
  assert.equal(
    resolveHasNBToFindMenu({
      nbToFindRow: { use_targets: "No" },
      nbScopeRows: { R18: new Array(36).fill(0), R23: r23Dc },
      totalMonths: 36,
    }),
    true
  );

  // Manual mode, non-zero R3 ONLY in a closed month (R25="No") with R18=0 & R23=0 -> false
  const r3Closed = new Array(36).fill(0);
  r3Closed[3] = 10000;
  const r25Closed = new Array(36).fill("Yes");
  r25Closed[3] = "No";
  assert.equal(
    resolveHasNBToFindMenu({
      nbToFindRow: { use_targets: "No" },
      nbScopeRows: {
        R3: r3Closed,
        R18: new Array(36).fill(0),
        R23: new Array(36).fill(0),
        R25: r25Closed,
      },
      totalMonths: 36,
    }),
    false
  );

  // Sparse fixture without computed R18/R23: open-month R3 -> true, closed-month R3 -> false
  assert.equal(
    resolveHasNBToFindMenu({
      nbToFindRow: { use_targets: "No" },
      nbScopeRows: { R3: r3Closed, R25: r25Closed },
      totalMonths: 36,
    }),
    false
  );
  const r3Open = new Array(36).fill(0);
  r3Open[4] = 4000;
  assert.equal(
    resolveHasNBToFindMenu({
      nbToFindRow: { use_targets: "No" },
      nbScopeRows: { R3: r3Open, R25: r25Closed },
      totalMonths: 36,
    }),
    true
  );

  // Sparse fixture without computed R18/R23: open-month R5 -> true
  const r5Open = new Array(36).fill(0);
  r5Open[2] = 750;
  assert.equal(
    resolveHasNBToFindMenu({
      nbToFindRow: { use_targets: "No" },
      nbScopeRows: { R5: r5Open, R25: new Array(36).fill("Yes") },
      totalMonths: 36,
    }),
    true
  );

  // Target-driven mode (use_targets="Yes") ALWAYS returns true even if all gaps are £0
  assert.equal(
    resolveHasNBToFindMenu({
      nbToFindRow: { use_targets: "Yes" },
      nbScopeRows: {
        R14: new Array(36).fill(0),
        R18: new Array(36).fill(0),
        R23: new Array(36).fill(0),
      },
      dashNbMonths: new Array(36).fill(0),
      dashNbFyTotals: [0, 0, 0],
      totalMonths: 36,
    }),
    true
  );

  // Missing nbToFindRow falls back to R14 presence
  assert.equal(
    resolveHasNBToFindMenu({
      nbToFindRow: null,
      nbScopeRows: { R14: new Array(36).fill(""), R18: new Array(36).fill(0) },
      totalMonths: 36,
    }),
    false
  );
  const r14Active = new Array(36).fill("");
  r14Active[0] = 0;
  assert.equal(
    resolveHasNBToFindMenu({
      nbToFindRow: null,
      nbScopeRows: { R14: r14Active, R18: new Array(36).fill(0) },
      totalMonths: 36,
    }),
    true
  );

  // EUR separator & negative string values
  const dashEur = new Array(36).fill("€0");
  dashEur[2] = "-€1.250";
  assert.equal(
    resolveHasNBToFindMenu({
      nbToFindRow: { use_targets: "No" },
      nbScopeRows: {},
      dashNbMonths: dashEur,
      totalMonths: 36,
      thousandsSeparator: ".",
    }),
    true
  );
});

test("Cat179.2: buildPortalHomeAndPerformanceFromSeries emits hasNBToFindMenu separately from hasNBToFind", () => {
  const fyCalendar = computeFyCalendar("2025-04-01", { fyCount: 3 });
  const totalMonths = fyCalendar.months.length;
  const year0Yms = Array.from({ length: 12 }, (_, i) => {
    const d = new Date(Date.UTC(2024, 3 + i, 1));
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
  });

  const makeBuilt = ({ useTargets = "No", year0Nb = 0, fy2Nb = 0, r14 = "" } = {}) => {
    const dashR6 = new Array(totalMonths).fill(0);
    const nbR18 = new Array(totalMonths).fill(0);
    if (fy2Nb) {
      dashR6[15] = fy2Nb;
      nbR18[15] = fy2Nb;
    }
    const y0R6 = new Array(12).fill(0);
    if (year0Nb) y0R6[4] = year0Nb;

    return buildPortalHomeAndPerformanceFromSeries({
      series: {
        fyCount: 3,
        fyStartIso: "2025-04-01",
        fyCalendar,
        year0Yms,
        bridgeOffsetYears: 0,
        scopes: {
          dashboard: {
            rowsByKey: {
              R2: new Array(totalMonths).fill("Forecast"),
              R6: dashR6,
              R9: new Array(totalMonths).fill(40000),
              R18: new Array(totalMonths).fill(25000),
              R30: new Array(totalMonths).fill(10000),
            },
            fyTotalsByFy: [{ R6: 0 }, { R6: fy2Nb }, { R6: 0 }],
            labelsByKey: { R6: "New business to find revenue" },
          },
          year0: {
            rowsByKey: {
              R2: new Array(12).fill("Actual"),
              R6: y0R6,
              R9: new Array(12).fill(35000),
            },
            fyTotalsByFy: [{ R6: year0Nb }],
            labelsByKey: { R6: "New business to find revenue" },
          },
          nb_to_find: {
            rowsByKey: {
              R14: new Array(totalMonths).fill(r14),
              R18: nbR18,
              R23: new Array(totalMonths).fill(0),
              R25: new Array(totalMonths).fill("Yes"),
            },
            fyTotalsByFy: [{}, {}, {}],
            labelsByKey: {},
          },
        },
        nbToFindResult: {
          R14: new Array(totalMonths).fill(r14),
          R18: nbR18,
          R23: new Array(totalMonths).fill(0),
          R25: new Array(totalMonths).fill("Yes"),
        },
        tenantKeyInfo: { currency_symbol: "£", thousands_separator: ",", revenue_or_income_mode: "Revenue" },
        inputs: {
          nbToFindRow: { use_targets: useTargets, use_budget_for_targets: "No" },
        },
      },
      keyInfoData: [["3.023", "Acme"]],
      thresholdsRaw: [],
      featureFlags: {},
      clientName: "Acme",
    });
  };

  // Manual all-zero
  const manualZero = makeBuilt({ useTargets: "No" });
  assert.equal(manualZero.payload.hasNBToFind, false);
  assert.equal(manualZero.payload.hasNBToFindMenu, false);
  assert.equal(manualZero.payload.clientInfo.hasNBToFindMenu, false);

  // Manual all-zero in FY1..FY3, non-zero only in Year 0 -> P&L hasNBToFind stays true, menu is hidden
  const year0Only = makeBuilt({ useTargets: "No", year0Nb: 8000 });
  assert.equal(year0Only.payload.hasNBToFind, true);
  assert.equal(year0Only.payload.hasNBToFindMenu, false);
  assert.equal(year0Only.payload.clientInfo.hasNBToFindMenu, false);

  // Manual non-zero in FY2 -> both true
  const manualFy2 = makeBuilt({ useTargets: "No", fy2Nb: 12000 });
  assert.equal(manualFy2.payload.hasNBToFind, true);
  assert.equal(manualFy2.payload.hasNBToFindMenu, true);
  assert.equal(manualFy2.payload.clientInfo.hasNBToFindMenu, true);

  // Target mode with £0 gap -> menu stays shown while P&L hasNBToFind stays false
  const targetZero = makeBuilt({ useTargets: "Yes", r14: 0 });
  assert.equal(targetZero.payload.hasNBToFind, false);
  assert.equal(targetZero.payload.hasNBToFindMenu, true);
  assert.equal(targetZero.payload.clientInfo.hasNBToFindMenu, true);
});

test("Cat179.3: buildPortalPayloadFromGrids handles Year0-only, FY1-FY3 non-zero, and explicit featureFlags.hasNBToFindMenu", () => {
  const makeDash = (fy2Val = 0) => {
    const row = new Array(50).fill(0);
    row[0] = "New business to find revenue";
    if (fy2Val) {
      row[22] = fy2Val;
      row[34] = fy2Val;
    }
    const grid = Array.from({ length: 34 }, () => new Array(50).fill(""));
    grid[5] = row;
    return grid;
  };
  const makeYear0 = (val = 0) => {
    const grid = Array.from({ length: 34 }, () => new Array(14).fill(""));
    grid[5] = new Array(14).fill(0);
    if (val) {
      grid[5][2] = val;
      grid[5][13] = val;
    }
    return grid;
  };

  const zero = buildPortalPayloadFromGrids({
    keyInfoData: [["3.023", "Acme"]],
    dashDisp: makeDash(0),
    dashMath: makeDash(0),
    year0Disp: makeYear0(0),
    year0Math: makeYear0(0),
    featureFlags: {},
    clientName: "Acme",
  });
  assert.equal(zero.hasNBToFind, false);
  assert.equal(zero.hasNBToFindMenu, false);
  assert.equal(zero.clientInfo.hasNBToFindMenu, false);

  const y0Only = buildPortalPayloadFromGrids({
    keyInfoData: [["3.023", "Acme"]],
    dashDisp: makeDash(0),
    dashMath: makeDash(0),
    year0Disp: makeYear0(5000),
    year0Math: makeYear0(5000),
    featureFlags: {},
    clientName: "Acme",
  });
  assert.equal(y0Only.hasNBToFind, true);
  assert.equal(y0Only.hasNBToFindMenu, false);

  const fy2 = buildPortalPayloadFromGrids({
    keyInfoData: [["3.023", "Acme"]],
    dashDisp: makeDash(9000),
    dashMath: makeDash(9000),
    year0Disp: makeYear0(0),
    year0Math: makeYear0(0),
    featureFlags: {},
    clientName: "Acme",
  });
  assert.equal(fy2.hasNBToFind, true);
  assert.equal(fy2.hasNBToFindMenu, true);

  const explicitTrue = buildPortalPayloadFromGrids({
    keyInfoData: [["3.023", "Acme"]],
    dashDisp: makeDash(0),
    dashMath: makeDash(0),
    year0Disp: makeYear0(0),
    year0Math: makeYear0(0),
    featureFlags: { hasNBToFindMenu: true },
    clientName: "Acme",
  });
  assert.equal(explicitTrue.hasNBToFind, false);
  assert.equal(explicitTrue.hasNBToFindMenu, true);
  assert.equal(explicitTrue.clientInfo.hasNBToFindMenu, true);
});

test("Cat179.4: Static wiring gates PortalShell, Portal index, caches, and Help Centre while keeping PMA untouched", () => {
  const shellSrc = readRel("components/portal/PortalShell.jsx");
  assert.ok(shellSrc.includes("hasNBToFindMenu = false"), "PortalShell must accept hasNBToFindMenu defaulting to false");
  assert.equal(
    (shellSrc.match(/hasNBToFindMenu && \(/g) || []).length,
    2,
    "New business to find link must be gated in both desktop and mobile menus"
  );
  assert.equal(/[\u{1F300}-\u{1FAFF}]/u.test(shellSrc), false, "PortalShell must not contain decorative emojis");

  const portalIdx = readRel("pages/portal/index.jsx");
  assert.ok(portalIdx.includes("const hasNBToFindMenu = payload"), "portal index must derive hasNBToFindMenu");
  assert.ok(portalIdx.includes("hasNBToFindMenu={hasNBToFindMenu}"), "portal index must pass hasNBToFindMenu to PortalShell");
  assert.ok(
    portalIdx.includes('if (payload && !hasNBToFindMenu && activeView === "nbtofind")'),
    "portal index must guard direct ?view=nbtofind navigation"
  );
  assert.ok(
    portalIdx.includes('activeView === "nbtofind" && hasNBToFindMenu && ('),
    "portal index must gate PortalNBToFindView render behind hasNBToFindMenu"
  );
  assert.ok(
    portalIdx.includes("hasNBToFindMenu,\n      isPassThroughMode,"),
    "portal index must pass hasNBToFindMenu inside portalHelpCapabilities"
  );

  const payloadApiSrc = readRel("pages/api/portal/payload.js");
  assert.ok(
    payloadApiSrc.includes("p.hasNBToFindMenu !== undefined || p.clientInfo?.hasNBToFindMenu !== undefined"),
    "payload API must cache-validate hasNBToFindMenu"
  );

  const ssrSrc = readRel("services/ssrSession.js");
  assert.ok(
    ssrSrc.includes("initialPayload.hasNBToFindMenu === undefined") &&
      ssrSrc.includes("parsedP.hasNBToFindMenu !== undefined || parsedP.clientInfo?.hasNBToFindMenu !== undefined"),
    "ssrSession must cache-validate hasNBToFindMenu on both L1 and Redis reads"
  );

  // Help Centre hides portal-nbtofind when hasNBToFindMenu is false
  const hiddenArts = getPortalVisibleArticles({ hasNBToFindMenu: false });
  assert.equal(hiddenArts.some((a) => a.id === "portal-nbtofind"), false);
  const shownArts = getPortalVisibleArticles({ hasNBToFindMenu: true });
  assert.equal(shownArts.some((a) => a.id === "portal-nbtofind"), true);
  assert.equal(getPortalContextualArticles("nbtofind", { hasNBToFindMenu: false }).some((a) => a.id === "portal-nbtofind"), false);
  assert.equal(searchPortalHelp("new business to find", { hasNBToFindMenu: false }).articles.some((a) => a.id === "portal-nbtofind"), false);

  // PMA NavShell keeps New business to find unconditionally accessible
  const navShellSrc = readRel("components/NavShell.jsx");
  assert.ok(
    navShellSrc.includes('{ key: "nbtofind", label: "New business to find", handler: onNBToFind }'),
    "PMA NavShell must continue showing New business to find"
  );
});
