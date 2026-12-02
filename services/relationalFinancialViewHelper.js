/**
 * ============================================================================
 * PULSE PHASE 9B-1: RELATIONAL FINANCIAL VIEW HELPER
 * ============================================================================
 * Server-only helper serving typed KeyInfo settings, formatted/unformatted
 * 2D slices, and Sheets-compatible `rowData` directly from normalized SQL
 * tables (`tenant_key_info`, `pulse_financial_statements`, `pulse_vat_schedules`,
 * `pulse_cashflow_lines`, `pulse_year0_lines`, `pulse_cash_adjustments`,
 * `pulse_financial_configs`).
 *
 * Strictly zero Google Sheets API calls, zero Virtual Sheets Proxy calls,
 * zero `pulse_client_tab_blueprints` queries.
 * ============================================================================
 */

import { formatCellForDisplay } from "./gasRuntime/sheetValueUtils.js";
import { getSupabaseAdmin, isSupabaseConfigured } from "./supabaseClient.js";
import { loadTenantKeyInfo, kpiColourRulesTo18SlotArray, PROTOTYPE_KEYS } from "./tenantKeyInfoService.js";
import {
  preloadClientRelationalFinancialsBundle,
  reconstructRelationalFinancialTabFromBundle,
} from "./relationalFinancialsService.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: relationalFinancialViewHelper.js must never run in browser code.");
}

const CASH_GRAY_ROWS = new Set([6, 8, 10, 12, 14, 16, 19, 21, 24, 26, 28, 29, 35]);
const CASH_CREAM_R18_60_COLS = new Set([2, 9, 10, 31, 32, 33, 34, 35, 36]);
const CASH_CREAM_R20_COLS = new Set([19, 20, 23, 25]);
const CASH_CREAM_R62_COLS = new Set([2, 19, 20]);

function getCashEffectiveFormat_(r0, c0) {
  const isBold =
    r0 === 0 ||
    r0 === 3 ||
    r0 === 33 ||
    r0 === 44 ||
    r0 === 75 ||
    (c0 === 0 && (r0 === 1 || r0 === 35 || r0 === 42));

  let bg = { red: 1, green: 1, blue: 1 };
  if (r0 === 0 && c0 <= 36) {
    bg = { red: 56 / 255, green: 118 / 255, blue: 29 / 255 };
  } else if ((r0 === 33 || r0 === 75) && c0 <= 36) {
    bg = { red: 207 / 255, green: 226 / 255, blue: 243 / 255 };
  } else if (CASH_GRAY_ROWS.has(r0) && c0 >= 1 && c0 <= 36) {
    bg = { red: 239 / 255, green: 239 / 255, blue: 239 / 255 };
  } else if (r0 === 3) {
    if (c0 === 1) bg = { red: 1, green: 1, blue: 0 };
    else if (c0 === 10 || c0 === 11) bg = { red: 234 / 255, green: 209 / 255, blue: 220 / 255 };
  } else if ((r0 === 7 || r0 === 11 || r0 === 15) && c0 === 1) {
    bg = { red: 1, green: 1, blue: 0 };
  } else if (r0 === 18 || r0 === 60) {
    if (c0 === 1) bg = { red: 1, green: 1, blue: 0 };
    else if (CASH_CREAM_R18_60_COLS.has(c0)) bg = { red: 1, green: 242 / 255, blue: 204 / 255 };
  } else if (r0 === 20) {
    if (c0 === 1 || c0 === 2) bg = { red: 1, green: 1, blue: 0 };
    else if (CASH_CREAM_R20_COLS.has(c0)) bg = { red: 1, green: 242 / 255, blue: 204 / 255 };
  } else if (r0 === 44 && (c0 === 1 || c0 === 10 || c0 === 11)) {
    bg = { red: 234 / 255, green: 209 / 255, blue: 220 / 255 };
  } else if (r0 === 62) {
    if (c0 === 1) bg = { red: 1, green: 1, blue: 0 };
    else if (CASH_CREAM_R62_COLS.has(c0)) bg = { red: 1, green: 242 / 255, blue: 204 / 255 };
  }

  return {
    backgroundColor: bg,
    textFormat: { bold: isBold },
  };
}

