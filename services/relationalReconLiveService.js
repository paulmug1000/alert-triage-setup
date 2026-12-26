/**
 * ============================================================================
 * LIVE RELATIONAL CASHFLOW RECON HYDRATION SERVICE
 * ============================================================================
 * Dynamically evaluates the Google Recon Sheet `Template` formula regions
 * (`U20:X65` comparisons, `Z5:AR104` revenue breakdown, `AT5:BL44` contractors
 * breakdown, `AT49:BK88` direct costs breakdown) directly from normalized
 * relational tables (`Cash`, `Salaries`, `pulse_jobs`, `pulse_job_invoices`,
 * `pulse_job_expenses`, `pulse_retainer_periods`, `pulse_contractor_entries`,
 * `pulse_outgoing_items`, `tenant_key_info`).
 *
 * Strictly server-only, zero Google Sheets API calls, zero 2D proxy calls.
 * ============================================================================
 */

import { computeFyCalendar, loadTenantKeyInfo } from "./tenantKeyInfoService.js";
import {
  computeJobVectors,
  computeContractorCashScheduleFromEntries,
  parseDateToExcelSerial,
  utcYmdToSerial,
  daysInUtcMonth,
} from "./calcEngine/jobVectors.js";
import { loadRelationalFinancialGrids } from "./relationalFinancialViewHelper.js";
import { preloadClientRelationalInputsBundle } from "./relationalInputsService.js";
import { preloadClientRelationalJobsBundle } from "./relationalJobsService.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: relationalReconLiveService.js must never run in browser code.");
}

const MAX_REVENUE_BREAKDOWN_ROWS = 100; // Z5:AR104 (r0 = 4..103)
const MAX_CONTRACTOR_BREAKDOWN_ROWS = 40; // AT5:BL44 (r0 = 4..43)
const MAX_DIRECT_COST_BREAKDOWN_ROWS = 40; // AT49:BK88 (r0 = 48..87)

const CANONICAL_REVENUE_HEADERS = [
  "Date", "Payee", "Particulars", "Reference", "Out", "In", "Matched?", "Manual",
  "",
  "Client", "Job", "Type", "Ref", "Amount", "Exp date", "Status", "Row", "Matched?", "Manual",
];
const CANONICAL_CONTRACTORS_HEADERS = [
  "Date", "Payee", "Particulars", "Reference", "Out", "In", "Matched?", "Manual",
  "",
  "Client", "Job", "Description", "Ref", "Amount", "Pay date", "Status", "Row", "Matched?", "Manual",
];
const CANONICAL_DIRECT_COSTS_HEADERS = [
  "Date", "Payee", "Particulars", "Reference", "Out", "In", "Matched?", "Manual",
  "",
  "Client", "Job", "Type", "Ref", "Amount", "Exp date", "Status", "Row", "Matched?",
];

const CANONICAL_COMPARISON_SEED_ROWS = [
  [20, 22, "Cashflow"],
  [20, 23, "Above"],
  [21, 20, "Revenue:"],
  [24, 20, "Salaries total:"],
  [27, 21, "Payroll"],
  [29, 21, "PAYE"],
  [31, 21, "Pension"],
  [34, 20, "Dividends:"],
  [37, 20, "Contractors total:"],
  [40, 20, "Direct costs total:"],
  [43, 20, "Other expenses:"],
  [46, 20, "Corporation tax:"],
  [49, 20, "VAT:"],
  [52, 20, "Corp tax + VAT:"],
  [53, 20, "(Compared to Transfer amount)"],
  [55, 20, "Third party + contractors:"],
  [58, 20, "Non-operating income:"],
  [61, 20, "Non-operating expenses:"],
  [63, 20, "Other:"],
];

function str_(v) {
  return v === undefined || v === null ? "" : String(v).trim();
}

function num_(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  if (v === undefined || v === null || v === "") return 0;
  const cleaned = String(v).replace(/[£$€,\s]/g, "");
  const n = parseFloat(cleaned);
  return Number.isFinite(n) ? n : 0;
}

function round2_(v) {
  const r = Math.round((Number(v) || 0) * 100) / 100;
  return Object.is(r, -0) || r === 0 ? 0 : r;
}

function ensureGridCell_(grid, r0, c0) {
  while (grid.length <= r0) grid.push([]);
  if (!Array.isArray(grid[r0])) grid[r0] = [];
  while (grid[r0].length <= c0) grid[r0].push("");
}

function setGridCell_(grid, r0, c0, val) {
  ensureGridCell_(grid, r0, c0);
  grid[r0][c0] = val === undefined || val === null ? "" : val;
}

/**
 * Parses a 4-digit `YYMM` Recon month key (e.g. `"2611"`) into UTC Excel serial bounds.
 */
export function parseReconMonthKeyToDateRange(monthKey) {
  const clean = str_(monthKey);
  if (!/^\d{4}$/.test(clean)) return null;
  const year = 2000 + parseInt(clean.slice(0, 2), 10);
  const month1 = parseInt(clean.slice(2, 4), 10);
  if (month1 < 1 || month1 > 12) return null;
  const startSerial = utcYmdToSerial(year, month1, 1);
  const endSerial = utcYmdToSerial(year, month1, daysInUtcMonth(year, month1));
  return {
    monthKey: clean,
    year,
    month1,
    month0: month1 - 1,
    ym: `${year}-${String(month1).padStart(2, "0")}`,
    startSerial,
    endSerial,
  };
}

