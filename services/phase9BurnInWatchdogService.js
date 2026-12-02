/**
 * ============================================================================
 * PULSE PHASE 9 MULTI-WEEK BURN-IN PARITY & WATCHDOG SERVICE
 * ============================================================================
 * Runs 100% read-only twin-track verification against `pure_relational`:
 *   Option 1 — Live Google Sheets Parity: compares relational SQL financial
 *     tabs (`Performance`, `Dashboard`, `GPbyPL`, `VAT`, `Cash`) directly against
 *     active bridged Google Client Sheets (`UNFORMATTED_VALUE`), distinguishing
 *     normal 10-minute outbound bridge lag (`bridgePendingSync`) from real drift.
 *   Option 2 — In-Memory AST Shadow Parity: runs pure-relational calculations
 *     from typed SQL tables side-by-side against `evaluateClientAstShadowInMemory`
 *     across `Salaries`, `Outgoings`, `Performance`, `Dashboard`, `GPbyPL`,
 *     `VAT`, and `Cash` without writing anything to Supabase or Google Sheets.
 * ============================================================================
 */

import { getSupabaseAdmin } from "./supabaseClient.js";
import { getPrimaryRawGoogleClients, getSheetTitles, withRetry } from "./sheetsClient.js";
import {
  resolveSupabaseSheetContext,
  isVirtualSupabaseSheetId,
  colIdx0ToLetter,
} from "./masterEngineService.js";
import { isClientRecordInSetupMode } from "./masterSyncEngine.js";
import { getLatestBridgeSourceUpdatedAtMs_ } from "./clientSheetBridgeService.js";
import { loadRelationalFinancialGrids } from "./relationalFinancialViewHelper.js";
import { evaluateClientAstShadowInMemory } from "./nativeClientCalcService.js";
import {
  loadPureRelationalInputs,
  runPureRelationalCalculation,
} from "./calcEngine/pureRelationalCalcEngine.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/phase9BurnInWatchdogService.js must never run in browser code.");
}

export const PHASE9_BURNIN_TELEMETRY_KEY = "phase9_burnin_parity_telemetry";

const STMT_MONTH_COLS_36 = [];
for (let m = 0; m < 36; m++) {
  const fy = Math.floor(m / 12);
  STMT_MONTH_COLS_36.push(6 + fy * 15 + (m % 12));
}
const STMT_FY_TOTAL_COLS = [19, 34, 49]; // Col T, AI, AX

const PERF_CHECK_ROWS = [
  5, 6, 7, 8, 9, 10,
  13, 14, 15, 16, 17, 18,
  21, 22, 23, 24, 25, 26,
  29, 30, 31, 32, 33, 35, 37,
  40, 41, 42, 43, 45, 47, 49, 51,
  57, 58, 60, 63, 66, 67,
  74, 75, 77, 78, 80, 81, 83,
];
const PERF_RATIO_ROWS = new Set([37, 45, 49, 51, 78, 81, 83]);

const DASH_CHECK_ROWS = [
  4, 5, 6, 9, 12, 13, 14, 16, 18, 20, 23, 24, 26, 28, 30, 32, 34,
  37, 38, 39, 40, 42, 44, 45, 46, 47, 48, 50, 52, 54,
  88, 89, 90,
  106, 107, 108, 109, 111, 112, 113, 114,
  119, 120, 121, 122, 123, 124,
  127, 128, 129, 130, 131, 132,
  135, 136, 137, 138, 139, 140,
  143, 144, 145, 146, 147, 148,
  160, 162, 164, 166, 168,
  180, 182, 184, 186, 188,
  200, 202, 204, 206, 208,
];
const DASH_RATIO_ROWS = new Set([
  20, 28, 32, 34, 42, 46, 48, 52, 69, 75,
  109, 114, 124, 132, 140, 148,
  164, 168, 184, 188, 204, 208,
]);

const GP_CHECK_ROWS = [
  5, 6, 7, 8, 9, 10,
  12, 13, 14, 15, 16, 17,
  19, 20, 21, 22, 23, 24,
  26, 27, 28, 29, 30, 31,
  33, 34, 35, 36, 37, 38,
  45, 46, 47, 50, 51, 52, 53, 55, 57,
  63, 64, 65, 68, 69, 70, 71, 73, 75,
  81, 82, 83, 86, 87, 88, 89, 91, 93,
  99, 100, 101, 104, 105, 106, 107, 109, 111,
];
const GP_RATIO_ROWS = new Set([57, 75, 93, 111]);