function parseBoolYes_(v, fallback = false) {
  const s = String(v ?? "").trim().toLowerCase();
  if (!s) return fallback;
  return s === "yes" || s === "true" || s === "1";
}

function parseNumOrDefault_(v, fallback = 0) {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  const cleaned = String(v ?? "").replace(/[£$€,\s%]/g, "");
  if (!cleaned) return fallback;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Determines whether a request can read views & KeyInfo purely from relational SQL tables.
 */
export function canUseRelationalFinancialViewReads(sbCtx, forceMode = null) {
  if (!sbCtx?.clientId) return false;
  if (forceMode === "grid") return false;
  if (forceMode === "relational") return true;
  return Boolean(
    sbCtx.clientMode === "supabase" &&
      sbCtx.financialsMode === "relational" &&
      sbCtx.financialsReadMode === "relational"
  );
}

/**
 * Fetches paginated rows from `pulse_cash_adjustments` for Cash notes/formulas overlay.
 */
export async function fetchPaginatedCashAdjustments(clientId) {
  if (!clientId || !isSupabaseConfigured()) return [];
  const supabase = getSupabaseAdmin();
  if (!supabase) return [];
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase
      .from("pulse_cash_adjustments")
      .select(
        "sheet_row_num, sheet_col_idx, section_key, semantic_line_key, line_key, period_ym, raw_value, numeric_value, formula, semantic_formula, cell_note"
      )
      .eq("client_id", clientId)
      .order("id", { ascending: true })
      .range(from, from + 999);
    if (error) return rows;
    if (Array.isArray(data) && data.length > 0) rows.push(...data);
    if (!Array.isArray(data) || data.length < 1000) break;
  }
  return rows;
}

/**
 * Loads normalized typed KeyInfo settings from `tenant_key_info` + `pulse_financial_configs`,
 * avoiding all 2D proxy calls (`KeyInfo!B15`, `KeyInfo!D8`, `KeyInfo!C4:D5`, etc.).
 */
