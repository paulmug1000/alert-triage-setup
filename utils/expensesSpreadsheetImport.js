/**
 * Client-side expenses spreadsheet parser and template builder.
 * Converts uploaded .xlsx / .xls / .csv rows into a normalized 12-month FY import
 * payload ready for /api/pma/expenses (action: "import_expenses_spreadsheet"),
 * respecting reconciled/locked months, VAT, Delivery %, and the 99-category limit.
 */

import {
  normalizeMatchKey,
  parseSpreadsheetMonthHeader,
  parseBudgetAmountCell,
  parseBudgetPercentCell,
} from "./budgetSpreadsheetImport.js";
import { isSystemManagedCommissionExpenseLabel } from "./outgoingFyVisibilityHelpers.js";

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function parseNumQuick(val) {
  if (typeof val === "number") return Number.isFinite(val) ? val : 0;
  const s = String(val ?? "").replace(/[£$€,\s%]/g, "").trim();
  const n = parseFloat(s);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Parse an uploaded VAT cell into "Yes", "No", or null (not provided/unrecognized).
 */
export function parseExpenseVatCell(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "boolean") return raw ? "Yes" : "No";
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) return null;
    return raw > 0 ? "Yes" : "No";
  }
  const s = normalizeMatchKey(raw);
  if (!s || s === "-" || s === "—" || s === "n/a") return null;
  if (/^(yes|y|true|1|vat|std|standard(\s+rate)?|inc(\.?|\s+)vat|20%?)$/.test(s)) {
    return "Yes";
  }
  if (/^(no|n|false|0|0%|none|exempt|zero(\s+rated)?|outside\s+scope|no\s+vat|ex(\.?|\s+)vat)$/.test(s)) {
    return "No";
  }
  const pctMatch = s.match(/^(\d+(?:\.\d+)?)\s*%$/);
  if (pctMatch) {
    return parseFloat(pctMatch[1]) > 0 ? "Yes" : "No";
  }
  return null;
}

/**
 * Parse an uploaded Delivery % cell into a clamped 0..100 number, or null.
 */
export function parseExpenseDeliveryPctCell(raw) {
  if (raw === null || raw === undefined || String(raw).trim() === "") return null;
  const pct = parseBudgetPercentCell(raw);
  if (pct !== null) return pct;
  const s = normalizeMatchKey(raw);
  if (!s || s === "-" || s === "—") return null;
  if (/^(yes|y|true|delivery|direct|cos|cost of sales)$/.test(s)) return 100;
  if (/^(no|n|false|non[- ]?delivery|overhead|admin|indirect)$/.test(s)) return 0;
  return null;
}

function isExpenseSummaryOrSkippedLabel(labelNorm) {
  if (!labelNorm) return true;
  if (labelNorm === "hide" || /^recharged expenses\b/.test(labelNorm) || isSystemManagedCommissionExpenseLabel(labelNorm)) return true;
  if (/^(fy\s*)?total(\b|\s)|^subtotal\b|^grand total\b/.test(labelNorm)) return true;
  if (
    /^(gross profit|operating profit|net profit|profit before tax|ebitda|gross margin|operating margin|net margin|profit share|making up cos|budgeted overheads|overheads as %|total cost of sales|total cos|total overheads|total other expenses|total contractors|total salaries|total remuneration|total staff|cost of sales total)/.test(
      labelNorm
    )
  ) {
    return true;
  }
  if (/margin\s*%?$|as\s*%\s*of/.test(labelNorm)) return true;
  return false;
}

function detectExpenseSectionHeading(raw) {
  const norm = normalizeMatchKey(raw);
  if (!norm) return null;
  if (
    /^(delivery\s+expenses?|other\s+expenses?\s*[-–—]\s*delivery|delivery\s+overheads?|direct\s+expenses?)$/.test(
      norm
    )
  ) {
    return { kind: "expense", deliveryPct: 100 };
  }
  if (
    /^(non[- ]?delivery\s+expenses?|other\s+expenses?\s*[-–—]\s*non[- ]?del(ivery)?|other\s+expenses?|overheads?|operating\s+expenses?|expenses?|non[- ]?delivery)$/.test(
      norm
    )
  ) {
    return { kind: "expense", deliveryPct: 0 };
  }
  if (
    /^(overview|top[- ]level|revenue & direct costs?|income & direct costs?|p&l summary|revenue|income|direct costs?|contractors?|subcontractors?|freelancers?|dividends?|div in lieu.*|salaries|payroll|staff costs?|employees?|wages & salaries)$/.test(
      norm
    )
  ) {
    return { kind: "non_expense", deliveryPct: null };
  }
  return null;
}

