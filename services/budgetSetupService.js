/**
 * ============================================================================
 * CREATE BUDGET SETUP SERVICE (services/budgetSetupService.js)
 * ============================================================================
 *
 * Seeds and saves the client's FY1 Budget tab (Client!Budget) during onboarding
 * (`p3_other_expenses`: "Create budget") using data already established in Setup:
 * - Revenue & Direct costs from Confirmed + Pipeline + NB to find (Dashboard / Performance / NBtoFind)
 * - Salaries from Client!Salaries (actuals for historical months, formula/Equiv salary for future)
 * - Dividends in lieu of salary, Contractors, and Other expenses from Client!Outgoings
 * - Making up CoS (Budget!B142) defaulted to 0%
 */

import { ukTaxYearCodeForYm } from "../utils/payrollCalcCore.js";
import {
  getSheetsClient,
  withRetry,
  extractSheetIdFromUrl,
  colIndexToLetter,
} from "./sheetsClient.js";
import { unwrapSheetId } from "./sheetTokenService.js";
import { parseYear0Date, parseYear0Number } from "./year0SetupService.js";
import { parseHeaderMonthMeta_ } from "./salariesService.js";
import { invalidatePmaClientCache } from "./cacheService.js";
import {
  flushImmediateAndScheduleBackgroundClientRecomputes,
  resolveClientSheetIdFromMaster,
  resolveSupabaseSheetContext,
  commitDirectRelationalProjectionToEngine_,
} from "./masterEngineService.js";
import { logPmaActivity } from "./pmaLogger.js";
import { sanitizeFormulaInput, stripSheetTextEscape } from "./userPermissions.js";
import { toSheetDateFormat } from "../utils/helpers.js";
import { isSystemManagedCommissionExpenseLabel } from "../utils/outgoingFyVisibilityHelpers.js";
import { deriveCalendarFyLabelFromMonths } from "../utils/fyLabelHelper.js";
import {
  computeBudgetEmployeeCostPm,
  parseStarterPlDate,
} from "../utils/starterPlCalc.js";
import { getSupabaseAdmin, isSupabaseConfigured, fetchAllPagedRows } from "./supabaseClient.js";
import { loadTenantKeyInfo } from "./tenantKeyInfoService.js";
import {
  preloadClientRelationalInputsBundle,
  reconstructRelationalTabFromBundle,
} from "./relationalInputsService.js";
import { loadRelationalFinancialGrids } from "./relationalFinancialViewHelper.js";
import {
  hydrateEntityFormulasAndNotes_,
  isDirectRelationalWriteEnabled,
  mergePreservedOutOfWindowYmMap_,
  resolveSemanticMonthlyColMap_,
} from "./relationalWorkspaceService.js";
import {
  buildClientHeaderYmLookups,
  convertColMapToYmMap,
  splitEntityFormulasAndNotes,
} from "./phase8BridgeLayoutService.js";
import { resolveBudgetSalaryFields } from "../utils/budgetCalcHelper.js";
import { checkBudgetSalaryParitySchemaStatus } from "./budgetSalaryParitySchemaStatus.js";

const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function resolveCleanId(rawId) {
  if (!rawId) return "";
  const unwrapped = unwrapSheetId(String(rawId).trim());
  return extractSheetIdFromUrl(unwrapped) || unwrapped;
}