export async function loadRelationalKeyInfoContext(
  sbCtx,
  { preloadedFinBundle = null, bypassCache = false } = {}
) {
  if (!sbCtx?.clientId) return null;

  const [tki, finBundle] = await Promise.all([
    loadTenantKeyInfo(sbCtx.clientId, { bypassCache }).catch(() => null),
    preloadedFinBundle
      ? Promise.resolve(preloadedFinBundle)
      : preloadClientRelationalFinancialsBundle(sbCtx, { source: "db", includeFormulas: false }).catch(() => null),
  ]);

  const clientKeyInfoGrid = Array.isArray(finBundle?.config?.client_key_info_grid)
    ? finBundle.config.client_key_info_grid
    : [];

  const gridStr = (r1, c0) => {
    const v = clientKeyInfoGrid?.[r1 - 1]?.[c0];
    return v === undefined || v === null ? "" : String(v).trim();
  };
  const gridColList = (c0, startR1, endR1) => {
    const out = [];
    for (let r1 = startR1; r1 <= endR1; r1++) {
      const s = gridStr(r1, c0);
      if (s) out.push(s);
    }
    return out;
  };

  const revenueFocus = String(tki?.revenue_or_income_mode || gridStr(15, 1) || "Revenue").trim();
  const rawDcMode = String(tki?.direct_costs_mode || gridStr(8, 3) || "Contractors").trim();
  const directCostsMode =
    revenueFocus.toLowerCase() === "income"
      ? "Pass-through"
      : rawDcMode === "Pass-through"
        ? "Pass-through"
        : "Contractors";

  const rawCurrency = String(
    tki?.currency_symbol ||
      gridStr(4, 3) ||
      (gridStr(4, 2) && gridStr(4, 2) !== "Tracker currency" ? gridStr(4, 2) : "") ||
      "£"
  ).trim() || "£";
  const currencyUpper = rawCurrency.toUpperCase();
  const currencySymbol =
    currencyUpper === "EUR" || rawCurrency === "€"
      ? "€"
      : currencyUpper === "GBP" || rawCurrency === "£"
        ? "£"
        : currencyUpper === "USD" || rawCurrency === "$"
          ? "$"
          : rawCurrency;

  const thousandsSeparator =
    String(
      tki?.thousands_separator ||
        gridStr(5, 3) ||
        (gridStr(5, 2) && gridStr(5, 2) !== "Thous. separator" ? gridStr(5, 2) : "") ||
        ""
    ).trim() || (currencySymbol === "€" ? "." : ",");

  const currencyRawB17 = String(gridStr(17, 1) || tki?.currency_symbol || tki?.primary_currency || "GBP").trim() || "GBP";

  const bankAccounts =
    Array.isArray(tki?.bank_account_details) && tki.bank_account_details.length > 0
      ? tki.bank_account_details
          .filter((b) => b?.name && !String(b.name).endsWith(":") && !String(b.name).toLowerCase().includes("non-cash"))
          .map((b) => ({ name: String(b.name).trim(), accountId: String(b.id || "").trim() }))
      : (() => {
          const out = [];
          for (let r1 = 12; r1 <= 21; r1++) {
            const name = gridStr(r1, 7);
            const id = gridStr(r1, 8);
            if (!name || name.endsWith(":") || name.toLowerCase().includes("non-cash")) continue;
            out.push({ name, accountId: id });
          }
          return out;
        })();

  const kpiRules = kpiColourRulesTo18SlotArray(tki?.kpi_colour_rules);
  const thresholdsRaw = Array.from({ length: 18 }, (_, i) => {
    const gridV = gridStr(123 + i, 1);
    if (gridV !== "") return gridV;
    const kv = kpiRules[i];
    return kv !== undefined && kv !== null ? String(kv) : "";
  });

  const portalFeatureFlags = tki?.portal_feature_flags && typeof tki.portal_feature_flags === "object"
    ? tki.portal_feature_flags
    : {};

  const leadSources =
    Array.isArray(tki?.lead_sources) && tki.lead_sources.length > 0
      ? tki.lead_sources
      : gridColList(6, 32, 75);
  const c23ProductLines = gridColList(2, 23, 26);
  const productLines =
    c23ProductLines.length > 0
      ? c23ProductLines
      : Array.isArray(tki?.product_lines) && tki.product_lines.length > 0
        ? tki.product_lines
        : [];

  const f11ProfitPctRaw = gridStr(11, 5);
  const f12ProfitSwitch = gridStr(12, 5) || String(tki?.profit_share_accrual || "").trim();
  const f12Val = f12ProfitSwitch || (Number(tki?.profit_share_pct || 0) > 0 ? "Yes" : "");

  return {
    tki,
    finBundle,
    clientKeyInfoGrid,
    tabMeta: finBundle?.config?.tab_meta || {},
    version: String(tki?.key_info_extra?.templateVersion || gridStr(1, 0) || "").trim(),
    revenueFocus,
    directCostsMode,
    currencySymbol,
    thousandsSeparator,
    currencyRawB17,
    vatQuarters: String(tki?.vat_quarters || gridStr(6, 1) || "Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec").trim(),
    vatRate:
      typeof tki?.vat_rate === "number" && Number.isFinite(tki.vat_rate)
        ? tki.vat_rate
        : parseNumOrDefault_(gridStr(9, 1), 0.2),
    vatScheme: String(tki?.vat_payment_scheme || gridStr(8, 1) || "Accrual").trim(),
    taxPaymentMethod: String(tki?.tax_payment_method || gridStr(10, 1) || "Standard").trim(),
    contractorsMethod: String(tki?.cashflow_contractors_method || gridStr(20, 1) || "Notes metadata").trim(),
    accountingTool: String(tki?.accounting_tool || gridStr(4, 16) || "None").trim(),
    crmTool: String(tki?.crm_tool || gridStr(8, 16) || "None").trim(),
    crmDrives: String(tki?.crm_drives || gridStr(9, 16) || "NA").trim(),
    productLines,
    leadSources,
    noEndDateRetainerMonths:
      parseInt(String(tki?.no_end_date_retainer_months || gridStr(18, 3) || "18"), 10) || 18,
    jobCostingStyle: String(tki?.job_costing_style || gridStr(11, 3) || "Standard").trim(),
    standardChargeOutRate:
      typeof tki?.standard_charge_out_rate === "number" && Number.isFinite(tki.standard_charge_out_rate)
        ? tki.standard_charge_out_rate
        : parseNumOrDefault_(gridStr(12, 3), 0),
    contractorDayRate:
      typeof tki?.contractor_day_rate === "number" && Number.isFinite(tki.contractor_day_rate)
        ? tki.contractor_day_rate
        : parseNumOrDefault_(gridStr(13, 3), 0),
    splitMethod: String(tki?.revenue_spread_method || gridStr(15, 3) || "EvenByMonth").trim(),
    splitEnabled:
      typeof tki?.uneven_split === "string" && tki.uneven_split.trim()
        ? parseBoolYes_(tki.uneven_split)
        : parseBoolYes_(gridStr(16, 3)),
    retainerDur: String(gridStr(18, 5) || tki?.tolerance_rules?.retainerDurationRounding || "Raw date rounding").trim(),
    externalSheetLinkingEnabled:
      typeof tki?.external_sheet_linking === "string" && tki.external_sheet_linking.trim()
        ? parseBoolYes_(tki.external_sheet_linking)
        : typeof tki?.external_sheet_linking === "boolean"
          ? tki.external_sheet_linking
          : parseBoolYes_(gridStr(3, 8)),
    profitSharePctRaw: f11ProfitPctRaw || (tki?.profit_share_pct != null ? `${Math.round(Number(tki.profit_share_pct) * 100)}%` : ""),
    profitShareSwitch: f12Val,
    reconSheetUrl: String(gridStr(1, 6) || sbCtx.reconSheetId || "").trim(),
    bankAccounts,
    thresholdsRaw,
    portalFeatureFlags,
    keyInfoRulesAndFlags: [
      ...thresholdsRaw,
      "", // B141
      "", // B142
      portalFeatureFlags.showStaffCostsRatio || gridStr(143, 1) || "Yes",
      portalFeatureFlags.showCashMenu || gridStr(144, 1) || "Yes",
      portalFeatureFlags.showBudget || gridStr(145, 1) || "Yes",
      portalFeatureFlags.showCashflowChart || gridStr(146, 1) || "Yes",
      portalFeatureFlags.showLast12MonthsChart || gridStr(147, 1) || "Yes",
      portalFeatureFlags.showTrendlines || gridStr(148, 1) || "Yes",
    ],
  };
}

