// @ts-check
// Split module from services/nativeAccountingPullService.js — verbatim extraction (no logic changes).

import { getSupabaseAdmin } from "./supabaseClient.js";
import { dateToSerial, serialToDate, formatGasDate } from "./utils/sheetValueUtils.js";
import { utcDateToSerial, serialToYMD as serialToYmdObj, serialToYmdTuple as serialToYMD, strictEomonthSerial as eomonthSerial, strictEdateSerial as edateSerial, datedifSerial, roundHalfAwayFromZero, parseDateValueString } from "./utils/sheetPrimitives.js";
import { parsePLTabGrid, projectPLLinesToGrid, preloadClientRelationalMasterBundle, invalidateClientRelationalMasterCache, reconcileClientMasterIngestionFromGrids, syncMasterIngestionRowsAdaptive_ } from "./relationalMasterService.js";
import { preloadClientRelationalJobsBundle } from "./relationalJobsService.js";
import { isPlaceholderInvoice, parseSheetDate } from "../utils/helpers.js";
import { computeAndPersistNativeMasterComparisons } from "./nativeMasterComparisonService.js";
import { sanitizeSheetCell_, sanitizeSheetMatrix_, assertValidQBRealmId, fetchQuickBooksWithRetry_, fetchXeroWithRetry_, patchGrid2DCell, readKeyInfoCellRaw, loadConnectorContextState, saveConnectorConfigPatch, persistConnectorScriptProperties, stampMasterCompTimestamp, normalizeVirtualMasterGrid, defaultSleepMs } from "./nativeConnectorUtils.js";
import { derivePlCategoriesFromLines, invalidateTenantKeyInfoCache, loadTenantKeyInfo, persistMasterAccountingOrgIdDirect, upsertTenantKeyInfo } from "./tenantKeyInfoService.js";
import { NATIVE_COST_CONFIG, fetchQBCostTransactions_, fetchQBExpenseAccountsList_, fetchXeroCostTransactions_, fetchXeroExpenseAccountsList_, formatDateLocalYmd_, normalizeAccountingToolName_, parseDateSafe_, readTkiOrOverrideStartDate_, resolveAccountingAuth_, round2_ } from "./nativeAccountingPullService.js";
import { resolveFullPrecisionAmount_ } from "./calcEngine/jobVectors.js";
import { fetchFreeAgentCategories } from "./freeagentService.js";
import {
  fetchFreeAgentBoundaryManualJournals_,
  fetchFreeAgentCostTransactions_,
  fetchFreeAgentMonthPlLines_,
  fetchFreeAgentRevenueByDateDirect_,
} from "./freeagentAccountingPullService.js";
import { fetchSageLedgerAccounts } from "./sageService.js";
import {
  fetchSageBoundaryManualJournals_,
  fetchSageCostTransactions_,
  fetchSageMonthPlLines_,
  fetchSageRevenueByDateDirect_,
} from "./sageAccountingPullService.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/nativeAccountingPlAndJournalsService.js must never run in browser code.");
}

export async function fetchNativeAllCostTransactions(ctx, options = {}) {
  const {
    tokenOverride = null,
    fetchImpl = null,
    sleepImpl = null,
    keyInfoOverride = null,
    nowDate = new Date(),
  } = options;

  const state = await loadConnectorContextState(ctx, keyInfoOverride);
  const tki = state.tki || null;
  const hasExplicitKeyInfo = Array.isArray(keyInfoOverride) && keyInfoOverride.length > 0;
  const rawToolName = hasExplicitKeyInfo
    ? readKeyInfoCellRaw(keyInfoOverride, "Q4", "")
    : String(tki?.accounting_tool || "").trim();
  const tool = normalizeAccountingToolName_(rawToolName);
  if (tool !== "xero" && tool !== "quickbooks" && tool !== "freeagent" && tool !== "sage") {
    return { success: false, rows: [], error: `Unsupported accounting tool: ${rawToolName}` };
  }

  let auth;
  try {
    auth = await resolveAccountingAuth_(ctx, { tki, keyInfoOverride: hasExplicitKeyInfo ? keyInfoOverride : null }, tool, tokenOverride);
  } catch (err) {
    return {
      success: false,
      rows: [],
      error: err.message || String(err),
      reconnectRequired: Boolean(err.reconnectRequired),
    };
  }

  if (!auth?.tenantOrRealmId && tool !== "freeagent" && tool !== "sage") {
    return {
      success: false,
      rows: [],
      error: `Missing ${tool === "quickbooks" ? "Realm ID (KeyInfo!X3)" : "Tenant ID (KeyInfo!X2)"}.`,
    };
  }

  try {
    const costCutoffDate = new Date(
      nowDate.getFullYear(),
      nowDate.getMonth() - NATIVE_COST_CONFIG.HISTORY_MONTHS,
      1
    );
    const xeroCostCutoffDate = new Date(
      nowDate.getFullYear(),
      nowDate.getMonth() - (NATIVE_COST_CONFIG.HISTORY_MONTHS + 1),
      1
    );
    const rows =
      tool === "quickbooks"
        ? await fetchQBCostTransactions_({
          targetCodes: [],
          accessToken: auth.accessToken,
          realmId: auth.tenantOrRealmId,
          cutoffDate: costCutoffDate,
          fetchImpl,
          sleepImpl,
        })
        : tool === "freeagent"
          ? await fetchFreeAgentCostTransactions_({
            targetCodes: [],
            accessToken: auth.accessToken,
            cutoffDate: costCutoffDate,
            fetchImpl,
            sleepImpl,
          })
          : tool === "sage"
            ? await fetchSageCostTransactions_({
              targetCodes: [],
              accessToken: auth.accessToken,
              businessId: auth.tenantOrRealmId || "",
              cutoffDate: costCutoffDate,
              fetchImpl,
              sleepImpl,
            })
            : await fetchXeroCostTransactions_({
            targetCodes: [],
            accessToken: auth.accessToken,
            tenantId: auth.tenantOrRealmId,
            timeZone: state.timeZone,
            cutoffDate: xeroCostCutoffDate,
            fetchImpl,
            sleepImpl,
          });
    return { success: true, rows: Array.isArray(rows) ? rows : [] };
  } catch (err) {
    return { success: false, rows: [], error: err.message || String(err) };
  }
}

// ============================================================================
// P&L MERGE + FETCH HELPERS (100% VERBATIM 1_Core_and_Xero.gs & 3_QuickBooks)
// ============================================================================

function mergeMonthRowOrder_(masterOrder, monthRowOrder) {
  if (masterOrder.length === 0) return [...monthRowOrder];
  const out = [...masterOrder];
  const masterTitles = new Set(out.map((r) => r.title));
  monthRowOrder.forEach((monthRow, index) => {
    if (!masterTitles.has(monthRow.title)) {
      let predecessorIndex = -1;
      for (let j = index - 1; j >= 0; j--) {
        const predTitle = monthRowOrder[j].title;
        const idx = out.findIndex((r) => r.title === predTitle);
        if (idx !== -1) {
          predecessorIndex = idx;
          break;
        }
      }
      if (predecessorIndex !== -1) {
        out.splice(predecessorIndex + 1, 0, monthRow);
      } else {
        let successorIndex = -1;
        for (let j = index + 1; j < monthRowOrder.length; j++) {
          const succTitle = monthRowOrder[j].title;
          const idx = out.findIndex((r) => r.title === succTitle);
          if (idx !== -1) {
            successorIndex = idx;
            break;
          }
        }
        if (successorIndex !== -1) {
          out.splice(successorIndex, 0, monthRow);
        } else {
          out.push(monthRow);
        }
      }
      masterTitles.add(monthRow.title);
    }
  });
  return out;
}

function getXeroReportStructure_(report) {
  const structure = [];
  if (!report || !Array.isArray(report.Rows)) return structure;
  const processNode = (r) => {
    if (r.RowType === "Section") {
      structure.push({ title: r.Title, type: r.RowType });
      if (Array.isArray(r.Rows)) r.Rows.forEach(processNode);
    } else if (r.RowType === "Row" || r.RowType === "SummaryRow") {
      structure.push({ title: r.Cells?.[0]?.Value, type: r.RowType });
    }
  };
  report.Rows.forEach(processNode);
  return structure;
}

function getQBReportStructure_(report) {
  const structure = [];
  if (!report?.Rows?.Row) return structure;
  const processNode = (r) => {
    if (!r.Header && !r.Summary && !r.ColData) return;
    if (r.type === "Section" && Array.isArray(r.Header?.ColData) && r.Header.ColData.length > 0) {
      structure.push({ title: String(r.Header.ColData[0].value || "").trim(), type: "Section" });
      if (Array.isArray(r.Rows?.Row)) r.Rows.Row.forEach(processNode);
    } else if (Array.isArray(r.Summary?.ColData) && r.Summary.ColData.length > 0) {
      structure.push({ title: String(r.Summary.ColData[0].value || "").trim(), type: "SummaryRow" });
    } else if (Array.isArray(r.ColData) && r.ColData.length > 0) {
      structure.push({ title: String(r.ColData[0].value || "").trim(), type: "Row" });
    }
  };
  report.Rows.Row.forEach(processNode);
  return structure;
}

function buildPLMatrixFromReportData_(reportData, sourceTab = "PLFromApp") {
  const dataToWrite = [reportData.headers];
  for (const rowInfo of reportData.rowOrder) {
    const newRow = [rowInfo.title];
    if (rowInfo.type === "Section") {
      for (let i = 1; i < reportData.headers.length; i++) newRow.push("");
    } else {
      const rowData = reportData.rowMap.get(rowInfo.title) || {};
      for (let i = 1; i < reportData.headers.length; i++) {
        const monthHeader = reportData.headers[i];
        newRow.push(rowData[monthHeader] || "0.00");
      }
    }
    dataToWrite.push(newRow);
  }
  const sanitized = sanitizeSheetMatrix_(dataToWrite);
  return normalizeVirtualMasterGrid(sourceTab, sanitized);
}

async function fetchMonthlyPLReportData_({
  tool,
  accessToken,
  tenantOrRealmId,
  monthStartDates,
  fetchImpl,
  sleepImpl,
}) {
  const reportData = {
    headers: ["Description"],
    rowMap: new Map(),
    rowOrder: [],
    failedMonthHeaders: [],
    expectedMonthHeaders: [...monthStartDates]
      .reverse()
      .map((d) => d.toLocaleString("default", { month: "long", year: "numeric" })),
  };

  let succeededMonths = 0;
  let lastMonthErr = null;
  let freeagentCategoriesData = null;
  if (tool === "freeagent" && monthStartDates.length > 0) {
    freeagentCategoriesData = await fetchFreeAgentCategories(accessToken, {
      fetchImpl,
      sleepImpl,
    });
  }
  let sageLedgerData = null;
  if (tool === "sage" && monthStartDates.length > 0) {
    sageLedgerData = await fetchSageLedgerAccounts(accessToken, {
      businessId: tenantOrRealmId || "",
      fetchImpl,
      sleepImpl,
    });
  }

  for (const fromDate of monthStartDates) {
    const endDate = new Date(fromDate.getFullYear(), fromDate.getMonth() + 1, 0);
    const fromStr = formatDateLocalYmd_(fromDate);
    const toStr = formatDateLocalYmd_(endDate);
    const monthHeader = fromDate.toLocaleString("default", { month: "long", year: "numeric" });

    try {
      if (tool === "freeagent") {
        const faMonth = await fetchFreeAgentMonthPlLines_({
          accessToken,
          fromStr,
          toStr,
          categoriesData: freeagentCategoriesData,
          fetchImpl,
          sleepImpl,
        });
        reportData.headers.splice(1, 0, monthHeader);
        reportData.rowOrder = mergeMonthRowOrder_(reportData.rowOrder, faMonth.monthRowOrder);
        for (const [title, val] of faMonth.valuesByTitle.entries()) {
          if (!reportData.rowMap.has(title)) reportData.rowMap.set(title, {});
          reportData.rowMap.get(title)[monthHeader] = val;
        }
      } else if (tool === "sage") {
        const sageMonth = await fetchSageMonthPlLines_({
          accessToken,
          businessId: tenantOrRealmId || "",
          fromStr,
          toStr,
          ledgerAccountsData: sageLedgerData,
          fetchImpl,
          sleepImpl,
        });
        reportData.headers.splice(1, 0, monthHeader);
        reportData.rowOrder = mergeMonthRowOrder_(reportData.rowOrder, sageMonth.monthRowOrder);
        for (const [title, val] of sageMonth.valuesByTitle.entries()) {
          if (!reportData.rowMap.has(title)) reportData.rowMap.set(title, {});
          reportData.rowMap.get(title)[monthHeader] = val;
        }
      } else if (tool === "quickbooks") {
        const safeRealmId = assertValidQBRealmId(tenantOrRealmId);
        const url = `https://quickbooks.api.intuit.com/v3/company/${safeRealmId}/reports/ProfitAndLoss?start_date=${fromStr}&end_date=${toStr}`;
        const res = await fetchQuickBooksWithRetry_(
          url,
          {
            headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
          },
          { label: `QB P&L (${monthHeader})`, fetchImpl, sleepImpl }
        );
        if (!res.ok) {
          throw new Error(`QuickBooks ProfitAndLoss report failed for ${monthHeader} (HTTP ${res.status}): ${res.text?.slice(0, 200) || ""}`);
        }
        reportData.headers.splice(1, 0, monthHeader);
        const monthReport = res.json;
        const monthRowOrder = getQBReportStructure_(monthReport);
        reportData.rowOrder = mergeMonthRowOrder_(reportData.rowOrder, monthRowOrder);

        const processQBRow = (row) => {
          if (!row.Header && !row.Summary && !row.ColData) return;
          if (row.type === "Section" && Array.isArray(row.Rows?.Row)) {
            row.Rows.Row.forEach(processQBRow);
          } else if (Array.isArray(row.Summary?.ColData) && row.Summary.ColData.length > 1) {
            const title = String(row.Summary.ColData[0].value || "").trim();
            const value = row.Summary.ColData[1].value || "0.00";
            if (!reportData.rowMap.has(title)) reportData.rowMap.set(title, {});
            reportData.rowMap.get(title)[monthHeader] = value;
          } else if (Array.isArray(row.ColData) && row.ColData.length > 1) {
            const title = String(row.ColData[0].value || "").trim();
            const value = row.ColData[1].value || "0.00";
            if (!reportData.rowMap.has(title)) reportData.rowMap.set(title, {});
            reportData.rowMap.get(title)[monthHeader] = value;
          }
        };
        if (Array.isArray(monthReport?.Rows?.Row)) monthReport.Rows.Row.forEach(processQBRow);
      } else {
        const url = `https://api.xero.com/api.xro/2.0/Reports/ProfitAndLoss?fromDate=${fromStr}&toDate=${toStr}&standardLayout=false`;
        const res = await fetchXeroWithRetry_(
          url,
          {
            headers: {
              Authorization: `Bearer ${accessToken}`,
              "xero-tenant-id": tenantOrRealmId,
              Accept: "application/json",
            },
          },
          { label: `Xero P&L (${monthHeader})`, fetchImpl, sleepImpl }
        );
        if (!res.ok) {
          throw new Error(`Xero ProfitAndLoss report failed for ${monthHeader} (HTTP ${res.status}): ${res.text?.slice(0, 200) || ""}`);
        }
        reportData.headers.splice(1, 0, monthHeader);
        const monthReport = res.json?.Reports?.[0];
        const monthRowOrder = getXeroReportStructure_(monthReport);
        reportData.rowOrder = mergeMonthRowOrder_(reportData.rowOrder, monthRowOrder);

        const processXeroRow = (row) => {
          if (row.RowType === "Section" && Array.isArray(row.Rows)) {
            row.Rows.forEach(processXeroRow);
          } else if ((row.RowType === "Row" || row.RowType === "SummaryRow") && row.Cells?.length > 1) {
            const title = row.Cells[0].Value;
            const value = row.Cells[1].Value;
            if (!reportData.rowMap.has(title)) reportData.rowMap.set(title, {});
            reportData.rowMap.get(title)[monthHeader] = value;
          }
        };
        if (Array.isArray(monthReport?.Rows)) monthReport.Rows.forEach(processXeroRow);
      }
      succeededMonths++;
    } catch (err) {
      lastMonthErr = err instanceof Error ? err : new Error(String(err));
      reportData.failedMonthHeaders.push(monthHeader);
      console.warn(`[NativePL] Month ${monthHeader} fetch failed (continuing remaining months): ${lastMonthErr.message}`);
    }
  }

  if (monthStartDates.length > 0 && succeededMonths === 0) {
    throw lastMonthErr || new Error("All monthly P&L report fetches failed.");
  }

  return reportData;
}