function isExplicitNonExpenseSection(raw) {
  const norm = normalizeMatchKey(raw);
  if (!norm) return false;
  if (
    norm.includes("ignore") ||
    norm.includes("skip") ||
    norm.includes("revenue") ||
    norm.includes("income") ||
    norm.includes("turnover") ||
    norm.includes("direct cost") ||
    norm.includes("cost of sale") ||
    norm === "cos" ||
    norm.includes("dividend") ||
    norm.includes("contractor") ||
    norm.includes("subcontractor") ||
    norm.includes("salary") ||
    norm.includes("salaries") ||
    norm.includes("payroll")
  ) {
    return true;
  }
  return false;
}

function isExplicitExpenseSection(raw) {
  const norm = normalizeMatchKey(raw);
  if (!norm) return false;
  return (
    norm.includes("expense") ||
    norm.includes("overhead") ||
    norm.includes("delivery") ||
    norm.includes("non-delivery")
  );
}

/**
 * Parse a 2D array of spreadsheet cells (e.g. from SheetJS `sheet_to_json(..., { header: 1, raw: true })`)
 * into normalized FY expense items and preview diagnostics.
 */
export function parseExpensesSpreadsheetRows(
  rows = [],
  { fyMonthLabels = [], fyMonthCols = [], existingExpenses = [] } = {}
) {
  const warnings = [];
  if (!Array.isArray(rows) || rows.length === 0) {
    return {
      detectedHeaderRow: -1,
      matchedMonths: [],
      hasVatColumn: false,
      hasDeliveryPctColumn: false,
      warnings: ["The selected section appears to be empty."],
      items: [],
      stats: {
        totalRowsScanned: 0,
        matchedMonthsCount: 0,
        unlockedMonthsCount: 0,
        reconciledMonthsCount: 0,
        importableCount: 0,
      },
    };
  }

  const normalizedFyCols =
    Array.isArray(fyMonthCols) && fyMonthCols.length > 0
      ? fyMonthCols.map((mc, idx) => ({
          fySlotIdx: idx,
          label: String(mc?.label || fyMonthLabels?.[idx] || `Month ${idx + 1}`),
          isoMonth: mc?.isoMonth ? String(mc.isoMonth).trim() : null,
          isReconciled: Boolean(mc?.isReconciled),
        }))
      : (fyMonthLabels || []).map((lbl, idx) => ({
          fySlotIdx: idx,
          label: String(lbl || `Month ${idx + 1}`),
          isoMonth: null,
          isReconciled: false,
        }));

  const fySlotByIsoYm = new Map();
  const fySlotByShort = new Map();
  const reconciledSlotSet = new Set();
  normalizedFyCols.forEach((entry) => {
    const parsedLbl = parseSpreadsheetMonthHeader(entry.label);
    const resolvedIso = entry.isoMonth || parsedLbl?.isoYm || null;
    if (resolvedIso) fySlotByIsoYm.set(resolvedIso, entry.fySlotIdx);
    if (parsedLbl?.shortLabel) fySlotByShort.set(normalizeMatchKey(parsedLbl.shortLabel), entry.fySlotIdx);
    fySlotByShort.set(normalizeMatchKey(entry.label), entry.fySlotIdx);
    if (entry.isReconciled) reconciledSlotSet.add(entry.fySlotIdx);
  });

  // Scan first 25 rows to locate the header row containing month columns.
  // Prefer the first row with >= 3 month columns; otherwise accept >= 2 month columns (or 1 if category header present).
  let headerRowIdx = -1;
  let monthColumnMap = [];
  let labelColIdx = 0;
  let sectionColIdx = -1;
  let vatColIdx = -1;
  let delPctColIdx = -1;

  const scanLimit = Math.min(rows.length, 25);
  let bestFallbackCandidate = null;

  const evaluateCandidateRow = (r, row) => {
    const parsedCols = [];
    let hasCategoryHeaderHint = false;
    for (let c = 0; c < row.length; c++) {
      const p = parseSpreadsheetMonthHeader(row[c]);
      if (p) {
        parsedCols.push({ colIdx: c, parsed: p, raw: row[c] });
      } else {
        const hNorm = normalizeMatchKey(row[c]);
        if (/^(expense\s*category|category|line item|item|description|name|expense|account|cost category)$/.test(hNorm)) {
          hasCategoryHeaderHint = true;
        }
      }
    }
    return { r, row, parsedCols, hasCategoryHeaderHint };
  };

  let chosenCandidate = null;
  for (let r = 0; r < scanLimit; r++) {
    const row = Array.isArray(rows[r]) ? rows[r] : [];
    const cand = evaluateCandidateRow(r, row);
    if (cand.parsedCols.length >= 3) {
      chosenCandidate = cand;
      break;
    }
    if (cand.parsedCols.length >= 2 || (cand.parsedCols.length === 1 && cand.hasCategoryHeaderHint)) {
      if (!bestFallbackCandidate || cand.parsedCols.length > bestFallbackCandidate.parsedCols.length) {
        bestFallbackCandidate = cand;
      }
    }
  }
  if (!chosenCandidate && bestFallbackCandidate) {
    chosenCandidate = bestFallbackCandidate;
  }

  if (chosenCandidate) {
    const { r, row, parsedCols } = chosenCandidate;
    const mapped = [];
    const usedSlots = new Set();
    let directHits = 0;
    const slotLimit = Math.max(12, normalizedFyCols.length || 12);

    for (const pc of parsedCols) {
      let slot = null;
      if (pc.parsed.isoYm && fySlotByIsoYm.has(pc.parsed.isoYm)) {
        slot = fySlotByIsoYm.get(pc.parsed.isoYm);
        directHits += 1;
      } else if (pc.parsed.shortLabel && fySlotByShort.has(normalizeMatchKey(pc.parsed.shortLabel))) {
        slot = fySlotByShort.get(normalizeMatchKey(pc.parsed.shortLabel));
        directHits += 1;
      } else if (Number.isInteger(pc.parsed.genericMonthSlot)) {
        slot = pc.parsed.genericMonthSlot;
      }
      if (Number.isInteger(slot) && slot >= 0 && slot < slotLimit && !usedSlots.has(slot)) {
        usedSlots.add(slot);
        mapped.push({
          colIdx: pc.colIdx,
          fySlotIdx: slot,
          headerText: pc.parsed.shortLabel || String(pc.raw || ""),
        });
      }
    }

    if (directHits === 0 && parsedCols.length >= 1) {
      mapped.length = 0;
      const limit = Math.min(slotLimit, parsedCols.length);
      for (let i = 0; i < limit; i++) {
        mapped.push({
          colIdx: parsedCols[i].colIdx,
          fySlotIdx: i,
          headerText: parsedCols[i].parsed.shortLabel || String(parsedCols[i].raw || ""),
        });
      }
      if (normalizedFyCols.length > 0) {
        warnings.push(
          `Month column headers did not match the selected financial year dates directly; mapped left-to-right into ${
            limit === 1 ? "Month 1" : `Months 1–${limit}`
          }.`
        );
      }
    }

    if (mapped.length >= 1) {
      headerRowIdx = r;
      monthColumnMap = mapped;
      const monthColSet = new Set(parsedCols.map((pc) => pc.colIdx));
      const firstMonthCol = Math.min(...parsedCols.map((pc) => pc.colIdx));

      for (let c = 0; c < row.length; c++) {
        if (monthColSet.has(c)) continue;
        const hNorm = normalizeMatchKey(row[c]);
        if (!hNorm) continue;
        if (c < firstMonthCol && /^(section|group|type|category type)$/.test(hNorm)) {
          sectionColIdx = c;
        } else if (/^(vat\??|vat\s*applicable|inc\.?\s*vat|includes?\s*vat)$/.test(hNorm)) {
          vatColIdx = c;
        } else if (
          /^(del\s*%|delivery\s*%|delivery\s*pct|delivery\s*percentage|delivery\??|delivery\s*\/\s*non[- ]?delivery)$/.test(
            hNorm
          )
        ) {
          delPctColIdx = c;
        } else if (
          c <= firstMonthCol &&
          /^(expense\s*category|category|line item|item|description|name|expense|account|cost category)$/.test(hNorm)
        ) {
          labelColIdx = c;
        }
      }
      if ((sectionColIdx === labelColIdx || vatColIdx === labelColIdx || delPctColIdx === labelColIdx) && firstMonthCol >= 2) {
        for (let c = 0; c < firstMonthCol; c++) {
          if (c !== sectionColIdx && c !== vatColIdx && c !== delPctColIdx) {
            labelColIdx = c;
            break;
          }
        }
      }
    }
  }

  if (headerRowIdx === -1 || monthColumnMap.length === 0) {
    return {
      detectedHeaderRow: -1,
      matchedMonths: [],
      hasVatColumn: false,
      hasDeliveryPctColumn: false,
      warnings: [
        "Could not detect a header row with month columns (e.g. Apr 26, May 26, Jun 26 or 2026-04).",
      ],
      items: [],
      stats: {
        totalRowsScanned: rows.length,
        matchedMonthsCount: 0,
        unlockedMonthsCount: 0,
        reconciledMonthsCount: 0,
        importableCount: 0,
      },
    };
  }

  const matchedMonths = monthColumnMap
    .map((m) => ({
      fySlotIdx: m.fySlotIdx,
      headerText: m.headerText,
      targetLabel: normalizedFyCols[m.fySlotIdx]?.label || fyMonthLabels[m.fySlotIdx] || `Month ${m.fySlotIdx + 1}`,
      isReconciled: reconciledSlotSet.has(m.fySlotIdx),
    }))
    .sort((a, b) => a.fySlotIdx - b.fySlotIdx);

  const unlockedMatchedSlots = new Set(matchedMonths.filter((m) => !m.isReconciled).map((m) => m.fySlotIdx));
  const reconciledMatchedMonths = matchedMonths.filter((m) => m.isReconciled);

  if (reconciledMatchedMonths.length > 0) {
    warnings.push(
      `${reconciledMatchedMonths.length} reconciled ${reconciledMatchedMonths.length === 1 ? "month" : "months"} (${reconciledMatchedMonths
        .map((m) => m.targetLabel)
        .join(", ")}) ${reconciledMatchedMonths.length === 1 ? "is" : "are"} locked and will be skipped during import.`
    );
  }
  if (unlockedMatchedSlots.size === 0) {
    warnings.push(
      "All matched months in this financial year are reconciled and locked. Switch to an unlocked financial year to import."
    );
  }

  const existingByNorm = new Map();
  let existingPopulatedCount = 0;
  for (const exp of existingExpenses || []) {
    const rawCat = String(exp?.category || "").trim();
    if (!rawCat || exp?.isSystemRow || rawCat.toLowerCase() === "hide" || /^recharged expenses/i.test(rawCat) || isSystemManagedCommissionExpenseLabel(rawCat)) {
      continue;
    }
    const norm = normalizeMatchKey(rawCat);
    if (!norm) continue;
    existingPopulatedCount += 1;
    if (!existingByNorm.has(norm)) {
      const delNum = Math.max(0, Math.min(100, round2(parseNumQuick(exp?.deliveryPct))));
      existingByNorm.set(norm, {
        category: rawCat,
        vat: String(exp?.vat || "").toLowerCase() === "yes" ? "Yes" : "No",
        deliveryPctNum: delNum,
        isDelivery: Boolean(exp?.isDelivery) || delNum > 0,
      });
    }
  }

  const items = [];
  let currentSectionState = { kind: "expense", defaultDelPct: null };
  let nonExpenseSkippedCount = 0;
  const seenNormCounts = new Map();

  for (let r = headerRowIdx + 1; r < rows.length; r++) {
    const row = Array.isArray(rows[r]) ? rows[r] : [];
    const rawLabel = String(row[labelColIdx] ?? "").trim();
    const rawSectionCol = sectionColIdx >= 0 ? String(row[sectionColIdx] ?? "").trim() : "";

    const months = new Array(12).fill(0);
    let hasAnyProvided = false;
    let hasUnlockedProvided = false;
    let hasUnlockedNonZero = false;

    for (const mc of monthColumnMap) {
      const res = parseBudgetAmountCell(row[mc.colIdx]);
      if (res.provided) {
        hasAnyProvided = true;
        if (mc.fySlotIdx >= 0 && mc.fySlotIdx < 12) {
          months[mc.fySlotIdx] = res.value;
          if (unlockedMatchedSlots.has(mc.fySlotIdx)) {
            hasUnlockedProvided = true;
            if (Math.abs(res.value) > 0.004) hasUnlockedNonZero = true;
          }
        }
      }
    }

    if (!rawLabel && !hasAnyProvided) continue;

    // Detect standalone section headers with no monthly values
    if (rawLabel && !hasAnyProvided) {
      const heading = detectExpenseSectionHeading(rawLabel);
      if (heading) {
        currentSectionState = { kind: heading.kind, defaultDelPct: heading.deliveryPct };
        continue;
      }
    }

    if (!rawLabel) continue;
    const normLabel = normalizeMatchKey(rawLabel);
    if (isExpenseSummaryOrSkippedLabel(normLabel)) continue;

    if (rawSectionCol) {
      if (isExplicitNonExpenseSection(rawSectionCol)) {
        nonExpenseSkippedCount += 1;
        continue;
      }
    } else if (currentSectionState.kind === "non_expense") {
      nonExpenseSkippedCount += 1;
      continue;
    }

    const existingMatch = existingByNorm.get(normLabel) || null;
    const vatParsed = vatColIdx >= 0 ? parseExpenseVatCell(row[vatColIdx]) : null;
    const delPctParsed = delPctColIdx >= 0 ? parseExpenseDeliveryPctCell(row[delPctColIdx]) : null;
    const sectionImpliedDelPct =
      rawSectionCol && isExplicitExpenseSection(rawSectionCol) && normalizeMatchKey(rawSectionCol).includes("delivery") && !normalizeMatchKey(rawSectionCol).includes("non-delivery")
        ? 100
        : currentSectionState.defaultDelPct;

    const effectiveVat = vatParsed ?? existingMatch?.vat ?? "No";
    const effectiveDelPct =
      delPctParsed !== null
        ? delPctParsed
        : sectionImpliedDelPct !== null
          ? sectionImpliedDelPct
          : existingMatch
            ? existingMatch.deliveryPctNum
            : 0;

    let unlockedTotal = 0;
    let lockedTotal = 0;
    for (const m of matchedMonths) {
      const amt = Number(months[m.fySlotIdx]) || 0;
      if (m.isReconciled) lockedTotal += amt;
      else unlockedTotal += amt;
    }
    unlockedTotal = round2(unlockedTotal);
    lockedTotal = round2(lockedTotal);
    const total = round2(unlockedTotal + lockedTotal);

    seenNormCounts.set(normLabel, (seenNormCounts.get(normLabel) || 0) + 1);

    items.push({
      id: `exp-imp-${r}`,
      sourceRowIndex: r + 1,
      normKey: normLabel,
      name: rawLabel,
      vat: effectiveVat,
      hasVatValue: vatParsed !== null,
      deliveryPct: effectiveDelPct,
      hasDeliveryPctValue: delPctParsed !== null || sectionImpliedDelPct !== null,
      months,
      unlockedTotal,
      lockedTotal,
      total,
      hasNonZero: hasUnlockedNonZero,
      included: unlockedMatchedSlots.size > 0 && (hasUnlockedNonZero || Boolean(existingMatch) || hasUnlockedProvided),
      matchedExisting: Boolean(existingMatch),
      existingCategory: existingMatch?.category || null,
      existingVat: existingMatch?.vat || null,
      existingDeliveryPct: existingMatch ? existingMatch.deliveryPctNum : null,
      isDuplicateInFile: false,
    });
  }

  const duplicateNames = [];
  for (const item of items) {
    const dup = (seenNormCounts.get(item.normKey) || 0) > 1;
    item.isDuplicateInFile = dup;
    if (dup && !duplicateNames.includes(item.name)) {
      duplicateNames.push(item.name);
    }
  }

  if (nonExpenseSkippedCount > 0) {
    warnings.push(
      `Skipped ${nonExpenseSkippedCount} non-expense ${nonExpenseSkippedCount === 1 ? "row" : "rows"} (e.g. revenue, direct costs, salaries, dividends, or contractors).`
    );
  }
  if (duplicateNames.length > 0) {
    warnings.push(
      `Duplicate category ${duplicateNames.length === 1 ? "name" : "names"} detected in file (${duplicateNames.slice(0, 4).join(", ")}${duplicateNames.length > 4 ? ", ..." : ""}); the last selected row will be used.`
    );
  }

  const distinctNewKeys = new Set(
    items.filter((i) => i.included && !i.matchedExisting).map((i) => i.normKey)
  );
  if (existingPopulatedCount + distinctNewKeys.size > 99) {
    warnings.push(
      `Up to 99 expense categories are supported (${existingPopulatedCount} existing + ${distinctNewKeys.size} new selected). Deselect extra categories before importing.`
    );
  }

  return {
    detectedHeaderRow: headerRowIdx + 1,
    matchedMonths,
    hasVatColumn: vatColIdx >= 0,
    hasDeliveryPctColumn: delPctColIdx >= 0,
    warnings,
    items,
    stats: {
      totalRowsScanned: rows.length,
      matchedMonthsCount: matchedMonths.length,
      unlockedMonthsCount: unlockedMatchedSlots.size,
      reconciledMonthsCount: reconciledMatchedMonths.length,
      importableCount: items.filter((i) => i.included).length,
    },
  };
}