/**
 * Overlays `pulse_cash_adjustments` formulas/notes onto a reconstructed Cash tab record.
 */
function overlayCashAdjustmentsOnRecord_(tabRec, cashAdjustments = []) {
  if (!tabRec || !Array.isArray(cashAdjustments) || cashAdjustments.length === 0) return tabRec;
  const notesGrid = { ...(tabRec.notes_grid || {}) };
  const formulasGrid = Array.isArray(tabRec.formulas_grid)
    ? tabRec.formulas_grid.map((r) => (Array.isArray(r) ? [...r] : []))
    : [];

  for (const adj of cashAdjustments) {
    const r0 = Number(adj?.sheet_row_num) - 1;
    const c0 = Number(adj?.sheet_col_idx);
    if (!Number.isInteger(r0) || r0 < 0 || !Number.isInteger(c0) || c0 < 0) continue;
    const key = `${r0}:${c0}`;
    if (adj.cell_note) {
      notesGrid[key] = String(adj.cell_note);
    }
    const f = String(adj.formula || "").trim();
    if (f.startsWith("=")) {
      while (formulasGrid.length <= r0) formulasGrid.push([]);
      formulasGrid[r0][c0] = f;
    }
  }

  return {
    ...tabRec,
    formulas_grid: formulasGrid,
    notes_grid: notesGrid,
  };
}

/**
 * Loads reconstructed financial tab records (`Dashboard`, `Performance`, `Year0Data`, `VAT`, `Cash`, `KeyInfo`)
 * strictly from relational bundles.
 */