const VAT_CHECK_ROWS = [
  4, 5, 6, 7, 8,
  11, 12, 13, 14, 15,
  18, 19, 20, 21, 22,
  25, 26, 27, 28, 29,
  32, 33, 34, 35,
];

const CASH_CHECK_ROWS = [
  6, 8, 10, 12, 14, 16, 18, 20, 22, 24, 26, 28, 30, 32, 34,
  48, 50, 52, 54, 56, 58, 60, 62, 64, 66, 68, 70, 72, 74, 76,
];

const NON_DIV_FORMULA_ERR_RE = /^#(REF!|NAME\?|VALUE!|ERROR!|NUM!)/i;

function getLondonDateStr_(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/London",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const m = Object.create(null);
  for (const p of parts) m[p.type] = p.value;
  return `${m.year}-${m.month}-${m.day}`;
}

function isBlankVal_(v) {
  return v === undefined || v === null || (typeof v === "string" && v.trim() === "");
}

function toNumOrNull_(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v !== "string") return null;
  const s = v.trim();
  if (!s || s === "-" || s === "—") return null;
  const isPct = s.endsWith("%");
  const cleaned = s.replace(/[£$€,\s%]/g, "");
  if (!cleaned) return null;
  const n = Number(cleaned);
  if (!Number.isFinite(n)) return null;
  return isPct ? n / 100 : n;
}

function pushCellDiff_({
  diffs,
  tabName,
  row1,
  col0,
  expectedVal,
  actualVal,
  tolerance,
  ratioTolerance,
  isRatio = false,
  skipExpFormulaError = false,
}) {
  const expStr = expectedVal === undefined || expectedVal === null ? "" : String(expectedVal).trim();
  const actStr = actualVal === undefined || actualVal === null ? "" : String(actualVal).trim();

  if (NON_DIV_FORMULA_ERR_RE.test(actStr)) {
    diffs.push({
      tab: tabName,
      cell: `${colIdx0ToLetter(col0)}${row1}`,
      rowNum: row1,
      colIdx: col0,
      expected: expStr,
      actual: actStr,
      diff: null,
      isRatio,
      kind: "formula_error",
    });
    return;
  }

  if (/^#DIV\/0!/i.test(expStr) && (isBlankVal_(actualVal) || toNumOrNull_(actualVal) === 0)) {
    return;
  }
  if (/^#DIV\/0!/i.test(actStr) && (isBlankVal_(expectedVal) || toNumOrNull_(expectedVal) === 0)) {
    return;
  }
  if (skipExpFormulaError && /^#/.test(expStr)) {
    return;
  }

  const nExp = toNumOrNull_(expectedVal);
  const nAct = toNumOrNull_(actualVal);

  if (isBlankVal_(expectedVal) && (nAct === null ? isBlankVal_(actualVal) : Math.abs(nAct) <= tolerance)) {
    return;
  }
  if (isBlankVal_(actualVal) && (nExp === null ? isBlankVal_(expectedVal) : Math.abs(nExp) <= tolerance)) {
    return;
  }

  if (nExp !== null && nAct !== null) {
    const diff = Math.abs(nExp - nAct);
    const lim = isRatio ? ratioTolerance : tolerance;
    if (diff > lim) {
      diffs.push({
        tab: tabName,
        cell: `${colIdx0ToLetter(col0)}${row1}`,
        rowNum: row1,
        colIdx: col0,
        expected: Number(nExp.toFixed(6)),
        actual: Number(nAct.toFixed(6)),
        diff: Number(diff.toFixed(6)),
        isRatio,
      });
    }
    return;
  }

  if (expStr !== actStr) {
    diffs.push({
      tab: tabName,
      cell: `${colIdx0ToLetter(col0)}${row1}`,
      rowNum: row1,
      colIdx: col0,
      expected: expStr,
      actual: actStr,
      diff: null,
      isRatio,
    });
  }
}