/**
 * Parse an .xlsx / .xls / .csv ArrayBuffer using SheetJS cleanly in the browser.
 */
export async function parseExpensesWorkbookBuffer(arrayBuffer, { sheetName = null, ...options } = {}) {
  const xlsxMod = /** @type {any} */ (await import("xlsx"));
  const XLSX = xlsxMod?.default?.read ? xlsxMod.default : xlsxMod;
  const workbook = XLSX.read(new Uint8Array(arrayBuffer), {
    type: "array",
    cellFormula: false,
    cellHTML: false,
    sheetRows: 5000,
  });
  const sheetNames = Array.isArray(workbook.SheetNames) ? workbook.SheetNames : [];
  if (sheetNames.length === 0) {
    throw new Error("The uploaded file contains no readable sections.");
  }
  const selectedSheet = sheetName && sheetNames.includes(sheetName) ? sheetName : sheetNames[0];
  const worksheet = workbook.Sheets[selectedSheet];
  const rows = XLSX.utils.sheet_to_json(worksheet, { header: 1, raw: true, defval: "" });
  const parsed = parseExpensesSpreadsheetRows(rows, options);
  return { sheetNames, selectedSheet, parsed };
}

/**
 * Generate a ready-to-fill .xlsx expenses import template Blob for the selected FY.
 */