export async function loadRelationalFinancialGrids(
  sbCtx,
  tabNames = [],
  { includeFormulas = false, includeCashAdjustments = false, preloadedFinBundle = null } = {}
) {
  if (!sbCtx?.clientId) return { bundle: null, tabs: {} };

  const wantsCash = tabNames.includes("Cash");
  const [bundle, cashAdjustments] = await Promise.all([
    preloadedFinBundle
      ? Promise.resolve(preloadedFinBundle)
      : preloadClientRelationalFinancialsBundle(sbCtx, {
          source: "db",
          includeFormulas: Boolean(includeFormulas),
        }),
    wantsCash && includeCashAdjustments
      ? fetchPaginatedCashAdjustments(sbCtx.clientId)
      : Promise.resolve(null),
  ]);

  const tabs = {};
  for (const tabName of tabNames) {
    if (!tabName || PROTOTYPE_KEYS.has(tabName)) continue;
    let rec = reconstructRelationalFinancialTabFromBundle(bundle, tabName, {
      includeFormulas: Boolean(includeFormulas),
    });
    if (rec && tabName === "Cash" && Array.isArray(cashAdjustments)) {
      rec = overlayCashAdjustmentsOnRecord_(rec, cashAdjustments);
    }
    if (rec) tabs[tabName] = rec;
  }

  return { bundle, tabs, cashAdjustments };
}

/**
 * Slices a rectangular 2D value array (`FORMATTED_VALUE` or `UNFORMATTED_VALUE`)
 * from a reconstructed financial tab record.
 */
export function sliceFinancialTabValues(
  tabRec,
  tabName,
  { startRow0 = 0, endRow0 = null, startCol0 = 0, endCol0 = null, formatted = true } = {}
) {
  const srcGrid = tabRec?.values_grid || [];
  const notesGrid = tabRec?.notes_grid || {};
  const maxR = endRow0 !== null && endRow0 !== undefined ? Math.min(endRow0, srcGrid.length - 1) : srcGrid.length - 1;
  const out = [];

  for (let r = startRow0; r <= maxR; r++) {
    const srcRow = Array.isArray(srcGrid[r]) ? srcGrid[r] : [];
    const maxC = endCol0 !== null && endCol0 !== undefined ? endCol0 : Math.max(srcRow.length - 1, 0);
    const rowOut = [];
    for (let c = startCol0; c <= maxC; c++) {
      const val = c < srcRow.length ? srcRow[c] : undefined;
      if (val === undefined || val === null) {
        rowOut.push("");
      } else if (!formatted) {
        rowOut.push(val);
      } else {
        const disp = formatCellForDisplay("client", tabName, r, c, val, srcGrid, notesGrid);
        rowOut.push(disp !== "" ? disp : val === "" ? "" : String(val));
      }
    }
    // Match Google Sheets trailing empty cell trimming per row
    let lastNonEmpty = rowOut.length - 1;
    while (lastNonEmpty >= 0 && (rowOut[lastNonEmpty] === "" || rowOut[lastNonEmpty] === null || rowOut[lastNonEmpty] === undefined)) {
      lastNonEmpty--;
    }
    out.push(lastNonEmpty >= 0 ? rowOut.slice(0, lastNonEmpty + 1) : []);
  }
  return out;
}

/**
 * Builds Sheets API `spreadsheets.get` `rowData` array for a relational financial tab
 * (`Cash`, `Dashboard`, `Performance`, `KeyInfo`), preserving formatting, shading & notes.
 */