async function persistPlGridToRelationalTable_(
  ctx,
  sourceTab,
  nextGrid,
  { failedMonthHeaders = [], expectedMonthHeaders = [] } = {}
) {
  const supabase = getSupabaseAdmin();
  if (!supabase || !ctx?.clientId) return nextGrid;

  let effectiveGrid = nextGrid;
  if (Array.isArray(failedMonthHeaders) && failedMonthHeaders.length > 0 && Array.isArray(nextGrid) && nextGrid.length > 0) {
    try {
      const priorBundle = await preloadClientRelationalMasterBundle(ctx, {
        source: "db",
        tables: ["plLines"],
      });
      const tkiPrev = await loadTenantKeyInfo(ctx.clientId, { supabase }).catch(() => null);
      const priorHeaders =
        sourceTab === "Year0PLFromApp"
          ? tkiPrev?.connector_state?.year0_pl_headers
          : tkiPrev?.connector_state?.pl_headers;
      const priorLines = (priorBundle?.accountingPlLines || []).filter(
        (ln) => String(ln?.source_tab || "PLFromApp") === sourceTab
      );
      if (Array.isArray(priorHeaders) && priorHeaders.length > 1 && priorLines.length > 0) {
        const nextHdrs = [...(nextGrid[0] || ["Description"])];
        const nextHdrNorm = new Set(nextHdrs.map((h) => String(h || "").trim().toLowerCase()));
        const nextColByNorm = new Map();
        for (let c = 1; c < nextHdrs.length; c++) {
          const k = String(nextHdrs[c] || "").trim().toLowerCase();
          if (k && !nextColByNorm.has(k)) nextColByNorm.set(k, c);
        }
        const priorColByFailedNorm = new Map();
        const failedLabelByNorm = new Map();
        for (const fh of failedMonthHeaders) {
          const fhNorm = String(fh || "").trim().toLowerCase();
          if (!fhNorm || nextHdrNorm.has(fhNorm)) continue;
          const pIdx = priorHeaders.findIndex((h) => String(h || "").trim().toLowerCase() === fhNorm);
          if (pIdx >= 1) {
            priorColByFailedNorm.set(fhNorm, pIdx);
            failedLabelByNorm.set(fhNorm, fh);
          }
        }
        if (priorColByFailedNorm.size > 0) {
          // Build splicedHeaders in canonical chronological order matching expectedMonthHeaders
          const descHeader = nextHdrs[0] || "Description";
          const splicedHeaders = [descHeader];
          const seenSplicedNorm = new Set();
          const pushHeader = (lbl) => {
            const norm = String(lbl || "").trim().toLowerCase();
            if (!norm || seenSplicedNorm.has(norm)) return;
            seenSplicedNorm.add(norm);
            splicedHeaders.push(lbl);
          };
          if (Array.isArray(expectedMonthHeaders) && expectedMonthHeaders.length > 0) {
            for (const eh of expectedMonthHeaders) {
              const norm = String(eh || "").trim().toLowerCase();
              if (nextColByNorm.has(norm)) {
                pushHeader(nextHdrs[nextColByNorm.get(norm)]);
              } else if (priorColByFailedNorm.has(norm)) {
                pushHeader(failedLabelByNorm.get(norm) || eh);
              }
            }
          }
          // Append any headers present in nextHdrs or priorColByFailedNorm not covered by expectedMonthHeaders
          for (let c = 1; c < nextHdrs.length; c++) pushHeader(nextHdrs[c]);
          for (const [norm, lbl] of failedLabelByNorm.entries()) {
            if (!seenSplicedNorm.has(norm)) pushHeader(lbl);
          }

          const splicedIdxByNorm = new Map();
          for (let c = 1; c < splicedHeaders.length; c++) {
            splicedIdxByNorm.set(String(splicedHeaders[c] || "").trim().toLowerCase(), c);
          }
          const splicedMeta = [];
          for (const [fhNorm, pIdx] of priorColByFailedNorm.entries()) {
            const targetIdx = splicedIdxByNorm.get(fhNorm);
            if (targetIdx !== undefined && targetIdx >= 1) splicedMeta.push({ targetIdx, pIdx });
          }

          const rowByLabel = new Map();
          const rowsOut = [];
          for (let r = 1; r < nextGrid.length; r++) {
            const srcRow = nextGrid[r] || [];
            const mapped = new Array(splicedHeaders.length).fill("");
            mapped[0] = srcRow[0] ?? "";
            for (let c = 1; c < nextHdrs.length; c++) {
              const norm = String(nextHdrs[c] || "").trim().toLowerCase();
              const targetIdx = splicedIdxByNorm.get(norm);
              if (targetIdx !== undefined && targetIdx >= 1) {
                mapped[targetIdx] = srcRow[c] !== undefined ? srcRow[c] : "";
              }
            }
            const label = String(mapped[0] || "").trim();
            if (label && !rowByLabel.has(label.toLowerCase())) rowByLabel.set(label.toLowerCase(), mapped);
            rowsOut.push(mapped);
          }
          for (const pl of priorLines) {
            const label = String(pl?.account_name || "").trim();
            if (!label) continue;
            const vals = Array.isArray(pl?.monthly_amounts)
              ? pl.monthly_amounts
              : Array.isArray(pl?.raw_row)
                ? pl.raw_row.slice(1)
                : [];
            let targetRow = rowByLabel.get(label.toLowerCase());
            if (!targetRow) {
              if (String(pl?.row_kind || "").toLowerCase() === "section") continue;
              const hasAnyHistoricalVal = vals.some(
                (v) => v !== undefined && v !== null && String(v).trim() !== "" && Number(String(v).replace(/[£$€,\s]/g, "")) !== 0
              );
              const hasAnyFailedVal = splicedMeta.some(
                ({ pIdx }) =>
                  pIdx - 1 < vals.length &&
                  vals[pIdx - 1] !== undefined &&
                  vals[pIdx - 1] !== null &&
                  String(vals[pIdx - 1]).trim() !== ""
              );
              if (!hasAnyFailedVal && !hasAnyHistoricalVal) continue;
              targetRow = new Array(splicedHeaders.length).fill("");
              targetRow[0] = label;
              rowByLabel.set(label.toLowerCase(), targetRow);
              rowsOut.push(targetRow);
            }
            for (const { targetIdx, pIdx } of splicedMeta) {
              if (pIdx - 1 < vals.length && vals[pIdx - 1] !== undefined && vals[pIdx - 1] !== null) {
                targetRow[targetIdx] = vals[pIdx - 1];
              }
            }
          }
          effectiveGrid = [splicedHeaders, ...rowsOut];
        }
      }
    } catch (mergeErr) {
      console.warn(`[NativePL] Failed merging prior cached months for ${sourceTab}:`, mergeErr?.message || mergeErr);
    }
  }

  const parsedPl = parsePLTabGrid({
    clientId: ctx.clientId,
    clientName: ctx.clientName,
    sourceTab,
    grid: effectiveGrid,
  });

  await syncMasterIngestionRowsAdaptive_(supabase, {
    table: "accounting_pl_lines",
    clientId: ctx.clientId,
    rows: parsedPl.rows,
    partitionFilter: { source_tab: sourceTab },
    semanticOnConflict: "client_id,source_tab,source_record_key",
    legacyOnConflict: "client_id,source_tab,sheet_row_num",
    staleKeyFnSemantic: (r) => r.source_record_key,
    staleKeyFnLegacy: (r) => String(r.sheet_row_num),
    selectColsSemantic: "id, source_record_key",
    selectColsLegacy: "id, sheet_row_num",
  });

  if (sourceTab === "PLFromApp") {
    await saveConnectorConfigPatch(ctx, { pl_headers: effectiveGrid[0] || [] });
  } else if (sourceTab === "Year0PLFromApp") {
    await saveConnectorConfigPatch(ctx, { year0_pl_headers: effectiveGrid[0] || [] });
  }
  invalidateClientRelationalMasterCache(ctx.clientName);
  return effectiveGrid;
}

export async function syncTenantPlCategoriesFromDb_(ctx, { headerLabel = "Description", logLabel = "syncTenantPlCategoriesFromDb_" } = {}) {
  if (!ctx?.clientId) return [];
  const supabase = getSupabaseAdmin();
  if (!supabase) return [];

  try {
    const bundle = await preloadClientRelationalMasterBundle(ctx, {
      source: "db",
      tables: ["plLines"],
    });
    const plLines = Array.isArray(bundle?.accountingPlLines) ? bundle.accountingPlLines : [];
    const plCategories = derivePlCategoriesFromLines(plLines, {
      headerLabel: String(headerLabel || "Description").trim() || "Description",
    });
    if (plCategories.length === 0) return [];

    const tki = await loadTenantKeyInfo(ctx.clientId, { bypassCache: true, supabase });
    const existingCats = Array.isArray(tki?.pl_categories) ? tki.pl_categories : [];
    const isSame =
      existingCats.length === plCategories.length &&
      existingCats.every((val, idx) => val === plCategories[idx]);
    if (isSame) return plCategories;

    await upsertTenantKeyInfo(ctx, { pl_categories: plCategories }, { supabase });
    invalidateTenantKeyInfoCache(ctx.clientName, ctx.clientId);
    await import("./clientSettingsService.js")
      .then(({ invalidateClientSettingsOnlyCache }) =>
        invalidateClientSettingsOnlyCache(ctx.clientName, { includeCrmPreview: false })
      )
      .catch(() => { });
    return plCategories;
  } catch (tkiPlErr) {
    console.warn(`[${logLabel}] tenant_key_info pl_categories sync warning:`, tkiPlErr?.message || tkiPlErr);
    return [];
  } finally {
    invalidateClientRelationalMasterCache(ctx.clientName);
  }
}

// ============================================================================
// PUBLIC ENGINE #3: NATIVE ROLLING P&L PULL (`PLFromApp`)
// ============================================================================

export async function pullNativeProfitAndLoss(ctx, options = {}) {
  const {
    tokenOverride = null,
    fetchImpl = null,
    sleepImpl = null,
    persistToDb = true,
    keyInfoOverride = null,
    nowDate = new Date(),
  } = options;

  const state = await loadConnectorContextState(ctx, keyInfoOverride);
  const tki = state.tki || null;
  const hasExplicitKeyInfo = Array.isArray(keyInfoOverride) && keyInfoOverride.length > 0;
  const tool = normalizeAccountingToolName_(
    hasExplicitKeyInfo ? readKeyInfoCellRaw(keyInfoOverride, "Q4", "Xero") : String(tki?.accounting_tool || "Xero")
  );

  let auth;
  try {
    auth = await resolveAccountingAuth_(ctx, { tki, keyInfoOverride: hasExplicitKeyInfo ? keyInfoOverride : null }, tool, tokenOverride);
  } catch (err) {
    return {
      success: false,
      lastError: err.message || String(err),
      reconnectRequired: Boolean(err.reconnectRequired),
    };
  }

  if (auth.shouldHealOrgId && persistToDb && ctx?.clientId && auth.tenantOrRealmId) {
    await persistMasterAccountingOrgIdDirect(
      ctx,
      tool === "quickbooks"
        ? { qbRealmId: auth.tenantOrRealmId }
        : tool === "freeagent"
          ? { freeagentSubdomain: auth.tenantOrRealmId }
          : tool === "sage"
            ? { sageBusinessId: auth.tenantOrRealmId }
            : { xeroTenantId: auth.tenantOrRealmId }
    ).catch(() => { });
  }

  // Matches 1_Core_and_Xero.gs:1144 & 3_QuickBooks_and_Starters.gs:748 (i = 0..11)
  const monthStartDates = [];
  for (let i = 0; i < 12; i++) {
    monthStartDates.push(new Date(nowDate.getFullYear(), nowDate.getMonth() - i, 1));
  }

  const reportData = await fetchMonthlyPLReportData_({
    tool,
    accessToken: auth.accessToken,
    tenantOrRealmId: auth.tenantOrRealmId,
    monthStartDates,
    fetchImpl,
    sleepImpl,
  });

  if (reportData.rowOrder.length === 0) {
    return {
      success: false,
      tool,
      rowsCount: 0,
      nextGrid: [reportData.headers],
      lastError: "Failed to fetch any P&L report data across 12 months.",
    };
  }

  const nextGrid = buildPLMatrixFromReportData_(reportData, "PLFromApp");
  let persistedGrid = nextGrid;

  if (persistToDb) {
    persistedGrid =
      (await persistPlGridToRelationalTable_(ctx, "PLFromApp", nextGrid, {
        failedMonthHeaders: reportData.failedMonthHeaders || [],
        expectedMonthHeaders: reportData.expectedMonthHeaders || [],
      })) || nextGrid;
    await syncTenantPlCategoriesFromDb_(ctx, {
      headerLabel: persistedGrid?.[0]?.[0] || reportData.headers?.[0] || "Description",
      logLabel: "pullNativeProfitAndLoss",
    });
    await stampMasterCompTimestamp(ctx, "PLComp", "C1", nowDate);
    if (ctx.masterComputeMode === "native" || ctx.masterComputeMode === "shadow" || ctx.comparisonExecMode === "relational") {
      await computeAndPersistNativeMasterComparisons(ctx, { domains: ["pl"] }).catch(() => { });
    }
  }

  return {
    success: true,
    tool,
    rowsCount: Math.max(0, persistedGrid.length - 1),
    headers: persistedGrid[0] || [],
    nextGrid: persistedGrid,
    lastError: "",
  };
}

// ============================================================================
// PUBLIC ENGINE #4: NATIVE YEAR 0 P&L PULL (`Year0PLFromApp`)
// ============================================================================

export async function pullNativeYear0ProfitAndLoss(ctx, options = {}) {
  const {
    tokenOverride = null,
    fetchImpl = null,
    sleepImpl = null,
    persistToDb = true,
    keyInfoOverride = null,
    periodStartDateOverride = null,
  } = options;

  const state = await loadConnectorContextState(ctx, keyInfoOverride);
  const tki = state.tki || null;
  const hasExplicitKeyInfo = Array.isArray(keyInfoOverride) && keyInfoOverride.length > 0;
  const tool = normalizeAccountingToolName_(
    hasExplicitKeyInfo ? readKeyInfoCellRaw(keyInfoOverride, "Q4", "Xero") : String(tki?.accounting_tool || "Xero")
  );

  // Resolve Year 0 start date from override or fy_start_date - 12m
  let periodStartDate = periodStartDateOverride ? parseDateSafe_(periodStartDateOverride) : null;
  if (!periodStartDate) {
    const b2Date = readTkiOrOverrideStartDate_(tki, hasExplicitKeyInfo ? keyInfoOverride : null);
    if (b2Date) {
      periodStartDate = new Date(b2Date.getFullYear() - 1, b2Date.getMonth(), 1);
    }
  }
  if (!periodStartDate) {
    return {
      success: false,
      lastError: "Missing Year 0 start date in Year0Data!AM1 or fy_start_date.",
    };
  }

  let auth;
  try {
    auth = await resolveAccountingAuth_(ctx, { tki, keyInfoOverride: hasExplicitKeyInfo ? keyInfoOverride : null }, tool, tokenOverride);
  } catch (err) {
    return {
      success: false,
      lastError: err.message || String(err),
      reconnectRequired: Boolean(err.reconnectRequired),
    };
  }

  const monthStartDates = [];
  for (let i = 0; i < 12; i++) {
    monthStartDates.push(new Date(periodStartDate.getFullYear(), periodStartDate.getMonth() + i, 1));
  }

  const reportData = await fetchMonthlyPLReportData_({
    tool,
    accessToken: auth.accessToken,
    tenantOrRealmId: auth.tenantOrRealmId,
    monthStartDates,
    fetchImpl,
    sleepImpl,
  });

  if (reportData.rowOrder.length === 0) {
    return {
      success: false,
      tool,
      rowsCount: 0,
      lastError: "No Year 0 data found.",
    };
  }

  const nextGrid = buildPLMatrixFromReportData_(reportData, "Year0PLFromApp");
  let persistedGrid = nextGrid;

  if (persistToDb) {
    persistedGrid =
      (await persistPlGridToRelationalTable_(ctx, "Year0PLFromApp", nextGrid, {
        failedMonthHeaders: reportData.failedMonthHeaders || [],
        expectedMonthHeaders: reportData.expectedMonthHeaders || [],
      })) || nextGrid;
    await syncTenantPlCategoriesFromDb_(ctx, {
      headerLabel: persistedGrid?.[0]?.[0] || reportData.headers?.[0] || "Description",
      logLabel: "pullNativeYear0ProfitAndLoss",
    });
    if (ctx.masterComputeMode === "native" || ctx.masterComputeMode === "shadow" || ctx.comparisonExecMode === "relational") {
      await computeAndPersistNativeMasterComparisons(ctx, { domains: ["pl"] }).catch(() => { });
    }
  }

  return {
    success: true,
    tool,
    rowsCount: Math.max(0, persistedGrid.length - 1),
    nextGrid: persistedGrid,
    lastError: "",
  };
}