/**
 * Returns true if a parsed or string A1 range overlaps the dynamically hydrated
 * Recon sheet regions (`U20:X65` or `Z4:BL104`). Ranges touching only `A3:Q`,
 * `U3:X17`, `CD:CN`, `CR1:CR2`, `CZ:DA`, `DA1`, `KeyInfo`, or `PLAdds` return false.
 */
export function rangeTouchesLiveReconOverlay_(rangeOrParsed) {
  if (!rangeOrParsed) return true;
  if (typeof rangeOrParsed === "object") {
    const sR = Number.isInteger(rangeOrParsed.startRow0) ? rangeOrParsed.startRow0 : 0;
    const eR = rangeOrParsed.endRow0 === null || rangeOrParsed.endRow0 === undefined ? null : Number(rangeOrParsed.endRow0);
    const sC = Number.isInteger(rangeOrParsed.startCol0) ? rangeOrParsed.startCol0 : 0;
    const eC = rangeOrParsed.endCol0 === null || rangeOrParsed.endCol0 === undefined ? null : Number(rangeOrParsed.endCol0);

    const touchesComp =
      (eC === null || eC >= 20) &&
      sC <= 23 &&
      (eR === null || eR >= 19) &&
      sR <= 64;
    const touchesBreakdowns =
      (eC === null || eC >= 25) &&
      sC <= 63 &&
      (eR === null || eR >= 3) &&
      sR <= 103;
    return touchesComp || touchesBreakdowns;
  }
  const s = str_(rangeOrParsed);
  if (!s) return true;
  if (!s.includes("!")) return true;
  return /\b([U-X](?:[2-5]\d|6[0-5]|[1-9]\d{2,}|:)|[Z](?:\d+|:)|A[A-Z](?:\d+|:)|B[A-L](?:\d+|:))/i.test(s);
}

/**
 * Clears stale Template transaction/comparison/breakdown snapshot values from a cloned
 * `Template` grid when provisioning a brand-new `YYMM` period, preserving labels and headers.
 */
export function sanitizeReconTemplateCloneGrid(grid, monthKey) {
  if (!Array.isArray(grid)) return grid;
  const rangeInfo = parseReconMonthKeyToDateRange(monthKey);
  if (rangeInfo) {
    setGridCell_(grid, 0, 0, rangeInfo.startSerial);
  }

  // Clear any leftover Template bank txns (A3:Q) and unreconciled items (CD4:CN, CP)
  for (let r0 = 2; r0 < grid.length; r0++) {
    const row = grid[r0];
    if (!Array.isArray(row)) continue;
    for (let c = 0; c <= 16 && c < row.length; c++) {
      row[c] = "";
    }
    if (r0 >= 3) {
      for (let c = 81; c <= 93 && c < row.length; c++) {
        row[c] = "";
      }
    }
  }

  // Reset comparison numeric/error cells W/X (c = 22..23) for U22:X65 (r0 = 21..64)
  for (let r0 = 21; r0 <= 64 && r0 < grid.length; r0++) {
    const row = grid[r0];
    if (!Array.isArray(row)) continue;
    const hasLabel = str_(row[20]) !== "" || str_(row[21]) !== "";
    if (hasLabel) {
      if (row.length > 22 && row[22] !== "") row[22] = 0;
      if (row.length > 23 && row[23] !== "") row[23] = 0;
    } else if (row.length > 23 && row[23] !== "") {
      row[23] = 0;
    }
  }

  // Clear Revenue breakdown rows Z5:AR104 (r0 = 4..103, c = 25..43)
  for (let r0 = 4; r0 <= 103 && r0 < grid.length; r0++) {
    const row = grid[r0];
    if (!Array.isArray(row)) continue;
    for (let c = 25; c <= 43 && c < row.length; c++) {
      row[c] = "";
    }
  }

  // Clear Contractors breakdown rows AT5:BL44 (r0 = 4..43, c = 45..63)
  for (let r0 = 4; r0 <= 43 && r0 < grid.length; r0++) {
    const row = grid[r0];
    if (!Array.isArray(row)) continue;
    for (let c = 45; c <= 63 && c < row.length; c++) {
      row[c] = "";
    }
  }

  // Clear Direct costs breakdown rows AT49:BK88 (r0 = 48..87, c = 45..62)
  for (let r0 = 48; r0 <= 87 && r0 < grid.length; r0++) {
    const row = grid[r0];
    if (!Array.isArray(row)) continue;
    for (let c = 45; c <= 62 && c < row.length; c++) {
      row[c] = "";
    }
  }

  return grid;
}

