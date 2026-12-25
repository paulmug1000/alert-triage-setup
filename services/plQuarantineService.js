/**
 * ============================================================================
 * PULSE: QUARANTINED ("NEW ACCOUNTING CATEGORY") P&L CATEGORY SERVICE
 * ============================================================================
 * Shared server-only helper to inspect quarantined nominal accounts from
 * Master PLComp (rows 180..229 / `pl_comp_meta.seedColsAtoE`), resolve their
 * held P&L amounts by month from `PLFromApp` (`accounting_pl_lines`), detect
 * their enclosing P&L section, and infer the suggested classification.
 *
 * Strictly zero spreadsheet coordinates / sheet terminology in returned UI
 * objects so both admin and non-admin views remain Rule-13 compliant.
 * ============================================================================
 */

import { randomUUID } from "node:crypto";
import { serialToYMD } from "./utils/sheetPrimitives.js";
import { withRetry } from "./sheetsClient.js";
import { redisClient, ensureRedisConnected } from "./redisClient.js";
import {
  preloadClientRelationalMasterBundle,
  buildBaseRawMasterTabsFromBundle,
} from "./relationalMasterService.js";

if (typeof window !== "undefined") {
  throw new Error("services/plQuarantineService.js is server-only.");
}

const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTH_LOOKUP = {
  jan: 0, january: 0,
  feb: 1, february: 1,
  mar: 2, march: 2,
  apr: 3, april: 3,
  may: 4,
  jun: 5, june: 5,
  jul: 6, july: 6,
  aug: 7, august: 7,
  sep: 8, sept: 8, september: 8,
  oct: 9, october: 9,
  nov: 10, november: 10,
  dec: 11, december: 11,
};

function isQuarantineTokenInvalid_(rawVal) {
  const val = String(rawVal ?? "").trim();
  if (!val) return true;
  const lower = val.toLowerCase();
  return (
    val.startsWith("#") ||
    lower.includes("#n/a") ||
    lower.includes("#ref!") ||
    lower.includes("#value!") ||
    lower.includes("#name?") ||
    lower.includes("#error!") ||
    lower === "extra ignore"
  );
}

function isSectionOrSummaryTitle_(rawTitle) {
  const lower = String(rawTitle || "").trim().toLowerCase();
  if (!lower) return true;
  if (
    lower === "description" ||
    lower === "income" ||
    lower === "total income" ||
    lower === "cost of sales" ||
    lower === "less cost of sales" ||
    lower === "total cost of sales" ||
    lower === "gross profit" ||
    lower === "operating expenses" ||
    lower === "less operating expenses" ||
    lower === "total operating expenses" ||
    lower === "operating profit" ||
    lower === "net profit" ||
    lower === "other income" ||
    lower === "total other income" ||
    lower === "less other expenses" ||
    lower === "total other expenses" ||
    lower === "net other income" ||
    lower === "profit before taxation" ||
    lower === "taxation" ||
    lower === "profit after taxation" ||
    lower === "other comprehensive income" ||
    lower === "total comprehensive income" ||
    lower === "pull p&l:" ||
    lower === "extra ignore"
  ) {
    return true;
  }
  return (
    lower.startsWith("total ") ||
    lower.startsWith("less ") ||
    lower.startsWith("---") ||
    lower.startsWith("===")
  );
}

function parsePlNumericAmount_(val) {
  if (typeof val === "number") return Number.isFinite(val) ? val : 0;
  if (val === null || val === undefined || val === "") return 0;
  const s = String(val).trim();
  if (!s) return 0;
  const isParen = /^\(.*\)$/.test(s);
  const cleaned = s.replace(/[£$€,\s()]/g, "");
  const n = parseFloat(cleaned);
  if (!Number.isFinite(n)) return 0;
  return isParen ? -Math.abs(n) : n;
}

/**
 * Parses `PLFromApp` row-0 month headers into `{ monthKey: "YYYY-MM", label: "Oct 26" }`.
 */