async function listActiveBurnInClients_(supabase, { clientName = null, bridgedOnly = false } = {}) {
  const [{ data: clients, error: clErr }, { data: setupRows, error: stErr }] = await Promise.all([
    supabase
      .from("clients")
      .select("id, client_name, client_sheet_id, status, client_mode, metadata")
      .order("client_name"),
    supabase.from("client_setup_state").select("client_name, setup_status"),
  ]);
  if (clErr) throw new Error(`Failed loading clients: ${clErr.message}`);
  if (stErr) throw new Error(`Failed loading client_setup_state: ${stErr.message}`);

  const setupByName = new Map();
  for (const r of setupRows || []) {
    if (r?.client_name) setupByName.set(String(r.client_name).trim().toLowerCase(), r);
  }

  const targetFilter = clientName ? String(clientName).trim().toLowerCase() : null;
  const out = [];
  for (const c of clients || []) {
    const effStatus = String(c?.metadata?.statusOverride || c?.status || "live").trim().toLowerCase();
    if (effStatus !== "live") continue;
    const key = String(c.client_name || "").trim().toLowerCase();
    if (!key) continue;
    if (isClientRecordInSetupMode(c, setupByName.get(key))) continue;
    if (targetFilter && key !== targetFilter) continue;
    if (bridgedOnly) {
      const bridgeMode = String(c?.metadata?.sheet_bridge_mode || "off").trim().toLowerCase();
      const hasSheet = Boolean(c.client_sheet_id && !isVirtualSupabaseSheetId(c.client_sheet_id));
      if (!hasSheet || (bridgeMode !== "live" && bridgeMode !== "dry_run")) continue;
    }
    out.push(c);
  }
  return out;
}

/**
 * Option 1: 100% Read-Only Live Google Sheets Parity Verification.
 */