function readActualsByCategoryFromU3X16_(valuesGrid) {
  const out = {
    revenue: 0,
    outgoings: 0,
    contractors: 0,
    directCosts: 0,
    dividends: 0,
    salaries: 0,
    paye: 0,
    pension: 0,
    transfer: 0,
    corpTax: 0,
    vat: 0,
    nonOpIncome: 0,
    nonOpExpenses: 0,
    other: 0,
  };

  for (let r = 2; r <= 15 && r < valuesGrid.length; r++) {
    const row = valuesGrid[r] || [];
    const label = str_(row[20]).toLowerCase();
    if (!label || label === "total") continue;
    const val = num_(row[23]); // Column X net (in - out)
    if (label.includes("non-operating income")) out.nonOpIncome += val;
    else if (label.includes("non-operating expense")) out.nonOpExpenses += val;
    else if (label.includes("revenue")) out.revenue += val;
    else if (label.includes("dividend")) out.dividends += val;
    else if (label === "salaries" || label === "salary" || (label.includes("salar") && !label.includes("total"))) out.salaries += val;
    else if (label.includes("paye")) out.paye += val;
    else if (label.includes("pension")) out.pension += val;
    else if (label.includes("contractor")) out.contractors += val;
    else if (label.includes("direct cost")) out.directCosts += val;
    else if (label.includes("outgoing")) out.outgoings += val;
    else if (label.includes("transfer")) out.transfer += val;
    else if (label.includes("vat")) out.vat += val;
    else if (label.includes("corp") || label.includes("corporation tax") || (label.includes("tax") && !label.includes("vat"))) out.corpTax += val;
    else if (label === "other" || (label.includes("other") && !label.includes("outgoing") && !label.includes("expense"))) out.other += val;
  }

  return out;
}

function readCashForecastsForSerial_(cashValuesGrid = [], startSerial) {
  const out = {
    foundCol: false,
    revForecast: 0,
    salTotalForecast: 0,
    divForecast: 0,
    contrForecast: 0,
    dcForecast: 0,
    otherExpForecast: 0,
    corpTaxForecast: 0,
    vatForecast: 0,
    nonOpIncForecast: 0,
    nonOpExpForecast: 0,
    otherForecast: 0,
  };
  if (!Array.isArray(cashValuesGrid) || cashValuesGrid.length === 0) return out;

  const row0 = cashValuesGrid[0] || [];
  let colIdx = -1;
  for (let c = 1; c < row0.length; c++) {
    const cell = row0[c];
    if (Number(cell) === startSerial || parseDateToExcelSerial(cell) === startSerial) {
      colIdx = c;
      break;
    }
  }
  if (colIdx < 0) return out;
  out.foundCol = true;

  let capturedVatForecast = false;
  for (let r = 1; r <= 35 && r < cashValuesGrid.length; r++) {
    const row = cashValuesGrid[r] || [];
    const lbl = str_(row[0]).toLowerCase();
    if (!lbl || lbl.includes("adjustment")) continue;
    const val = num_(row[colIdx]);
    if (lbl.includes("confirmed cash incoming")) out.revForecast = round2_(val);
    else if (lbl.includes("salaries outgoing")) out.salTotalForecast = round2_(-val);
    else if (lbl.includes("dividends as salary")) out.divForecast = round2_(-val);
    else if (lbl.includes("contractors outgoing")) out.contrForecast = round2_(-val);
    else if (lbl.includes("direct costs outgoing")) out.dcForecast = round2_(-val);
    else if (lbl.includes("other expenses outgoing")) out.otherExpForecast = round2_(-val);
    else if (lbl.includes("corporation tax")) out.corpTaxForecast = round2_(-val);
    else if ((lbl === "vat" || lbl.startsWith("vat ")) && r !== 22 && !capturedVatForecast && str_(row[colIdx]).toLowerCase() !== "vat") {
      out.vatForecast = round2_(-val);
      capturedVatForecast = true;
    }
    else if (lbl.includes("non-operating income")) out.nonOpIncForecast = round2_(val);
    else if (lbl.includes("non-operating expense")) out.nonOpExpForecast = round2_(-val);
    else if (lbl.includes("other cash movement")) out.otherForecast = round2_(val);
  }

  return out;
}

function readSalariesBreakdownForecastsForSerial_(salariesRollups, startSerial, fyCalendar = null) {
  const out = { foundCol: false, payrollForecast: 0, payeForecast: 0, pensionForecast: 0 };
  const rows = salariesRollups?.rows;
  if (!rows || typeof rows !== "object") return out;

  let salColStr = null;
  const r0 = rows["0"] || {};
  for (const [colStr, val] of Object.entries(r0)) {
    if (Number(val) === startSerial || parseDateToExcelSerial(val) === startSerial) {
      salColStr = colStr;
      break;
    }
  }
  if (!salColStr && fyCalendar?.months) {
    const mIdx = fyCalendar.months.findIndex((m) => m.startSerial === startSerial);
    if (mIdx >= 0) salColStr = String(11 + mIdx * 7);
  }
  if (!salColStr) return out;

  out.foundCol = true;
  out.payrollForecast = round2_(num_(rows["72"]?.[salColStr])); // R73: Total leaving bank account for payroll:
  out.payeForecast = round2_(num_(rows["73"]?.[salColStr])); // R74: Total leaving bank account to HMRC:
  out.pensionForecast = round2_(num_(rows["74"]?.[salColStr])); // R75: Total leaving bank account for pension:
  return out;
}