/**
 * Fetches monthly P&L reports for arbitrary closed historical `YYYY-MM` months
 * outside the rolling 12-month `PLFromApp` window and stores them in `system_config`
 * under `cross_check_pl_archive:<clientId>` without altering `PLFromApp`.
 */
export async function pullHistoricalMonthsProfitAndLossArchive(
  ctx,
  targetYms = [],
  options = {}
) {
  const {
    tokenOverride = null,
    fetchImpl = null,
    sleepImpl = null,
    persistToDb = true,
    keyInfoOverride = null,
  } = options;

  const cleanSet = new Set();
  for (const rawYm of Array.isArray(targetYms) ? targetYms : []) {
    const s = String(rawYm || "").trim();
    if (/^\d{4}-\d{2}$/.test(s)) cleanSet.add(s);
  }
  const boundedYms = Array.from(cleanSet).sort().slice(-24);
  if (boundedYms.length === 0) {
    return {
      success: true,
      fetchedMonths: [],
      rowsCount: 0,
      headers: ["Description"],
      rows: [],
      lastError: "",
    };
  }

  const state = await loadConnectorContextState(ctx, keyInfoOverride);
  const tki = state.tki || null;
  const hasExplicitKeyInfo = Array.isArray(keyInfoOverride) && keyInfoOverride.length > 0;
  const tool = normalizeAccountingToolName_(
    hasExplicitKeyInfo ? readKeyInfoCellRaw(keyInfoOverride, "Q4", "Xero") : String(tki?.accounting_tool || "Xero")
  );

  let auth;
  try {
    auth = await resolveAccountingAuth_(
      ctx,
      { tki, keyInfoOverride: hasExplicitKeyInfo ? keyInfoOverride : null },
      tool,
      tokenOverride
    );
  } catch (err) {
    return {
      success: false,
      fetchedMonths: [],
      rowsCount: 0,
      headers: ["Description"],
      rows: [],
      lastError: err.message || String(err),
      reconnectRequired: Boolean(err.reconnectRequired),
    };
  }

  if ((tool === "xero" || tool === "quickbooks") && !auth?.tenantOrRealmId) {
    return {
      success: false,
      fetchedMonths: [],
      rowsCount: 0,
      headers: ["Description"],
      rows: [],
      lastError: `Missing ${tool === "quickbooks" ? "QuickBooks Realm ID" : "Xero Tenant ID"}.`,
    };
  }

  // Build descending order because fetchMonthlyPLReportData_ splices headers at index 1
  const monthStartDates = [];
  for (let i = boundedYms.length - 1; i >= 0; i--) {
    const [yrStr, moStr] = boundedYms[i].split("-");
    monthStartDates.push(new Date(Number(yrStr), Number(moStr) - 1, 1));
  }

  const reportData = await fetchMonthlyPLReportData_({
    tool,
    accessToken: auth.accessToken,
    tenantOrRealmId: auth.tenantOrRealmId,
    monthStartDates,
    fetchImpl,
    sleepImpl,
  });

  if (reportData.rowOrder.length === 0) {
    return {
      success: false,
      tool,
      fetchedMonths: [],
      rowsCount: 0,
      headers: reportData.headers || ["Description"],
      rows: [],
      lastError: "Failed to fetch historical P&L report data.",
    };
  }

  const nextGrid = buildPLMatrixFromReportData_(reportData, "CrossCheckPLArchive");
  const parsed = parsePLTabGrid({
    clientId: ctx?.clientId || "",
    clientName: ctx?.clientName || "",
    sourceTab: "CrossCheckPLArchive",
    grid: nextGrid,
  });

  const archiveRows = parsed.rows.map((r) => ({
    source_tab: "CrossCheckPLArchive",
    sheet_row_num: r.sheet_row_num,
    row_kind: r.row_kind,
    section: r.section,
    account_name: r.account_name,
    monthly_amounts: r.monthly_amounts,
  }));

  if (persistToDb && ctx?.clientId) {
    const supabase = getSupabaseAdmin();
    if (supabase) {
      const normalizedKey = String(ctx.clientId)
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]/g, "_");
      const cfgKey = `cross_check_pl_archive:${normalizedKey}`;
      const nowIso = new Date().toISOString();
      const { error: upsertErr } = await supabase
        .from("system_config")
        .upsert(
          {
            key: cfgKey,
            value: JSON.stringify({
              headers: nextGrid[0] || [],
              rows: archiveRows,
              pulledAt: nowIso,
            }),
            updated_at: nowIso,
          },
          { onConflict: "key" }
        );
      if (upsertErr) {
        throw new Error(`cross_check_pl_archive upsert failed: ${upsertErr.message}`);
      }
    }
  }

  return {
    success: true,
    tool,
    fetchedMonths: boundedYms,
    rowsCount: archiveRows.length,
    headers: nextGrid[0] || [],
    rows: archiveRows,
    lastError: "",
  };
}

// ============================================================================
// PUBLIC ENGINE #5: SINGLE-MONTH P&L REPORT + PATCH (`7_Cost_Sync.gs:5826-6010`)
// ============================================================================

export async function fetchNativeSingleMonthPLReport(ctx, fromDateStr, toDateStr, options = {}) {
  const keyInfoOverride = options.keyInfoOverride || null;
  const state = await loadConnectorContextState(ctx, keyInfoOverride);
  const tki = state.tki || null;
  const hasExplicitKeyInfo = Array.isArray(keyInfoOverride) && keyInfoOverride.length > 0;
  const tool = normalizeAccountingToolName_(
    hasExplicitKeyInfo ? readKeyInfoCellRaw(keyInfoOverride, "Q4", "Xero") : String(tki?.accounting_tool || "Xero")
  );
  const auth = await resolveAccountingAuth_(
    ctx,
    { tki, keyInfoOverride: hasExplicitKeyInfo ? keyInfoOverride : null },
    tool,
    options.tokenOverride || null
  );

  const plMap = new Map();
  const summaryTotals = new Map();
  let depreciationVal = 0;

  if (tool === "xero") {
    const url = `https://api.xero.com/api.xro/2.0/Reports/ProfitAndLoss?fromDate=${fromDateStr}&toDate=${toDateStr}&standardLayout=false`;
    const res = await fetchXeroWithRetry_(
      url,
      {
        headers: {
          Authorization: `Bearer ${auth.accessToken}`,
          "xero-tenant-id": auth.tenantOrRealmId,
          Accept: "application/json",
        },
      },
      { label: `Xero Single P&L (${fromDateStr})`, fetchImpl: options.fetchImpl, sleepImpl: options.sleepImpl }
    );
    if (!res.ok) return null;
    const report = res.json?.Reports?.[0];
    if (!report || !Array.isArray(report.Rows)) return null;

    const processXeroRow = (r) => {
      if (r.RowType === "Section" && Array.isArray(r.Rows)) {
        r.Rows.forEach(processXeroRow);
      } else if ((r.RowType === "Row" || r.RowType === "SummaryRow") && r.Cells?.length > 1) {
        const rawTitle = String(r.Cells[0]?.Value || "").trim();
        const rawVal = r.Cells[1]?.Value;
        if (!rawTitle) return;
        const numVal = parseFloat(String(rawVal || "0").replace(/[£$€,\s]/g, "")) || 0;
        const norm = rawTitle.replace(/^\d+\s*[-–]\s*/, "").toLowerCase().trim();
        if (r.RowType === "Row") {
          if (norm.includes("depreciation") && !norm.startsWith("total ")) {
            depreciationVal = round2_(depreciationVal + numVal);
          }
          const prev = plMap.get(norm);
          plMap.set(norm, prev ? { originalTitle: prev.originalTitle, amount: round2_(prev.amount + numVal) } : { originalTitle: rawTitle, amount: numVal });
        } else if (r.RowType === "SummaryRow") summaryTotals.set(norm, { originalTitle: rawTitle, amount: numVal });
      }
    };
    report.Rows.forEach(processXeroRow);
  } else if (tool === "quickbooks") {
    const safeRealmId = assertValidQBRealmId(auth.tenantOrRealmId);
    const url = `https://quickbooks.api.intuit.com/v3/company/${safeRealmId}/reports/ProfitAndLoss?start_date=${fromDateStr}&end_date=${toDateStr}`;
    const res = await fetchQuickBooksWithRetry_(
      url,
      {
        headers: { Authorization: `Bearer ${auth.accessToken}`, Accept: "application/json" },
      },
      { label: `QB Single P&L (${fromDateStr})`, fetchImpl: options.fetchImpl, sleepImpl: options.sleepImpl }
    );
    if (!res.ok) return null;
    const processQBRow = (r) => {
      if (r.type === "Section" && Array.isArray(r.Rows?.Row)) r.Rows.Row.forEach(processQBRow);
      const isColRow = Array.isArray(r.ColData) && r.ColData.length > 1;
      const isSummaryRow = !isColRow && Array.isArray(r.Summary?.ColData) && r.Summary.ColData.length > 1;
      const colData = isColRow ? r.ColData : isSummaryRow ? r.Summary.ColData : null;
      if (colData) {
        const rawTitle = String(colData[0]?.value || "").trim();
        const rawVal = colData[1]?.value;
        if (!rawTitle) return;
        const numVal = parseFloat(String(rawVal || "0").replace(/[£$€,\s]/g, "")) || 0;
        const norm = rawTitle.replace(/^\d+\s*[-–]\s*/, "").toLowerCase().trim();
        if (!isSummaryRow && norm.includes("depreciation") && !norm.startsWith("total ")) {
          depreciationVal = round2_(depreciationVal + numVal);
        }
        if (isSummaryRow) {
          summaryTotals.set(norm, { originalTitle: rawTitle, amount: numVal });
        }
        // Preserve plMap.set on QB SummaryRow (Cat86.2 contract: both summaryTotals and categories populated)
        const prev = plMap.get(norm);
        plMap.set(norm, prev ? { originalTitle: prev.originalTitle, amount: round2_(prev.amount + numVal) } : { originalTitle: rawTitle, amount: numVal });
      }
    };
    if (Array.isArray(res.json?.Rows?.Row)) res.json.Rows.Row.forEach(processQBRow);
  } else if (tool === "freeagent") {
    const categoriesData = await fetchFreeAgentCategories(auth.accessToken, {
      fetchImpl: options.fetchImpl,
      sleepImpl: options.sleepImpl,
    });
    const faMonth = await fetchFreeAgentMonthPlLines_({
      accessToken: auth.accessToken,
      fromStr: fromDateStr,
      toStr: toDateStr,
      categoriesData,
      fetchImpl: options.fetchImpl,
      sleepImpl: options.sleepImpl,
    });
    for (const ln of faMonth?.monthRowOrder || []) {
      const rawTitle = String(ln?.title || "").trim();
      if (!rawTitle || ln.type === "Section") continue;
      const numVal = parseFloat(String(faMonth?.valuesByTitle?.get(rawTitle) ?? "0").replace(/[£$€,\s]/g, "")) || 0;
      const norm = rawTitle.replace(/^\d+\s*[-–]\s*/, "").toLowerCase().trim();
      if (ln.type === "SummaryRow") summaryTotals.set(norm, { originalTitle: rawTitle, amount: numVal });
      else {
        if (norm.includes("depreciation") && !norm.startsWith("total ")) {
          depreciationVal = round2_(depreciationVal + numVal);
        }
        const prev = plMap.get(norm);
        plMap.set(norm, prev ? { originalTitle: prev.originalTitle, amount: round2_(prev.amount + numVal) } : { originalTitle: rawTitle, amount: numVal });
      }
    }
  } else if (tool === "sage") {
    const ledgerAccountsData = await fetchSageLedgerAccounts(auth.accessToken, {
      businessId: auth.tenantOrRealmId || "",
      fetchImpl: options.fetchImpl,
      sleepImpl: options.sleepImpl,
    });
    const sageMonth = await fetchSageMonthPlLines_({
      accessToken: auth.accessToken,
      businessId: auth.tenantOrRealmId || "",
      fromStr: fromDateStr,
      toStr: toDateStr,
      ledgerAccountsData,
      fetchImpl: options.fetchImpl,
      sleepImpl: options.sleepImpl,
    });
    for (const ln of sageMonth?.monthRowOrder || []) {
      const rawTitle = String(ln?.title || "").trim();
      if (!rawTitle || ln.type === "Section") continue;
      const numVal = parseFloat(String(sageMonth?.valuesByTitle?.get(rawTitle) ?? "0").replace(/[£$€,\s]/g, "")) || 0;
      const norm = rawTitle.replace(/^\d+\s*[-–]\s*/, "").toLowerCase().trim();
      if (ln.type === "SummaryRow") summaryTotals.set(norm, { originalTitle: rawTitle, amount: numVal });
      else {
        if (norm.includes("depreciation") && !norm.startsWith("total ")) {
          depreciationVal = round2_(depreciationVal + numVal);
        }
        const prev = plMap.get(norm);
        plMap.set(norm, prev ? { originalTitle: prev.originalTitle, amount: round2_(prev.amount + numVal) } : { originalTitle: rawTitle, amount: numVal });
      }
    }
  }

  return { categories: plMap, summaryTotals, depreciation: depreciationVal };
}