export async function runLiveGoogleSheetsParityCheck({
  clientName = null,
  tolerance = 0.02,
  ratioTolerance = 0.001,
  delayBetweenClientsMs = 150,
} = {}) {
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase is not configured.");

  const { rawSheets } = getPrimaryRawGoogleClients();
  const targets = await listActiveBurnInClients_(supabase, { clientName, bridgedOnly: true });
  const results = [];

  for (let i = 0; i < targets.length; i++) {
    const c = targets[i];
    if (i > 0 && delayBetweenClientsMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayBetweenClientsMs));
    }
    const isTestClient = /^apptest$/i.test(String(c.client_name || "").trim());
    const bridgeState = c?.metadata?.sheet_bridge_state || {};
    const lastOutboundMs = bridgeState?.lastOutboundAt ? Date.parse(bridgeState.lastOutboundAt) : 0;

    try {
      const ctx = await resolveSupabaseSheetContext({ clientName: c.client_name });
      const allTabSpecs = [
        { tabName: "Performance", range: "Performance!A1:AX83", rows: PERF_CHECK_ROWS, ratios: PERF_RATIO_ROWS, cols: [...STMT_MONTH_COLS_36, ...STMT_FY_TOTAL_COLS] },
        { tabName: "Dashboard", range: "Dashboard!A1:AX213", rows: DASH_CHECK_ROWS, ratios: DASH_RATIO_ROWS, cols: [...STMT_MONTH_COLS_36, ...STMT_FY_TOTAL_COLS] },
        { tabName: "GPbyPL", range: "GPbyPL!A1:AX201", rows: GP_CHECK_ROWS, ratios: GP_RATIO_ROWS, cols: [...STMT_MONTH_COLS_36, ...STMT_FY_TOTAL_COLS] },
        { tabName: "VAT", range: "VAT!A1:AX35", rows: VAT_CHECK_ROWS, ratios: new Set(), cols: [...STMT_MONTH_COLS_36, ...STMT_FY_TOTAL_COLS] },
        { tabName: "Cash", range: "Cash!A1:AK76", rows: CASH_CHECK_ROWS, ratios: new Set(), cols: Array.from({ length: 36 }, (_, k) => k + 1) },
      ];

      const [latestSourceMs, relRes, sheetTitles] = await Promise.all([
        getLatestBridgeSourceUpdatedAtMs_(supabase, ctx),
        loadRelationalFinancialGrids(ctx, allTabSpecs.map((s) => s.tabName), {
          includeFormulas: false,
        }),
        getSheetTitles(rawSheets, c.client_sheet_id),
      ]);

      const tabSpecs = allTabSpecs.filter((s) => sheetTitles.has(s.tabName));
      const sheetResp =
        tabSpecs.length > 0
          ? await withRetry(() =>
              rawSheets.spreadsheets.values.batchGet({
                spreadsheetId: c.client_sheet_id,
                ranges: tabSpecs.map((s) => s.range),
                valueRenderOption: "UNFORMATTED_VALUE",
              })
            )
          : { data: { valueRanges: [] } };

      const nowMs = Date.now();
      const bridgePendingSync = Boolean(
        Number.isFinite(latestSourceMs) &&
          latestSourceMs > 0 &&
          nowMs - latestSourceMs <= 25 * 60_000 &&
          (!Number.isFinite(lastOutboundMs) || latestSourceMs > lastOutboundMs + 60_000)
      );

      const sheetGrids = {};
      for (let tIdx = 0; tIdx < tabSpecs.length; tIdx++) {
        sheetGrids[tabSpecs[tIdx].tabName] = sheetResp?.data?.valueRanges?.[tIdx]?.values || [];
      }

      const diffs = [];
      const diffsByTab = {};
      for (const spec of tabSpecs) {
        const sGrid = sheetGrids[spec.tabName] || [];
        const rGrid = relRes?.tabs?.[spec.tabName]?.values_grid || [];
        let tabDiffCount = 0;
        for (const row1 of spec.rows) {
          const r0 = row1 - 1;
          const isRatio = spec.ratios.has(row1);
          for (const col0 of spec.cols) {
            const beforeLen = diffs.length;
            pushCellDiff_({
              diffs,
              tabName: spec.tabName,
              row1,
              col0,
              expectedVal: sGrid[r0]?.[col0],
              actualVal: rGrid[r0]?.[col0],
              tolerance,
              ratioTolerance,
              isRatio,
            });
            if (diffs.length > beforeLen) tabDiffCount++;
          }
        }
        if (tabDiffCount > 0) diffsByTab[spec.tabName] = tabDiffCount;
      }

      const maxDiff = diffs.reduce((mx, d) => (typeof d.diff === "number" && d.diff > mx ? d.diff : mx), 0);
      results.push({
        clientName: c.client_name,
        isTestClient,
        matched: diffs.length === 0,
        bridgePendingSync,
        lastOutboundAt: bridgeState?.lastOutboundAt || null,
        totalMismatchCount: diffs.length,
        diffsByTab,
        maxDiff: Number(maxDiff.toFixed(6)),
        sampleDiffs: diffs.slice(0, 12),
        error: null,
      });
    } catch (err) {
      results.push({
        clientName: c.client_name,
        isTestClient,
        matched: false,
        bridgePendingSync: false,
        lastOutboundAt: bridgeState?.lastOutboundAt || null,
        totalMismatchCount: 0,
        diffsByTab: {},
        maxDiff: 0,
        sampleDiffs: [],
        error: err?.message || "Live Google Sheet parity check failed",
      });
    }
  }

  const productionResults = results.filter((r) => !r.isTestClient);
  const productionDriftResults = productionResults.filter((r) => Boolean(r.error) || (!r.matched && !r.bridgePendingSync));

  return {
    checkedAt: new Date().toISOString(),
    clientsChecked: results.length,
    matchedClientsCount: results.filter((r) => !r.error && r.matched).length,
    pendingBridgeClientsCount: results.filter((r) => !r.error && !r.matched && r.bridgePendingSync).length,
    productionMismatchClientsCount: productionResults.filter((r) => !r.error && !r.matched && !r.bridgePendingSync).length,
    testMismatchClientsCount: results.filter((r) => r.isTestClient && (!r.matched || Boolean(r.error))).length,
    errorClientsCount: results.filter((r) => Boolean(r.error)).length,
    productionDriftCount: productionDriftResults.length,
    results,
  };
}

/**
 * Option 2: 100% Read-Only In-Memory AST Shadow Verification.
 */
