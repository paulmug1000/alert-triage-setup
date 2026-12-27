/**
 * ============================================================================
 * PULSE PHASE 9 MULTI-WEEK BURN-IN PARITY & WATCHDOG SERVICE
 * ============================================================================
 * Runs 100% read-only twin-track verification against `pure_relational`:
 *   Option 1 — Live Google Sheets Parity: compares relational SQL financial
 *     tabs (`Performance`, `Dashboard`, `GPbyPL`, `VAT`, `Cash`) directly against
 *     active bridged Google Client Sheets (`UNFORMATTED_VALUE`), distinguishing
 *     normal 10-minute outbound bridge lag (`bridgePendingSync`) from real drift.
 *   Option 2 — Retired in Stage 4C-2 (legacy AST shadow removed): runs pure-relational calculations
 *     from typed SQL tables side-by-side against `evaluateClientAstShadowInMemory`
 *     across `Salaries`, `Outgoings`, `Performance`, `Dashboard`, `GPbyPL`,
 *     `VAT`, and `Cash` without writing anything to Supabase or Google Sheets.
 * ============================================================================
 */

import { getSupabaseAdmin } from "./supabaseClient.js";
import { getPrimaryRawGoogleClients, withRetry } from "./sheetsClient.js";
import { resolveSupabaseSheetContext, isVirtualSupabaseSheetId, colIdx0ToLetter, yieldIfInteractiveTrafficActive_ } from "./masterEngineService.js";
import { isClientRecordInSetupMode } from "./masterSyncEngine.js";
import { getLatestBridgeSourceUpdatedAtMs_ } from "./clientSheetBridgeService.js";
import { loadRelationalFinancialGrids } from "./relationalFinancialViewHelper.js";
import { projectRelationalTabsForBridge } from "./sheetBridge/sheetBridgeProjector.js";
import { loadClientContinuousMetricSeries } from "./metricSeriesService.js";
import { computePipelineBridge3SlotAdjustedGrids } from "./calcEngine/pureRelationalCalcEngine.js";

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