export async function updateNativeSingleMonthPL(ctx, targetYear, targetMonth, freshPl, options = {}) {
  if (!freshPl || !freshPl.categories) return { success: false };

  let existingGrid = null;
  let plLoadErr = null;
  let missingHeadersColsCount = 0;
  if (ctx?.connectorPullMode === "native") {
    try {
      const bundle = await preloadClientRelationalMasterBundle(ctx, {
        source: "db",
        tables: ["plLines"],
      });
      if (bundle) {
        const plRows = (bundle.accountingPlLines || []).filter(
          (r) => String(r.source_tab || "PLFromApp") === "PLFromApp"
        );
        let hdrs =
          Array.isArray(bundle.config?.pl_headers) && bundle.config.pl_headers.length > 0
            ? bundle.config.pl_headers
            : [];
        const maxExistingCols = plRows.reduce((maxC, r) => {
          const arrLen = Array.isArray(r?.monthly_amounts)
            ? r.monthly_amounts.length
            : Array.isArray(r?.raw_row)
              ? Math.max(0, r.raw_row.length - 1)
              : 0;
          return Math.max(maxC, arrLen);
        }, 0);
        if (hdrs.length === 0 && plRows.length > 0) {
          const sampleAmounts = plRows.find(
            (r) => r?.monthly_amounts && typeof r.monthly_amounts === "object" && !Array.isArray(r.monthly_amounts)
          )?.monthly_amounts;
          const monthKeys = sampleAmounts ? Object.keys(sampleAmounts) : [];
          hdrs = monthKeys.length > 0 ? ["Description", ...monthKeys] : ["Description"];
        } else if (hdrs.length === 0) {
          hdrs = ["Description"];
        }
        if (hdrs.length <= 1 && maxExistingCols > 0) {
          missingHeadersColsCount = maxExistingCols;
        }
        existingGrid = projectPLLinesToGrid({ headers: hdrs, records: plRows, sourceTab: "PLFromApp" });
      }
    } catch (err) {
      plLoadErr = err?.message || String(err);
    }
  }
  if (missingHeadersColsCount > 0) {
    const errMsg = `PLFromApp headers missing while ${missingHeadersColsCount} monthly_amounts columns exist; aborting single-month P&L update to prevent overwriting column 0.`;
    import("./systemHealthWatchdog.js")
      .then(({ recordCircuitBreakerTripTelemetry }) =>
        recordCircuitBreakerTripTelemetry({
          clientName: ctx?.clientName || "",
          subsystem: "accounting_pl",
          tabName: "PLFromApp",
          reason: errMsg,
        })
      )
      .catch(() => {});
    return {
      success: false,
      aborted: true,
      updatedRows: 0,
      lastError: errMsg,
    };
  }
  if ((!existingGrid || existingGrid.length === 0) && plLoadErr) {
    const errMsg = `Failed loading existing PLFromApp before single-month P&L update (${plLoadErr}); aborting to prevent wiping P&L history.`;
    import("./systemHealthWatchdog.js")
      .then(({ recordCircuitBreakerTripTelemetry }) =>
        recordCircuitBreakerTripTelemetry({
          clientName: ctx?.clientName || "",
          subsystem: "accounting_pl",
          tabName: "PLFromApp",
          reason: errMsg,
        })
      )
      .catch(() => {});
    throw new Error(errMsg);
  }
  if (!existingGrid || existingGrid.length <= 1) {
    return {
      success: false,
      aborted: true,
      updatedRows: 0,
      lastError: "PLFromApp is empty; aborting single-month P&L update.",
    };
  }

  const PL_HEADER_MONTH_MAP = {
    jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
    jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
  };
  const parsePlHeaderDate_ = (hdrVal) => {
    if (!hdrVal) return null;
    if (typeof hdrVal === "number" && hdrVal > 20000 && hdrVal < 100000) {
      const ymd = serialToYmdObj(hdrVal);
      if (ymd?.year && ymd?.month1) return { year: ymd.year, month0: ymd.month1 - 1 };
    }
    if (typeof hdrVal === "string" && /^\d{5}(?:\.\d+)?$/.test(hdrVal.trim())) {
      const ser = parseFloat(hdrVal.trim());
      if (ser > 20000 && ser < 100000) {
        const ymd = serialToYmdObj(ser);
        if (ymd?.year && ymd?.month1) return { year: ymd.year, month0: ymd.month1 - 1 };
      }
    }
    const isoMatch = String(hdrVal).trim().match(/^(\d{4})[-/](\d{1,2})(?:[-/]\d{1,2})?/);
    if (isoMatch) {
      const yr = parseInt(isoMatch[1], 10);
      const mo = parseInt(isoMatch[2], 10);
      if (yr > 1900 && mo >= 1 && mo <= 12) return { year: yr, month0: mo - 1 };
    }
    const mMatch = String(hdrVal).match(/([a-zA-Z]{3,})\s*[\-\s]?\s*(\d{2,4})/);
    if (mMatch) {
      const mIdx = PL_HEADER_MONTH_MAP[mMatch[1].toLowerCase().slice(0, 3)];
      let yr = parseInt(mMatch[2], 10);
      if (yr < 100) yr += 2000;
      if (mIdx !== undefined && !Number.isNaN(yr)) return { year: yr, month0: mIdx };
    }
    const fallback = parseDateSafe_(hdrVal);
    return fallback ? { year: fallback.getUTCFullYear(), month0: fallback.getUTCMonth() } : null;
  };

  const nextGrid = existingGrid.map((r) => [...(r || [])]);
  const headers = nextGrid[0] || ["Description"];
  const existingHeaderCount = headers.length;
  let targetCol0 = -1;
  for (let c = 1; c < headers.length; c++) {
    const hd = parsePlHeaderDate_(headers[c]);
    if (hd && hd.year === targetYear && hd.month0 === targetMonth) {
      targetCol0 = c;
      break;
    }
  }
  if (targetCol0 === -1) {
    targetCol0 = headers.length;
    const monthDate = new Date(Date.UTC(targetYear, targetMonth, 1));
    headers.push(monthDate.toLocaleString("default", { month: "long", year: "numeric", timeZone: "UTC" }));
    nextGrid[0] = headers;
  } else if (targetCol0 < existingHeaderCount) {
    const matchedHd = parsePlHeaderDate_(headers[targetCol0]);
    if (!matchedHd || matchedHd.year !== targetYear || matchedHd.month0 !== targetMonth) {
      return {
        success: false,
        aborted: true,
        updatedRows: 0,
        lastError: `Target column mismatch (${headers[targetCol0]}); aborting single-month P&L update.`,
      };
    }
  }

  const PL_SECTION_HEADER_TITLES = new Set([
    "description",
    "income",
    "cost of sales",
    "less cost of sales",
    "operating expenses",
    "less operating expenses",
    "expenses",
    "payroll expenses",
    "other income",
    "other expenses",
    "less other expenses",
    "taxation",
    "other comprehensive income",
  ]);
  const PL_SUMMARY_ROW_TITLES = new Set([
    "gross profit",
    "operating profit",
    "net profit",
    "net operating income",
    "net other income",
    "net income",
    "profit before taxation",
    "profit after taxation",
    "total comprehensive income",
  ]);
  const isPlSummaryTitle = (norm) =>
    Boolean(norm) && (norm.startsWith("total ") || PL_SUMMARY_ROW_TITLES.has(norm));

  const existingRowMap = new Map();
  for (let r = 1; r < nextGrid.length; r++) {
    const rawTitle = String(nextGrid[r]?.[0] || "").trim();
    if (!rawTitle) continue;
    const norm = rawTitle.replace(/^\d+\s*[-–]\s*/, "").toLowerCase().trim();
    if (!existingRowMap.has(norm)) existingRowMap.set(norm, r);
  }

  // Zero out existing P&L account rows omitted by the single-month report (Xero/QB drop £0.00 accounts).
  // Fail closed when `freshPl.categories` is empty so a malformed/empty payload never wipes a month.
  if (freshPl.categories instanceof Map && freshPl.categories.size > 0) {
    const hasSummaryTotals = freshPl.summaryTotals instanceof Map && freshPl.summaryTotals.size > 0;
    for (let r = 1; r < nextGrid.length; r++) {
      const rawTitle = String(nextGrid[r]?.[0] || "").trim();
      if (!rawTitle) continue;
      const norm = rawTitle.replace(/^\d+\s*[-–]\s*/, "").toLowerCase().trim();
      if (!norm) continue;

      const hasAnyNumericCell = nextGrid[r].slice(1).some((v) => {
        if (v === "" || v === null || v === undefined) return false;
        const n = Number(String(v).replace(/[£$€,\s]/g, ""));
        return Number.isFinite(n);
      });
      if (!hasAnyNumericCell || PL_SECTION_HEADER_TITLES.has(norm)) continue;

      if (isPlSummaryTitle(norm)) {
        if (
          hasSummaryTotals &&
          !freshPl.categories.has(norm) &&
          !freshPl.summaryTotals.has(norm)
        ) {
          while (nextGrid[r].length <= targetCol0) nextGrid[r].push("");
          nextGrid[r][targetCol0] = 0;
        }
        continue;
      }

      if (freshPl.categories.has(norm)) continue;
      if (norm.includes("depreciation") && freshPl.depreciation > 0) continue;

      while (nextGrid[r].length <= targetCol0) nextGrid[r].push("");
      nextGrid[r][targetCol0] = 0;
    }
  }

  freshPl.categories.forEach((item, norm) => {
    let r0 = existingRowMap.get(norm);
    if (r0 === undefined) {
      r0 = nextGrid.length;
      nextGrid.push([sanitizeSheetCell_(item.originalTitle)]);
      existingRowMap.set(norm, r0);
    }
    while (nextGrid[r0].length <= targetCol0) nextGrid[r0].push("");
    nextGrid[r0][targetCol0] = item.amount;
  });

  if (freshPl.summaryTotals instanceof Map) {
    freshPl.summaryTotals.forEach((item, norm) => {
      const r0 = existingRowMap.get(norm);
      if (r0 !== undefined) {
        while (nextGrid[r0].length <= targetCol0) nextGrid[r0].push("");
        nextGrid[r0][targetCol0] = item.amount;
      }
    });
  }

  const hasDepreciationInCategories = Array.from(freshPl.categories.keys()).some((k) => k.includes("depreciation"));
  if (!hasDepreciationInCategories && freshPl.depreciation > 0) {
    for (const [norm, r0] of existingRowMap.entries()) {
      if (norm.includes("depreciation")) {
        while (nextGrid[r0].length <= targetCol0) nextGrid[r0].push("");
        nextGrid[r0][targetCol0] = freshPl.depreciation;
        break;
      }
    }
  }

  if (nextGrid.length < existingGrid.length) {
    const errMsg = `Single-month P&L update shrank PLFromApp rows (${nextGrid.length} < ${existingGrid.length}); aborting persist.`;
    import("./systemHealthWatchdog.js")
      .then(({ recordCircuitBreakerTripTelemetry }) =>
        recordCircuitBreakerTripTelemetry({
          clientName: ctx?.clientName || "",
          subsystem: "accounting_pl",
          tabName: "PLFromApp",
          reason: errMsg,
        })
      )
      .catch(() => {});
    throw new Error(errMsg);
  }

  if (options.persistToDb !== false) {
    await persistPlGridToRelationalTable_(ctx, "PLFromApp", nextGrid);
    await syncTenantPlCategoriesFromDb_(ctx, {
      headerLabel: headers?.[0] || "Description",
      logLabel: "updateNativeSingleMonthPL",
    });
    if (ctx.masterComputeMode === "native" || ctx.masterComputeMode === "shadow" || ctx.comparisonExecMode === "relational") {
      await computeAndPersistNativeMasterComparisons(ctx, { domains: ["pl"] }).catch(() => { });
    }
  }

  return { success: true, targetColIdx: targetCol0 + 1, nextGrid };
}

// ============================================================================
// PUBLIC ENGINE #6: CHART OF ACCOUNTS REFRESH (`7_Cost_Sync.gs:113-149`)
// ============================================================================

export async function refreshNativeChartOfAccountsDirect(ctx, options = {}) {
  const {
    tokenOverride = null,
    fetchImpl = null,
    sleepImpl = null,
    persistToDb = true,
    keyInfoOverride = null,
  } = options;

  const state = await loadConnectorContextState(ctx, keyInfoOverride);
  const tki = state.tki || null;
  const hasExplicitKeyInfo = Array.isArray(keyInfoOverride) && keyInfoOverride.length > 0;
  const rawToolName = hasExplicitKeyInfo
    ? readKeyInfoCellRaw(keyInfoOverride, "Q4", "")
    : String(tki?.accounting_tool || "").trim();
  const tool = normalizeAccountingToolName_(rawToolName);

  if (tool !== "xero" && tool !== "quickbooks" && tool !== "freeagent" && tool !== "sage") {
    return {
      success: false,
      categories: [],
      lastError: `Accounting Tool (Q4) is set to "${rawToolName}". Please select Xero, QuickBooks, FreeAgent, or Sage.`,
    };
  }

  const auth = await resolveAccountingAuth_(
    ctx,
    { tki, keyInfoOverride: hasExplicitKeyInfo ? keyInfoOverride : null },
    tool,
    tokenOverride
  );
  if (!auth.tenantOrRealmId && tool !== "freeagent" && tool !== "sage") {
    return {
      success: false,
      categories: [],
      lastError: `Missing ${tool === "quickbooks" ? "QuickBooks Realm ID" : "Xero Tenant ID"}.`,
    };
  }

  if (auth.shouldHealOrgId && persistToDb && ctx?.clientId && auth.tenantOrRealmId) {
    await persistMasterAccountingOrgIdDirect(
      ctx,
      tool === "quickbooks"
        ? { qbRealmId: auth.tenantOrRealmId }
        : tool === "freeagent"
          ? { freeagentSubdomain: auth.tenantOrRealmId }
          : tool === "sage"
            ? { sageBusinessId: auth.tenantOrRealmId }
            : { xeroTenantId: auth.tenantOrRealmId }
    ).catch(() => { });
  }

  const accounts =
    tool === "quickbooks"
      ? await fetchQBExpenseAccountsList_({
        accessToken: auth.accessToken,
        realmId: auth.tenantOrRealmId,
        fetchImpl,
      })
      : tool === "freeagent"
        ? (await fetchFreeAgentCategories(auth.accessToken, { fetchImpl, sleepImpl })).all
          .filter((c) => c.group === "COST_OF_SALES" || c.group === "ADMIN_EXPENSES")
          .map((c) => ({ code: c.displayCode || c.code, name: c.name }))
        : tool === "sage"
          ? (await fetchSageLedgerAccounts(auth.accessToken, { businessId: auth.tenantOrRealmId || "", fetchImpl, sleepImpl })).all
            .filter((c) => c.group === "COST_OF_SALES" || c.group === "ADMIN_EXPENSES")
            .map((c) => ({ code: c.displayCode || c.code, name: c.name }))
          : await fetchXeroExpenseAccountsList_({
          accessToken: auth.accessToken,
          tenantId: auth.tenantOrRealmId,
          fetchImpl,
          sleepImpl,
        });

  if (!accounts.length) {
    throw new Error("No expense accounts found.");
  }

  // Matches 7_Cost_Sync.gs:134 verbatim (preserves API order without re-sorting)
  const sanitizedCategories = accounts.map((acc) => sanitizeSheetCell_(`${acc.code} - ${acc.name}`));

  if (persistToDb && ctx?.clientId) {
    await saveConnectorConfigPatch(ctx, {
      accounting_coa_categories: sanitizedCategories,
    });
    await upsertTenantKeyInfo(ctx, { chart_of_accounts: sanitizedCategories }).catch((e) =>
      console.warn("[refreshNativeChartOfAccountsDirect] tenant_key_info CoA sync warning:", e.message)
    );
    invalidateClientRelationalMasterCache(ctx.clientName);
    await import("./nativeMasterComparisonService.js")
      .then(({ invalidateClientNativeMasterCompCache }) => invalidateClientNativeMasterCompCache(ctx.clientName))
      .catch(() => {});
  }

  return {
    success: true,
    tool,
    accountsCount: sanitizedCategories.length,
    categories: sanitizedCategories,
  };
}

// ============================================================================
// 5. REVENUE COMPARISON ENGINE (PHASE 6D VERBATIM 2_Internal_Sheet_Logic.gs)
// ============================================================================

function parseRevCompDateCell_(cellVal) {
  if (cellVal instanceof Date && !isNaN(cellVal.getTime())) {
    return new Date(cellVal.getFullYear(), cellVal.getMonth(), 1);
  }
  if (typeof cellVal === "number" && cellVal > 25000 && cellVal < 90000) {
    const d = serialToDate(cellVal);
    if (d && !isNaN(d.getTime())) {
      return new Date(d.getUTCFullYear(), d.getUTCMonth(), 1);
    }
  }
  if (typeof cellVal === "string" && cellVal.trim()) {
    const d = new Date(cellVal.trim());
    if (!isNaN(d.getTime())) {
      return new Date(d.getFullYear(), d.getMonth(), 1);
    }
  }
  return null;
}