export async function runInMemoryAstShadowParityCheck({
  clientName = null,
  tolerance = 0.05,
  ratioTolerance = 0.002,
} = {}) {
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase is not configured.");

  const targets = await listActiveBurnInClients_(supabase, { clientName, bridgedOnly: false });
  const asOfDate = getLondonDateStr_();
  const results = [];

  for (const c of targets) {
    const isTestClient = /^apptest$/i.test(String(c.client_name || "").trim());
    try {
      const ctx = await resolveSupabaseSheetContext({ clientName: c.client_name });
      const inputs = await loadPureRelationalInputs(supabase, ctx.clientId);
      const [p9Res, astRes] = await Promise.all([
        Promise.resolve(runPureRelationalCalculation(inputs, { asOfDate })),
        evaluateClientAstShadowInMemory(ctx, { source: "db", includeNotes: true }),
      ]);

      const shadowGrids = astRes?.shadowGrids || {};
      const calcsFormulas = astRes?.relRecords?.Calcs?.formulas || [];
      let deletedCalcsFormulasCount = 0;
      if (Array.isArray(calcsFormulas) && calcsFormulas.length > 0) {
        for (let m = 0; m < 36; m++) {
          const rowF = calcsFormulas[m + 1];
          if (!Array.isArray(rowF)) continue;
          if (rowF[27] === "" || rowF[29] === "") deletedCalcsFormulasCount++;
        }
      }

      const diffs = [];
      const diffsByTab = {};
      const recordTabDiff = (tabName, beforeLen) => {
        const added = diffs.length - beforeLen;
        if (added > 0) diffsByTab[tabName] = (diffsByTab[tabName] || 0) + added;
      };

      // 1. Salaries summary rows
      const salVals = shadowGrids.Salaries?.values || [];
      if (salVals.length > 0) {
        const bLen = diffs.length;
        const salRowMap = [
          [60, (r) => r.grossStaffCost],
          [62, (r) => r.netDeliveryStaffCost],
          [63, (r) => r.netNonDeliveryStaffCost],
          [67, (r) => r.eaClaimed],
          [68, (r) => r.erNicPayable],
          [69, (r) => r.eaRemaining],
          [71, (r) => r.hmrcPayable],
          [73, (r) => r.netPayCash],
          [74, (r) => r.hmrcCash],
          [75, (r) => r.pensionCash],
          [77, (r) => r.totalSalariesCash],
        ];
        for (let m = 0; m < 36; m++) {
          const col0 = 11 + m * 7;
          const got = p9Res.salariesResult?.monthlyRollups?.[m];
          if (!got) continue;
          for (const [row1, getter] of salRowMap) {
            pushCellDiff_({
              diffs,
              tabName: "Salaries",
              row1,
              col0,
              expectedVal: salVals[row1 - 1]?.[col0],
              actualVal: getter(got),
              tolerance,
              ratioTolerance,
            });
          }
        }
        recordTabDiff("Salaries", bLen);
      }

      // 2. Outgoings rollup rows
      const outgVals = shadowGrids.Outgoings?.values || [];
      if (outgVals.length > 0) {
        const bLen = diffs.length;
        const outgRowMap = [
          [6, p9Res.outgoingsResult?.R6],
          [7, p9Res.outgoingsResult?.R7],
          [118, p9Res.outgoingsResult?.R118],
          [120, p9Res.outgoingsResult?.R120],
          [122, p9Res.outgoingsResult?.R122],
          [123, p9Res.outgoingsResult?.R123],
          [227, p9Res.outgoingsResult?.R227],
          [228, p9Res.outgoingsResult?.R228],
          [273, p9Res.outgoingsResult?.R273],
          [293, p9Res.outgoingsResult?.R293],
        ];
        for (let m = 0; m < 36; m++) {
          const col0 = STMT_MONTH_COLS_36[m];
          for (const [row1, vec] of outgRowMap) {
            if (!Array.isArray(vec)) continue;
            pushCellDiff_({
              diffs,
              tabName: "Outgoings",
              row1,
              col0,
              expectedVal: outgVals[row1 - 1]?.[col0],
              actualVal: vec[m],
              tolerance,
              ratioTolerance,
            });
          }
        }
        recordTabDiff("Outgoings", bLen);
      }

      // 3. Statement tabs (monthly + FY1/FY2/FY3 totals)
      const stmtChecks = [
        {
          tabName: "Performance",
          stmtRows: PERF_CHECK_ROWS,
          ratios: PERF_RATIO_ROWS,
          calc: p9Res.performanceResult,
        },
        {
          tabName: "Dashboard",
          stmtRows: DASH_CHECK_ROWS,
          ratios: DASH_RATIO_ROWS,
          calc: p9Res.dashboardResult,
        },
        {
          tabName: "GPbyPL",
          stmtRows: GP_CHECK_ROWS,
          ratios: GP_RATIO_ROWS,
          calc: p9Res.gpByPlResult,
        },
      ];
      for (const sc of stmtChecks) {
        const astGrid = shadowGrids[sc.tabName]?.values || [];
        if (astGrid.length === 0) continue;
        const bLen = diffs.length;
        for (const row1 of sc.stmtRows) {
          const rKey = `R${row1}`;
          const isRatio = sc.ratios.has(row1);
          const arr36 = sc.calc?.rows?.[rKey];
          if (Array.isArray(arr36)) {
            for (let m = 0; m < 36; m++) {
              const col0 = STMT_MONTH_COLS_36[m];
              pushCellDiff_({
                diffs,
                tabName: sc.tabName,
                row1,
                col0,
                expectedVal: astGrid[row1 - 1]?.[col0],
                actualVal: arr36[m],
                tolerance,
                ratioTolerance,
                isRatio,
              });
            }
          }
          if (Array.isArray(sc.calc?.fyTotals)) {
            for (let fy = 0; fy < 3; fy++) {
              const col0 = STMT_FY_TOTAL_COLS[fy];
              if (!Object.prototype.hasOwnProperty.call(sc.calc.fyTotals[fy] || {}, rKey)) continue;
              pushCellDiff_({
                diffs,
                tabName: sc.tabName,
                row1,
                col0,
                expectedVal: astGrid[row1 - 1]?.[col0],
                actualVal: sc.calc.fyTotals[fy][rKey],
                tolerance,
                ratioTolerance,
                isRatio,
              });
            }
          }
        }
        recordTabDiff(sc.tabName, bLen);
      }

      // 4. VAT tab (monthly + FY1/FY2/FY3 sums)
      const vatAst = shadowGrids.VAT?.values || [];
      if (vatAst.length > 0) {
        const bLen = diffs.length;
        for (const row1 of VAT_CHECK_ROWS) {
          const arr36 = p9Res.vatResult?.rows?.[`R${row1}`];
          if (!Array.isArray(arr36)) continue;
          for (let m = 0; m < 36; m++) {
            const col0 = STMT_MONTH_COLS_36[m];
            pushCellDiff_({
              diffs,
              tabName: "VAT",
              row1,
              col0,
              expectedVal: vatAst[row1 - 1]?.[col0],
              actualVal: arr36[m],
              tolerance,
              ratioTolerance,
            });
          }
          for (let fy = 0; fy < 3; fy++) {
            const sum12 = arr36.slice(fy * 12, fy * 12 + 12).reduce((acc, v) => acc + (toNumOrNull_(v) || 0), 0);
            pushCellDiff_({
              diffs,
              tabName: "VAT",
              row1,
              col0: STMT_FY_TOTAL_COLS[fy],
              expectedVal: vatAst[row1 - 1]?.[STMT_FY_TOTAL_COLS[fy]],
              actualVal: sum12,
              tolerance,
              ratioTolerance,
            });
          }
        }
        recordTabDiff("VAT", bLen);
      }

      // 5. Cash tab (months 0..35 -> cols 1..36)
      const cashAst = shadowGrids.Cash?.values || [];
      if (cashAst.length > 0) {
        const bLen = diffs.length;
        for (const row1 of CASH_CHECK_ROWS) {
          const arr36 = p9Res.cashResult?.rows?.[`R${row1}`];
          if (!Array.isArray(arr36)) continue;
          for (let m = 0; m < 36; m++) {
            const col0 = m + 1;
            pushCellDiff_({
              diffs,
              tabName: "Cash",
              row1,
              col0,
              expectedVal: cashAst[row1 - 1]?.[col0],
              actualVal: arr36[m],
              tolerance,
              ratioTolerance,
            });
          }
        }
        recordTabDiff("Cash", bLen);
      }

      const maxDiff = diffs.reduce((mx, d) => (typeof d.diff === "number" && d.diff > mx ? d.diff : mx), 0);
      results.push({
        clientName: c.client_name,
        isTestClient,
        phase9CalcMode: ctx.phase9CalcMode,
        matched: diffs.length === 0,
        deletedCalcsFormulasCount,
        totalMismatchCount: diffs.length,
        diffsByTab,
        maxDiff: Number(maxDiff.toFixed(6)),
        sampleDiffs: diffs.slice(0, 12),
        error: null,
      });
    } catch (err) {
      results.push({
        clientName: c.client_name,
        isTestClient,
        phase9CalcMode: "unknown",
        matched: false,
        deletedCalcsFormulasCount: 0,
        totalMismatchCount: 0,
        diffsByTab: {},
        maxDiff: 0,
        sampleDiffs: [],
        error: err?.message || "AST shadow parity check failed",
      });
    }
  }

  const productionResults = results.filter((r) => !r.isTestClient);
  const productionDriftResults = productionResults.filter((r) => Boolean(r.error) || !r.matched);

  return {
    checkedAt: new Date().toISOString(),
    asOfDate,
    clientsChecked: results.length,
    matchedClientsCount: results.filter((r) => !r.error && r.matched).length,
    productionMismatchClientsCount: productionResults.filter((r) => !r.error && !r.matched).length,
    testMismatchClientsCount: results.filter((r) => r.isTestClient && (!r.matched || Boolean(r.error))).length,
    errorClientsCount: results.filter((r) => Boolean(r.error)).length,
    productionDriftCount: productionDriftResults.length,
    results,
  };
}