function ensureBreakdownHeaders_(valuesGrid) {
  const hasRevHeader = str_(valuesGrid[3]?.[25]) !== "" || str_(valuesGrid[3]?.[34]) !== "";
  if (!hasRevHeader) {
    for (let i = 0; i < CANONICAL_REVENUE_HEADERS.length; i++) {
      setGridCell_(valuesGrid, 3, 25 + i, CANONICAL_REVENUE_HEADERS[i]);
    }
  }
  const hasConHeader = str_(valuesGrid[3]?.[45]) !== "" || str_(valuesGrid[3]?.[54]) !== "";
  if (!hasConHeader) {
    for (let i = 0; i < CANONICAL_CONTRACTORS_HEADERS.length; i++) {
      setGridCell_(valuesGrid, 3, 45 + i, CANONICAL_CONTRACTORS_HEADERS[i]);
    }
  }
  const hasDcHeader = str_(valuesGrid[47]?.[45]) !== "" || str_(valuesGrid[47]?.[54]) !== "";
  if (!hasDcHeader) {
    for (let i = 0; i < CANONICAL_DIRECT_COSTS_HEADERS.length; i++) {
      setGridCell_(valuesGrid, 47, 45 + i, CANONICAL_DIRECT_COSTS_HEADERS[i]);
    }
  }
}

function writeBankBreakdownSide_(valuesGrid, bankRows, { startRow0, maxRows, startCol0 }) {
  const limit = Math.min(bankRows.length, maxRows);
  for (let i = 0; i < maxRows; i++) {
    const r0 = startRow0 + i;
    if (i < limit) {
      const tx = bankRows[i];
      setGridCell_(valuesGrid, r0, startCol0 + 0, tx.date);
      setGridCell_(valuesGrid, r0, startCol0 + 1, tx.payee);
      setGridCell_(valuesGrid, r0, startCol0 + 2, tx.particulars);
      setGridCell_(valuesGrid, r0, startCol0 + 3, tx.reference);
      setGridCell_(valuesGrid, r0, startCol0 + 4, tx.outAmt);
      setGridCell_(valuesGrid, r0, startCol0 + 5, tx.inAmt);
      setGridCell_(valuesGrid, r0, startCol0 + 6, ""); // Clear stale Matched?
      setGridCell_(valuesGrid, r0, startCol0 + 7, ""); // Clear stale Manual
    } else if (r0 < valuesGrid.length && Array.isArray(valuesGrid[r0])) {
      for (let c = 0; c <= 7; c++) {
        if (startCol0 + c < valuesGrid[r0].length) {
          valuesGrid[r0][startCol0 + c] = "";
        }
      }
    }
  }
}

function writePulseBreakdownSide_(valuesGrid, pulseRows, { startRow0, maxRows, startCol0, hasManualCol }) {
  const limit = Math.min(pulseRows.length, maxRows);
  const totalCols = hasManualCol ? 10 : 9; // Client..Status (7) + Row (1) + Matched? (1) [+ Manual (1)]
  for (let i = 0; i < maxRows; i++) {
    const r0 = startRow0 + i;
    if (i < limit) {
      const item = pulseRows[i];
      for (let c = 0; c < 7; c++) {
        setGridCell_(valuesGrid, r0, startCol0 + c, item[c]);
      }
      setGridCell_(valuesGrid, r0, startCol0 + 7, i + 1); // Row 1..N
      setGridCell_(valuesGrid, r0, startCol0 + 8, ""); // Clear stale Matched?
      if (hasManualCol) setGridCell_(valuesGrid, r0, startCol0 + 9, "");
    } else if (r0 < valuesGrid.length && Array.isArray(valuesGrid[r0])) {
      for (let c = 0; c < totalCols; c++) {
        if (startCol0 + c < valuesGrid[r0].length) {
          valuesGrid[r0][startCol0 + c] = "";
        }
      }
    }
  }
}

/**
 * Hydrates `valuesGrid` in place for a 4-digit `YYMM` Recon period so that:
 * - Cell `A1` has the target month's start Excel serial
 * - `U20:X65` comparisons reflect live `Cash` & `Salaries` forecasts paired against `U3:X16`
 * - `Z5:AR104`, `AT5:BL44`, and `AT49:BK88` reflect live `A3:Q` bank items + live Pulse items
 *
 * Matches Google Recon Sheet `Template` + `Monthly` + `ConfCalcs` + `OutgNotes` 100% verbatim.
 */