function extractDashboardRevenueDataFromMonthlyGrid_(monthlyGrid = [], targetDate) {
  const limit = Math.min(Array.isArray(monthlyGrid) ? monthlyGrid.length : 0, 3000);
  const targetYear = targetDate.getFullYear();
  const targetMonth = targetDate.getMonth();

  const isMatchDate = (cellVal) => {
    if (cellVal instanceof Date && !isNaN(cellVal.getTime())) {
      return cellVal.getFullYear() === targetYear && cellVal.getMonth() === targetMonth;
    }
    if (typeof cellVal === "number" && cellVal > 30000 && cellVal < 60000) {
      const d = new Date(Math.round((cellVal - 25569) * 86400 * 1000));
      return d.getUTCFullYear() === targetYear && d.getUTCMonth() === targetMonth;
    }
    return false;
  };

  const isAnyDate = (cellVal) => {
    if (cellVal instanceof Date && !isNaN(cellVal.getTime())) return true;
    if (typeof cellVal === "number" && cellVal > 30000 && cellVal < 60000) return true;
    return false;
  };

  let startRowMatch = -1;
  let nextDateRow = limit;

  for (let i = 0; i < limit; i++) {
    const cellVal = monthlyGrid[i]?.[0];
    if (isMatchDate(cellVal)) {
      startRowMatch = i;
      break;
    }
  }

  if (startRowMatch === -1) {
    throw new Error(
      `Target date (${targetYear}-${String(targetMonth + 1).padStart(2, "0")}) not found in Monthly Tab.`
    );
  }

  for (let i = startRowMatch + 1; i < limit; i++) {
    const cellVal = monthlyGrid[i]?.[0];
    if (isAnyDate(cellVal)) {
      nextDateRow = i;
      break;
    }
  }

  const dataStart = startRowMatch + 4;
  const dataEnd = nextDateRow - 3;
  if (dataStart > dataEnd) return [];

  const extractedBlock = [];
  for (let i = dataStart; i <= dataEnd; i++) {
    const rowArr = Array.isArray(monthlyGrid[i]) ? monthlyGrid[i] : [];
    const rowSlice = [];
    for (let c = 2; c < 8; c++) {
      rowSlice.push(rowArr[c] ?? "");
    }
    if (rowSlice.some((cell) => String(cell).trim() !== "")) {
      extractedBlock.push(rowSlice);
    }
  }

  return extractedBlock;
}

const RELATIONAL_REV_MONTH_NAMES_SHORT_ = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function pickEntityCell_(typedVal, rawVal, isNumeric = false) {
  const hasTyped = typedVal !== undefined && typedVal !== null && String(typedVal).trim() !== "";
  if (!hasTyped) return rawVal ?? "";
  if (isNumeric && rawVal !== undefined && rawVal !== null && String(rawVal).trim() !== "") {
    const tNum = revToNumOrZero_(typedVal);
    const rNum = revToNumOrZero_(rawVal);
    if (Number.isFinite(tNum) && Number.isFinite(rNum) && Math.abs(Math.round(rNum * 100) - Math.round(tNum * 100)) < 1e-4) {
      return rawVal;
    }
  }
  return typedVal;
}

function revToNumOrZero_(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  if (v === null || v === undefined || v === "" || v === false) return 0;
  if (v === true) return 1;
  const n = parseFloat(String(v).replace(/[£$€,\s]/g, ""));
  return Number.isFinite(n) ? n : 0;
}

function revToSerialOrBlank_(v) {
  if (v === null || v === undefined || v === "") return "";
  if (typeof v === "number") return Number.isFinite(v) ? v : "";
  if (v instanceof Date) return isNaN(v.getTime()) ? "" : dateToSerial(v);
  const s = String(v).trim();
  if (!s) return "";
  if (/^-?\d+(\.\d+)?$/.test(s)) {
    const n = Number(s);
    return Number.isFinite(n) ? n : "";
  }
  try {
    return parseDateValueString(s);
  } catch {
    return "";
  }
}

function revMatchesMonthKeyStr_(dateVal, monthKey) {
  if (!dateVal || !monthKey) return false;
  const str = String(dateVal).trim();
  if (str.startsWith(monthKey)) return true;
  const m = str.match(/^(\d{4})[-/](\d{1,2})/);
  if (m && `${m[1]}-${String(m[2]).padStart(2, "0")}` === monthKey) return true;
  const m2 = str.match(/(\d{1,2})[-/](\d{1,2})[-/](\d{4})/);
  if (m2 && `${m2[3]}-${String(m2[2]).padStart(2, "0")}` === monthKey) return true;
  const d = new Date(str);
  if (!isNaN(d.getTime())) {
    if (`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}` === monthKey) return true;
  }
  return false;
}

/**
 * Computes Confirmed monthly dashboard revenue rows (`[Client, Job, Type, Sales, Income, Costs]`)
 * and invoiced Confirmed recharged expenses directly from relational job tables (`pulse_jobs`,
 * `pulse_job_invoices`, `pulse_job_expenses`) + Client `KeyInfo`, with 100% verbatim parity to
 * `ConfCalcs` + `Monthly` without hydrating full client workbooks or hitting fixed-row `#REF!` spills.
 */