/**
 * Runs Option 1 (Live Google Sheets) + Option 2 (In-Memory AST Shadow) and
 * persists compact telemetry into `system_config` for Watchdog Check #13.
 */
export async function collectAndPersistPhase9BurnInTelemetry({
  sb = null,
  includeLiveSheets = true,
  includeAstShadow = true,
} = {}) {
  const supabase = sb || getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase is not configured.");

  const t0 = Date.now();
  const [liveSheets, astShadow] = await Promise.all([
    includeLiveSheets ? runLiveGoogleSheetsParityCheck() : Promise.resolve(null),
    includeAstShadow ? runInMemoryAstShadowParityCheck() : Promise.resolve(null),
  ]);

  const productionDrifts = [];
  if (liveSheets?.results) {
    for (const r of liveSheets.results) {
      if (r.isTestClient) continue;
      if (!r.error && (r.matched || r.bridgePendingSync)) continue;
      productionDrifts.push({
        track: "live_sheets",
        clientName: r.clientName,
        totalMismatchCount: r.totalMismatchCount,
        maxDiff: r.maxDiff,
        diffsByTab: r.diffsByTab,
        error: r.error || null,
        sampleDiffs: (r.sampleDiffs || []).slice(0, 4),
      });
    }
  }
  if (astShadow?.results) {
    for (const r of astShadow.results) {
      if (r.isTestClient) continue;
      if (!r.error && r.matched) continue;
      productionDrifts.push({
        track: "ast_shadow",
        clientName: r.clientName,
        totalMismatchCount: r.totalMismatchCount,
        maxDiff: r.maxDiff,
        diffsByTab: r.diffsByTab,
        error: r.error || null,
        sampleDiffs: (r.sampleDiffs || []).slice(0, 4),
      });
    }
  }

  const nowIso = new Date().toISOString();
  const ukDateStr = getLondonDateStr_();
  const telemetry = {
    checkedAt: nowIso,
    ukDateStr,
    durationMs: Date.now() - t0,
    liveSheets: liveSheets
      ? {
          clientsChecked: liveSheets.clientsChecked,
          matchedClientsCount: liveSheets.matchedClientsCount,
          pendingBridgeClientsCount: liveSheets.pendingBridgeClientsCount,
          productionMismatchClientsCount: liveSheets.productionMismatchClientsCount,
          testMismatchClientsCount: liveSheets.testMismatchClientsCount,
          errorClientsCount: liveSheets.errorClientsCount,
        }
      : null,
    astShadow: astShadow
      ? {
          clientsChecked: astShadow.clientsChecked,
          matchedClientsCount: astShadow.matchedClientsCount,
          productionMismatchClientsCount: astShadow.productionMismatchClientsCount,
          testMismatchClientsCount: astShadow.testMismatchClientsCount,
          errorClientsCount: astShadow.errorClientsCount,
        }
      : null,
    productionDrifts,
    totalProductionDrifts: productionDrifts.length,
  };

  const { error: upsertErr } = await supabase.from("system_config").upsert({
    key: PHASE9_BURNIN_TELEMETRY_KEY,
    value: telemetry,
    description: "Daily Phase 9 multi-week burn-in parity telemetry (Live Google Sheets + AST shadow)",
    updated_by: "System (Cron)",
  });
  if (upsertErr) {
    console.warn("[Phase9BurnInWatchdog] Failed persisting telemetry:", upsertErr.message);
  }

  return telemetry;
}