export function hydrateLiveReconPeriodGrid({
  monthKey = undefined,
  valuesGrid = undefined,
  cashValuesGrid = [],
  salariesRollups = null,
  jobsBundle = null,
  inputsBundle = null,
  tenantKeyInfo = null,
  periodItems = [],
  outMeta = null,
} = {}) {
  const rangeInfo = parseReconMonthKeyToDateRange(monthKey);
  if (!rangeInfo || !Array.isArray(valuesGrid)) return valuesGrid;

  const { startSerial, endSerial } = rangeInfo;

  // 1. Ensure A1 carries the target month start serial
  setGridCell_(valuesGrid, 0, 0, startSerial);

  // 2. Read live bank actuals from U3:X16
  const actuals = readActualsByCategoryFromU3X16_(valuesGrid);

  // 3. Resolve live Bridge FY calendar (falling back to Cash!B1 if tenant_key_info missing)
  const fyStartInput =
    tenantKeyInfo?.bridgeFyCalendar?.fyStartIso ??
    tenantKeyInfo?.sheet_fy_start_date ??
    tenantKeyInfo?.fy_start_date ??
    (Array.isArray(cashValuesGrid) && cashValuesGrid[0]?.[1] ? cashValuesGrid[0][1] : null);
  let fyCalendar = tenantKeyInfo?.bridgeFyCalendar || null;
  if (!fyCalendar && fyStartInput) {
    try {
      fyCalendar = computeFyCalendar(fyStartInput);
    } catch {
      fyCalendar = null;
    }
  }

  // 4. Overlay U20:X65 comparisons when Cash or Salaries forecasts are available
  const cashFc = readCashForecastsForSerial_(cashValuesGrid, startSerial);
  const resolvedSalRollups =
    salariesRollups ||
    inputsBundle?.rollups?._salariesRollups ||
    inputsBundle?.nbRecord?.salaries_rollups ||
    null;
  const salFc = readSalariesBreakdownForecastsForSerial_(resolvedSalRollups, startSerial, fyCalendar);

  if (cashFc.foundCol || salFc.foundCol) {
    // Seed canonical comparison labels if period has none (e.g. legacy empty template)
    let hasAnyCompLabel = false;
    for (let r0 = 21; r0 <= 64 && r0 < valuesGrid.length; r0++) {
      if (str_(valuesGrid[r0]?.[20]) !== "" || str_(valuesGrid[r0]?.[21]) !== "") {
        hasAnyCompLabel = true;
        break;
      }
    }
    if (!hasAnyCompLabel) {
      for (const [r0, c0, txt] of CANONICAL_COMPARISON_SEED_ROWS) {
        setGridCell_(valuesGrid, r0, c0, txt);
      }
    }

    for (let r0 = 21; r0 <= 63; r0++) {
      const row = valuesGrid[r0];
      if (!Array.isArray(row)) continue;
      const uLabel = str_(row[20]).toLowerCase();
      const vLabel = str_(row[21]).toLowerCase();
      if (!uLabel && !vLabel) continue;

      let forecast = null;
      let above = null;

      if (uLabel.includes("revenue")) {
        if (cashFc.foundCol) forecast = cashFc.revForecast;
        above = round2_(actuals.revenue);
      } else if (uLabel.includes("dividend")) {
        if (cashFc.foundCol) forecast = cashFc.divForecast;
        above = round2_(-actuals.dividends);
      } else if (uLabel.includes("salaries total") || (uLabel.includes("salar") && !vLabel)) {
        if (cashFc.foundCol) forecast = cashFc.salTotalForecast;
        above = round2_(-(actuals.salaries + actuals.paye + actuals.pension));
      } else if (vLabel.includes("payroll") || uLabel.includes("payroll")) {
        if (salFc.foundCol) forecast = salFc.payrollForecast;
        above = round2_(-actuals.salaries);
      } else if (vLabel.includes("paye") || uLabel.includes("paye")) {
        if (salFc.foundCol) forecast = salFc.payeForecast;
        above = round2_(-actuals.paye);
      } else if (vLabel.includes("pension") || uLabel.includes("pension")) {
        if (salFc.foundCol) forecast = salFc.pensionForecast;
        above = round2_(-actuals.pension);
      } else if (uLabel.includes("third party + contractors")) {
        if (cashFc.foundCol) forecast = round2_(cashFc.dcForecast + cashFc.contrForecast);
        above = round2_((-actuals.directCosts) + (-actuals.contractors));
      } else if (uLabel.includes("contractor")) {
        if (cashFc.foundCol) forecast = cashFc.contrForecast;
        above = round2_(-actuals.contractors);
      } else if (uLabel.includes("direct cost")) {
        if (cashFc.foundCol) forecast = cashFc.dcForecast;
        above = round2_(-actuals.directCosts);
      } else if (uLabel.includes("other exp") || uLabel.includes("outgoing")) {
        if (cashFc.foundCol) forecast = cashFc.otherExpForecast;
        above = round2_(-actuals.outgoings);
      } else if (uLabel.includes("corp tax + vat")) {
        if (cashFc.foundCol) forecast = round2_(cashFc.corpTaxForecast + cashFc.vatForecast);
        above = round2_(-actuals.transfer);
      } else if (uLabel.includes("corporation tax")) {
        if (cashFc.foundCol) forecast = cashFc.corpTaxForecast;
        above = round2_(-actuals.corpTax);
      } else if (uLabel === "vat:" || uLabel === "vat") {
        if (cashFc.foundCol) forecast = cashFc.vatForecast;
        above = round2_(-actuals.vat);
      } else if (uLabel.includes("non-operating income")) {
        if (cashFc.foundCol) forecast = cashFc.nonOpIncForecast;
        above = round2_(actuals.nonOpIncome);
      } else if (uLabel.includes("non-operating expense")) {
        if (cashFc.foundCol) forecast = cashFc.nonOpExpForecast;
        above = round2_(-actuals.nonOpExpenses);
      } else if (
        uLabel === "other:" ||
        uLabel === "other" ||
        (uLabel.includes("other") && !uLabel.includes("other exp") && !uLabel.includes("outgoing"))
      ) {
        if (cashFc.foundCol) forecast = cashFc.otherForecast;
        above = round2_(actuals.other);
      }

      if (forecast !== null && above !== null) {
        setGridCell_(valuesGrid, r0, 22, forecast);
        setGridCell_(valuesGrid, r0, 23, above);
        if (r0 + 1 <= 64) {
          const nextU = str_(valuesGrid[r0 + 1]?.[20]).toLowerCase();
          const nextV = str_(valuesGrid[r0 + 1]?.[21]).toLowerCase();
          const isDiffRow =
            (!nextU && !nextV) || nextU.includes("compared to transfer amount");
          if (isDiffRow) {
            setGridCell_(valuesGrid, r0 + 1, 23, round2_(above - forecast));
          }
        }
      }
    }
  }

  // 5. Hydrate Breakdowns: Bank side (A3:Q) & Pulse side (Confirmed jobs + OutgNotes contractors)
  ensureBreakdownHeaders_(valuesGrid);

  const revBankRows = [];
  const contrBankRows = [];
  const dcBankRows = [];
  const splitLegsByRow0 = new Map();
  for (const it of Array.isArray(periodItems) ? periodItems : []) {
    if (
      it?.item_type !== "reconciled" ||
      String(it?.category || "").trim().toLowerCase() !== "[split]" ||
      !Array.isArray(it?.splits) ||
      it.splits.length === 0
    ) continue;
    const r0 = (Number(it.row_index) || 0) - 1;
    if (r0 >= 2) splitLegsByRow0.set(r0, it.splits);
  }
  for (let r0 = 2; r0 < valuesGrid.length; r0++) {
    const row = valuesGrid[r0];
    if (!Array.isArray(row)) continue;
    const splitLegs = splitLegsByRow0.get(r0);
    if (splitLegs) {
      for (const leg of splitLegs) {
        const legCatLower = str_(leg?.cash_category).toLowerCase();
        if (!legCatLower) continue;
        const gross = Number(leg?.gross_amount) || 0;
        const legTx = {
          date: row[1] || row[0] || "",
          payee: row[3] || row[4] || "",
          particulars: leg?.note ? `${row[4] || ""} (${leg.note})`.trim() : (row[4] ?? ""),
          reference: row[6] || row[5] || "",
          outAmt: gross < 0 ? Math.abs(gross) : "",
          inAmt: gross > 0 ? gross : "",
        };
        if (legCatLower === "revenue") revBankRows.push(legTx);
        else if (legCatLower === "contractors") contrBankRows.push(legTx);
        else if (legCatLower === "direct costs") dcBankRows.push(legTx);
      }
      continue;
    }
    const catLower = str_(row[16]).toLowerCase();
    if (!catLower) continue;
    const txObj = {
      date: row[1] || row[0] || "",
      payee: row[3] || row[4] || "",
      particulars: row[4] ?? "",
      reference: row[6] || row[5] || "",
      outAmt: row[8] ?? "",
      inAmt: row[9] ?? "",
    };
    if (catLower === "revenue") revBankRows.push(txObj);
    else if (catLower === "contractors") contrBankRows.push(txObj);
    else if (catLower === "direct costs") dcBankRows.push(txObj);
  }

  writeBankBreakdownSide_(valuesGrid, revBankRows, {
    startRow0: 4,
    maxRows: MAX_REVENUE_BREAKDOWN_ROWS,
    startCol0: 25,
  });
  writeBankBreakdownSide_(valuesGrid, contrBankRows, {
    startRow0: 4,
    maxRows: MAX_CONTRACTOR_BREAKDOWN_ROWS,
    startCol0: 45,
  });
  writeBankBreakdownSide_(valuesGrid, dcBankRows, {
    startRow0: 48,
    maxRows: MAX_DIRECT_COST_BREAKDOWN_ROWS,
    startCol0: 45,
  });

  // Pulse side: Revenue & Direct Costs from confirmed jobs
  const confirmedJobs = Array.isArray(jobsBundle?.confirmedJobs)
    ? jobsBundle.confirmedJobs
    : Array.isArray(jobsBundle?.jobsByTab?.Confirmed)
      ? jobsBundle.jobsByTab.Confirmed
      : null;
  if (confirmedJobs) {
    const tki = tenantKeyInfo || {};
    const invoices = Array.isArray(jobsBundle?.invoices)
      ? jobsBundle.invoices
      : jobsBundle?.invoicesByJobId instanceof Map
        ? Array.from(jobsBundle.invoicesByJobId.values()).flat()
        : [];
    const expenses = Array.isArray(jobsBundle?.expenses)
      ? jobsBundle.expenses
      : jobsBundle?.expensesByJobId instanceof Map
        ? Array.from(jobsBundle.expensesByJobId.values()).flat()
        : [];
    const retainerPeriods = Array.isArray(jobsBundle?.retainerPeriods)
      ? jobsBundle.retainerPeriods
      : jobsBundle?.retainerPeriodsByJobId instanceof Map
        ? Array.from(jobsBundle.retainerPeriodsByJobId.values()).flat()
        : [];

    const vectors = computeJobVectors({
      tabType: "confirmed",
      jobs: confirmedJobs,
      invoices,
      expenses,
      retainerPeriods,
      retainerSeries: jobsBundle?.relLookup?.seriesById instanceof Map
        ? Array.from(jobsBundle.relLookup.seriesById.values())
        : [],
      retainerRateTiers: Array.isArray(jobsBundle?.retainerRateTiers) ? jobsBundle.retainerRateTiers : [],
      tenantKeyInfo: tki,
      paymentTranches: Array.isArray(jobsBundle?.paymentTranches) ? jobsBundle.paymentTranches : [],
      jobRecognitionSchedules: Array.isArray(jobsBundle?.jobRecognitionSchedules) ? jobsBundle.jobRecognitionSchedules : [],
    });

    const invById = new Map();
    for (const inv of invoices) {
      if (inv?.id) invById.set(inv.id, inv);
    }
    const expById = new Map();
    for (const exp of expenses) {
      if (exp?.id) expById.set(exp.id, exp);
    }
    let invMap = jobsBundle?.invoicesByJobRowSlot || jobsBundle?.relLookup?.invoicesByJobRowSlot;
    if (!invMap) {
      invMap = new Map();
      for (const inv of invoices) {
        invMap.set(`${inv.job_id}:${Number(inv.row_offset) || 0}:${Number(inv.slot_index) || 0}`, inv);
      }
    }
    let expMap = jobsBundle?.expensesByJobRowSlot || jobsBundle?.relLookup?.expensesByJobRowSlot;
    if (!expMap) {
      expMap = new Map();
      for (const exp of expenses) {
        expMap.set(`${exp.job_id}:${Number(exp.row_offset) || 0}:${Number(exp.slot_index) || 0}`, exp);
      }
    }

    const invBuckets = new Map();
    const invMetaBuckets = new Map();
    const dcBuckets = new Map();
    const dcMetaBuckets = new Map();
    const isSettledJobItemStatus_ = (status) =>
      /^(paid|complete|part-paid\s*\(paid\)|void|deleted|cancelled)$/i.test(String(status || "").trim());
    const pushBucketRow_ = (bucketMap, slotIdx, row) => {
      const k = Number.isInteger(slotIdx) && slotIdx >= 0 ? slotIdx : 0;
      if (!bucketMap.has(k)) bucketMap.set(k, []);
      bucketMap.get(k).push(row);
    };

    for (const vec of vectors) {
      for (const s of vec.invoiceStreams || []) {
        const slotIdx = Number(s.slotIndex) || 0;
        if (slotIdx < 0) continue;
        if (s.payStart !== null && s.payEnd !== null && s.payStart <= endSerial && s.payEnd >= startSerial) {
          if (!vec.customerName) continue;
          const rawInv =
            (s.invoiceId && invById.get(s.invoiceId)) ||
            invMap.get(`${vec.jobId}:${vec.rowOffset}:${slotIdx}`);
          const sendSer = parseDateToExcelSerial(rawInv?.send_date);
          const days = Number(rawInv?.days_to_pay) || 0;
          const paySer = sendSer !== null ? sendSer + days : "";
          const invStatus = str_(rawInv?.status);
          pushBucketRow_(invBuckets, slotIdx, [
            vec.customerName,
            vec.jobName,
            vec.isChildRow ? "" : vec.jobType,
            rawInv?.invoice_ref ?? "",
            round2_(s.cashGross?.amount || 0),
            paySer,
            rawInv?.status ?? "",
          ]);
          pushBucketRow_(invMetaBuckets, slotIdx, {
            invoiceUuid: rawInv?.id ? String(rawInv.id) : null,
            jobUuid: vec.jobId ? String(vec.jobId) : null,
            sendDate: str_(rawInv?.send_date),
            daysToPay: days,
            status: invStatus,
            isEditableTiming: Boolean(rawInv?.id && !isSettledJobItemStatus_(invStatus)),
          });
        }
      }

      for (const s of vec.expenseStreams || []) {
        const slotIdx = Number(s.slotIndex) || 0;
        if (slotIdx < 0) continue;
        const cs = s.cashGross;
        if (cs && cs.startSerial !== null && cs.endSerial !== null && cs.startSerial <= endSerial && cs.endSerial >= startSerial) {
          const rawExp =
            (s.expenseId && expById.get(s.expenseId)) ||
            expMap.get(`${vec.jobId}:${vec.rowOffset}:${slotIdx}`);
          const desc = String(rawExp?.description ?? "");
          if (!vec.customerName && !vec.jobName && !desc) continue;
          const recSer = parseDateToExcelSerial(rawExp?.received_date);
          const days = Number(rawExp?.days_to_pay) || 0;
          const paySer = recSer !== null ? recSer + days : "";
          const expStatus = str_(rawExp?.status);
          pushBucketRow_(dcBuckets, slotIdx, [
            vec.customerName,
            vec.jobName,
            desc,
            vec.isChildRow ? "" : vec.jobType,
            round2_(cs.amount || 0),
            paySer,
            rawExp?.status ?? "",
          ]);
          pushBucketRow_(dcMetaBuckets, slotIdx, {
            description: desc.trim(),
            externalAppId: str_(rawExp?.external_app_id),
            jobType: vec.isChildRow ? "" : str_(vec.jobType),
            expenseUuid: rawExp?.id ? String(rawExp.id) : null,
            jobUuid: vec.jobId ? String(vec.jobId) : null,
            receivedDate: str_(rawExp?.received_date),
            daysToPay: days,
            status: expStatus,
            isEditableTiming: Boolean(rawExp?.id && !isSettledJobItemStatus_(expStatus)),
          });
        }
      }
    }

    const flattenBuckets_ = (bucketMap) =>
      [...bucketMap.keys()]
        .sort((a, b) => a - b)
        .flatMap((k) => bucketMap.get(k) || []);

    const flatInvRows = flattenBuckets_(invBuckets);
    const flatDcRows = flattenBuckets_(dcBuckets);
    const flatInvMeta = flattenBuckets_(invMetaBuckets);
    const flatDcMeta = flattenBuckets_(dcMetaBuckets);

    writePulseBreakdownSide_(valuesGrid, flatInvRows, {
      startRow0: 4,
      maxRows: Math.max(MAX_REVENUE_BREAKDOWN_ROWS, flatInvRows.length),
      startCol0: 34,
      hasManualCol: true,
    });
    writePulseBreakdownSide_(valuesGrid, flatDcRows, {
      startRow0: 48,
      maxRows: Math.max(MAX_DIRECT_COST_BREAKDOWN_ROWS, flatDcRows.length),
      startCol0: 54,
      hasManualCol: false,
    });
    if (outMeta && typeof outMeta === "object") {
      outMeta.invoiceRows = flatInvMeta;
      outMeta.directCostRows = flatDcMeta;
      outMeta.uncappedPulseBreakdowns = {
        ...(outMeta.uncappedPulseBreakdowns || {}),
        revenue: flatInvRows,
        directCosts: flatDcRows,
      };
    }
  }

  // Pulse side: Contractors from OutgNotes contractor entries + outgoing items
  if (inputsBundle && fyCalendar) {
    const { scheduleEntries } = computeContractorCashScheduleFromEntries({
      contractorEntries: inputsBundle.contractorEntries || [],
      outgoingItems: inputsBundle.outgoingItems || [],
      tenantKeyInfo: tenantKeyInfo || {},
      fyCalendar,
      paymentTranches: Array.isArray(inputsBundle.paymentTranches) ? inputsBundle.paymentTranches : [],
    });

    const sortedMonthContractors = scheduleEntries
      .map((se, origIdx) => ({ se, origIdx }))
      .filter(({ se }) => se.paySerial >= startSerial && se.paySerial <= endSerial)
      .sort((a, b) => {
        const ra = a.se.recSerial ?? Number.MAX_SAFE_INTEGER;
        const rb = b.se.recSerial ?? Number.MAX_SAFE_INTEGER;
        if (ra !== rb) return ra - rb;
        return a.origIdx - b.origIdx;
      });

    const monthContractors = sortedMonthContractors.map(({ se }) => [
      "",
      "",
      se.description || se.contractorName || "",
      se.externalAppId || "",
      round2_(se.grossAmount || 0),
      se.paySerial,
      se.status || "",
    ]);

    // Keep 2D AT5:BL44 bounded at 40 rows so it never clobbers the Direct Costs header at row 48 (AT48)
    writePulseBreakdownSide_(valuesGrid, monthContractors, {
      startRow0: 4,
      maxRows: MAX_CONTRACTOR_BREAKDOWN_ROWS,
      startCol0: 54,
      hasManualCol: true,
    });
    if (outMeta && typeof outMeta === "object") {
      outMeta.contractorRows = sortedMonthContractors.map(({ se }) => ({
        vendor: str_(se.contractorName),
        description: str_(se.description),
        externalAppId: str_(se.externalAppId),
      }));
      outMeta.uncappedPulseBreakdowns = {
        ...(outMeta.uncappedPulseBreakdowns || {}),
        contractors: monthContractors,
      };
    }
  }

  return valuesGrid;
}