export async function extractDashboardRevenueDataFromRelationalJobs(ctx, targetDate, options = {}) {
  if (!ctx?.clientId) throw new Error("Valid client context is required.");
  const targetYear = targetDate.getFullYear();
  const targetMonth = targetDate.getMonth();
  const targetMonthKey = `${targetYear}-${String(targetMonth + 1).padStart(2, "0")}`;

  let jobsBundle = options.jobsBundle || null;
  const hasClientKeyInfoGrid = Array.isArray(options.clientKeyInfoGrid);

  const [loadedJobs, loadedTki] = await Promise.all([
    jobsBundle
      ? Promise.resolve(jobsBundle)
      : preloadClientRelationalJobsBundle(ctx, { includeConfirmed: true, includePipeline: false }),
    hasClientKeyInfoGrid
      ? Promise.resolve(null)
      : loadTenantKeyInfo(ctx.clientId || ctx.clientName).catch(() => null),
  ]);

  jobsBundle = loadedJobs;

  const confirmedJobs = jobsBundle?.jobsByTab?.Confirmed || [];
  const retainerPeriodsByJobId = jobsBundle?.retainerPeriodsByJobId || new Map();
  const seriesById = jobsBundle?.relLookup?.seriesById || new Map();
  const bridgeLayoutConf = jobsBundle?.bridgeLayoutByTab?.Confirmed || new Map();
  const invoicesByJobId = jobsBundle?.invoicesByJobId || new Map();
  const expensesByJobId = jobsBundle?.expensesByJobId || new Map();

  // Client KeyInfo settings controlling ConfCalcs + Monthly
  let splitEnabled;
  let projStartAdj;
  let projEndAdj;
  let retStartAdj;
  let retDurBias;
  if (hasClientKeyInfoGrid) {
    const clientKeyInfoGrid = options.clientKeyInfoGrid;
    splitEnabled = String(clientKeyInfoGrid[15]?.[3] ?? "").trim().toLowerCase() === "yes"; // D16
    projStartAdj = String(clientKeyInfoGrid[14]?.[5] ?? "").trim(); // F15
    projEndAdj = String(clientKeyInfoGrid[15]?.[5] ?? "").trim(); // F16
    retStartAdj = String(clientKeyInfoGrid[16]?.[5] ?? "").trim(); // F17
    retDurBias = String(clientKeyInfoGrid[17]?.[5] ?? "").trim(); // F18
  } else {
    const adj = loadedTki?.date_adjustment_rules && typeof loadedTki.date_adjustment_rules === "object"
      ? loadedTki.date_adjustment_rules
      : {};
    splitEnabled = String(loadedTki?.uneven_split ?? "").trim().toLowerCase() === "yes";
    projStartAdj = String(adj.projectStartDate ?? "").trim();
    projEndAdj = String(adj.projectEndDate ?? "").trim();
    retStartAdj = String(adj.retainerDates ?? "").trim();
    retDurBias = String(adj.retainerDur ?? "").trim();
  }

  const calcRows = [];
  const lastRetainerByKey = new Map();
  const rechargedExpenseItems = [];
  let curRechClient = "";
  let curRechJob = "";

  for (const job of confirmedJobs) {
    const rawScalars = job.raw_scalars && typeof job.raw_scalars === "object" ? job.raw_scalars : {};
    const rawExtraFields = job.extra_fields && typeof job.extra_fields === "object" ? job.extra_fields : {};
    const extraFields = { ...rawExtraFields };
    const jobInvs = [...(invoicesByJobId.get(job.id) || [])].sort(
      (a, b) => (a.is_placeholder ? 1 : 0) - (b.is_placeholder ? 1 : 0) || (Number(a.slot_order) || 0) - (Number(b.slot_order) || 0)
    );
    const jobExps = [...(expensesByJobId.get(job.id) || [])].sort(
      (a, b) => (a.is_placeholder ? 1 : 0) - (b.is_placeholder ? 1 : 0) || (Number(a.slot_order) || 0) - (Number(b.slot_order) || 0)
    );
    const jobPeriods = [...(retainerPeriodsByJobId.get(job.id) || [])].sort(
      (a, b) => (Number(a.period_index) || 0) - (Number(b.period_index) || 0)
    );

    const periodIdxById = new Map(jobPeriods.map((p) => [p.id, Number(p.period_index)]));
    const periodBaseOffByIdx = new Map();
    const periodSpanByIdx = new Map();
    if (jobPeriods.length > 0) {
      const invC = new Map();
      for (const inv of jobInvs) {
        const pIdx = inv.retainer_period_id ? periodIdxById.get(inv.retainer_period_id) : undefined;
        if (Number.isInteger(pIdx)) invC.set(pIdx, (invC.get(pIdx) || 0) + 1);
      }
      const expC = new Map();
      for (const exp of jobExps) {
        const pIdx = exp.retainer_period_id ? periodIdxById.get(exp.retainer_period_id) : undefined;
        if (Number.isInteger(pIdx)) expC.set(pIdx, (expC.get(pIdx) || 0) + 1);
      }
      let nextPOff = 1;
      for (const p of jobPeriods) {
        const pIdx = Number(p.period_index);
        if (!Number.isInteger(pIdx)) continue;
        const span = Math.max(1, Math.ceil(Math.max(invC.get(pIdx) || 0, expC.get(pIdx) || 0) / 3));
        const bOff = Math.max(nextPOff, pIdx + 1);
        periodBaseOffByIdx.set(pIdx, bOff);
        periodSpanByIdx.set(pIdx, span);
        nextPOff = bOff + span;
      }
      for (const p of jobPeriods) {
        const pIdx = Number(p.period_index);
        const off = periodBaseOffByIdx.has(pIdx) ? periodBaseOffByIdx.get(pIdx) : pIdx + 1;
        const span = periodSpanByIdx.get(pIdx) || 1;
        const childCols = p.metadata?.childCols && typeof p.metadata.childCols === "object" ? p.metadata.childCols : {};
        for (const [cStr, val] of Object.entries(childCols)) {
          const ek = `${off}:${cStr}`;
          if (!Object.prototype.hasOwnProperty.call(extraFields, ek)) extraFields[ek] = val;
        }
        const synthCust = childCols["0"] || p.customer_name || job.customer_name || "";
        const synthJob = childCols["1"] || p.job_name || job.job_name || "";
        for (let k = 0; k < span; k++) {
          const rOff = off + k;
          if (synthCust && !extraFields[`${rOff}:0`]) extraFields[`${rOff}:0`] = synthCust;
          if (synthJob && !extraFields[`${rOff}:1`]) extraFields[`${rOff}:1`] = synthJob;
        }
      }
    }

    const sRec = seriesById.get(job.retainer_series_id);
    const isFixedRet =
      jobPeriods.length > 0 &&
      (String(job.job_type || "").trim().toLowerCase() === "retainer" ||
        String(sRec?.series_type || "").toLowerCase() === "fixed_schedule") &&
      String(job.uneven_split || "").trim() === "";

    const placeUncapped_ = (items, eType) => {
      const occ = new Set();
      const periodCnt = new Map();
      let rPtr = 0;
      let sPtr = 0;
      const byRowSlot = new Map();
      const byOff = new Map();
      for (const item of items) {
        const pin = bridgeLayoutConf.get(`${eType}:${item.id}`);
        const rawOff = pin?.row_offset ?? item.row_offset;
        const rawSlot = pin?.slot_index ?? item.slot_index;
        let off = rawOff !== null && rawOff !== undefined && rawOff !== "" && Number.isInteger(Number(rawOff)) && Number(rawOff) >= 0 ? Number(rawOff) : null;
        let slot = rawSlot !== null && rawSlot !== undefined && rawSlot !== "" && Number.isInteger(Number(rawSlot)) && Number(rawSlot) >= 0 ? Number(rawSlot) : null;
        const pIdx = item.retainer_period_id ? periodIdxById.get(item.retainer_period_id) : undefined;
        if (isFixedRet && Number.isInteger(pIdx) && periodBaseOffByIdx.has(pIdx) && !(pin && slot !== null && slot < 3)) {
          let cnt = periodCnt.get(pIdx) || 0;
          const bOff = periodBaseOffByIdx.get(pIdx);
          while (occ.has(`${bOff + Math.floor(cnt / 3)}:${cnt % 3}`)) cnt++;
          off = bOff + Math.floor(cnt / 3);
          slot = cnt % 3;
          periodCnt.set(pIdx, cnt + 1);
        } else if (off === null || slot === null || slot >= 3 || occ.has(`${off}:${slot}`)) {
          let rProbe = off !== null ? off : rPtr;
          let sProbe = off !== null ? 0 : sPtr;
          while (occ.has(`${rProbe}:${sProbe}`)) {
            sProbe++;
            if (sProbe >= 3) {
              sProbe = 0;
              rProbe++;
            }
          }
          off = rProbe;
          slot = sProbe;
          if (rawOff === null || rawOff === undefined) {
            rPtr = rProbe;
            sPtr = sProbe;
          }
        }
        occ.add(`${off}:${slot}`);
        byRowSlot.set(`${off}:${slot}`, item);
        if (!byOff.has(off)) byOff.set(off, []);
        byOff.get(off).push({ item, slot });
      }
      return { byRowSlot, byOff };
    };

    const placedInvs = placeUncapped_(jobInvs, "job_invoice");
    const placedExps = placeUncapped_(jobExps, "job_expense");

    let maxOff = Math.max(0, Number(job.sheet_child_row_count) || 0, ...periodBaseOffByIdx.values());
    for (const o of placedInvs.byOff.keys()) if (o > maxOff) maxOff = o;
    for (const o of placedExps.byOff.keys()) if (o > maxOff) maxOff = o;
    for (const k of Object.keys(extraFields)) {
      const m = k.match(/^(\d+):(\d+)$/);
      if (m) {
        const off = parseInt(m[1], 10);
        if (off > maxOff) maxOff = off;
      }
    }

    for (let off = 0; off <= maxOff; off++) {
      const A = off === 0
        ? (Object.prototype.hasOwnProperty.call(rawScalars, "0") ? rawScalars["0"] : (job.customer_name ?? ""))
        : (extraFields[`${off}:0`] ?? "");
      const B = off === 0
        ? (Object.prototype.hasOwnProperty.call(rawScalars, "1") ? rawScalars["1"] : (job.job_name ?? ""))
        : (extraFields[`${off}:1`] ?? "");
      const AE = off === 0
        ? (Object.prototype.hasOwnProperty.call(rawScalars, "30") ? rawScalars["30"] : (job.uneven_split ?? ""))
        : (extraFields[`${off}:30`] ?? "");
      const AG = off === 0
        ? resolveFullPrecisionAmount_(
            job.revenue,
            job.field_formulas?.revenue,
            rawScalars,
            32,
            0,
            job.semantic_formulas?._exact?.revenue
          )
        : revToNumOrZero_(extraFields[`${off}:32`]);
      const AH = off === 0
        ? resolveFullPrecisionAmount_(
            job.direct_costs,
            job.field_formulas?.direct_costs,
            rawScalars,
            33,
            0,
            job.semantic_formulas?._exact?.direct_costs
          )
        : revToNumOrZero_(extraFields[`${off}:33`]);
      const AJ = String(
        off === 0
          ? (Object.prototype.hasOwnProperty.call(rawScalars, "35") ? rawScalars["35"] : (job.job_type ?? ""))
          : (extraFields[`${off}:35`] ?? "")
      ).trim();
      const AL = revToSerialOrBlank_(
        off === 0
          ? (Object.prototype.hasOwnProperty.call(rawScalars, "37") ? rawScalars["37"] : job.start_date)
          : extraFields[`${off}:37`]
      );
      const AM = revToSerialOrBlank_(
        off === 0
          ? (Object.prototype.hasOwnProperty.call(rawScalars, "38") ? rawScalars["38"] : job.end_date)
          : extraFields[`${off}:38`]
      );

      const offInvs = placedInvs.byOff.get(off) || [];
      let AP = 0;
      let AU = 0;
      let posAp = 0;
      let earliestSlotSendSerial = null;
      let isPeriodOverflowRow = false;
      if (isFixedRet && off >= 1) {
        for (const p of jobPeriods) {
          const pIdx = Number(p.period_index);
          const bOff = periodBaseOffByIdx.get(pIdx);
          const span = periodSpanByIdx.get(pIdx) || 1;
          if (bOff !== undefined && span > 1) {
            if (off > bOff && off < bOff + span) {
              isPeriodOverflowRow = true;
              break;
            }
            if (off === bOff) {
              for (let k = 0; k < span; k++) {
                for (const { item: invSlot } of placedInvs.byOff.get(bOff + k) || []) {
                  if (!invSlot) continue;
                  const sAmt = revToNumOrZero_(pickEntityCell_(invSlot.amount, invSlot.raw_cells?.[0], true));
                  const sRech = revToNumOrZero_(pickEntityCell_(invSlot.of_which_recharged, invSlot.raw_cells?.[5], true));
                  AP += sAmt;
                  AU += sRech;
                  const sNet = sAmt - sRech;
                  if (sNet > 0) posAp += sNet;
                  const sSer = revToSerialOrBlank_(pickEntityCell_(invSlot.send_date, invSlot.raw_cells?.[2]));
                  if (typeof sSer === "number" && sSer > 0 && (earliestSlotSendSerial === null || sSer < earliestSlotSendSerial)) {
                    earliestSlotSendSerial = sSer;
                  }
                }
              }
            }
          }
        }
      }
      if (!isPeriodOverflowRow && AP === 0 && AU === 0 && posAp === 0) {
        for (const { item: invSlot } of offInvs) {
          if (!invSlot) continue;
          const sAmt = revToNumOrZero_(pickEntityCell_(invSlot.amount, invSlot.raw_cells?.[0], true));
          const sRech = revToNumOrZero_(pickEntityCell_(invSlot.of_which_recharged, invSlot.raw_cells?.[5], true));
          AP += sAmt;
          AU += sRech;
          const sNet = sAmt - sRech;
          if (sNet > 0) posAp += sNet;
          const sSer = revToSerialOrBlank_(pickEntityCell_(invSlot.send_date, invSlot.raw_cells?.[2]));
          if (typeof sSer === "number" && sSer > 0 && (earliestSlotSendSerial === null || sSer < earliestSlotSendSerial)) {
            earliestSlotSendSerial = sSer;
          }
        }
      }

      const offExps = placedExps.byOff.get(off) || [];
      let expTotal = 0;
      if (!isPeriodOverflowRow) {
        let spanForExp = 1;
        if (isFixedRet && off >= 1) {
          for (const p of jobPeriods) {
            const pIdx = Number(p.period_index);
            if (periodBaseOffByIdx.get(pIdx) === off) {
              spanForExp = periodSpanByIdx.get(pIdx) || 1;
              break;
            }
          }
        }
        for (let k = 0; k < spanForExp; k++) {
          for (const { item: expSlot } of placedExps.byOff.get(off + k) || []) {
            if (!expSlot) continue;
            expTotal += revToNumOrZero_(pickEntityCell_(expSlot.amount, expSlot.raw_cells?.[1], true));
          }
        }
      }

      // Recharged expenses extraction (verbatim eomTools Step 2b, uncapped slots)
      const cStr = String(A ?? "").trim();
      const jStr = String(B ?? "").trim();
      if (cStr) curRechClient = cStr;
      if (jStr) curRechJob = jStr;
      else if (cStr && !jStr) curRechJob = "";

      if (curRechClient) {
        for (const { item: invSlot, slot: sIdx } of placedInvs.byOff.get(off) || []) {
          if (!invSlot) continue;
          const rechAmt = revToNumOrZero_(pickEntityCell_(invSlot.of_which_recharged, invSlot.raw_cells?.[5], true));
          if (Math.abs(rechAmt) <= 0.005) continue;
          const refStr = String(pickEntityCell_(invSlot.invoice_ref, invSlot.raw_cells?.[1]) ?? "").trim();
          const rawStatus = pickEntityCell_(invSlot.status, invSlot.raw_cells?.[4]);
          const stLower = String(rawStatus || "").trim().toLowerCase();
          if (!refStr || invSlot.is_placeholder || isPlaceholderInvoice(refStr, rawStatus)) continue;
          if (stLower.includes("draft") || stLower.includes("unsent") || stLower.includes("placeholder")) continue;

          const sentVal = pickEntityCell_(invSlot.send_date, invSlot.raw_cells?.[2]);
          let dateMatches = false;
          if (typeof sentVal === "number" && sentVal > 30000 && sentVal < 60000) {
            const d = new Date(Math.round((sentVal - 25569) * 86400 * 1000));
            dateMatches = d.getUTCFullYear() === targetYear && d.getUTCMonth() === targetMonth;
          } else if (sentVal) {
            const parsedD = parseSheetDate(sentVal);
            if (parsedD && parsedD.getFullYear() === targetYear && parsedD.getMonth() === targetMonth) {
              dateMatches = true;
            } else if (revMatchesMonthKeyStr_(sentVal, targetMonthKey)) {
              dateMatches = true;
            }
          }
          if (!dateMatches) continue;

          rechargedExpenseItems.push({
            id: `pulse-rech-${invSlot.id || `${job.id}-${off}-${sIdx}`}`,
            clientName: curRechClient,
            jobName: curRechJob ? `${curRechJob} (recharged expenses)` : "Recharged expenses",
            type: "Recharged expenses",
            amount: Math.round(rechAmt * 100) / 100,
          });
        }
      }

      const key = `${String(A ?? "").toLowerCase()}\0${String(B ?? "").toLowerCase()}`;
      /** @type {number | string} */
      let EQ = "";
      /** @type {number | string} */
      let ER = "";
      let ES = 0;
      let ET = 0;
      let EU = 0;
      let EW = 0;
      let IT = false;

      if (AJ === "") {
        if (isPeriodOverflowRow) {
          // Overflow continuation row (>3 invoices/expenses) was already aggregated onto its period base row
          EQ = "";
          ES = 0;
          ER = "";
          ET = 0;
          EU = 0;
          EW = 0;
        } else {
          const entry = lastRetainerByKey.get(key);
          const netAp = AP - AU;
          const spanAp = netAp > 1e-9 ? netAp : posAp;
          const isRowActive = posAp > 1e-9 || Math.abs(netAp) > 1e-9;
          if (isRowActive && entry && typeof entry.pStart === "number" && entry.pStart > 0) {
            const prevSpan = entry.prevSpanSum || 0;
            const prevM = entry.pRev > 0 ? roundHalfAwayFromZero(prevSpan / entry.pRev, 0) : 0;
            if (posAp > 1e-9) {
              EQ = edateSerial(entry.pStart, prevM);
            } else if (typeof earliestSlotSendSerial === "number" && earliestSlotSendSerial > 0) {
              EQ = eomonthSerial(earliestSlotSendSerial, -1) + 1;
            } else {
              EQ = edateSerial(entry.pStart, Math.max(0, prevM - 1));
            }
            if (typeof EQ === "number") {
              ES = entry.pRev > 0 && spanAp > 1e-9 ? Math.max(1, roundHalfAwayFromZero(spanAp / entry.pRev, 0)) : 1;
              ER = eomonthSerial(edateSerial(EQ, ES - 1), 0);
              ET = netAp / Math.max(1, ES);
              EU = ET - (expTotal / Math.max(1, ES));
            }
          }
          EW = ET - EU;

          if (entry) {
            entry.prevSpanSum = (entry.prevSpanSum || 0) + spanAp;
          }
        }
      } else {
        const ajLower = AJ.toLowerCase();
        const isProject = ajLower === "project";
        const isRetainer = ajLower === "retainer";
        const EO = AG;
        const EP = AG - AH;

        if (typeof AL === "number") {
          const currMStart = eomonthSerial(AL, -1) + 1;
          const nextMStart = eomonthSerial(AL, 0) + 1;
          const dayVal = serialToYMD(AL)[2];
          const daysLeft = nextMStart - AL;
          const lastDayCurrMonth = serialToYMD(nextMStart - 1)[2];

          if (isProject) {
            if (projStartAdj === "5-day adjust") EQ = dayVal > (lastDayCurrMonth - 5) ? nextMStart : currMStart;
            else if (projStartAdj === "10-day adjust") EQ = dayVal > (lastDayCurrMonth - 10) ? nextMStart : currMStart;
            else if (projStartAdj === "15-day adjust") EQ = dayVal > (lastDayCurrMonth - 15) ? nextMStart : currMStart;
            else EQ = currMStart;
          } else {
            if (retStartAdj === "10-day min") EQ = daysLeft >= 10 ? currMStart : nextMStart;
            else if (retStartAdj === "15-day min") EQ = daysLeft >= 15 ? currMStart : nextMStart;
            else if (retStartAdj === "20-day min") EQ = daysLeft >= 20 ? currMStart : nextMStart;
            else EQ = currMStart;
          }
        }

        if (isProject) {
          if (typeof AM === "number" && EQ !== "") {
            const mEnd = eomonthSerial(AM, 0);
            const prevMEnd = eomonthSerial(AM, -1);
            const dayVal = serialToYMD(AM)[2];
            let calcEnd = mEnd;
            if (projEndAdj === "5-day adjust") calcEnd = dayVal <= 5 ? prevMEnd : mEnd;
            else if (projEndAdj === "10-day adjust") calcEnd = dayVal <= 10 ? prevMEnd : mEnd;
            else if (projEndAdj === "15-day adjust") calcEnd = dayVal <= 15 ? prevMEnd : mEnd;
            ER = typeof EQ === "number" && calcEnd < EQ ? eomonthSerial(EQ, 0) : calcEnd;
          } else if (typeof AM === "number") {
            // If EQ is "", ER would evaluate calcEnd < "" (true in Sheets), producing EOMONTH(EQ,0) -> #VALUE!; safe blank fallback
            ER = "";
          }
          if (EQ !== "" && ER !== "") {
            const s = EQ;
            const e = ER < s ? edateSerial(s, 1) : ER;
            const m = datedifSerial(s, e, "m");
            const d = datedifSerial(s, e, "md");
            ES = Math.max(1, roundHalfAwayFromZero(m + d / 30.4167, 0));
          }
        } else {
          if (EQ !== "" && typeof AM === "number" && typeof AL === "number") {
            const s = AL;
            const e = AM < s ? edateSerial(s, 1) : AM;
            const m = datedifSerial(s, e, "m");
            const d = datedifSerial(s, e, "md");
            let calcVal = m;
            if (retDurBias === "Raw date rounding") calcVal = roundHalfAwayFromZero(m + d / 30.4167, 0);
            else if (retDurBias === "Any day down bias") calcVal = m;
            else if (retDurBias === "25-day down bias") calcVal = m + (d > 25 ? 1 : 0);
            else if (retDurBias === "20-day down bias") calcVal = m + (d > 20 ? 1 : 0);
            else if (retDurBias === "10-day up bias") calcVal = m + (d >= 10 ? 1 : 0);
            else if (retDurBias === "5-day up bias") calcVal = m + (d >= 5 ? 1 : 0);
            else if (retDurBias === "Any day up bias") calcVal = m + (d > 0 ? 1 : 0);
            ES = Math.max(1, calcVal);
          }
          if (typeof AM === "number" && EQ !== "" && ES > 0) {
            const calcEnd = eomonthSerial(edateSerial(eomonthSerial(EQ, -1) + 1, ES - 1), 0);
            ER = typeof EQ === "number" && calcEnd < EQ ? eomonthSerial(EQ, 0) : calcEnd;
          }
          if (isRetainer) {
            lastRetainerByKey.set(key, {
              pStart: EQ,
              pRev: AG,
              prevSpanSum: 0,
            });
          }
        }

        ET = isProject ? (ES > 0 ? EO / ES : 0) : EO;
        EU = isProject ? (ES > 0 ? EP / ES : 0) : EP;
        EW = ET - EU;
        IT = /^\[split\]/i.test(String(AE ?? "").trim());
      }

      calcRows.push({
        A,
        B,
        AE,
        AG,
        AH,
        AJ,
        AP,
        EQ,
        ER,
        ES,
        ET,
        EU,
        EW,
        IT,
        rowKey: `${String(A ?? "").toLowerCase()}|${String(B ?? "").toLowerCase()}`,
      });
    }
  }

  // Monthly!C LET filter for target month
  const mStart = utcDateToSerial(targetYear, targetMonth + 1, 1);
  const mEnd = eomonthSerial(mStart, 0);
  const mStrLower = `${RELATIONAL_REV_MONTH_NAMES_SHORT_[targetMonth].toLowerCase()}-${String(targetYear).slice(-2)}`;
  const splitMatchRe = new RegExp(`${mStrLower}\\s*:\\s*(\\-?[0-9\\.]+)`);

  const childKeys = new Set();
  for (const r of calcRows) {
    const isChild =
      r.AJ === "" &&
      r.ES > 0 &&
      r.EQ !== "" &&
      typeof r.EQ === "number" &&
      r.EQ <= mEnd &&
      (r.ER === "" || (typeof r.ER === "number" && r.ER >= mStart));
    if (isChild) {
      childKeys.add(r.rowKey);
    }
  }

  const dashboardData = [];
  for (const r of calcRows) {
    const ajLower = r.AJ.toLowerCase();
    const dateInMonth =
      typeof r.EQ === "number" &&
      r.EQ <= mEnd &&
      (r.ER === "" || (typeof r.ER === "number" && r.ER >= mStart));
    if (!dateInMonth) continue;

    const childMask = r.AJ === "" && r.ES > 0 && r.EQ !== "";
    const parentMask = ajLower === "retainer" && !childKeys.has(r.rowKey);
    const projMask = r.AJ !== "" && ajLower !== "retainer";

    if (!childMask && !parentMask && !projMask) continue;

    const cType = r.AJ === "" ? "Retainer" : r.AJ;
    const isSplit = cType.toLowerCase() !== "retainer" && r.IT === true && splitEnabled;

    let finalRev = r.ET;
    let finalInc = r.EU;
    let finalCost = r.EW;

    if (isSplit) {
      const m = String(r.AE ?? "").toLowerCase().match(splitMatchRe);
      const splitRevVal = m ? (parseFloat(m[1]) || 0) : 0;
      const splitCostVal = r.AG !== 0 ? r.AH * (splitRevVal / r.AG) : 0;
      const splitIncVal = splitRevVal - splitCostVal;
      finalRev = splitRevVal;
      finalInc = splitIncVal;
      finalCost = splitCostVal;
    }

    const rowSlice = [r.A ?? "", r.B ?? "", cType, finalRev, finalInc, finalCost];
    if (rowSlice.some((cell) => String(cell).trim() !== "")) {
      dashboardData.push(rowSlice);
    }
  }

  return { dashboardData, rechargedExpenseItems };
}