function parsePlHeaderMonthKey_(rawHdr) {
  if (rawHdr === null || rawHdr === undefined || rawHdr === "") return null;

  const formatResult = (year, month0) => {
    if (!Number.isInteger(year) || !Number.isInteger(month0) || month0 < 0 || month0 > 11) return null;
    const monthKey = `${year}-${String(month0 + 1).padStart(2, "0")}`;
    const label = `${SHORT_MONTHS[month0]} ${String(year).slice(-2)}`;
    return { monthKey, label };
  };

  if (rawHdr instanceof Date && !Number.isNaN(rawHdr.getTime())) {
    return formatResult(rawHdr.getFullYear(), rawHdr.getMonth());
  }

  if (typeof rawHdr === "number" && Number.isFinite(rawHdr) && rawHdr > 20000 && rawHdr < 100000) {
    const { year, month1 } = serialToYMD(Math.floor(rawHdr));
    return formatResult(year, month1 - 1);
  }

  const s = String(rawHdr).trim();
  if (!s) return null;

  if (/^\d{5}(?:\.\d+)?$/.test(s)) {
    const ser = parseFloat(s);
    if (ser > 20000 && ser < 100000) {
      const { year, month1 } = serialToYMD(Math.floor(ser));
      return formatResult(year, month1 - 1);
    }
  }

  // YYYY-MM or YYYY-MM-DD
  const isoMatch = s.match(/^(\d{4})-(\d{1,2})(?:-\d{1,2}(?:[T\s].*)?)?$/);
  if (isoMatch) {
    return formatResult(parseInt(isoMatch[1], 10), parseInt(isoMatch[2], 10) - 1);
  }

  // dd-MMM-yy or dd MMM yyyy
  const dmyMatch = s.match(/^(\d{1,2})[-/\s]([A-Za-z]{3,9})[-/\s](\d{2,4})$/);
  if (dmyMatch) {
    const mIdx = MONTH_LOOKUP[dmyMatch[2].toLowerCase()];
    if (mIdx !== undefined) {
      let yr = parseInt(dmyMatch[3], 10);
      if (yr < 100) yr += 2000;
      return formatResult(yr, mIdx);
    }
  }

  // dd/MM/yyyy or dd-MM-yyyy
  const slashMatch = s.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{2,4})$/);
  if (slashMatch) {
    const m0 = parseInt(slashMatch[2], 10) - 1;
    let yr = parseInt(slashMatch[3], 10);
    if (yr < 100) yr += 2000;
    return formatResult(yr, m0);
  }

  // MMM YY, MMM-YY, MMM YYYY, MMMM YYYY
  const mMatch = s.match(/^([A-Za-z]{3,9})[\s\-]+(\d{2,4})$/);
  if (mMatch) {
    const mIdx = MONTH_LOOKUP[mMatch[1].toLowerCase()];
    if (mIdx !== undefined) {
      let yr = parseInt(mMatch[2], 10);
      if (yr < 100) yr += 2000;
      return formatResult(yr, mIdx);
    }
  }

  return null;
}

/**
 * Returns true when `needle` (normalized to >=4 alphanumeric/space chars)
 * appears in `haystack` as a whole-word / phrase token rather than inside
 * another word (e.g. "rent" will NOT match "rental"). Zero dynamic regexes (ReDoS-safe).
 */