function monthKeyFromDate(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

function shortMonthLabel(d) {
  return `${SHORT_MONTHS[d.getMonth()]} ${String(d.getFullYear()).slice(-2)}`;
}

function formatDMmmYy(d) {
  return `${d.getDate()}-${SHORT_MONTHS[d.getMonth()]}-${String(d.getFullYear()).slice(-2)}`;
}

/**
 * Loads FY1 Budget setup seed data combining Dashboard/Performance/NBtoFind,
 * Salaries (actuals + roster), and Outgoings (Dividends, Contractors, Other expenses).
 */
export async function pullBudgetSetupData({ clientName, masterSheetId }) {
  const cleanMasterId = resolveCleanId(masterSheetId);
  if (!cleanMasterId) throw new Error("Master workspace ID is required.");

  const sbCtx = await resolveSupabaseSheetContext({
    spreadsheetId: cleanMasterId,
    clientName: clientName || "",
  }).catch(() => null);
  const usePureRelReads = Boolean(
    sbCtx?.clientId &&
    (sbCtx.phase9CalcMode === "pure_relational" ||
      sbCtx.gridStorageRetired ||
      (sbCtx.inputsReadMode === "relational" && sbCtx.financialsReadMode === "relational"))
  );

  let startDate = null;
  let isIncomeMode = false;
  let isGpMethod = true;
  let currency = "GBP";
  let directCostsMode = "Contractors";
  let cleanClientId = sbCtx?.clientSheetId ? resolveCleanId(sbCtx.clientSheetId) : "";
  let starterPlChk = [];
  let budgetGrid = [];
  let dashGrid = [];
  let perfGrid = [];
  let nbGrid = [];
  let salGrid = [];
  let outgGrid = [];
  let budgetFormulaParams = {
    erNicST: 417,
    erNicRate: 0.15,
    pensMin: 520,
    pensMax: 4189,
    pensErRate: 0.03,
  };
  let inpBundle = null;

  if (usePureRelReads) {
    const [tki, relBundle, finRes] = await Promise.all([
      loadTenantKeyInfo(sbCtx.clientId),
      preloadClientRelationalInputsBundle(sbCtx, {
        includeSalaries: true,
        includeOutgoings: true,
        includeBudget: true,
        includeNbToFind: true,
      }),
      loadRelationalFinancialGrids(sbCtx, ["Dashboard", "Performance"]),
    ]);
    inpBundle = relBundle;

    startDate = parseYear0Date(tki?.fy_start_date);
    if (!startDate) throw new Error("A valid start date is required in KeyInfo!B2.");
    isIncomeMode = String(tki?.revenue_or_income_mode || "Revenue").trim().toLowerCase() === "income";
    isGpMethod = String(tki?.use_gross_profit_method || "Yes").trim().toLowerCase() !== "no";
    currency = String(tki?.primary_currency || "GBP").trim() || "GBP";
    directCostsMode = isIncomeMode ? "Pass-through" : String(tki?.direct_costs_mode || "Contractors").trim();
    if (!cleanClientId) cleanClientId = `sb-client-${sbCtx.normalizedKey || sbCtx.clientId}`;

    const kiExtraChk = tki?.key_info_extra?.starterPlHistoricalMonths;
    if (Array.isArray(kiExtraChk)) {
      starterPlChk = kiExtraChk.slice(0, 12);
    }

    const taxTables = tki?.payroll_tax_tables && typeof tki.payroll_tax_tables === "object"
      ? tki.payroll_tax_tables
      : {};
    const fyStartYmStr = `${startDate.getFullYear()}-${String(startDate.getMonth() + 1).padStart(2, "0")}`;
    const fyYrCode = ukTaxYearCodeForYm(fyStartYmStr) || String(startDate.getFullYear()).slice(-2);
    const chosenTable =
      taxTables[fyYrCode] ||
      Object.values(taxTables).find((tb) => tb && typeof tb === "object" && Object.keys(tb).length > 0) ||
      null;
    if (chosenTable) {
      budgetFormulaParams = {
        erNicST: parseYear0Number(chosenTable.erNicSecondaryThreshold) || 417,
        erNicRate: parseYear0Number(chosenTable.erNicRateAboveSt) || 0.15,
        pensMin: parseYear0Number(chosenTable.pensionMinThreshold) || 520,
        pensMax: parseYear0Number(chosenTable.pensionMaxThreshold) || 4189,
        pensErRate: parseYear0Number(chosenTable.pensionErRate) || 0.03,
      };
    }

    budgetGrid = relBundle ? reconstructRelationalTabFromBundle(relBundle, "Budget").valuesGrid : [];
    salGrid = relBundle ? reconstructRelationalTabFromBundle(relBundle, "Salaries").valuesGrid : [];
    outgGrid = relBundle ? reconstructRelationalTabFromBundle(relBundle, "Outgoings").valuesGrid : [];
    nbGrid = relBundle ? reconstructRelationalTabFromBundle(relBundle, "NBtoFind").valuesGrid : [];
    dashGrid = finRes?.tabs?.Dashboard?.values || [];
    perfGrid = finRes?.tabs?.Performance?.values || [];
  } else {
    const sheets = await getSheetsClient();
    const kiResp = await withRetry(() =>
      sheets.spreadsheets.values.batchGet({
        spreadsheetId: cleanMasterId,
        ranges: [
          "KeyInfo!B2",
          "KeyInfo!B15:B17",
          "KeyInfo!D8",
          "KeyInfo!X28",
          "StarterPL!Q82:AB82",
        ],
        valueRenderOption: "UNFORMATTED_VALUE",
      })
    );

    const mvr = kiResp.data?.valueRanges || [];
    startDate = parseYear0Date(mvr[0]?.values?.[0]?.[0]);
    if (!startDate) throw new Error("A valid start date is required in KeyInfo!B2.");
    const b15to17 = mvr[1]?.values || [];
    isIncomeMode = String(b15to17[0]?.[0] || "Revenue").trim().toLowerCase() === "income";
    isGpMethod = String(b15to17[1]?.[0] || "Yes").trim().toLowerCase() !== "no";
    currency = String(b15to17[2]?.[0] || "GBP").trim() || "GBP";
    directCostsMode = isIncomeMode
      ? "Pass-through"
      : String(mvr[2]?.values?.[0]?.[0] || "Contractors").trim();
    cleanClientId = await resolveClientSheetIdFromMaster({
      clientName,
      masterSheetId: cleanMasterId,
      rawKeyInfoX28: mvr[3]?.values?.[0]?.[0] || "",
    });
    if (!cleanClientId) throw new Error("Client workspace sheet ID is not configured.");
    starterPlChk = mvr[4]?.values?.[0] || [];

    const clientResp = await withRetry(() =>
      sheets.spreadsheets.values.batchGet({
        spreadsheetId: cleanClientId,
        ranges: [
          "Budget!A1:R255",
          "Dashboard!A1:R20",
          "Performance!A1:R18",
          "NBtoFind!A1:R8",
          "Salaries!A1:JC55",
          "Outgoings!A1:R227",
          "KeyInfo!A80:D96",
        ],
        valueRenderOption: "UNFORMATTED_VALUE",
      })
    );
    const cvr = clientResp.data?.valueRanges || [];
    budgetGrid = cvr[0]?.values || [];
    dashGrid = cvr[1]?.values || [];
    perfGrid = cvr[2]?.values || [];
    nbGrid = cvr[3]?.values || [];
    salGrid = cvr[4]?.values || [];
    outgGrid = cvr[5]?.values || [];
    const kiRatesGrid = cvr[6]?.values || [];

    // Parse KeyInfo payroll parameters (B83, C84, B90, B91, C93)
    budgetFormulaParams = {
      erNicST: parseYear0Number(kiRatesGrid[3]?.[1]) || 417, // Row 83
      erNicRate: parseYear0Number(kiRatesGrid[4]?.[2]) || 0.15, // Row 84
      pensMin: parseYear0Number(kiRatesGrid[10]?.[1]) || 520, // Row 90
      pensMax: parseYear0Number(kiRatesGrid[11]?.[1]) || 4189, // Row 91
      pensErRate: parseYear0Number(kiRatesGrid[13]?.[2]) || 0.03, // Row 93
    };
  }

  // Build 12 FY1 month descriptors from Budget!G1:R1 (fallback KeyInfo!B2)
  const fy1Months = [];
  const bRow1 = budgetGrid[0] || [];
  for (let i = 0; i < 12; i++) {
    const col0 = 6 + i; // G=6 .. R=17
    const parsedHdr = parseHeaderMonthMeta_(bRow1[col0]);
    const fallbackD = new Date(startDate.getFullYear(), startDate.getMonth() + i, 1);
    const dObj = parsedHdr ? new Date(parsedHdr.year, parsedHdr.monthIdx, 1) : fallbackD;
    fy1Months.push({
      col0,
      colLetter: colIndexToLetter(col0 + 1),
      monthIndex: i,
      monthKey: monthKeyFromDate(dObj),
      shortLabel: shortMonthLabel(dObj),
      dateObj: dObj,
    });
  }

  // Determine historical months: use StarterPL checkboxes if any were set, else <= prev calendar month
  const now = new Date();
  const prevCalYm = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const prevCalMonthYm = prevCalYm.getFullYear() * 12 + prevCalYm.getMonth();
  const hasExplicitStarterChk = starterPlChk.some(
    (v) => v === true || String(v).toUpperCase() === "TRUE"
  );
  const historicalMonthKeys = [];
  for (let i = 0; i < fy1Months.length; i++) {
    const m = fy1Months[i];
    const mYm = m.dateObj.getFullYear() * 12 + m.dateObj.getMonth();
    const isHist = hasExplicitStarterChk
      ? starterPlChk[i] === true || String(starterPlChk[i]).toUpperCase() === "TRUE"
      : mYm <= prevCalMonthYm;
    if (isHist) historicalMonthKeys.push(m.monthKey);
  }
  const histSet = new Set(historicalMonthKeys);

  // 1. Seed Revenue (R5..7) & Direct Costs (R13..15) from Dashboard / Performance / NBtoFind
  const read12Cols = (grid, row1, fallbackGrid = null, fallbackRow1 = null) => {
    const out = {};
    fy1Months.forEach((m, idx) => {
      const c = 6 + idx;
      let val = parseYear0Number(grid[row1 - 1]?.[c]);
      if (val === 0 && fallbackGrid && fallbackRow1) {
        val = parseYear0Number(fallbackGrid[fallbackRow1 - 1]?.[c]);
      }
      out[m.monthKey] = round2(val);
    });
    return out;
  };

  const revenueRows = {
    confirmed: read12Cols(dashGrid, 4, perfGrid, 5),
    pipeline: read12Cols(dashGrid, 5, perfGrid, 6),
    nbToFind: read12Cols(dashGrid, 6, nbGrid, 3),
  };

  const directCostRows = {
    confirmed: read12Cols(perfGrid, 13),
    pipeline: read12Cols(perfGrid, 14),
    nbToFind: read12Cols(perfGrid, 15, nbGrid, 5),
  };

  // 2. Seed Salaries from Client!Salaries (A4:I53 roster + L4:JC53 historical actuals)
  const salHdrRow1 = salGrid[0] || [];
  const salColByMonthKey = new Map();
  for (let c = 11; c < salHdrRow1.length; c += 7) {
    const parsed = parseHeaderMonthMeta_(salHdrRow1[c]);
    if (!parsed) continue;
    const mk = monthKeyFromDate(new Date(parsed.year, parsed.monthIdx, 1));
    salColByMonthKey.set(mk, c);
  }

  const salaryRows = [];
  for (let r = 3; r <= 52; r++) {
    const row = salGrid[r] || [];
    const name = String(row[0] || "").trim();
    if (!name) continue;
    const fteSalary = parseYear0Number(row[2]);
    const fte = parseYear0Number(row[3]) || 1;
    const equivSalary = round2(fteSalary * fte);
    const startRaw = row[4];
    const endRaw = row[5];
    const startD = parseYear0Date(startRaw);
    const endD = parseYear0Date(endRaw);
    const startDateStr = startD ? formatDMmmYy(startD) : formatDMmmYy(startDate);
    const endDateStr = endD ? formatDMmmYy(endD) : "";
    const delRaw = parseYear0Number(row[6]);
    const deliveryPct = round2(delRaw <= 1 && delRaw > 0 ? delRaw * 100 : delRaw);

    const monthlyValues = {};
    const costPm = computeBudgetEmployeeCostPm(equivSalary, budgetFormulaParams);
    for (const m of fy1Months) {
      if (histSet.has(m.monthKey)) {
        const sc = salColByMonthKey.get(m.monthKey);
        if (sc !== undefined) {
          // Actual employer cost = Gross Salary (sc+0) + Er NIC (sc+2) + Er Pension (sc+5)
          const actualEmployerCost = round2(
            parseYear0Number(row[sc]) +
            parseYear0Number(row[sc + 2]) +
            parseYear0Number(row[sc + 5])
          );
          monthlyValues[m.monthKey] = actualEmployerCost;
        } else {
          monthlyValues[m.monthKey] = 0;
        }
      } else {
        const sDate = startD || startDate;
        const sYm = sDate.getFullYear() * 12 + sDate.getMonth();
        const eYm = endD ? endD.getFullYear() * 12 + endD.getMonth() : Infinity;
        const mYm = m.dateObj.getFullYear() * 12 + m.dateObj.getMonth();
        monthlyValues[m.monthKey] = mYm >= sYm && mYm <= eYm ? costPm : 0;
      }
    }

    salaryRows.push({
      id: `bud-sal-${salaryRows.length + 1}`,
      name,
      equivSalary,
      startDate: startDateStr,
      endDate: endDateStr,
      deliveryPct,
      monthlyValues,
    });
  }

  // 3. Seed Dividends in lieu of salary from Outgoings!Row 118
  const divRowOutg = outgGrid[117] || [];
  const divDelRaw = parseYear0Number(divRowOutg[4]);
  const dividendRow = {
    name: String(divRowOutg[0] || "Div in lieu of salary").trim(),
    deliveryPct: round2(divDelRaw <= 1 && divDelRaw > 0 ? divDelRaw * 100 : divDelRaw),
    monthlyValues: Object.fromEntries(
      fy1Months.map((m, idx) => [m.monthKey, round2(parseYear0Number(divRowOutg[6 + idx]))])
    ),
  };

  // 4. Seed Contractors from Outgoings!A13:R110 (excluding Making up CoS rows 111..112)
  const rawContractors = [];
  for (let r = 12; r <= 109; r++) {
    const row = outgGrid[r] || [];
    const name = String(row[0] || "").trim();
    if (!name || /total contractor|making up cos/i.test(name)) continue;
    const delRaw = parseYear0Number(row[4]);
    const deliveryPct = row[4] === "" || row[4] === undefined ? 100 : round2(delRaw <= 1 ? delRaw * 100 : delRaw);
    const monthlyValues = {};
    let total = 0;
    fy1Months.forEach((m, idx) => {
      const v = round2(parseYear0Number(row[6 + idx]));
      monthlyValues[m.monthKey] = v;
      total += Math.abs(v);
    });
    if (total === 0 && !usePureRelReads && rawContractors.length >= 14) continue;
    rawContractors.push({
      id: `bud-con-${rawContractors.length + 1}`,
      name,
      deliveryPct,
      monthlyValues,
      totalAbs: total,
    });
  }
  if (usePureRelReads && Array.isArray(inpBundle?.outgoingItems)) {
    for (const it of inpBundle.outgoingItems) {
      if (String(it?.section || "").trim().toLowerCase() !== "contractor") continue;
      if (it?.sheet_row_num !== null && it?.sheet_row_num !== undefined) continue;
      const name = String(it?.name || "").trim();
      if (!name || /total contractor|making up cos/i.test(name)) continue;
      const delRaw = parseYear0Number(it?.delivery_pct);
      const deliveryPct = it?.delivery_pct === null || it?.delivery_pct === undefined || it?.delivery_pct === ""
        ? 100
        : round2(delRaw <= 1 ? delRaw * 100 : delRaw);
      const monthlyValues = {};
      let total = 0;
      fy1Months.forEach((m, idx) => {
        const v = round2(parseYear0Number(it?.monthly_ym_amounts?.[m.monthKey] ?? it?.monthly_amounts?.[String(6 + idx)]));
        monthlyValues[m.monthKey] = v;
        total += Math.abs(v);
      });
      rawContractors.push({
        id: `bud-con-${rawContractors.length + 1}`,
        name,
        deliveryPct,
        monthlyValues,
        totalAbs: total,
      });
    }
  }

  // Budget!127..140 has 14 contractor slots on Google Sheets; keep all contractors individually in pure-relational mode
  let contractorRows = rawContractors;
  if (!usePureRelReads && rawContractors.length > 14) {
    const sorted = [...rawContractors].sort((a, b) => b.totalAbs - a.totalAbs);
    const top13 = sorted.slice(0, 13);
    const rest = sorted.slice(13);
    const otherVals = {};
    for (const m of fy1Months) {
      otherVals[m.monthKey] = round2(rest.reduce((s, r) => s + (r.monthlyValues[m.monthKey] || 0), 0));
    }
    contractorRows = [
      ...top13,
      {
        id: "bud-con-14",
        name: "Other contractors",
        deliveryPct: 100,
        monthlyValues: otherVals,
        totalAbs: 0,
      },
    ];
  }

  // 5. Seed Other expenses from Outgoings!A126:R224 (excl. Recharged expenses & Total lines)
  const expenseRows = [];
  for (let r = 125; r <= 223; r++) {
    const row = outgGrid[r] || [];
    const name = String(row[0] || "").trim();
    if (!name) continue;
    if (/^recharged expenses|^total\b|^non-operating|^profit share/i.test(name) || isSystemManagedCommissionExpenseLabel(name)) continue;
    const delRaw = parseYear0Number(row[4]);
    const deliveryPct = round2(delRaw <= 1 && delRaw > 0 ? delRaw * 100 : delRaw);
    const monthlyValues = {};
    fy1Months.forEach((m, idx) => {
      monthlyValues[m.monthKey] = round2(parseYear0Number(row[6 + idx]));
    });
    expenseRows.push({
      id: `bud-exp-${expenseRows.length + 1}`,
      name,
      deliveryPct,
      monthlyValues,
    });
  }
  if (usePureRelReads && Array.isArray(inpBundle?.outgoingItems)) {
    for (const it of inpBundle.outgoingItems) {
      if (String(it?.section || "").trim().toLowerCase() !== "expense") continue;
      if (it?.sheet_row_num !== null && it?.sheet_row_num !== undefined) continue;
      const name = String(it?.name || "").trim();
      if (!name || /^recharged expenses|^total\b|^non-operating|^profit share/i.test(name) || isSystemManagedCommissionExpenseLabel(name)) continue;
      const delRaw = parseYear0Number(it?.delivery_pct);
      const deliveryPct = round2(delRaw <= 1 && delRaw > 0 ? delRaw * 100 : delRaw);
      const monthlyValues = {};
      fy1Months.forEach((m, idx) => {
        monthlyValues[m.monthKey] = round2(parseYear0Number(it?.monthly_ym_amounts?.[m.monthKey] ?? it?.monthly_amounts?.[String(6 + idx)]));
      });
      expenseRows.push({
        id: `bud-exp-${expenseRows.length + 1}`,
        name,
        deliveryPct,
        monthlyValues,
      });
    }
  }

  return {
    clientName: clientName || "",
    currency,
    isIncomeMode,
    isGpMethod,
    directCostsMode,
    startDateFormatted: formatDMmmYy(startDate),
    fy1Months: fy1Months.map((m) => ({
      col0: m.col0,
      colLetter: m.colLetter,
      monthKey: m.monthKey,
      shortLabel: m.shortLabel,
      isHistorical: histSet.has(m.monthKey),
    })),
    historicalMonthKeys,
    budgetFormulaParams,
    revenueRows,
    directCostRows,
    salaryRows,
    dividendRow,
    contractorRows,
    makingUpCosPct: 0, // Default to 0% per requirements
    expenseRows,
  };
}

/**
 * Saves the approved FY1 Budget back to Client!Budget while preserving formula cells.
 */
export async function saveBudgetSetupData({
  clientName,
  masterSheetId,
  fy1Months = [],
  historicalMonthKeys = [],
  revenueRows = /** @type {Record<string, any>} */ ({}),
  directCostRows = /** @type {Record<string, any>} */ ({}),
  salaryRows = [],
  dividendRow = /** @type {Record<string, any>} */ ({}),
  contractorRows = [],
  makingUpCosPct = 0,
  expenseRows = [],
}) {
  const cleanMasterId = resolveCleanId(masterSheetId);
  if (!cleanMasterId) throw new Error("Master workspace ID is required.");

  const sbCtx = await resolveSupabaseSheetContext({
    spreadsheetId: cleanMasterId,
    clientName: clientName || "",
  }).catch(() => null);
  const useDirectRel = Boolean(
    sbCtx?.clientId &&
    (sbCtx.phase9CalcMode === "pure_relational" ||
      sbCtx.gridStorageRetired ||
      isDirectRelationalWriteEnabled(sbCtx, "inputs"))
  );

  const histSet = new Set(historicalMonthKeys || []);
  const mCols = Array.from({ length: 12 }, (_, i) => {
    const rawKey = String(fy1Months?.[i]?.monthKey || "").trim();
    const safeKey = /^\d{4}-\d{2}$/.test(rawKey) ? rawKey : `m-${i}`;
    const colLetter = colIndexToLetter(7 + i);
    if (!/^[G-R]$/.test(colLetter)) {
      throw new Error("Invalid Budget month column offset.");
    }
    return {
      col0: 6 + i,
      colLetter,
      monthKey: safeKey,
    };
  });

  const fullSal = (salaryRows || []).slice(0, 300);
  const fullCons = (contractorRows || []).slice(0, 300);
  const fullExps = (expenseRows || []).slice(0, 300);
  const finalSal = fullSal.slice(0, 50);
  const finalCons = fullCons.slice(0, 14);
  const finalExps = fullExps.slice(0, 102);
  const mucRatio = Math.max(0, Math.min(100, parseYear0Number(makingUpCosPct))) / 100;

  if (useDirectRel && isSupabaseConfigured()) {
    const supabase = getSupabaseAdmin();
    const cleanClientId = resolveCleanId(sbCtx.clientSheetId || "") || `sb-client-${sbCtx.normalizedKey || sbCtx.clientId}`;
    const resolvedClientName = sbCtx.clientName || clientName || "";

    const [{ data: existingRows, error: exErr }, tki] = await Promise.all([
      fetchAllPagedRows(() =>
        supabase
          .from("pulse_budget_items")
          .select("*")
          .eq("client_id", sbCtx.clientId)
          .order("sheet_row_num", { ascending: true, nullsFirst: false })
          .order("sort_order", { ascending: true })
          .order("id", { ascending: true })
      ),
      loadTenantKeyInfo(sbCtx.clientId).catch(() => null),
    ]);
    if (exErr) throw new Error(`Failed loading Budget items: ${exErr.message}`);

    const byRow = new Map();
    const unpinnedBySection = { salary: [], contractor: [], expense: [] };
    const fy1StartKey = mCols[0]?.monthKey || "";
    for (const r of existingRows || []) {
      const rn = r.sheet_row_num === null || r.sheet_row_num === undefined ? NaN : Number(r.sheet_row_num);
      if (Number.isInteger(rn) && !byRow.has(rn)) {
        byRow.set(rn, r);
      } else if (!Number.isInteger(rn)) {
        const sec = String(r.section || "").trim().toLowerCase();
        const rFy = String(r.fy_start_ym || "").trim();
        if (
          Object.prototype.hasOwnProperty.call(unpinnedBySection, sec) &&
          (!rFy || !fy1StartKey || rFy === fy1StartKey)
        ) {
          unpinnedBySection[sec].push(r);
        }
      }
    }

    const headerGridRow = [];
    const tkiMonths = Array.isArray(tki?.fyCalendar?.months) ? tki.fyCalendar.months : [];
    const shiftYmYears = (ym, yrs) => {
      if (!/^\d{4}-\d{2}$/.test(String(ym || ""))) return "";
      const [y, m] = ym.split("-");
      return `${Number(y) + yrs}-${m}`;
    };
    const fy1MatchesTki = Boolean(mCols[0]?.monthKey && tkiMonths[0]?.ym === mCols[0].monthKey);
    for (let i = 0; i < 12; i++) {
      const fy1Ym = mCols[i]?.monthKey || tkiMonths[i]?.ym || "";
      headerGridRow[6 + i] = fy1Ym;
      headerGridRow[21 + i] = (fy1MatchesTki ? tkiMonths[12 + i]?.ym : shiftYmYears(fy1Ym, 1)) || tkiMonths[12 + i]?.ym || "";
      headerGridRow[36 + i] = (fy1MatchesTki ? tkiMonths[24 + i]?.ym : shiftYmYears(fy1Ym, 2)) || tkiMonths[24 + i]?.ym || "";
    }
    const ymLookup = buildClientHeaderYmLookups({
      rollups: {
        _budgetRollups: {
          rows: {
            "0": Object.fromEntries(
              headerGridRow.map((v, idx) => (v ? [String(idx), v] : null)).filter(Boolean)
            ),
          },
        },
      },
    }).Budget;
    for (let i = 0; i < 12; i++) {
      if (/^\d{4}-\d{2}$/.test(headerGridRow[6 + i])) {
        ymLookup.colToYm.set(6 + i, headerGridRow[6 + i]);
        ymLookup.ymToCol.set(headerGridRow[6 + i], 6 + i);
      }
      if (/^\d{4}-\d{2}$/.test(headerGridRow[21 + i])) {
        ymLookup.colToYm.set(21 + i, headerGridRow[21 + i]);
        if (!ymLookup.ymToCol.has(headerGridRow[21 + i])) ymLookup.ymToCol.set(headerGridRow[21 + i], 21 + i);
      }
      if (/^\d{4}-\d{2}$/.test(headerGridRow[36 + i])) {
        ymLookup.colToYm.set(36 + i, headerGridRow[36 + i]);
        if (!ymLookup.ymToCol.has(headerGridRow[36 + i])) ymLookup.ymToCol.set(headerGridRow[36 + i], 36 + i);
      }
    }

    const toUpsert = [];
    const toInsert = [];
    const toDeleteIds = [];
    const salaryParitySchemaReady = Boolean(
      (await checkBudgetSalaryParitySchemaStatus(supabase).catch(() => null))?.schemaReady
    );

    const stageRow = (
      rowNum,
      {
        existingRecord = undefined,
        section,
        sortOrder,
        defaultName = undefined,
        name = undefined,
        equivSalary = 0,
        startDate = "",
        endDate = "",
        deliveryPct = 0,
        makingUpCosPctVal = 0,
        monthlyPatch = {},
        clearFy1Blank = false,
        rawScalarsPatch = {},
      }
    ) => {
      const ex = existingRecord !== undefined ? existingRecord : (rowNum !== null ? byRow.get(rowNum) : null);
      const isPerFySec = section === "salary" || section === "contractor" || section === "expense";
      const nextRawScalars = { ...(ex?.raw_scalars || {}), ...rawScalarsPatch };
      let salaryCols = {};
      if (section === "salary") {
        const curSalFields = resolveBudgetSalaryFields(ex || {});
        const nextFte = curSalFields.fte > 0 ? curSalFields.fte : 1;
        const nextPension = curSalFields.hasPension;
        const nextFteSal = round2(equivSalary / nextFte);
        nextRawScalars._fteSalary = nextFteSal;
        nextRawScalars._fte = nextFte;
        nextRawScalars._pensionOptIn = nextPension;
        if (salaryParitySchemaReady) {
          salaryCols = { fte_salary: nextFteSal, fte: nextFte, pension_opt_in: nextPension };
        }
      } else if (salaryParitySchemaReady) {
        salaryCols = { fte_salary: ex?.fte_salary ?? null, fte: ex?.fte ?? 1, pension_opt_in: ex?.pension_opt_in ?? true };
      }
      const rawResolvedName = name ?? ex?.name ?? defaultName ?? "";
      const resolvedName = stripSheetTextEscape(rawResolvedName);
      if (!Object.prototype.hasOwnProperty.call(nextRawScalars, "0") && rawResolvedName) {
        nextRawScalars["0"] = sanitizeFormulaInput(String(rawResolvedName));
      }
      const nextMonthly = resolveSemanticMonthlyColMap_(ex, "monthly_ym_values", "monthly_values", ymLookup.ymToCol);
      const { customFormulas: nextFormulas, cellNotes: nextNotes } = hydrateEntityFormulasAndNotes_(ex, {
        entityType: "budget_item",
        ymLookup,
      });
      for (let i = 0; i < 12; i++) {
        const cKey = String(6 + i);
        const mk = mCols[i].monthKey;
        if (Object.prototype.hasOwnProperty.call(monthlyPatch, mk)) {
          const val = monthlyPatch[mk];
          if (val === "" || val === null || val === undefined) {
            delete nextMonthly[cKey];
          } else {
            nextMonthly[cKey] = val;
          }
          delete nextFormulas[cKey];
        } else if (clearFy1Blank) {
          delete nextMonthly[cKey];
          delete nextFormulas[cKey];
        }
      }
      const split = splitEntityFormulasAndNotes({
        entityType: "budget_item",
        record: {
          custom_formulas: nextFormulas,
          cell_notes: nextNotes,
          field_formulas: ex?.field_formulas,
          field_notes: ex?.field_notes,
        },
        tabName: "Budget",
        colToYm: ymLookup.colToYm,
      });
      const base = {
        client_id: sbCtx.clientId,
        client_name: resolvedClientName,
        section,
        sort_order: sortOrder,
        sheet_row_num: rowNum,
        ...(isPerFySec && mCols[0]?.monthKey ? { fy_start_ym: mCols[0].monthKey } : {}),
        name: resolvedName,
        equiv_salary: equivSalary,
        ...salaryCols,
        start_date: startDate,
        end_date: endDate,
        delivery_pct: deliveryPct,
        making_up_cos_pct: makingUpCosPctVal,
        monthly_values: nextMonthly,
        monthly_ym_values: mergePreservedOutOfWindowYmMap_(
          ex?.monthly_ym_values,
          convertColMapToYmMap(nextMonthly, ymLookup.colToYm),
          ymLookup.ymToCol
        ),
        fy_totals: ex?.fy_totals || {},
        raw_scalars: nextRawScalars,
        custom_formulas: nextFormulas,
        cell_notes: nextNotes,
        field_formulas: split.fieldFormulas,
        field_notes: split.fieldNotes,
      };
      if (ex?.id) toUpsert.push({ id: ex.id, ...base });
      else toInsert.push(base);
    };

    const buildObjMap = (obj) => {
      /** @type {Record<string, any>} */
      const out = {};
      mCols.forEach((m) => {
        out[m.monthKey] = round2(parseYear0Number(obj?.[m.monthKey]));
      });
      return out;
    };

    stageRow(5, { section: "revenue", sortOrder: 0, defaultName: "Confirmed", monthlyPatch: buildObjMap(revenueRows.confirmed) });
    stageRow(6, { section: "revenue", sortOrder: 1, defaultName: "Pipeline", monthlyPatch: buildObjMap(revenueRows.pipeline) });
    stageRow(7, { section: "revenue", sortOrder: 2, defaultName: "NB to find", monthlyPatch: buildObjMap(revenueRows.nbToFind) });

    stageRow(13, { section: "direct_cost", sortOrder: 0, defaultName: "Confirmed", monthlyPatch: buildObjMap(directCostRows.confirmed) });
    stageRow(14, { section: "direct_cost", sortOrder: 1, defaultName: "Pipeline", monthlyPatch: buildObjMap(directCostRows.pipeline) });
    stageRow(15, { section: "direct_cost", sortOrder: 2, defaultName: "NB to find", monthlyPatch: buildObjMap(directCostRows.nbToFind) });

    const salSlotCount = Math.max(50, fullSal.length);
    let salWrittenCount = 0;
    let salOverflowUsed = 0;
    for (let idx = 0; idx < salSlotCount; idx++) {
      const isPinnedSlot = idx < 50;
      const rowNum = isPinnedSlot ? 59 + idx : null;
      const existingOverflow = !isPinnedSlot ? unpinnedBySection.salary[idx - 50] || null : undefined;
      const s = fullSal[idx];
      if (!s || !String(s.name || "").trim()) {
        const ex = isPinnedSlot ? byRow.get(rowNum) : existingOverflow;
        if (ex?.id) toDeleteIds.push(ex.id);
        continue;
      }
      salWrittenCount++;
      if (!isPinnedSlot) salOverflowUsed = Math.max(salOverflowUsed, idx - 50 + 1);
      const cleanName = sanitizeFormulaInput(String(s.name || "").trim());
      const equivSalary = round2(parseYear0Number(s.equivSalary));
      const startRaw = String(s.startDate || "").trim();
      const endRaw = String(s.endDate || "").trim();
      const startFormatted = startRaw ? (toSheetDateFormat(startRaw) || sanitizeFormulaInput(startRaw)) : "";
      const endFormatted = endRaw ? (toSheetDateFormat(endRaw) || sanitizeFormulaInput(endRaw)) : "";
      const delRatio = Math.max(0, Math.min(100, parseYear0Number(s.deliveryPct))) / 100;
      const histPatch = {};
      for (const m of mCols) {
        if (histSet.has(m.monthKey)) {
          histPatch[m.monthKey] = round2(parseYear0Number(s.monthlyValues?.[m.monthKey]));
        }
      }
      stageRow(rowNum, {
        existingRecord: isPinnedSlot ? undefined : existingOverflow,
        section: "salary",
        sortOrder: idx,
        name: stripSheetTextEscape(cleanName),
        equivSalary,
        startDate: startFormatted,
        endDate: endFormatted,
        deliveryPct: delRatio,
        monthlyPatch: histPatch,
        clearFy1Blank: true,
        rawScalarsPatch: {
          "0": cleanName,
          "1": equivSalary,
          "2": startFormatted,
          "3": endFormatted,
          "4": delRatio,
        },
      });
    }
    for (let u = Math.max(0, fullSal.length - 50); u < unpinnedBySection.salary.length; u++) {
      if (unpinnedBySection.salary[u]?.id) toDeleteIds.push(unpinnedBySection.salary[u].id);
    }

    const divDelRatio = Math.max(0, Math.min(100, parseYear0Number(dividendRow?.deliveryPct))) / 100;
    stageRow(119, {
      section: "dividend",
      sortOrder: 0,
      defaultName: dividendRow?.name || "Div in lieu of salary",
      deliveryPct: divDelRatio,
      monthlyPatch: buildObjMap(dividendRow?.monthlyValues),
      rawScalarsPatch: { "4": divDelRatio },
    });

    const conSlotCount = Math.max(14, fullCons.length);
    let conWrittenCount = 0;
    for (let i = 0; i < conSlotCount; i++) {
      const isPinnedSlot = i < 14;
      const rowNum = isPinnedSlot ? 127 + i : null;
      const existingOverflow = !isPinnedSlot ? unpinnedBySection.contractor[i - 14] || null : undefined;
      const c = fullCons[i];
      if (!c || !String(c.name || "").trim()) {
        const ex = isPinnedSlot ? byRow.get(rowNum) : existingOverflow;
        if (ex?.id) toDeleteIds.push(ex.id);
        continue;
      }
      conWrittenCount++;
      const cleanName = sanitizeFormulaInput(String(c.name || "").trim());
      const delRatio = Math.max(0, Math.min(100, parseYear0Number(c.deliveryPct ?? 100))) / 100;
      const patch = {};
      mCols.forEach((m) => {
        const v = round2(parseYear0Number(c.monthlyValues?.[m.monthKey]));
        if (v !== 0) patch[m.monthKey] = v;
      });
      stageRow(rowNum, {
        existingRecord: isPinnedSlot ? undefined : existingOverflow,
        section: "contractor",
        sortOrder: i,
        name: stripSheetTextEscape(cleanName),
        deliveryPct: delRatio,
        monthlyPatch: patch,
        clearFy1Blank: true,
        rawScalarsPatch: { "0": cleanName, "4": delRatio },
      });
    }
    for (let u = Math.max(0, fullCons.length - 14); u < unpinnedBySection.contractor.length; u++) {
      if (unpinnedBySection.contractor[u]?.id) toDeleteIds.push(unpinnedBySection.contractor[u].id);
    }

    stageRow(142, {
      section: "making_up_cos",
      sortOrder: 0,
      defaultName: "Making up CoS",
      makingUpCosPctVal: mucRatio,
      rawScalarsPatch: { "1": mucRatio },
    });

    const expSlotCount = Math.max(102, fullExps.length);
    let expWrittenCount = 0;
    for (let i = 0; i < expSlotCount; i++) {
      const isPinnedSlot = i < 102;
      const rowNum = isPinnedSlot ? 150 + i : null;
      const existingOverflow = !isPinnedSlot ? unpinnedBySection.expense[i - 102] || null : undefined;
      const exItem = fullExps[i];
      if (!exItem || !String(exItem.name || "").trim()) {
        const ex = isPinnedSlot ? byRow.get(rowNum) : existingOverflow;
        if (ex?.id) toDeleteIds.push(ex.id);
        continue;
      }
      expWrittenCount++;
      const cleanName = sanitizeFormulaInput(String(exItem.name || "").trim());
      const delRatio = Math.max(0, Math.min(100, parseYear0Number(exItem.deliveryPct))) / 100;
      const patch = {};
      mCols.forEach((m) => {
        const v = round2(parseYear0Number(exItem.monthlyValues?.[m.monthKey]));
        if (v !== 0) patch[m.monthKey] = v;
      });
      stageRow(rowNum, {
        existingRecord: isPinnedSlot ? undefined : existingOverflow,
        section: "expense",
        sortOrder: i,
        name: stripSheetTextEscape(cleanName),
        deliveryPct: delRatio,
        monthlyPatch: patch,
        clearFy1Blank: true,
        rawScalarsPatch: { "0": cleanName, "4": delRatio },
      });
    }
    for (let u = Math.max(0, fullExps.length - 102); u < unpinnedBySection.expense.length; u++) {
      if (unpinnedBySection.expense[u]?.id) toDeleteIds.push(unpinnedBySection.expense[u].id);
    }

    if (toDeleteIds.length > 0) {
      const { error: delErr } = await supabase
        .from("pulse_budget_items")
        .delete()
        .eq("client_id", sbCtx.clientId)
        .in("id", toDeleteIds);
      if (delErr) throw new Error(`Failed deleting unused Budget rows: ${delErr.message}`);
    }
    if (toUpsert.length > 0) {
      const { error: upErr } = await supabase.from("pulse_budget_items").upsert(toUpsert, { onConflict: "id" });
      if (upErr) throw new Error(`Failed updating Budget items: ${upErr.message}`);
    }
    if (toInsert.length > 0) {
      const { error: insErr } = await supabase.from("pulse_budget_items").insert(toInsert);
      if (insErr) throw new Error(`Failed inserting Budget items: ${insErr.message}`);
    }

    await commitDirectRelationalProjectionToEngine_(sbCtx, ["Budget"], { deferComparisonRecompute: true });
    {
      const { data: nbRec } = await supabase
        .from("pulse_nb_to_find")
        .select("id, budget_rollups")
        .eq("client_id", sbCtx.clientId)
        .maybeSingle();
      if (nbRec?.id) {
        const nextRollups = {
          ...(nbRec.budget_rollups && typeof nbRec.budget_rollups === "object" ? nbRec.budget_rollups : {}),
          perFyListsEnabled: true,
        };
        const { error: nbUpdErr } = await supabase
          .from("pulse_nb_to_find")
          .update({ budget_rollups: nextRollups, updated_at: new Date().toISOString() })
          .eq("id", nbRec.id)
          .eq("client_id", sbCtx.clientId);
        if (nbUpdErr) {
          throw new Error(`pulse_nb_to_find budget_rollups update failed: ${nbUpdErr.message}`);
        }
      }
    }
    await invalidatePmaClientCache(cleanClientId, cleanMasterId, ["budget", "performance", "dashboard", "views", "all"]).catch(() => {});
    const createdFyLabel = deriveCalendarFyLabelFromMonths(fy1Months, "Opening FY");
    await logPmaActivity(null, {
      clientName: resolvedClientName,
      category: "SETUP",
      action: "BUDGET_CREATED",
      summary: `Created ${createdFyLabel} budget (${salWrittenCount} salary row(s), ${conWrittenCount} contractor(s), ${expWrittenCount} expense line(s), Making up CoS ${round2(makingUpCosPct)}%)`,
      details: { makingUpCosPct },
    }).catch(() => {});

    return {
      success: true,
      salariesWritten: salWrittenCount,
      contractorsWritten: conWrittenCount,
      expensesWritten: expWrittenCount,
    };
  }

  const sheets = await getSheetsClient();
  const kiResp = await withRetry(() =>
    sheets.spreadsheets.values.get({
      spreadsheetId: cleanMasterId,
      range: "KeyInfo!X28",
      valueRenderOption: "UNFORMATTED_VALUE",
    })
  );
  const cleanClientId = await resolveClientSheetIdFromMaster({
    clientName,
    masterSheetId: cleanMasterId,
    rawKeyInfoX28: kiResp.data?.values?.[0]?.[0] || "",
  });
  if (!cleanClientId) throw new Error("Client workspace sheet ID is not configured.");

  // 1. Revenue (R5..7) & Direct Costs (R13..15)
  const build12Row = (obj) => mCols.map((m) => round2(parseYear0Number(obj?.[m.monthKey])));
  /** @type {Array<{ range: string, values: any[][] }>} */
  const dataWrites = [
    {
      range: "Budget!G5:R7",
      values: [
        build12Row(revenueRows.confirmed),
        build12Row(revenueRows.pipeline),
        build12Row(revenueRows.nbToFind),
      ],
    },
    {
      range: "Budget!G13:R15",
      values: [
        build12Row(directCostRows.confirmed),
        build12Row(directCostRows.pipeline),
        build12Row(directCostRows.nbToFind),
      ],
    },
  ];

  // 2. Salaries Roster (Budget!A59:E108) & Monthly cells (Budget!G59:R108)
  // Historical checked months write static actuals; future months preserve live template formulas
  const salCount = 50; // Rows 59..108
  const salMetaRows = Array.from({ length: salCount }, (_, idx) => {
    const s = finalSal[idx];
    if (!s) return ["", 0, "", "", 1];
    const startRaw = String(s.startDate || "").trim();
    const endRaw = String(s.endDate || "").trim();
    const startFormatted = startRaw ? (toSheetDateFormat(startRaw) || sanitizeFormulaInput(startRaw)) : "";
    const endFormatted = endRaw ? (toSheetDateFormat(endRaw) || sanitizeFormulaInput(endRaw)) : "";
    return [
      sanitizeFormulaInput(String(s.name || "").trim()),
      round2(parseYear0Number(s.equivSalary)),
      startFormatted,
      endFormatted,
      Math.max(0, Math.min(100, parseYear0Number(s.deliveryPct))) / 100,
    ];
  });
  dataWrites.push({ range: "Budget!A59:E108", values: salMetaRows });

  /** @type {Array<Array<string | number>>} */
  const salMonthGrid = Array.from({ length: salCount }, (_, idx) => {
    const row1 = 59 + idx;
    const emp = finalSal[idx];
    return mCols.map((m) => {
      if (emp && histSet.has(m.monthKey)) {
        const val = round2(parseYear0Number(emp.monthlyValues?.[m.monthKey]));
        return val;
      }
      const cLet = m.colLetter;
      return `=if($B${row1}=0,"",if(AND($C${row1}<=${cLet}$1,OR($D${row1}>${cLet}$1,$D${row1}="")),$F${row1},""))`;
    });
  });
  dataWrites.push({ range: "Budget!G59:R108", values: salMonthGrid });

  // 3. Dividends (Budget!E119 & G119:R119)
  const divDelRatio = Math.max(0, Math.min(100, parseYear0Number(dividendRow?.deliveryPct))) / 100;
  dataWrites.push({ range: "Budget!E119", values: [[divDelRatio]] });
  dataWrites.push({
    range: "Budget!G119:R119",
    values: [build12Row(dividendRow?.monthlyValues)],
  });

  // 4. Contractors (Budget!R127..140: 14 slots)
  const conSlots = 14;
  const conNames = [];
  const conDels = [];
  const conMonths = [];
  for (let i = 0; i < conSlots; i++) {
    const c = finalCons[i];
    if (!c) {
      conNames.push([""]);
      conDels.push([1]);
      conMonths.push(Array(12).fill(""));
    } else {
      conNames.push([sanitizeFormulaInput(String(c.name || "").trim())]);
      conDels.push([Math.max(0, Math.min(100, parseYear0Number(c.deliveryPct ?? 100))) / 100]);
      conMonths.push(
        mCols.map((m) => {
          const v = round2(parseYear0Number(c.monthlyValues?.[m.monthKey]));
          return v === 0 ? "" : v;
        })
      );
    }
  }
  dataWrites.push({ range: "Budget!A127:A140", values: conNames });
  dataWrites.push({ range: "Budget!E127:E140", values: conDels });
  dataWrites.push({ range: "Budget!G127:R140", values: conMonths });

  // 5. Making up CoS (Budget!B142)
  dataWrites.push({ range: "Budget!B142", values: [[mucRatio]] });

  // 6. Other expenses (Budget!R150..251: 102 slots)
  const expSlots = 102; // Rows 150..251
  const expNames = [];
  const expDels = [];
  const expMonths = [];
  for (let i = 0; i < expSlots; i++) {
    const ex = finalExps[i];
    if (!ex) {
      expNames.push([""]);
      expDels.push([0]);
      expMonths.push(Array(12).fill(""));
    } else {
      expNames.push([sanitizeFormulaInput(String(ex.name || "").trim())]);
      expDels.push([Math.max(0, Math.min(100, parseYear0Number(ex.deliveryPct))) / 100]);
      expMonths.push(
        mCols.map((m) => {
          const v = round2(parseYear0Number(ex.monthlyValues?.[m.monthKey]));
          return v === 0 ? "" : v;
        })
      );
    }
  }
  dataWrites.push({ range: "Budget!A150:A251", values: expNames });
  dataWrites.push({ range: "Budget!E150:E251", values: expDels });
  dataWrites.push({ range: "Budget!G150:R251", values: expMonths });

  await withRetry(() =>
    sheets.spreadsheets.values.batchUpdate({
      spreadsheetId: cleanClientId,
      requestBody: {
        valueInputOption: "USER_ENTERED",
        data: dataWrites,
      },
    })
  );

  const flushCtx = await resolveSupabaseSheetContext({
    clientName: clientName || "",
    spreadsheetId: cleanClientId || cleanMasterId,
  }).catch(() => null);
  const flushTargetClient = flushCtx?.clientName || clientName || "";
  if (flushTargetClient) {
    await flushImmediateAndScheduleBackgroundClientRecomputes(sheets, flushTargetClient).catch(() => {});
  }
  await invalidatePmaClientCache(cleanClientId, cleanMasterId, ["budget", "performance", "dashboard", "views", "all"]).catch(() => {});

  const createdFyLabel = deriveCalendarFyLabelFromMonths(fy1Months, "Opening FY");
  await logPmaActivity(sheets, {
    clientName: clientName || "",
    category: "SETUP",
    action: "BUDGET_CREATED",
    summary: `Created ${createdFyLabel} budget (${finalSal.length} salary row(s), ${finalCons.length} contractor(s), ${finalExps.length} expense line(s), Making up CoS ${round2(makingUpCosPct)}%)`,
    details: { makingUpCosPct },
  }).catch(() => {});

  return {
    success: true,
    salariesWritten: finalSal.length,
    contractorsWritten: finalCons.length,
    expensesWritten: finalExps.length,
  };
}