async function fetchXeroRevenueByDateDirect_({
  accessToken,
  xeroTenantId,
  startDate,
  endDate,
  fetchImpl = null,
  sleepImpl = defaultSleepMs,
}) {
  let allInvoices = [];
  let page = 1;
  let keepFetching = true;

  const startY = startDate.getFullYear();
  const startM = startDate.getMonth() + 1;
  const startD = startDate.getDate();
  const endY = endDate.getFullYear();
  const endM = endDate.getMonth() + 1;
  const endD = endDate.getDate();

  const whereClause = `Type=="ACCREC" AND Status!="DELETED" AND Status!="VOIDED" AND Date>=DateTime(${startY},${startM},${startD}) AND Date<=DateTime(${endY},${endM},${endD})`;
  const baseUrl = `https://api.xero.com/api.xro/2.0/Invoices?where=${encodeURIComponent(
    whereClause
  )}&statuses=AUTHORISED,PAID,DRAFT,SUBMITTED&order=Date%20DESC`;

  while (keepFetching) {
    const res = await fetchXeroWithRetry_(
      `${baseUrl}&page=${page}`,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "xero-tenant-id": xeroTenantId,
          Accept: "application/json",
        },
      },
      { label: `Xero Revenue Invoices p${page}`, fetchImpl, sleepImpl }
    );
    if (!res.ok) {
      throw new Error(`Xero API Error on Page ${page}: ${res.text}`);
    }
    const pageInvoices = res.json?.Invoices || [];
    if (pageInvoices.length > 0) {
      allInvoices = allInvoices.concat(pageInvoices);
      if (pageInvoices.length < 100) {
        keepFetching = false;
      } else {
        page++;
      }
    } else {
      keepFetching = false;
    }
    if (page > 20) keepFetching = false;
  }

  const mappedData = [];
  for (const inv of allInvoices) {
    const invDate = parseDateSafe_(inv.DateString || inv.Date);
    const rawStatus = String(inv.Status || "").toUpperCase();
    const isApproved = rawStatus === "AUTHORISED" || rawStatus === "PAID";
    const isDraft = rawStatus === "DRAFT" || rawStatus === "SUBMITTED";

    if (invDate && invDate >= startDate && invDate <= endDate && (isApproved || isDraft)) {
      const fxRate = parseFloat(inv.CurrencyRate) || 1;
      const lineAmtType = String(inv.LineAmountTypes || "Exclusive").toUpperCase();

      const statusLabel = isDraft
        ? rawStatus === "SUBMITTED"
          ? "Awaiting Approval"
          : "Draft"
        : rawStatus === "PAID"
          ? "Paid"
          : "Authorised";

      if (Array.isArray(inv.LineItems)) {
        inv.LineItems.forEach((line, index) => {
          const lineId = `${inv.InvoiceID}-${index + 1}`;
          let rawLineAmt = parseFloat(line.LineAmount) || 0;
          if (lineAmtType === "INCLUSIVE") {
            rawLineAmt -= parseFloat(line.TaxAmount) || 0;
          }
          const calculatedBaseAmt = rawLineAmt / fxRate;
          const effectiveLineAmtBase = isApproved ? calculatedBaseAmt : 0;
          const draftAmount = isDraft ? calculatedBaseAmt : 0;
          const invNumber = inv.InvoiceNumber || (isDraft ? "[Draft]" : "");

          mappedData.push([
            lineId,
            inv.Contact?.Name || "Unknown",
            invNumber,
            line.Description || (isDraft ? "Draft invoice" : "No Description"),
            effectiveLineAmtBase,
            inv.DateString || formatGasDate(invDate, "UTC", "yyyy-MM-dd HH:mm:ss"),
            statusLabel,
            draftAmount,
          ]);
        });
      }
    }
  }

  // Pull ACCRECCREDIT credit notes in the same window as negative revenue lines dated on each credit note's Date
  const cnWhereClause = `Type=="ACCRECCREDIT" AND Status!="DELETED" AND Status!="VOIDED" AND Date>=DateTime(${startY},${startM},${startD}) AND Date<=DateTime(${endY},${endM},${endD})`;
  const cnBaseUrl = `https://api.xero.com/api.xro/2.0/CreditNotes?where=${encodeURIComponent(
    cnWhereClause
  )}&statuses=AUTHORISED,PAID,DRAFT,SUBMITTED&order=Date%20DESC`;
  let allCreditNotes = [];
  let cnPage = 1;
  let keepFetchingCn = true;
  while (keepFetchingCn) {
    const cnRes = await fetchXeroWithRetry_(
      `${cnBaseUrl}&page=${cnPage}`,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "xero-tenant-id": xeroTenantId,
          Accept: "application/json",
        },
      },
      { label: `Xero Revenue CreditNotes p${cnPage}`, fetchImpl, sleepImpl }
    );
    if (!cnRes.ok) {
      throw new Error(`Xero CreditNotes API Error on Page ${cnPage}: ${cnRes.text}`);
    }
    const pageCns = cnRes.json?.CreditNotes || [];
    if (pageCns.length > 0) {
      allCreditNotes = allCreditNotes.concat(pageCns);
      if (pageCns.length < 100) keepFetchingCn = false;
      else cnPage++;
    } else {
      keepFetchingCn = false;
    }
    if (cnPage > 20) keepFetchingCn = false;
  }
  for (const cn of allCreditNotes) {
    const cnDate = parseDateSafe_(cn.DateString || cn.Date);
    const rawStatus = String(cn.Status || "").toUpperCase();
    const isApproved = rawStatus === "AUTHORISED" || rawStatus === "PAID";
    const isDraft = rawStatus === "DRAFT" || rawStatus === "SUBMITTED";
    if (cnDate && cnDate >= startDate && cnDate <= endDate && (isApproved || isDraft)) {
      const fxRate = parseFloat(cn.CurrencyRate) || 1;
      const lineAmtType = String(cn.LineAmountTypes || "Exclusive").toUpperCase();
      const statusLabel = isDraft ? "Draft" : rawStatus === "PAID" ? "Paid" : "Authorised";
      if (Array.isArray(cn.LineItems)) {
        cn.LineItems.forEach((line, index) => {
          const lineId = `${cn.CreditNoteID}-${index + 1}`;
          let rawLineAmt = Math.abs(parseFloat(line.LineAmount) || 0);
          if (lineAmtType === "INCLUSIVE") {
            rawLineAmt -= Math.abs(parseFloat(line.TaxAmount) || 0);
          }
          const negBaseAmt = -(rawLineAmt / fxRate);
          const cnNumber = cn.CreditNoteNumber || (isDraft ? "[Draft CN]" : "");
          mappedData.push([
            lineId,
            cn.Contact?.Name || "Unknown",
            cnNumber,
            line.Description || "Credit note",
            isApproved ? negBaseAmt : 0,
            cn.DateString || formatGasDate(cnDate, "UTC", "yyyy-MM-dd HH:mm:ss"),
            statusLabel,
            isDraft ? negBaseAmt : 0,
          ]);
        });
      }
    }
  }

  return mappedData;
}

async function fetchQBRevenueByDateDirect_({
  accessToken,
  realmId,
  startDate,
  endDate,
  fetchImpl = null,
  sleepImpl = defaultSleepMs,
}) {
  const cleanRealmId = assertValidQBRealmId(realmId);
  const startStr = formatGasDate(startDate, "UTC", "yyyy-MM-dd");
  const endStr = formatGasDate(endDate, "UTC", "yyyy-MM-dd");
  const baseUrl = "https://quickbooks.api.intuit.com";

  let allInvoices = [];
  let startPosition = 1;
  const pageSize = 500;

  while (true) {
    const query = encodeURIComponent(
      `SELECT * FROM Invoice WHERE TxnDate >= '${startStr}' AND TxnDate <= '${endStr}' STARTPOSITION ${startPosition} MAXRESULTS ${pageSize}`
    );
    const url = `${baseUrl}/v3/company/${cleanRealmId}/query?query=${query}`;
    const res = await fetchQuickBooksWithRetry_(
      url,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: "application/json",
        },
      },
      { label: "QB RevenueDirect", fetchImpl }
    );
    if (!res.ok) {
      throw new Error(`QB API request failed: ${res.text}`);
    }
    const invoicesOnPage = res.json?.QueryResponse?.Invoice || [];
    if (Array.isArray(invoicesOnPage) && invoicesOnPage.length > 0) {
      allInvoices = allInvoices.concat(invoicesOnPage);
      startPosition += invoicesOnPage.length;
      if (invoicesOnPage.length < pageSize) break;
    } else {
      break;
    }
    if (typeof sleepImpl === "function") await sleepImpl(200);
  }

  const mappedData = [];
  for (const inv of allInvoices) {
    const fxRate = parseFloat(inv.ExchangeRate) || 1;

    if (Array.isArray(inv.Line)) {
      const validLines = inv.Line.filter((l) => l.DetailType === "SalesItemLineDetail");
      validLines.forEach((line, index) => {
        const lineId = `${inv.Id}-${index + 1}`;
        const effectiveLineAmtBase = (parseFloat(line.Amount) || 0) * fxRate;

        mappedData.push([
          lineId,
          inv.CustomerRef?.name || "Unknown",
          inv.DocNumber,
          line.Description || "No Description",
          effectiveLineAmtBase,
          inv.TxnDate,
          "Authorised",
          0,
        ]);
      });
    }
  }

  let cmStart = 1;
  while (true) {
    const cmQuery = encodeURIComponent(
      `SELECT * FROM CreditMemo WHERE TxnDate >= '${startStr}' AND TxnDate <= '${endStr}' STARTPOSITION ${cmStart} MAXRESULTS ${pageSize}`
    );
    const cmUrl = `${baseUrl}/v3/company/${cleanRealmId}/query?query=${cmQuery}`;
    const cmRes = await fetchQuickBooksWithRetry_(
      cmUrl,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: "application/json",
        },
      },
      { label: "QB RevenueDirect CreditMemo", fetchImpl }
    );
    if (!cmRes.ok) {
      throw new Error(`QB API CreditMemo request failed: ${cmRes.text}`);
    }
    const cmsOnPage = cmRes.json?.QueryResponse?.CreditMemo || [];
    if (Array.isArray(cmsOnPage) && cmsOnPage.length > 0) {
      for (const cm of cmsOnPage) {
        const fxRate = parseFloat(cm.ExchangeRate) || 1;
        if (Array.isArray(cm.Line)) {
          const validLines = cm.Line.filter((l) => l.DetailType === "SalesItemLineDetail");
          validLines.forEach((line, index) => {
            const lineId = `CM-${cm.Id}-${index + 1}`;
            const negLineAmtBase = -Math.abs(parseFloat(line.Amount) || 0) * fxRate;
            mappedData.push([
              lineId,
              cm.CustomerRef?.name || "Unknown",
              cm.DocNumber || `CM-${cm.Id}`,
              line.Description || "Credit memo",
              negLineAmtBase,
              cm.TxnDate,
              "Authorised",
              0,
            ]);
          });
        }
      }
      cmStart += cmsOnPage.length;
      if (cmsOnPage.length < pageSize) break;
    } else {
      break;
    }
    if (typeof sleepImpl === "function") await sleepImpl(200);
  }

  return mappedData;
}

function buildRevCompGridVerbatim_({
  existingRevCompGrid = [],
  targetDate,
  dashboardData = [],
  appData = [],
  timeZone = "Europe/London",
}) {
  const nextGrid = Array.isArray(existingRevCompGrid)
    ? existingRevCompGrid.slice(0, 4).map((r) => (Array.isArray(r) ? [...r] : []))
    : [];
  while (nextGrid.length < 4) nextGrid.push([]);

  const appTotal = appData.reduce((sum, row) => sum + (parseFloat(row[4]) || 0), 0);
  const dashTotal = dashboardData.reduce((sum, row) => sum + (parseFloat(row[3]) || 0), 0);
  const variance = Math.abs(dashTotal - appTotal);

  const summaryBlock = [
    ["Target Month", formatGasDate(targetDate, timeZone, "MMMM yyyy")],
    ["Dashboard Revenue", dashTotal],
    ["Accounting App Revenue", appTotal],
    ["Variance", variance],
  ];
  for (let i = 0; i < summaryBlock.length; i++) {
    const rIdx = 4 + i;
    while (nextGrid.length <= rIdx) nextGrid.push([]);
    nextGrid[rIdx] = [summaryBlock[i][0], summaryBlock[i][1]];
  }
  while (nextGrid.length < 9) nextGrid.push([]);

  const clientMap = new Map();
  const findFuzzyKey = (newClient) => {
    if (!newClient || String(newClient).trim() === "") return "Unknown Client";
    const clean = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, "");
    const s1 = clean(newClient);
    for (const existingClient of clientMap.keys()) {
      const s2 = clean(existingClient);
      if (s1.includes(s2) || s2.includes(s1)) return existingClient;
      const stripSuffixes = (s) => s.replace(/(ltd|limited|inc|llc|corp|company)$/g, "");
      if (stripSuffixes(s1) === stripSuffixes(s2)) return existingClient;
    }
    return String(newClient).trim();
  };

  for (const row of dashboardData) {
    const rawClient = row[0];
    const revenue = parseFloat(row[3]) || 0;
    const matchedClient = findFuzzyKey(rawClient);
    if (!clientMap.has(matchedClient)) clientMap.set(matchedClient, { dashRev: 0, appRev: 0 });
    clientMap.get(matchedClient).dashRev += revenue;
  }

  for (const row of appData) {
    const rawClient = row[1];
    const revenue = parseFloat(row[4]) || 0;
    const matchedClient = findFuzzyKey(rawClient);
    if (!clientMap.has(matchedClient)) clientMap.set(matchedClient, { dashRev: 0, appRev: 0 });
    clientMap.get(matchedClient).appRev += revenue;
  }

  const comparisonOutput = [["Client", "Dashboard Revenue", "App Revenue", "Difference"]];
  clientMap.forEach((data, client) => {
    comparisonOutput.push([client, data.dashRev, data.appRev, data.dashRev - data.appRev]);
  });

  const sortedOutput = [comparisonOutput[0]].concat(
    comparisonOutput.slice(1).sort((a, b) => Math.abs(Number(b[3]) || 0) - Math.abs(Number(a[3]) || 0))
  );

  if (sortedOutput.length > 1) {
    const sanitized = sanitizeSheetMatrix_(sortedOutput);
    for (let i = 0; i < sanitized.length; i++) {
      nextGrid[9 + i] = sanitized[i];
    }
  } else {
    nextGrid[9] = comparisonOutput[0];
  }

  return {
    nextRevCompGrid: normalizeVirtualMasterGrid("RevComp", nextGrid),
    dashTotal,
    appTotal,
    variance,
  };
}

/**
 * Verbatim Phase 6D port of GAS `runRevenueComparison(isHeadless, customTargetMonth)`
 */