export function hasWholeWordPhraseMatch_(haystack, needle) {
  const normNeedle = String(needle || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  if (normNeedle.length < 4) return false;
  const normHaystack = String(haystack || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  if (normHaystack.length < 4) return false;
  return ` ${normHaystack} `.includes(` ${normNeedle} `);
}

/**
 * Matches journal transactions for VAT setting detection:
 * prefers exact normalized nominal account matches before falling back to
 * whole-word phrase matches on account name or description.
 */
export function matchJournalTransactionsForCategory_(rows, normClean, getAcc, getDesc) {
  if (!Array.isArray(rows) || !normClean) return [];
  const exactTxns = rows.filter((r) => {
    const acc = String(getAcc(r) || "").replace(/^\d+\s*[-–]\s*/, "").trim().toLowerCase();
    return Boolean(acc) && acc === normClean;
  });
  if (exactTxns.length > 0) return exactTxns;
  if (normClean.length < 4) return [];
  return rows.filter((r) => {
    const acc = String(getAcc(r) || "").replace(/^\d+\s*[-–]\s*/, "").trim().toLowerCase();
    const desc = String(getDesc(r) || "").toLowerCase();
    return hasWholeWordPhraseMatch_(acc, normClean) || hasWholeWordPhraseMatch_(desc, normClean);
  });
}

/**
 * Detects the enclosing section for an account name in PLFromApp!A:A
 * (e.g. Cost of sales / Operating expenses / Revenue / Other income / Other expenses)
 */
export function detectPLSectionForAccount(plRows, targetName) {
  if (!Array.isArray(plRows) || !targetName) return null;
  const cleanTarget = String(targetName)
    .replace(/^\d+\s*[-–]\s*/, "")
    .toLowerCase()
    .trim();
  const rawTarget = String(targetName).toLowerCase().trim();
  const isTargetOtherExpenses = /^other\s+expenses?$/i.test(cleanTarget);

  let currentRawSection = "";
  let currentSectionType = "";
  let currentSuggestedChoice = "delivery_expense";
  let fallbackMatch = null;

  for (let i = 0; i < plRows.length; i++) {
    const rawVal = String(plRows[i]?.[0] || "").trim();
    if (!rawVal) continue;
    const lower = rawVal.toLowerCase();

    // Check if this row is a section header
    if (/^(?:less\s+)?(?:cost\s+of\s+sales|cost\s+of\s+goods\s+sold|direct\s+costs?)/i.test(lower)) {
      currentRawSection = rawVal;
      currentSectionType = "Cost of sales (Direct costs)";
      currentSuggestedChoice = "delivery_expense";
      continue;
    }
    if (/^(?:less\s+)?(?:operating\s+expenses?|overheads?|expenses?|administrative\s+expenses?|admin\s+expenses?|indirect\s+expenses?)/i.test(lower)) {
      currentRawSection = rawVal;
      currentSectionType = "Operating expenses (Overheads)";
      currentSuggestedChoice = "non_delivery_expense";
      continue;
    }
    if (/^(?:income|revenue|turnover|trading\s+income)/i.test(lower) && !lower.startsWith("total ") && !lower.startsWith("net ")) {
      currentRawSection = rawVal;
      currentSectionType = "Revenue / Income";
      currentSuggestedChoice = "revenue";
      continue;
    }
    if (/^other\s+income|^non-operating\s+income/i.test(lower)) {
      currentRawSection = rawVal;
      currentSectionType = "Other income";
      currentSuggestedChoice = "non_operating_income";
      continue;
    }
    if (/^(?:less\s+)?(?:other\s+expenses?|non-operating\s+expenses?|finance\s+costs?)/i.test(lower)) {
      currentRawSection = rawVal;
      currentSectionType = "Other expenses";
      currentSuggestedChoice = "non_operating_expense";
      continue;
    }

    // Check if this row matches the target account (exact match wins over any earlier fallback)
    const normRow = rawVal.replace(/^\d+\s*[-–]\s*/, "").toLowerCase().trim();
    if (!currentRawSection) continue;

    if (lower === rawTarget || (cleanTarget && normRow === cleanTarget)) {
      return {
        rawSection: currentRawSection,
        sectionType: currentSectionType,
        suggestedClassification: isTargetOtherExpenses ? "non_delivery_expense" : currentSuggestedChoice
      };
    }

    if (
      !fallbackMatch &&
      (hasWholeWordPhraseMatch_(normRow, cleanTarget) || hasWholeWordPhraseMatch_(cleanTarget, normRow))
    ) {
      fallbackMatch = {
        rawSection: currentRawSection,
        sectionType: currentSectionType,
        suggestedClassification: isTargetOtherExpenses ? "non_delivery_expense" : currentSuggestedChoice
      };
    }
  }

  if (fallbackMatch) return fallbackMatch;

  if (isTargetOtherExpenses) {
    return {
      rawSection: currentRawSection || "Operating expenses",
      sectionType: currentSectionType || "Operating expenses (Overheads)",
      suggestedClassification: "non_delivery_expense"
    };
  }

  return currentRawSection ? {
    rawSection: currentRawSection,
    sectionType: currentSectionType,
    suggestedClassification: currentSuggestedChoice
  } : null;
}

/**
 * Extracts deduplicated quarantined category names from `PLComp!B180:B229`
 * (or `pl_comp_meta.seedColsAtoE`).
 */
export function extractQuarantinedNamesFromGrid({
  plCompGrid = null,
  plCompSeedColsAtoE = null,
  plCompB180To229 = null,
  plCompQuarantinedCategories = null,
} = {}) {
  const names = [];
  const seenNorm = new Set();

  const pushIfValid = (rawVal) => {
    if (isQuarantineTokenInvalid_(rawVal)) return;
    const trimmed = String(rawVal).trim();
    const norm = trimmed.replace(/^\d+\s*[-–]\s*/, "").toLowerCase().trim();
    if (!norm || seenNorm.has(norm)) return;
    seenNorm.add(norm);
    names.push(trimmed);
  };

  if (Array.isArray(plCompGrid) && plCompGrid.length > 179) {
    for (let r0 = 179; r0 <= 228 && r0 < plCompGrid.length; r0++) {
      pushIfValid(plCompGrid[r0]?.[1]);
    }
  } else if (Array.isArray(plCompSeedColsAtoE) && plCompSeedColsAtoE.length > 179) {
    for (let r0 = 179; r0 <= 228 && r0 < plCompSeedColsAtoE.length; r0++) {
      pushIfValid(plCompSeedColsAtoE[r0]?.[1]);
    }
  } else if (Array.isArray(plCompB180To229) && plCompB180To229.length > 0) {
    for (let i = 0; i < plCompB180To229.length; i++) {
      pushIfValid(plCompB180To229[i]?.[0]);
    }
  }

  if (Array.isArray(plCompQuarantinedCategories)) {
    for (const extraName of plCompQuarantinedCategories) {
      pushIfValid(extraName);
    }
  }

  return names;
}

/**
 * Pure helper that clones `plFromAppGrid` and merges freshly fetched
 * single-month P&L updates (`plUpdates`) into it without mutating the caller grid.
 */
export function mergePlUpdatesIntoPlFromAppGrid(plFromAppGrid = [], plUpdates = []) {
  const nextGrid = Array.isArray(plFromAppGrid) && plFromAppGrid.length > 0
    ? plFromAppGrid.map((r) => (Array.isArray(r) ? [...r] : []))
    : [["Description"]];
  if (!Array.isArray(nextGrid[0]) || nextGrid[0].length === 0) {
    nextGrid[0] = ["Description"];
  }

  if (!Array.isArray(plUpdates) || plUpdates.length === 0) {
    return nextGrid;
  }

  const colByMonthKey = new Map();
  for (let c = 1; c < nextGrid[0].length; c++) {
    const parsed = parsePlHeaderMonthKey_(nextGrid[0][c]);
    if (parsed && !colByMonthKey.has(parsed.monthKey)) {
      colByMonthKey.set(parsed.monthKey, c);
    }
  }

  const rowByNorm = new Map();
  for (let r = 1; r < nextGrid.length; r++) {
    const rawTitle = String(nextGrid[r]?.[0] || "").trim();
    if (!rawTitle) continue;
    const norm = rawTitle.replace(/^\d+\s*[-–]\s*/, "").toLowerCase().trim();
    if (norm && !rowByNorm.has(norm)) rowByNorm.set(norm, r);
  }

  for (const upd of plUpdates) {
    const freshPl = upd?.freshPl;
    if (!freshPl || !(freshPl.categories instanceof Map)) continue;
    let mKey = String(upd.monthKey || "").trim();
    if (!mKey && Number.isInteger(upd.targetYear) && Number.isInteger(upd.targetMonth)) {
      mKey = `${upd.targetYear}-${String(upd.targetMonth + 1).padStart(2, "0")}`;
    }
    if (!mKey) continue;

    let colIdx = colByMonthKey.get(mKey);
    if (colIdx === undefined) {
      colIdx = nextGrid[0].length;
      const [yStr, mStr] = mKey.split("-");
      const dt = new Date(parseInt(yStr, 10), parseInt(mStr, 10) - 1, 1);
      const headerLabel = Number.isNaN(dt.getTime())
        ? mKey
        : dt.toLocaleString("en-GB", { month: "long", year: "numeric" });
      nextGrid[0].push(headerLabel);
      colByMonthKey.set(mKey, colIdx);
    }

    if (freshPl.categories.size > 0) {
      for (let r = 1; r < nextGrid.length; r++) {
        const rawTitle = String(nextGrid[r]?.[0] || "").trim();
        if (!rawTitle || isSectionOrSummaryTitle_(rawTitle)) continue;
        const rowHasNumeric = nextGrid[r].slice(1).some((v) => {
          if (v === "" || v === null || v === undefined) return false;
          const n = Number(String(v).replace(/[£$€,\s]/g, ""));
          return Number.isFinite(n);
        });
        if (!rowHasNumeric) continue;
        const rowNorm = rawTitle.replace(/^\d+\s*[-–]\s*/, "").toLowerCase().trim();
        if (rowNorm && !freshPl.categories.has(rowNorm)) {
          while (nextGrid[r].length <= colIdx) nextGrid[r].push("");
          nextGrid[r][colIdx] = 0;
        }
      }
    }

    for (const [norm, item] of freshPl.categories.entries()) {
      const title = String(item?.originalTitle || norm || "").trim();
      if (!title) continue;
      const cleanNorm = String(norm || title.replace(/^\d+\s*[-–]\s*/, "").toLowerCase().trim());
      let r0 = rowByNorm.get(cleanNorm);
      if (r0 === undefined) {
        r0 = nextGrid.length;
        nextGrid.push([title]);
        rowByNorm.set(cleanNorm, r0);
      }
      while (nextGrid[r0].length <= colIdx) nextGrid[r0].push("");
      nextGrid[r0][colIdx] = item?.amount ?? 0;
    }
  }

  return nextGrid;
}

/**
 * Extracts all quarantined P&L categories with held £ amounts by month,
 * enclosing P&L section, and suggested classification.
 */
export function extractQuarantinedPLCategoriesWithAmounts({
  plCompGrid = null,
  plCompSeedColsAtoE = null,
  plCompB180To229 = null,
  plCompQuarantinedCategories = null,
  plFromAppGrid = [],
  targetMonthKey = "",
  clientName = "",
} = {}) {
  const quarantinedNames = extractQuarantinedNamesFromGrid({
    plCompGrid,
    plCompSeedColsAtoE,
    plCompB180To229,
    plCompQuarantinedCategories,
  });
  if (quarantinedNames.length === 0) return [];

  const cleanTargetMonthKey = String(targetMonthKey || "").trim();
  const safePlGrid = Array.isArray(plFromAppGrid) ? plFromAppGrid : [];
  const headerRow = Array.isArray(safePlGrid[0]) ? safePlGrid[0] : [];

  const monthColumns = [];
  for (let c = 1; c < headerRow.length; c++) {
    const parsed = parsePlHeaderMonthKey_(headerRow[c]);
    if (parsed) {
      monthColumns.push({ colIdx: c, monthKey: parsed.monthKey, label: parsed.label });
    }
  }

  // Index non-section rows from PLFromApp
  const exactRowByRawLower = new Map();
  const rowByNormClean = new Map();
  for (let r = 1; r < safePlGrid.length; r++) {
    const rawTitle = String(safePlGrid[r]?.[0] || "").trim();
    if (!rawTitle || isSectionOrSummaryTitle_(rawTitle)) continue;
    const rawLower = rawTitle.toLowerCase();
    const normClean = rawTitle.replace(/^\d+\s*[-–]\s*/, "").toLowerCase().trim();
    if (!exactRowByRawLower.has(rawLower)) exactRowByRawLower.set(rawLower, safePlGrid[r]);
    if (normClean && !rowByNormClean.has(normClean)) rowByNormClean.set(normClean, safePlGrid[r]);
  }

  const items = quarantinedNames.map((catName) => {
    const cleanName = catName.replace(/^\d+\s*[-–]\s*/, "").trim();
    const normClean = cleanName.toLowerCase();
    const isOtherExpenses = /^other\s+expenses?$/i.test(cleanName);

    const matchedRow =
      exactRowByRawLower.get(catName.toLowerCase()) ||
      rowByNormClean.get(normClean) ||
      null;

    const amountByMonthKey = new Map();
    if (matchedRow) {
      for (const mc of monthColumns) {
        const num = parsePlNumericAmount_(matchedRow[mc.colIdx]);
        const rounded = Math.round(num * 100) / 100;
        if (Math.abs(rounded) >= 0.005) {
          const prev = amountByMonthKey.get(mc.monthKey);
          const nextAmt = Math.round(((prev?.amount || 0) + rounded) * 100) / 100;
          amountByMonthKey.set(mc.monthKey, {
            monthKey: mc.monthKey,
            label: mc.label,
            amount: nextAmt,
          });
        }
      }
    }

    const monthlyAmounts = Array.from(amountByMonthKey.values())
      .filter((m) => Math.abs(m.amount) >= 0.005)
      .sort((a, b) => b.monthKey.localeCompare(a.monthKey));

    const targetMonthEntry = cleanTargetMonthKey ? amountByMonthKey.get(cleanTargetMonthKey) : null;
    const targetMonthAmount = targetMonthEntry ? Math.round(targetMonthEntry.amount * 100) / 100 : 0;
    const hasTargetMonthAmount = Boolean(cleanTargetMonthKey && Math.abs(targetMonthAmount) >= 0.005);
    const totalHeldAmount = Math.round(monthlyAmounts.reduce((sum, m) => sum + m.amount, 0) * 100) / 100;

    const sectionInfo = detectPLSectionForAccount(safePlGrid, catName);
    const suggestedClassification = isOtherExpenses
      ? "non_delivery_expense"
      : (sectionInfo?.suggestedClassification || "delivery_expense");

    return {
      categoryName: catName,
      cleanName,
      alertKey: clientName ? `unmapped_pl_category|${clientName}|${catName}` : "",
      plSection: sectionInfo?.rawSection || null,
      plSectionType: sectionInfo?.sectionType || null,
      suggestedClassification,
      targetMonthKey: cleanTargetMonthKey,
      targetMonthAmount,
      hasTargetMonthAmount,
      monthlyAmounts,
      totalHeldAmount,
    };
  });

  items.sort((a, b) => {
    if (a.hasTargetMonthAmount !== b.hasTargetMonthAmount) return a.hasTargetMonthAmount ? -1 : 1;
    const absTargetDiff = Math.abs(b.targetMonthAmount) - Math.abs(a.targetMonthAmount);
    if (Math.abs(absTargetDiff) >= 0.005) return absTargetDiff;
    const aHasAny = a.monthlyAmounts.length > 0;
    const bHasAny = b.monthlyAmounts.length > 0;
    if (aHasAny !== bHasAny) return aHasAny ? -1 : 1;
    const absTotalDiff = Math.abs(b.totalHeldAmount) - Math.abs(a.totalHeldAmount);
    if (Math.abs(absTotalDiff) >= 0.005) return absTotalDiff;
    return a.cleanName.localeCompare(b.cleanName);
  });

  return items;
}

/**
 * Loads quarantined P&L categories with monthly amounts for a client.
 * Zero extra DB or Google Sheets calls when a supplied PLComp quarantine slice is empty.
 */
export async function loadQuarantinedPLCategoriesForClient({
  sbCtx = null,
  clientName = "",
  masterSheetId = "",
  targetMonthKey = "",
  sheets = null,
  plCompGrid = null,
  plCompSeedColsAtoE = null,
  plCompB180To229 = null,
  plCompQuarantinedCategories = null,
  plFromAppGrid = null,
} = {}) {
  try {
    const hasPreloadedQuarantine = Boolean(
      (Array.isArray(plCompGrid) && plCompGrid.length > 0) ||
      (Array.isArray(plCompSeedColsAtoE) && plCompSeedColsAtoE.length > 0) ||
      (Array.isArray(plCompB180To229) && plCompB180To229.length > 0) ||
      (Array.isArray(plCompQuarantinedCategories) && plCompQuarantinedCategories.length > 0)
    );

    if (hasPreloadedQuarantine) {
      const preNames = extractQuarantinedNamesFromGrid({
        plCompGrid,
        plCompSeedColsAtoE,
        plCompB180To229,
        plCompQuarantinedCategories,
      });
      if (preNames.length === 0) return [];
    }

    let resolvedSeed = plCompSeedColsAtoE;
    let resolvedB180 = plCompB180To229;
    let resolvedOverflow = plCompQuarantinedCategories;
    let resolvedPlFromApp = Array.isArray(plFromAppGrid) && plFromAppGrid.length > 0 ? plFromAppGrid : null;

    const isSupabaseMaster = Boolean(sbCtx?.masterMode === "supabase" && sbCtx?.clientId);

    if (isSupabaseMaster) {
      const needSeed = !hasPreloadedQuarantine;
      const needPlFromApp = !resolvedPlFromApp;
      if (needSeed || needPlFromApp) {
        const bundle = await preloadClientRelationalMasterBundle(sbCtx, {
          source: "db",
          tables: ["plLines"],
        });
        if (needSeed) {
          resolvedSeed = bundle?.config?.pl_comp_meta?.seedColsAtoE || [];
          resolvedOverflow = Array.isArray(bundle?.config?.pl_comp_meta?.quarantinedCategories)
            ? bundle.config.pl_comp_meta.quarantinedCategories
            : [];
          const namesAfterLoad = extractQuarantinedNamesFromGrid({
            plCompGrid,
            plCompSeedColsAtoE: resolvedSeed,
            plCompB180To229: resolvedB180,
            plCompQuarantinedCategories: resolvedOverflow,
          });
          if (namesAfterLoad.length === 0) return [];
        }
        if (needPlFromApp && bundle) {
          const rawTabs = buildBaseRawMasterTabsFromBundle(bundle, ["PLFromApp"]);
          resolvedPlFromApp = rawTabs?.PLFromApp || [];
        }
      }
    } else if (masterSheetId && !String(masterSheetId).startsWith("rel:") && sheets) {
      if (!hasPreloadedQuarantine) {
        const bResp = await withRetry(() =>
          sheets.spreadsheets.values.get({
            spreadsheetId: masterSheetId,
            range: "PLComp!B180:B229",
            valueRenderOption: "FORMATTED_VALUE",
          })
        );
        resolvedB180 = bResp?.data?.values || [];
        const namesAfterLoad = extractQuarantinedNamesFromGrid({
          plCompB180To229: resolvedB180,
        });
        if (namesAfterLoad.length === 0) return [];
      }

      if (!resolvedPlFromApp) {
        const plResp = await withRetry(() =>
          sheets.spreadsheets.values.get({
            spreadsheetId: masterSheetId,
            range: "PLFromApp!A1:AZ350",
            valueRenderOption: "UNFORMATTED_VALUE",
          })
        ).catch(() => null);
        resolvedPlFromApp = plResp?.data?.values || [];
      }
    }

    return extractQuarantinedPLCategoriesWithAmounts({
      plCompGrid,
      plCompSeedColsAtoE: resolvedSeed,
      plCompB180To229: resolvedB180,
      plCompQuarantinedCategories: resolvedOverflow,
      plFromAppGrid: resolvedPlFromApp || [],
      targetMonthKey,
      clientName: sbCtx?.clientName || clientName || "",
    });
  } catch (err) {
    console.warn(`[plQuarantineService] Failed loading quarantined categories for ${clientName || "client"}:`, err?.message || err);
    return [];
  }
}

const _inProcessClassifyLockQueues = new Map();

function normalizeLockClientKey_(clientName) {
  return String(clientName || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "_");
}

/**
 * Serializes category classification and quarantine metadata read-modify-writes
 * per client across both the current Node process and distributed serverless
 * instances (via Redis NX lock when available).
 */
export async function withClientPlClassifyWriteLock(
  clientName,
  fn,
  { ttlSecs = 20, maxWaitMs = 15000 } = {}
) {
  const clientKey = normalizeLockClientKey_(clientName);
  if (!clientKey) return await fn();

  const runSerializedInProcess = async () => {
    const prev = _inProcessClassifyLockQueues.get(clientKey) || Promise.resolve();
    /** @type {((value?: any) => void) | undefined} */
    let releaseQueue;
    const gate = new Promise((resolve) => {
      releaseQueue = resolve;
    });
    const nextChain = prev.then(() => gate, () => gate);
    _inProcessClassifyLockQueues.set(clientKey, nextChain);
    await prev.catch(() => {});

    try {
      const redisReady = await ensureRedisConnected(300).catch(() => false);
      if (!redisReady || !redisClient?.isOpen) {
        return await fn();
      }

      const lockKey = `pulse:pl_classify_write_lock:${clientKey}`;
      const token = randomUUID();
      const deadline = Date.now() + maxWaitMs;
      let acquired = false;

      while (Date.now() <= deadline) {
        try {
          const res = await redisClient.set(lockKey, token, { NX: true, EX: ttlSecs });
          if (res === "OK") {
            acquired = true;
            break;
          }
        } catch {
          break;
        }
        await new Promise((r) => setTimeout(r, 90 + Math.floor(Math.random() * 50)));
      }

      if (!acquired) {
        console.warn(`[plQuarantineService] Proceeding without Redis write lock after timeout for "${clientName}".`);
      }

      try {
        return await fn();
      } finally {
        if (acquired && redisClient?.isOpen) {
          try {
            const cur = await redisClient.get(lockKey);
            if (cur === token) {
              await redisClient.del(lockKey);
            }
          } catch { }
        }
      }
    } finally {
      releaseQueue?.();
      if (_inProcessClassifyLockQueues.get(clientKey) === nextChain) {
        _inProcessClassifyLockQueues.delete(clientKey);
      }
    }
  };

  return runSerializedInProcess();
}

export async function acquireCoalescedPlOutgoingsSyncSlot(clientName, { ttlSecs = 90 } = {}) {
  const clientKey = normalizeLockClientKey_(clientName);
  if (!clientKey) return { acquired: true, token: null, distributed: false };

  const redisReady = await ensureRedisConnected(300).catch(() => false);
  if (!redisReady || !redisClient?.isOpen) {
    return { acquired: true, token: null, distributed: false };
  }

  const lockKey = `pulse:pl_classify_sync_lock:${clientKey}`;
  const rerunKey = `pulse:pl_classify_sync_rerun:${clientKey}`;
  const token = randomUUID();

  try {
    const res = await redisClient.set(lockKey, token, { NX: true, EX: ttlSecs });
    if (res === "OK") {
      return { acquired: true, token, distributed: true };
    }
    await redisClient.set(rerunKey, "1", { EX: 180 }).catch(() => {});
    return { acquired: false, token: null, distributed: true };
  } catch {
    return { acquired: true, token: null, distributed: false };
  }
}

export async function releaseCoalescedPlOutgoingsSyncSlot(clientName, token) {
  if (!token || !redisClient?.isOpen) return;
  const clientKey = normalizeLockClientKey_(clientName);
  if (!clientKey) return;
  const lockKey = `pulse:pl_classify_sync_lock:${clientKey}`;
  try {
    const cur = await redisClient.get(lockKey);
    if (cur === token) {
      await redisClient.del(lockKey);
    }
  } catch { }
}

export async function consumeCoalescedPlOutgoingsSyncRerun(clientName) {
  if (!redisClient?.isOpen) return false;
  const clientKey = normalizeLockClientKey_(clientName);
  if (!clientKey) return false;
  const rerunKey = `pulse:pl_classify_sync_rerun:${clientKey}`;
  try {
    const flag = await redisClient.get(rerunKey);
    if (flag) {
      await redisClient.del(rerunKey);
      return true;
    }
  } catch { }
  return false;
}

const RELEASED_QUARANTINE_PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const _pendingReleasedQuarantineByClient = new Map();

function normalizeReleasedCategoryName_(raw) {
  const norm = String(raw || "").replace(/^\d+\s*[-–]\s*/, "").toLowerCase().trim();
  if (!norm || RELEASED_QUARANTINE_PROTOTYPE_KEYS.has(norm)) return "";
  return norm;
}

/**
 * Records a P&L category released from quarantine into Outgoings so the
 * immediately following expense-breakdown sync can still raise a P&L update
 * alert (including when the Outgoings row was synchronously pre-populated).
 */
export async function recordReleasedQuarantineCategory(
  clientName,
  { categoryName = undefined, prePopulatedBaselineZero = false } = {}
) {
  const clientKey = normalizeLockClientKey_(clientName);
  const normName = normalizeReleasedCategoryName_(categoryName);
  if (!clientKey || !normName) return false;

  const flag = Boolean(prePopulatedBaselineZero);
  const token = `${flag ? "1" : "0"}|${normName}`;

  let clientMap = _pendingReleasedQuarantineByClient.get(clientKey);
  if (!clientMap) {
    clientMap = new Map();
    _pendingReleasedQuarantineByClient.set(clientKey, clientMap);
  }
  const prev = clientMap.get(normName);
  const tokens = prev?.tokens ? new Set(prev.tokens) : new Set();
  tokens.add(token);
  clientMap.set(normName, {
    normName,
    prePopulatedBaselineZero: Boolean(prev?.prePopulatedBaselineZero || flag),
    tokens,
  });

  const redisReady = await ensureRedisConnected(300).catch(() => false);
  if (redisReady && redisClient?.isOpen && typeof redisClient.sAdd === "function") {
    const redisKey = `pulse:pl_released_quarantine:${clientKey}`;
    try {
      await redisClient.sAdd(redisKey, token);
      if (typeof redisClient.expire === "function") {
        await redisClient.expire(redisKey, 600).catch(() => {});
      }
    } catch { }
  }

  return true;
}

/**
 * Reads pending released-quarantine category markers for a client without
 * consuming them (call `acknowledgeReleasedQuarantineCategories` after commit).
 */
export async function peekReleasedQuarantineCategories(clientName) {
  const clientKey = normalizeLockClientKey_(clientName);
  if (!clientKey) return [];

  const merged = new Map();
  const mergeItem = (normName, prePopulatedBaselineZero, rawToken = null) => {
    if (!normName || RELEASED_QUARANTINE_PROTOTYPE_KEYS.has(normName)) return;
    const prev = merged.get(normName);
    const tokens = prev?._tokens ? new Set(prev._tokens) : new Set();
    if (rawToken) tokens.add(rawToken);
    merged.set(normName, {
      normName,
      prePopulatedBaselineZero: Boolean(prev?.prePopulatedBaselineZero || prePopulatedBaselineZero),
      _tokens: [...tokens],
    });
  };

  const localMap = _pendingReleasedQuarantineByClient.get(clientKey);
  if (localMap) {
    for (const entry of localMap.values()) {
      for (const tok of entry.tokens || []) {
        mergeItem(entry.normName, entry.prePopulatedBaselineZero, tok);
      }
      if (!entry.tokens || entry.tokens.size === 0) {
        mergeItem(entry.normName, entry.prePopulatedBaselineZero);
      }
    }
  }

  const redisReady = await ensureRedisConnected(300).catch(() => false);
  if (redisReady && redisClient?.isOpen && typeof redisClient.sMembers === "function") {
    const redisKey = `pulse:pl_released_quarantine:${clientKey}`;
    try {
      const members = await redisClient.sMembers(redisKey);
      for (const rawTok of members || []) {
        const m = String(rawTok || "").match(/^([01])\|(.+)$/);
        if (!m) continue;
        const normName = normalizeReleasedCategoryName_(m[2]);
        if (!normName) continue;
        mergeItem(normName, m[1] === "1", String(rawTok));
      }
    } catch { }
  }

  return [...merged.values()];
}

/**
 * Removes only the exact peeked released-quarantine entries/tokens after commit
 * so concurrent classifications arriving during an in-flight sync are preserved.
 */
export async function acknowledgeReleasedQuarantineCategories(clientName, entries = []) {
  const clientKey = normalizeLockClientKey_(clientName);
  if (!clientKey || !Array.isArray(entries) || entries.length === 0) return;

  const tokensToRemove = new Set();
  const localMap = _pendingReleasedQuarantineByClient.get(clientKey);

  for (const entry of entries) {
    const normName = normalizeReleasedCategoryName_(
      typeof entry === "string" ? entry : (entry?.normName || entry?.cleanName || entry?.categoryName)
    );
    const entryTokens = Array.isArray(entry?._tokens) ? entry._tokens.filter(Boolean) : [];
    for (const t of entryTokens) tokensToRemove.add(t);

    if (localMap && normName && localMap.has(normName)) {
      const cur = localMap.get(normName);
      if (entryTokens.length > 0 && cur?.tokens instanceof Set) {
        for (const t of entryTokens) cur.tokens.delete(t);
        if (cur.tokens.size === 0) {
          localMap.delete(normName);
        } else {
          cur.prePopulatedBaselineZero = Array.from(cur.tokens).some((t) => t.startsWith("1|"));
        }
      } else if (!cur?.prePopulatedBaselineZero || entry?.prePopulatedBaselineZero) {
        localMap.delete(normName);
      }
    }
  }

  if (localMap && localMap.size === 0) {
    _pendingReleasedQuarantineByClient.delete(clientKey);
  }

  if (tokensToRemove.size > 0 && redisClient?.isOpen && typeof redisClient.sRem === "function") {
    const redisKey = `pulse:pl_released_quarantine:${clientKey}`;
    await redisClient.sRem(redisKey, [...tokensToRemove]).catch(() => {});
  }
}

export async function clearReleasedQuarantineCategoriesForTest_(clientName = "") {
  if (clientName) {
    const clientKey = normalizeLockClientKey_(clientName);
    if (!clientKey) return;
    _pendingReleasedQuarantineByClient.delete(clientKey);
    if (redisClient?.isOpen && typeof redisClient.del === "function") {
      await redisClient.del(`pulse:pl_released_quarantine:${clientKey}`).catch(() => {});
    }
    return;
  }
  _pendingReleasedQuarantineByClient.clear();
}