export async function buildExpensesImportTemplateBlob({
  fyLabel = "FY",
  monthLabels = [],
  existingExpenses = [],
} = {}) {
  const xlsxMod = /** @type {any} */ (await import("xlsx"));
  const XLSX = xlsxMod?.default?.read ? xlsxMod.default : xlsxMod;
  const headers12 =
    Array.isArray(monthLabels) && monthLabels.length === 12
      ? monthLabels
      : Array.from({ length: 12 }, (_, idx) => `Month ${idx + 1}`);

  const zeros = () => new Array(12).fill(0);
  const populatedRows = (existingExpenses || [])
    .filter((exp) => {
      const cat = String(exp?.category || "").trim();
      return cat && !exp?.isSystemRow && cat.toLowerCase() !== "hide" && !/^recharged expenses/i.test(cat) && !isSystemManagedCommissionExpenseLabel(cat);
    })
    .slice(0, 99)
    .map((exp) => [
      String(exp.category).trim(),
      String(exp.vat || "").toLowerCase() === "yes" ? "Yes" : "No",
      `${Math.max(0, Math.min(100, round2(parseNumQuick(exp.deliveryPct))))}%`,
      ...zeros(),
    ]);

  const sampleRows =
    populatedRows.length > 0
      ? populatedRows
      : [
          ["Software & subscriptions", "Yes", "0%", ...zeros()],
          ["Freelance project support", "Yes", "100%", ...zeros()],
          ["Rent & office", "No", "0%", ...zeros()],
        ];

  const aoa = [
    [`Pulse Expenses Import Template (${fyLabel})`],
    ["Expense category", "VAT", "Delivery %", ...headers12],
    ...sampleRows,
  ];

  const ws = XLSX.utils.aoa_to_sheet(aoa);
  ws["!cols"] = [{ wch: 30 }, { wch: 8 }, { wch: 11 }, ...headers12.map(() => ({ wch: 11 }))];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Expenses import");
  const out = XLSX.write(wb, { bookType: "xlsx", type: "array" });
  return new Blob([out], {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  });
}