export async function runNativeRevenueComparisonDirect(ctx, options = {}) {
  const {
    sheets = null,
    customTargetMonth = null,
    persistToDb = true,
    fetchImpl = null,
    sleepImpl = defaultSleepMs,
    tokenOverride = null,
    keyInfoOverride = null,
    monthlyGridOverride = null,
    revCompGridOverride = null,
    isHeadless = true,
    timeZone = "Europe/London",
  } = options;

  const state = await loadConnectorContextState(ctx, keyInfoOverride);
  const tki = state.tki || null;
  const hasExplicitKeyInfo = Array.isArray(keyInfoOverride) && keyInfoOverride.length > 0;
  const cfgRow = state.cfgRow;

  let revCompGrid = Array.isArray(revCompGridOverride) ? revCompGridOverride.map((r) => [...r]) : [];

  let targetDate = null;
  if (customTargetMonth) {
    if (customTargetMonth instanceof Date && !isNaN(customTargetMonth.getTime())) {
      targetDate = new Date(customTargetMonth.getFullYear(), customTargetMonth.getMonth(), 1);
    } else if (typeof customTargetMonth === "string") {
      const parts = customTargetMonth.trim().split(/[-/]/);
      if (parts.length >= 2) {
        const y = parseInt(parts[0], 10);
        const m = parseInt(parts[1], 10) - 1;
        if (!isNaN(y) && !isNaN(m)) {
          targetDate = new Date(y, m, 1);
        }
      }
    }
    if (targetDate && !isNaN(targetDate.getTime())) {
      revCompGrid = patchGrid2DCell(revCompGrid, 2, 3, dateToSerial(targetDate)); // C2
    }
  }

  if (!targetDate && !Array.isArray(revCompGridOverride)) {
    const propMonth = /** @type {any} */ (cfgRow)?.script_properties?.rev_comp_target_month;
    if (propMonth) {
      targetDate = parseRevCompDateCell_(propMonth) || null;
    }
  }

  if (!targetDate) {
    targetDate =
      parseRevCompDateCell_(revCompGrid[1]?.[2]) || // C2
      parseRevCompDateCell_(revCompGrid[0]?.[2]) || // C1
      null;
  }

  if (!targetDate) {
    const msg = "Please enter a valid date in C1 or C2 of RevComp.";
    if (isHeadless) throw new Error(msg);
    return { success: false, error: msg };
  }

  targetDate = new Date(targetDate.getFullYear(), targetDate.getMonth(), 1);
  const endOfMonth = new Date(targetDate.getFullYear(), targetDate.getMonth() + 1, 0);

  let dashboardData = null;
  let rechargedExpenseItems = [];
  const rawToolName = hasExplicitKeyInfo
    ? readKeyInfoCellRaw(keyInfoOverride, "Q4")
    : String(tki?.accounting_tool || "").trim();
  const tool = normalizeAccountingToolName_(rawToolName);
  if (tool !== "xero" && tool !== "quickbooks" && tool !== "freeagent" && tool !== "sage") {
    throw new Error(`Accounting Tool (Q4) is set to "${rawToolName}". Unsupported for revenue sync.`);
  }

  const dashPromise = Array.isArray(monthlyGridOverride)
    ? Promise.resolve({
      dashboardData: extractDashboardRevenueDataFromMonthlyGrid_(monthlyGridOverride, targetDate),
      rechargedExpenseItems: [],
    })
    : ctx?.clientId && ctx?.clientMode === "supabase"
      ? extractDashboardRevenueDataFromRelationalJobs(ctx, targetDate)
      : (() => {
        throw new Error("Monthly revenue lookup requires relational jobs data.");
      })();

  const accountingPromise = (async () => {
    const auth = await resolveAccountingAuth_(
      ctx,
      { tki, keyInfoOverride: hasExplicitKeyInfo ? keyInfoOverride : null },
      tool,
      tokenOverride
    );
    if (!auth.tenantOrRealmId && tool !== "freeagent" && tool !== "sage") {
      throw new Error(`Missing ${tool === "quickbooks" ? "QuickBooks Realm ID" : "Xero Tenant ID"}.`);
    }
    return tool === "quickbooks"
      ? fetchQBRevenueByDateDirect_({
        accessToken: auth.accessToken,
        realmId: auth.tenantOrRealmId,
        startDate: targetDate,
        endDate: endOfMonth,
        fetchImpl,
        sleepImpl,
      })
      : tool === "freeagent"
        ? fetchFreeAgentRevenueByDateDirect_({
          accessToken: auth.accessToken,
          startDate: targetDate,
          endDate: endOfMonth,
          fetchImpl,
          sleepImpl,
        })
        : tool === "sage"
          ? fetchSageRevenueByDateDirect_({
            accessToken: auth.accessToken,
            businessId: auth.tenantOrRealmId || "",
            startDate: targetDate,
            endDate: endOfMonth,
            fetchImpl,
            sleepImpl,
          })
          : fetchXeroRevenueByDateDirect_({
          accessToken: auth.accessToken,
          xeroTenantId: auth.tenantOrRealmId,
          startDate: targetDate,
          endDate: endOfMonth,
          fetchImpl,
          sleepImpl,
        });
  })();

  const [dashRes, appData] = await Promise.all([dashPromise, accountingPromise]);
  dashboardData = dashRes.dashboardData;
  rechargedExpenseItems = dashRes.rechargedExpenseItems || [];

  const revHeaders = [
    "Line ID",
    "Client Name",
    "Invoice Number",
    "Description",
    "Effective Revenue",
    "Date",
    "Status",
    "Draft Amount",
  ];
  const rawRevFromApp =
    appData.length > 0 ? [revHeaders, ...sanitizeSheetMatrix_(appData)] : [revHeaders];
  const revFromAppGrid = normalizeVirtualMasterGrid("RevFromApp", rawRevFromApp);

  const { nextRevCompGrid, dashTotal, appTotal, variance } = buildRevCompGridVerbatim_({
    existingRevCompGrid: revCompGrid,
    targetDate,
    dashboardData,
    appData,
    timeZone,
  });

  if (persistToDb && ctx?.clientId) {
    if (ctx.masterIngestionMode === "relational") {
      await reconcileClientMasterIngestionFromGrids(ctx, ["RevFromApp"], {
        gridsOverride: { RevFromApp: revFromAppGrid },
        skipConfigUpsert: true,
      });
    }
    const targetMonthIso = formatGasDate(targetDate, timeZone, "yyyy-MM-01");
    await persistConnectorScriptProperties(ctx, { rev_comp_target_month: targetMonthIso });
  }

  return {
    success: true,
    targetMonth: formatGasDate(targetDate, timeZone, "yyyy-MM"),
    targetMonthLabel: formatGasDate(targetDate, timeZone, "MMMM yyyy"),
    dashboardTotal: dashTotal,
    accountingTotal: appTotal,
    variance,
    revFromAppGrid,
    revCompGrid: nextRevCompGrid,
    dashboardData,
    rechargedExpenseItems,
    appRowsCount: appData.length,
  };
}

/**
 * Targeted live fetcher for manual journals (`JournalEntry` in QuickBooks,
 * `ManualJournal` in Xero) restricted to specific FY-boundary `YYYY-MM` months
 * (Month 12 / Month 1). Gracefully returns empty list when disconnected.
 */
export async function fetchTargetedBoundaryManualJournals(
  ctx,
  { targetYms = [], fetchImpl = null, sleepImpl = null, tokenOverride = null, keyInfoOverride = null } = {}
) {
  const cleanYms = [...new Set((Array.isArray(targetYms) ? targetYms : []).map((y) => String(y || "").trim()).filter((y) => /^\d{4}-\d{2}$/.test(y)))].sort();
  if (cleanYms.length === 0) {
    return { success: true, tool: "", journals: [], warning: "" };
  }

  const ymSet = new Set(cleanYms);
  const firstYm = cleanYms[0];
  const lastYm = cleanYms[cleanYms.length - 1];
  const [lastY, lastM] = lastYm.split("-").map(Number);
  const lastDayNum = new Date(Date.UTC(lastY, lastM, 0)).getUTCDate();
  const minStart = `${firstYm}-01`;
  const maxEnd = `${lastYm}-${String(lastDayNum).padStart(2, "0")}`;

  const state = await loadConnectorContextState(ctx, keyInfoOverride);
  const tki = state.tki || null;
  const hasExplicitKeyInfo = Array.isArray(keyInfoOverride) && keyInfoOverride.length > 0;
  const tool = normalizeAccountingToolName_(
    hasExplicitKeyInfo ? readKeyInfoCellRaw(keyInfoOverride, "Q4", "None") : String(tki?.accounting_tool || "None")
  );
  if (tool !== "xero" && tool !== "quickbooks" && tool !== "freeagent" && tool !== "sage") {
    return { success: false, tool, journals: [], warning: "No supported accounting connection configured." };
  }

  let auth;
  try {
    auth = await resolveAccountingAuth_(
      ctx,
      { tki, keyInfoOverride: hasExplicitKeyInfo ? keyInfoOverride : null },
      tool,
      tokenOverride
    );
  } catch (err) {
    return {
      success: false,
      tool,
      journals: [],
      warning: err?.message || "Accounting connection token unavailable.",
    };
  }

  const sleeper = typeof sleepImpl === "function" ? sleepImpl : defaultSleepMs;
  const journals = [];
  const warnings = [];

  if (tool === "freeagent") {
    const faRes = await fetchFreeAgentBoundaryManualJournals_({
      accessToken: auth.accessToken,
      minStart,
      maxEnd,
      ymSet,
      fetchImpl,
      sleepImpl: sleeper,
    });
    return { success: true, tool: "freeagent", journals: faRes.journals, warning: faRes.warnings.join(" ") };
  }

  if (tool === "sage") {
    const sageRes = await fetchSageBoundaryManualJournals_({
      accessToken: auth.accessToken,
      businessId: auth.tenantOrRealmId || "",
      minStart,
      maxEnd,
      ymSet,
      fetchImpl,
      sleepImpl: sleeper,
    });
    return { success: true, tool: "sage", journals: sageRes.journals, warning: sageRes.warnings.join(" ") };
  }

  if (tool === "quickbooks") {
    const safeRealmId = assertValidQBRealmId(auth.tenantOrRealmId);
    const headers = { Authorization: `Bearer ${auth.accessToken}`, Accept: "application/json" };

    const accountTypeById = new Map();
    const accQuery = "SELECT Id, Name, AcctNum, AccountType FROM Account MAXRESULTS 1000";
    const accRes = await fetchQuickBooksWithRetry_(
      `https://quickbooks.api.intuit.com/v3/company/${safeRealmId}/query?query=${encodeURIComponent(accQuery)}`,
      { headers },
      { label: "QB Accounts (YE Journals)", fetchImpl, sleepImpl: sleeper }
    );
    if (accRes.ok) {
      for (const a of accRes.json?.QueryResponse?.Account || []) {
        if (a?.Id) {
          accountTypeById.set(String(a.Id), {
            name: String(a.Name || "").trim(),
            acctNum: String(a.AcctNum || "").trim(),
            accountType: String(a.AccountType || "").trim(),
          });
        }
      }
    } else {
      warnings.push(`QuickBooks accounts lookup returned HTTP ${accRes.status}.`);
    }

    const pageSize = 500;
    let startPos = 1;
    for (let p = 0; p < 10; p++) {
      const sql = `SELECT * FROM JournalEntry WHERE TxnDate >= '${minStart}' AND TxnDate <= '${maxEnd}' STARTPOSITION ${startPos} MAXRESULTS ${pageSize}`;
      const jeRes = await fetchQuickBooksWithRetry_(
        `https://quickbooks.api.intuit.com/v3/company/${safeRealmId}/query?query=${encodeURIComponent(sql)}&minorversion=65`,
        { headers },
        { label: `QB JournalEntry p${p + 1} (YE)`, fetchImpl, sleepImpl: sleeper }
      );
      if (!jeRes.ok) {
        warnings.push(`QuickBooks manual journals lookup returned HTTP ${jeRes.status}.`);
        break;
      }
      const pageItems = jeRes.json?.QueryResponse?.JournalEntry || [];
      for (const item of pageItems) {
        const txnDate = String(item.TxnDate || "").split("T")[0];
        const ym = txnDate.slice(0, 7);
        if (!ymSet.has(ym)) continue;
        const rate = parseFloat(item.ExchangeRate);
        const fx = Number.isFinite(rate) && rate > 0 ? rate : 1;
        const lines = [];
        for (const l of item.Line || []) {
          if (l?.DetailType !== "JournalEntryLineDetail") continue;
          const det = l.JournalEntryLineDetail || {};
          const accId = String(det.AccountRef?.value || "").trim();
          const accMeta = accId ? accountTypeById.get(accId) : null;
          const accName = String(det.AccountRef?.name || accMeta?.name || "").trim();
          if (!accName) continue;
          const rawAmt = parseFloat(l.Amount) || 0;
          const isCredit = String(det.PostingType || "").trim().toLowerCase() === "credit";
          const signedNet = round2_((isCredit ? -rawAmt : rawAmt) * fx);
          if (Math.abs(signedNet) < 0.005) continue;
          lines.push({
            lineId: String(l.Id || "").trim(),
            accountName: accName,
            accountCode: accMeta?.acctNum || "",
            accountType: accMeta?.accountType || "",
            postingType: String(det.PostingType || "").trim(),
            lineDescription: String(l.Description || "").trim(),
            signedNetAmount: signedNet,
            vatAmount: 0,
            isPlAccount: /^(Income|Other Income|Expense|Other Expense|Cost of Goods Sold)$/i.test(accMeta?.accountType || ""),
          });
        }
        if (lines.length === 0) continue;
        journals.push({
          tool: "quickbooks",
          journalId: String(item.Id || "").trim(),
          docNumber: String(item.DocNumber || item.Id || "").trim(),
          txnDate,
          periodYm: ym,
          narration: String(item.PrivateNote || "").trim(),
          isAdjusting: Boolean(item.Adjustment),
          lines,
        });
      }
      if (pageItems.length < pageSize) break;
      startPos += pageItems.length;
      await sleeper(100);
    }
  } else if (tool === "xero") {
    const headers = {
      Authorization: `Bearer ${auth.accessToken}`,
      "xero-tenant-id": auth.tenantOrRealmId,
      Accept: "application/json",
    };

    const accByCode = new Map();
    const accRes = await fetchXeroWithRetry_(
      "https://api.xero.com/api.xro/2.0/Accounts",
      { headers },
      { label: "Xero Accounts (YE Journals)", fetchImpl, sleepImpl: sleeper }
    );
    if (accRes.ok) {
      for (const a of accRes.json?.Accounts || []) {
        const code = String(a?.Code || "").trim();
        if (code) {
          accByCode.set(code, {
            name: String(a.Name || "").trim(),
            accountClass: String(a.Class || "").trim(),
            accountType: String(a.Type || "").trim(),
          });
        }
      }
    } else {
      warnings.push(`Xero accounts lookup returned HTTP ${accRes.status}.`);
    }

    const [sy, sm, sd] = minStart.split("-").map(Number);
    const [ey, em, ed] = maxEnd.split("-").map(Number);
    const jnlWhere = `Status=="POSTED" AND Date>=DateTime(${sy},${sm},${sd}) AND Date<=DateTime(${ey},${em},${ed})`;
    for (let page = 1; page <= 10; page++) {
      if (page > 1) await sleeper(250);
      const jnlUrl = `https://api.xero.com/api.xro/2.0/ManualJournals?where=${encodeURIComponent(jnlWhere)}&page=${page}`;
      const jnlRes = await fetchXeroWithRetry_(
        jnlUrl,
        { headers },
        { label: `Xero ManualJournals p${page} (YE)`, fetchImpl, sleepImpl: sleeper }
      );
      if (jnlRes.status === 401 || jnlRes.status === 403) {
        warnings.push("Xero connection lacks manual journal read permission (accounting.journals.read).");
        break;
      }
      if (!jnlRes.ok) {
        warnings.push(`Xero manual journals lookup returned HTTP ${jnlRes.status}.`);
        break;
      }
      const list = jnlRes.json?.ManualJournals || [];
      for (const mj of list) {
        let txnDate = "";
        if (mj.Date) {
          const dm = String(mj.Date).match(/-?\d+/);
          if (dm) txnDate = new Date(parseInt(dm[0], 10)).toISOString().split("T")[0];
        }
        if (!txnDate) txnDate = String(mj.DateString || "").split("T")[0];
        const ym = txnDate.slice(0, 7);
        if (!ymSet.has(ym)) continue;
        const lines = [];
        const mjLineAmtType = String(mj.LineAmountTypes || "Exclusive").toUpperCase();
        for (const l of mj.JournalLines || mj.Lines || []) {
          const code = String(l.AccountCode || "").trim();
          const accMeta = code ? accByCode.get(code) : null;
          const accName = String(l.AccountName || accMeta?.name || code || "").trim();
          if (!accName) continue;
          let rawLineAmt = parseFloat(l.LineAmount) || 0;
          const lineTaxAmt = parseFloat(l.TaxAmount) || 0;
          if (mjLineAmtType === "INCLUSIVE") {
            rawLineAmt -= lineTaxAmt;
          }
          const signedNet = round2_(rawLineAmt);
          if (Math.abs(signedNet) < 0.005) continue;
          const accClass = String(accMeta?.accountClass || "").toUpperCase();
          lines.push({
            lineId: String(l.JournalLineID || "").trim(),
            accountName: accName,
            accountCode: code,
            accountType: accMeta?.accountType || accClass,
            postingType: signedNet >= 0 ? "Debit" : "Credit",
            lineDescription: String(l.Description || "").trim(),
            signedNetAmount: signedNet,
            vatAmount: round2_(lineTaxAmt),
            isPlAccount: accClass === "EXPENSE" || accClass === "DIRECTCOSTS" || accClass === "OVERHEADS" || accClass === "REVENUE",
          });
        }
        if (lines.length === 0) continue;
        journals.push({
          tool: "xero",
          journalId: String(mj.ManualJournalID || "").trim(),
          docNumber: String(mj.ManualJournalID || "").trim().slice(0, 8),
          txnDate,
          periodYm: ym,
          narration: String(mj.Narration || "").trim(),
          isAdjusting: false,
          lines,
        });
      }
      if (list.length < 100) break;
    }
  }

  return {
    success: true,
    tool,
    journals,
    warning: warnings.join(" ").trim(),
  };
}