export function buildFinancialSheetRowData(
  tabRec,
  tabName,
  { startRow0 = 0, endRow0 = null, startCol0 = 0, endCol0 = null, includeFormulas = false } = {}
) {
  const valuesGrid = tabRec?.values_grid || [];
  const formulasGrid = includeFormulas ? tabRec?.formulas_grid || valuesGrid : valuesGrid;
  const notesGrid = tabRec?.notes_grid || {};

  let maxNoteRowCount = 0;
  const noteMaxColCountByRow = new Map();
  for (const nKey of Object.keys(notesGrid)) {
    if (!nKey || nKey.startsWith("__")) continue;
    const colonIdx = nKey.indexOf(":");
    if (colonIdx <= 0) continue;
    const nr = parseInt(nKey.slice(0, colonIdx), 10);
    const nc = parseInt(nKey.slice(colonIdx + 1), 10);
    if (Number.isNaN(nr) || Number.isNaN(nc)) continue;
    if (nr >= startRow0 && (endRow0 == null || nr <= endRow0) && nc >= startCol0 && (endCol0 == null || nc <= endCol0)) {
      const rOff = nr - startRow0;
      const cCnt = nc - startCol0 + 1;
      if (rOff + 1 > maxNoteRowCount) maxNoteRowCount = rOff + 1;
      if (cCnt > (noteMaxColCountByRow.get(rOff) || 0)) noteMaxColCountByRow.set(rOff, cCnt);
    }
  }

  const maxDataRow = endRow0 != null ? Math.min(endRow0, valuesGrid.length - 1) : valuesGrid.length - 1;
  const slicedRowCount = Math.max(0, maxDataRow - startRow0 + 1);
  const rowCount = Math.max(
    slicedRowCount,
    maxNoteRowCount,
    tabName === "Cash" && endRow0 != null ? Math.min(76, endRow0 + 1) - startRow0 : 0
  );

  const rowData = [];
  for (let rOffset = 0; rOffset < rowCount; rOffset++) {
    const absR = startRow0 + rOffset;
    const rArr = absR < valuesGrid.length && Array.isArray(valuesGrid[absR]) ? valuesGrid[absR] : [];
    const fArr = absR < formulasGrid.length && Array.isArray(formulasGrid[absR]) ? formulasGrid[absR] : [];
    const rLen = Math.max(0, (endCol0 != null ? Math.min(endCol0 + 1, rArr.length) : rArr.length) - startCol0);
    const fLen = Math.max(0, (endCol0 != null ? Math.min(endCol0 + 1, fArr.length) : fArr.length) - startCol0);
    const colCount = Math.max(
      rLen,
      fLen,
      noteMaxColCountByRow.get(rOffset) || 0,
      tabName === "Cash" && endCol0 != null ? Math.min(37, endCol0 + 1) - startCol0 : 0
    );

    const values = [];
    for (let cOffset = 0; cOffset < colCount; cOffset++) {
      const absC = startCol0 + cOffset;
      const cellVal = absC < rArr.length ? rArr[absC] : undefined;
      const strVal = cellVal == null ? "" : String(cellVal);
      const dispVal = formatCellForDisplay("client", tabName, absR, absC, cellVal, valuesGrid, notesGrid);
      const formRaw = absC < fArr.length ? fArr[absC] : cellVal;
      const formVal = formRaw == null ? strVal : String(formRaw);
      const numClean = typeof cellVal === "number" ? cellVal : parseFloat(strVal.replace(/[£$€,\s]/g, ""));
      const isNumeric =
        typeof cellVal === "number" ||
        (strVal !== "" && !Number.isNaN(numClean) && /^[-+]?[£$€]?\s*[\d,]+(\.\d+)?%?$/.test(strVal.trim()));
      const noteKey = `${absR}:${absC}`;
      const noteStr = notesGrid[noteKey] || "";
      const baseEffFmt =
        tabName === "Cash"
          ? getCashEffectiveFormat_(absR, absC)
          : { backgroundColor: { red: 1, green: 1, blue: 1 } };
      const savedBg = notesGrid.__bg_colors?.[noteKey];
      const effFmt = savedBg ? { ...baseEffFmt, backgroundColor: savedBg } : baseEffFmt;
      const cellObj = {
        effectiveValue: isNumeric ? { numberValue: numClean } : { stringValue: strVal },
        userEnteredValue: formVal.startsWith("=")
          ? { formulaValue: formVal }
          : isNumeric
            ? { numberValue: numClean }
            : { stringValue: strVal },
        note: noteStr,
        effectiveFormat: effFmt,
      };
      if (dispVal !== "") {
        cellObj.formattedValue = dispVal;
      }
      values.push(cellObj);
    }
    rowData.push({ values });
  }

  return rowData;
}