export const DASH_CHECK_ROWS = [
  4, 5, 6, 9, 12, 13, 14, 16, 18, 20, 23, 24, 26, 28, 30, 32, 34,
  37, 38, 39, 40, 42, 44, 45, 46, 47, 48, 50, 52, 54,
];
export const DASH_RATIO_ROWS = new Set([
  20, 28, 32, 34, 42, 46, 48, 52,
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
  117, 118, 119, 122, 123, 124, 125, 127, 129,
  135, 136, 137, 140, 141, 142, 143, 145, 147,
  153, 154, 155, 158, 159, 160, 161, 163, 165,
  171, 172, 173, 176, 177, 178, 179, 181, 183,
];
const GP_RATIO_ROWS = new Set([57, 75, 93, 111, 129, 147, 165, 183]);

const VAT_CHECK_ROWS = [
  4, 5, 6, 7, 8,
  11, 12, 13, 14, 15,
  18, 19, 20, 21, 22,
  25, 26, 27, 28, 29,
  32, 33, 34, 35,
];

const CASH_CHECK_ROWS = [
  4, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 19, 20, 21, 22, 24, 25, 26, 27, 29, 30, 32, 34, 36, 37,
  45, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 61, 62, 63, 64, 66, 67, 68, 69, 71, 72, 74, 76,
];

const BUDGET_EDITABLE_CHECK_ROWS = [
  5, 6, 7, 8, 9,
  13, 14, 15, 16, 17,
  24, 25,
  ...Array.from({ length: 55 }, (_, i) => 58 + i),
  119,
  ...Array.from({ length: 16 }, (_, i) => 126 + i),
  ...Array.from({ length: 103 }, (_, i) => 149 + i),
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
      .select("id, client_name, client_sheet_id, status, metadata")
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
  /** @type {Array<Record<string, any>>} */
  const results = [];

  for (let i = 0; i < targets.length; i++) {
    const c = targets[i];
    if (!clientName) {
      await yieldIfInteractiveTrafficActive_();
    }
    if (i > 0 && delayBetweenClientsMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayBetweenClientsMs));
    }
    const isTestClient = /^(?:apptest|ayefour\s+design)$/i.test(String(c.client_name || "").trim());
    const bridgeState = c?.metadata?.sheet_bridge_state || {};
    const lastOutboundAtMs = bridgeState?.lastOutboundAt ? Date.parse(bridgeState.lastOutboundAt) : 0;
    const lastOutboundCheckedMs = bridgeState?.lastOutboundCheckedAt ? Date.parse(bridgeState.lastOutboundCheckedAt) : 0;
    const lastOutboundMs = Math.max(
      Number.isFinite(lastOutboundAtMs) ? lastOutboundAtMs : 0,
      Number.isFinite(lastOutboundCheckedMs) ? lastOutboundCheckedMs : 0
    );

    try {
      const ctx = await resolveSupabaseSheetContext({ clientName: c.client_name });
      const allFinSpecs = [
        { tabName: "Performance", maxR: 83, maxC: 50, rows: PERF_CHECK_ROWS, ratios: PERF_RATIO_ROWS, cols: [...STMT_MONTH_COLS_36, ...STMT_FY_TOTAL_COLS] },
        { tabName: "Dashboard", maxR: 54, maxC: 50, rows: DASH_CHECK_ROWS, ratios: DASH_RATIO_ROWS, cols: [...STMT_MONTH_COLS_36, ...STMT_FY_TOTAL_COLS] },
        { tabName: "GPbyPL", maxR: 201, maxC: 50, rows: GP_CHECK_ROWS, ratios: GP_RATIO_ROWS, cols: [...STMT_MONTH_COLS_36, ...STMT_FY_TOTAL_COLS] },
        { tabName: "VAT", maxR: 35, maxC: 50, rows: VAT_CHECK_ROWS, ratios: new Set(), cols: [...STMT_MONTH_COLS_36, ...STMT_FY_TOTAL_COLS] },
        { tabName: "Cash", maxR: 76, maxC: 37, rows: CASH_CHECK_ROWS, ratios: new Set(), cols: Array.from({ length: 36 }, (_, k) => k + 1) },
      ];
      const extraTabSpecs = [
        { tabName: "Year0Data", maxR: 60, maxC: 20 },
        { tabName: "NBtoFind", maxR: 26, maxC: 50 },
        { tabName: "Outgoings", maxR: 305, maxC: 50 },
        { tabName: "Salaries", maxR: 368, maxC: 269 },
        { tabName: "Budget", maxR: 255, maxC: 50 },
      ];

      const [latestSourceMs, relRes, metaResp] = await Promise.all([
        getLatestBridgeSourceUpdatedAtMs_(supabase, ctx),
        loadRelationalFinancialGrids(ctx, allFinSpecs.map((s) => s.tabName), {
          includeFormulas: false,
        }),
        withRetry(() =>
          rawSheets.spreadsheets.get({
            spreadsheetId: c.client_sheet_id,
            fields: "sheets(properties(title,gridProperties(rowCount,columnCount)))",
          })
        ),
      ]);

      const tabProps = new Map();
      for (const s of metaResp?.data?.sheets || []) {
        const title = s?.properties?.title;
        if (!title) continue;
        tabProps.set(title, {
          rows: Number(s?.properties?.gridProperties?.rowCount || 1000),
          cols: Number(s?.properties?.gridProperties?.columnCount || 50),
        });
      }

      const tabSpecs = allFinSpecs.filter((s) => tabProps.has(s.tabName));
      const presentExtraTabs = extraTabSpecs.filter((s) => tabProps.has(s.tabName));
      const batchSpecs = [
        ...tabSpecs.map((s) => {
          const p = tabProps.get(s.tabName);
          return {
            tabName: s.tabName,
            range: `'${s.tabName}'!A1:${colIdx0ToLetter(Math.min(s.maxC, p.cols) - 1)}${Math.min(s.maxR, p.rows)}`,
          };
        }),
        ...presentExtraTabs.map((s) => {
          const p = tabProps.get(s.tabName);
          return {
            tabName: s.tabName,
            range: `'${s.tabName}'!A1:${colIdx0ToLetter(Math.min(s.maxC, p.cols) - 1)}${Math.min(s.maxR, p.rows)}`,
          };
        }),
      ];

      const [sheetResp, projectedExtras, metricSeries] = await Promise.all([
        batchSpecs.length > 0
          ? withRetry(() =>
              rawSheets.spreadsheets.values.batchGet({
                spreadsheetId: c.client_sheet_id,
                ranges: batchSpecs.map((s) => s.range),
                valueRenderOption: "UNFORMATTED_VALUE",
              })
            )
          : Promise.resolve({ data: { valueRanges: [] } }),
        presentExtraTabs.length > 0
          ? projectRelationalTabsForBridge(
              ctx,
              presentExtraTabs.map((s) => s.tabName),
              { includeNotes: false, valuesOnly: true }
            ).catch(() => ({}))
          : Promise.resolve({}),
        tabProps.has("NBtoFind")
          ? loadClientContinuousMetricSeries(ctx).catch(() => null)
          : Promise.resolve(null),
      ]);
      /** @type {Record<string, any>} */
      const extrasByTab = projectedExtras || {};

      const nowMs = Date.now();
      const hasBridgeError = Boolean(String(bridgeState?.lastError || "").trim());
      const bridgePendingSync = Boolean(
        !hasBridgeError &&
          Number.isFinite(latestSourceMs) &&
          latestSourceMs > 0 &&
          nowMs - latestSourceMs <= 25 * 60_000 &&
          (!Number.isFinite(lastOutboundMs) || latestSourceMs > lastOutboundMs + 60_000)
      );

      const sheetGrids = {};
      for (let tIdx = 0; tIdx < batchSpecs.length; tIdx++) {
        sheetGrids[batchSpecs[tIdx].tabName] = sheetResp?.data?.valueRanges?.[tIdx]?.values || [];
      }

      let diffs = [];
      let diffsByTab = {};
      const evalSpecsWithGrids_ = (vatOverride = null, cashOverride = null, gpByPlOverride = null) => {
        const nextDiffs = [];
        const nextByTab = {};
        const addTabDiff_ = (tabName, row1, col0, expectedVal, actualVal, isRatio = false) => {
          const beforeLen = nextDiffs.length;
          pushCellDiff_({
            diffs: nextDiffs,
            tabName,
            row1,
            col0,
            expectedVal,
            actualVal,
            tolerance,
            ratioTolerance,
            isRatio,
          });
          if (nextDiffs.length > beforeLen) {
            nextByTab[tabName] = (nextByTab[tabName] || 0) + 1;
          }
        };

        for (const spec of tabSpecs) {
          const sGrid = sheetGrids[spec.tabName] || [];
          const p = tabProps.get(spec.tabName);
          const rGrid =
            spec.tabName === "VAT" && vatOverride
              ? vatOverride
              : spec.tabName === "Cash" && cashOverride
                ? cashOverride
                : spec.tabName === "GPbyPL" && gpByPlOverride
                  ? gpByPlOverride
                  : relRes?.tabs?.[spec.tabName]?.values_grid || [];
          for (const row1 of spec.rows) {
            if (p && row1 > p.rows) continue;
            const r0 = row1 - 1;
            const isRatio = spec.ratios.has(row1);
            for (const col0 of spec.cols) {
              if (p && col0 >= p.cols) continue;
              addTabDiff_(spec.tabName, row1, col0, sGrid[r0]?.[col0], rGrid[r0]?.[col0], isRatio);
            }
          }
        }

        // Expanded tabs: Year0Data, NBtoFind (editable + calculated), Outgoings, Salaries, Budget
        if (tabProps.has("Year0Data") && extrasByTab.Year0Data?.values_grid) {
          const sGrid = sheetGrids.Year0Data || [];
          const rGrid = extrasByTab.Year0Data.values_grid;
          const p = tabProps.get("Year0Data");
          const y0Cols = [...Array.from({ length: 12 }, (_, k) => 6 + k), 19].filter((c0) => c0 < p.cols);
          for (let row1 = 3; row1 <= Math.min(60, p.rows); row1++) {
            const r0 = row1 - 1;
            for (const col0 of y0Cols) {
              addTabDiff_("Year0Data", row1, col0, sGrid[r0]?.[col0], rGrid[r0]?.[col0], false);
            }
          }
        }

        if (tabProps.has("NBtoFind") && extrasByTab.NBtoFind?.values_grid) {
          const sGrid = sheetGrids.NBtoFind || [];
          const rGrid = extrasByTab.NBtoFind.values_grid;
          const p = tabProps.get("NBtoFind");
          const allCols = [...STMT_MONTH_COLS_36, ...STMT_FY_TOTAL_COLS].filter((c0) => c0 < p.cols);
          for (const row1 of [3, 5, 10, 16, 25]) {
            if (row1 > p.rows) continue;
            for (const col0 of allCols) {
              addTabDiff_("NBtoFind", row1, col0, sGrid[row1 - 1]?.[col0], rGrid[row1 - 1]?.[col0], false);
            }
          }
          const nbRowsByKey = metricSeries?.scopes?.nb_to_find?.rowsByKey || null;
          const bridgeOff = (Number(metricSeries?.bridgeOffsetYears) || 0) * 12;
          if (nbRowsByKey && typeof nbRowsByKey === "object") {
            const useTargetsNo = String(sGrid[8]?.[0] ?? "").trim().toLowerCase() === "no";
            const a12Yes = String(sGrid[11]?.[0] ?? "").trim().toLowerCase() === "yes";
            for (const row1 of [12, 14, 18, 20, 23]) {
              if (row1 > p.rows) continue;
              const arr = nbRowsByKey[`R${row1}`];
              if (!Array.isArray(arr)) continue;
              for (let m = 0; m < 36; m++) {
                const col0 = STMT_MONTH_COLS_36[m];
                if (col0 >= p.cols) continue;
                if ((row1 === 12 || row1 === 14) && useTargetsNo && a12Yes && isBlankVal_(arr[bridgeOff + m])) {
                  continue;
                }
                addTabDiff_("NBtoFind", row1, col0, sGrid[row1 - 1]?.[col0], arr[bridgeOff + m], false);
              }
            }
          }
        }

        if (tabProps.has("Outgoings") && extrasByTab.Outgoings?.values_grid) {
          const sGrid = sheetGrids.Outgoings || [];
          const rGrid = extrasByTab.Outgoings.values_grid;
          const p = tabProps.get("Outgoings");
          const outRows = [];
          for (let row1 = 13; row1 <= 225; row1++) {
            if (row1 > 111 && row1 < 126) continue;
            if (row1 > p.rows) continue;
            if (!isBlankVal_(sGrid[row1 - 1]?.[0]) || !isBlankVal_(rGrid[row1 - 1]?.[0])) {
              outRows.push(row1);
            }
          }
          for (const extraR of [226, 243, 304, 305]) {
            if (extraR <= p.rows) outRows.push(extraR);
          }
          for (const row1 of outRows) {
            for (const col0 of STMT_MONTH_COLS_36) {
              if (col0 >= p.cols) continue;
              addTabDiff_("Outgoings", row1, col0, sGrid[row1 - 1]?.[col0], rGrid[row1 - 1]?.[col0], false);
            }
          }
        }

        if (tabProps.has("Salaries") && extrasByTab.Salaries?.values_grid) {
          const sGrid = sheetGrids.Salaries || [];
          const rGrid = extrasByTab.Salaries.values_grid;
          const p = tabProps.get("Salaries");
          const salCols = [];
          for (let m = 0; m < 36; m++) {
            const b = 11 + m * 7;
            for (const cOff of [0, 1, 2, 6]) {
              if (b + cOff < p.cols) salCols.push(b + cOff);
            }
          }
          for (let empRow1 = 4; empRow1 <= 53; empRow1++) {
            const effRow1 = empRow1 + 300;
            if (effRow1 > p.rows) continue;
            if (isBlankVal_(sGrid[empRow1 - 1]?.[0]) && isBlankVal_(rGrid[empRow1 - 1]?.[0])) continue;
            for (const col0 of salCols) {
              addTabDiff_("Salaries", effRow1, col0, sGrid[effRow1 - 1]?.[col0], rGrid[effRow1 - 1]?.[col0], false);
            }
          }
        }

        if (tabProps.has("Budget") && extrasByTab.Budget?.values_grid) {
          const sGrid = sheetGrids.Budget || [];
          const rGrid = extrasByTab.Budget.values_grid;
          const p = tabProps.get("Budget");
          for (const row1 of BUDGET_EDITABLE_CHECK_ROWS) {
            if (row1 > p.rows) continue;
            if (isBlankVal_(sGrid[row1 - 1]?.[0]) && isBlankVal_(rGrid[row1 - 1]?.[0])) continue;
            for (const col0 of STMT_MONTH_COLS_36) {
              if (col0 >= p.cols) continue;
              addTabDiff_("Budget", row1, col0, sGrid[row1 - 1]?.[col0], rGrid[row1 - 1]?.[col0], false);
            }
          }
        }

        return { nextDiffs, nextByTab };
      };

      ({ nextDiffs: diffs, nextByTab: diffsByTab } = evalSpecsWithGrids_());
      let pipelineBridgeOverflowJobsCount = 0;
      let pipelineOverflowAdjustedCellsCount = 0;
      if (
        diffs.length > 0 &&
        !diffsByTab.Performance &&
        !diffsByTab.Dashboard &&
        ctx?.clientId
      ) {
        const overflowAdj = await computePipelineBridge3SlotAdjustedGrids({
          clientId: ctx.clientId,
          supaVatGrid: relRes?.tabs?.VAT?.values_grid || null,
          supaCashGrid: relRes?.tabs?.Cash?.values_grid || null,
          supaGpByPlGrid: relRes?.tabs?.GPbyPL?.values_grid || null,
        }).catch(() => null);
        if (overflowAdj?.applied) {
          pipelineBridgeOverflowJobsCount = overflowAdj.overflowJobsCount;
          pipelineOverflowAdjustedCellsCount = overflowAdj.adjustedCellsCount;
          ({ nextDiffs: diffs, nextByTab: diffsByTab } = evalSpecsWithGrids_(
            overflowAdj.vatValuesGrid,
            overflowAdj.cashValuesGrid,
            overflowAdj.gpByPlValuesGrid
          ));
        }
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
        ...(pipelineBridgeOverflowJobsCount > 0
          ? { pipelineBridgeOverflowJobsCount, pipelineOverflowAdjustedCellsCount }
          : {}),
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
    maskedPipelineOverflowClientsCount: results.filter((r) => Number(r.pipelineBridgeOverflowJobsCount || 0) > 0).length,
    pendingBridgeClientsCount: results.filter((r) => !r.error && !r.matched && r.bridgePendingSync).length,
    productionMismatchClientsCount: productionResults.filter((r) => !r.error && !r.matched && !r.bridgePendingSync).length,
    testMismatchClientsCount: results.filter((r) => r.isTestClient && (!r.matched || Boolean(r.error))).length,
    errorClientsCount: results.filter((r) => Boolean(r.error)).length,
    productionDriftCount: productionDriftResults.length,
    results,
  };
}

/**
 * Option 2 (Retired in Stage 4C-2a): In-memory AST shadow parity removed alongside
 * legacy `nativeClientCalcService.js` and `clientFormulaEngine.js`.
 */
export async function runInMemoryAstShadowParityCheck() {
  return {
    success: true,
    retired: true,
    checkedAt: new Date().toISOString(),
    asOfDate: getLondonDateStr_(),
    clientsChecked: 0,
    matchedClientsCount: 0,
    passedCount: 0,
    driftCount: 0,
    productionMismatchClientsCount: 0,
    testMismatchClientsCount: 0,
    errorClientsCount: 0,
    errorCount: 0,
    skippedCount: 0,
    productionDriftCount: 0,
    results: [],
  };
}

/**
 * Runs Option 1 (Live Google Sheets) + Option 2 (In-Memory AST Shadow) and
 * persists compact telemetry into `system_config` for Watchdog Check #13.
 */
export async function collectAndPersistPhase9BurnInTelemetry({
  sb = null,
  includeLiveSheets = true,
  includeAstShadow = false,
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
  let retryCountToday = 0;
  try {
    const { data: prevBurnRow } = await supabase
      .from("system_config")
      .select("value")
      .eq("key", PHASE9_BURNIN_TELEMETRY_KEY)
      .maybeSingle();
    if (prevBurnRow?.value?.ukDateStr === ukDateStr && Number(prevBurnRow?.value?.liveSheets?.pendingBridgeClientsCount || 0) > 0) {
      retryCountToday = (Number(prevBurnRow?.value?.retryCountToday) || 0) + 1;
    }
  } catch (_) { }
  const telemetry = {
    checkedAt: nowIso,
    ukDateStr,
    retryCountToday,
    durationMs: Date.now() - t0,
    liveSheets: liveSheets
      ? {
          clientsChecked: liveSheets.clientsChecked,
          matchedClientsCount: liveSheets.matchedClientsCount,
          maskedPipelineOverflowClientsCount: liveSheets.maskedPipelineOverflowClientsCount || 0,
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
    description: "Daily live Google Sheet parity telemetry",
    updated_by: "System (Cron)",
  });
  if (upsertErr) {
    console.warn("[Phase9BurnInWatchdog] Failed persisting telemetry:", upsertErr.message);
  }

  return telemetry;
}