/**
 * Convenience async loader that fetches any missing relational Cash, KeyInfo, Inputs,
 * and Confirmed Jobs datasets for `ctx` and hydrates `valuesGrid` for `monthKey`.
 */
export async function hydrateLiveReconPeriodGridForClient(
  ctx,
  monthKey,
  valuesGrid,
  preloaded = {}
) {
  if (!ctx?.clientId || !Array.isArray(valuesGrid)) return valuesGrid;
  const rangeInfo = parseReconMonthKeyToDateRange(monthKey);
  if (!rangeInfo) return valuesGrid;

  const [finGridsRes, loadedTki, inputsBundle, jobsBundle] = await Promise.all([
    preloaded.cashValuesGrid
      ? Promise.resolve({ tabs: { Cash: { values_grid: preloaded.cashValuesGrid } } })
      : loadRelationalFinancialGrids(ctx, ["Cash"], { includeFormulas: false }).catch(() => null),
    preloaded.tenantKeyInfo
      ? Promise.resolve(preloaded.tenantKeyInfo)
      : loadTenantKeyInfo(ctx.clientId).catch(() => null),
    preloaded.inputsBundle
      ? Promise.resolve(preloaded.inputsBundle)
      : preloadClientRelationalInputsBundle(ctx, {
          includeSalaries: true,
          includeOutgoings: true,
          includeOutgNotes: true,
        }).catch(() => null),
    preloaded.jobsBundle
      ? Promise.resolve(preloaded.jobsBundle)
      : preloadClientRelationalJobsBundle(ctx, {
          includeConfirmed: true,
          includePipeline: false,
        }).catch(() => null),
  ]);

  const cashValuesGrid =
    preloaded.cashValuesGrid || finGridsRes?.tabs?.Cash?.values_grid || [];
  const salariesRollups =
    preloaded.salariesRollups ||
    inputsBundle?.rollups?._salariesRollups ||
    inputsBundle?.nbRecord?.salaries_rollups ||
    null;

  return hydrateLiveReconPeriodGrid({
    monthKey,
    valuesGrid,
    cashValuesGrid,
    salariesRollups,
    jobsBundle,
    inputsBundle,
    tenantKeyInfo: loadedTki,
  });
}

