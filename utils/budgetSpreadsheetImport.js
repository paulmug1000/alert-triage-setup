/**
 * Client-side budget spreadsheet parser and template builder.
 * Converts uploaded .xlsx / .xls / .csv rows into a normalized 12-month FY import
 * payload ready for /api/pma/budget (action: "import_budget_spreadsheet").
 */

const MONTH_NAME_MAP = {
  jan: 0,
  january: 0,
  feb: 1,
  february: 1,
  mar: 2,
  march: 2,
  apr: 3,
  april: 3,
  may: 4,
  jun: 5,
  june: 5,
  jul: 6,
  july: 6,
  aug: 7,
  august: 7,
  sep: 8,
  sept: 8,
  september: 8,
  oct: 9,
  october: 9,
  nov: 10,
  november: 10,
  dec: 11,
  december: 11,
};

const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export const BUDGET_IMPORT_SECTION_OPTIONS = [
  { value: "expense", label: "Other expense" },
  { value: "contractor", label: "Contractor" },
  { value: "overview_revenue", label: "Overview — revenue" },
  { value: "overview_direct_costs", label: "Overview — direct costs" },
  { value: "dividends", label: "Dividends in lieu of salary" },
  { value: "ignore", label: "Ignore row" },
];

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

export function normalizeMatchKey(val) {
  return String(val ?? "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

/**
 * Parse a spreadsheet header cell (string, Date, or Excel serial) into { year, monthIdx, isoYm, shortLabel }.
 * Returns null if the cell does not look like a month column header.
 */
export function parseSpreadsheetMonthHeader(raw) {
  if (raw === null || raw === undefined || raw === "") return null;

  if (raw instanceof Date && !Number.isNaN(raw.getTime())) {
    const yr = raw.getFullYear();
    const mIdx = raw.getMonth();
    return {
      year: yr,
      monthIdx: mIdx,
      isoYm: `${yr}-${String(mIdx + 1).padStart(2, "0")}`,
      shortLabel: `${SHORT_MONTHS[mIdx]} ${String(yr).slice(-2)}`,
    };
  }

  // Excel serial date (roughly years 1990..2100)
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 32874 && raw <= 73050) {
    const dt = new Date(Math.round((raw - 25569) * 86400 * 1000));
    if (!Number.isNaN(dt.getTime())) {
      const yr = dt.getUTCFullYear();
      const mIdx = dt.getUTCMonth();
      return {
        year: yr,
        monthIdx: mIdx,
        isoYm: `${yr}-${String(mIdx + 1).padStart(2, "0")}`,
        shortLabel: `${SHORT_MONTHS[mIdx]} ${String(yr).slice(-2)}`,
      };
    }
  }

  const s = String(raw).trim();
  if (!s) return null;

  // Numeric Excel serial passed as string
  if (/^\d{5}$/.test(s)) {
    const serial = parseInt(s, 10);
    if (serial >= 32874 && serial <= 73050) {
      return parseSpreadsheetMonthHeader(serial);
    }
  }

  // ISO YYYY-MM or YYYY-MM-DD
  let m = s.match(/^(\d{4})[-/](\d{1,2})(?:[-/]\d{1,2})?$/);
  if (m) {
    const yr = parseInt(m[1], 10);
    const mIdx = parseInt(m[2], 10) - 1;
    if (mIdx >= 0 && mIdx <= 11) {
      return {
        year: yr,
        monthIdx: mIdx,
        isoYm: `${yr}-${String(mIdx + 1).padStart(2, "0")}`,
        shortLabel: `${SHORT_MONTHS[mIdx]} ${String(yr).slice(-2)}`,
      };
    }
  }

  // MMM YY / MMM-YY / MMMM YYYY / MMM 'YY
  m = s.match(/^([A-Za-z]+)[\s\-/'’]+(\d{2,4})$/);
  if (m) {
    const mIdx = MONTH_NAME_MAP[m[1].toLowerCase()];
    if (mIdx !== undefined) {
      let yr = parseInt(m[2], 10);
      if (yr < 100) yr += yr <= 69 ? 2000 : 1900;
      return {
        year: yr,
        monthIdx: mIdx,
        isoYm: `${yr}-${String(mIdx + 1).padStart(2, "0")}`,
        shortLabel: `${SHORT_MONTHS[mIdx]} ${String(yr).slice(-2)}`,
      };
    }
  }

  // MM/YYYY or MM-YYYY or DD/MM/YYYY
  m = s.match(/^(?:(\d{1,2})[/\-])?(\d{1,2})[/\-](\d{4})$/);
  if (m) {
    const mIdx = parseInt(m[2], 10) - 1;
    const yr = parseInt(m[3], 10);
    if (mIdx >= 0 && mIdx <= 11 && yr >= 2000 && yr <= 2100) {
      return {
        year: yr,
        monthIdx: mIdx,
        isoYm: `${yr}-${String(mIdx + 1).padStart(2, "0")}`,
        shortLabel: `${SHORT_MONTHS[mIdx]} ${String(yr).slice(-2)}`,
      };
    }
  }

  // Generic Month 1..12 placeholder (year-agnostic)
  m = s.match(/^(?:month|m)[\s\-_]*(\d{1,2})$/i);
  if (m) {
    const num = parseInt(m[1], 10);
    if (num >= 1 && num <= 12) {
      return {
        year: null,
        monthIdx: num - 1,
        isoYm: null,
        genericMonthSlot: num - 1,
        shortLabel: `Month ${num}`,
      };
    }
  }

  return null;
}

export function parseBudgetAmountCell(raw) {
  if (raw === null || raw === undefined) return { provided: false, value: 0 };
  if (typeof raw === "number") {
    return Number.isFinite(raw) ? { provided: true, value: round2(raw) } : { provided: false, value: 0 };
  }
  const s = String(raw).trim();
  if (!s || s === "-" || s === "—" || s === "£-" || s === "$-" || s === "€-") {
    return { provided: false, value: 0 };
  }
  const isParenNeg = s.startsWith("(") && s.endsWith(")");
  const cleaned = s.replace(/[£$€,\s()%]/g, "");
  if (!cleaned) return { provided: false, value: 0 };
  const num = parseFloat(cleaned);
  if (!Number.isFinite(num)) return { provided: false, value: 0 };
  return {
    provided: true,
    value: round2(isParenNeg ? -Math.abs(num) : num),
  };
}

export function parseBudgetPercentCell(raw) {
  if (raw === null || raw === undefined || String(raw).trim() === "") return null;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    const pct = raw > 0 && raw <= 1 ? raw * 100 : raw;
    return Math.max(0, Math.min(100, round2(pct)));
  }
  const s = String(raw).trim();
  const hasPct = s.includes("%");
  const num = parseFloat(s.replace(/[%\s,]/g, ""));
  if (!Number.isFinite(num)) return null;
  const pct = !hasPct && num > 0 && num <= 1 ? num * 100 : num;
  return Math.max(0, Math.min(100, round2(pct)));
}

function isSummaryOrTotalLabel(labelNorm) {
  if (!labelNorm) return true;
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

function detectSectionFromText(raw) {
  const norm = normalizeMatchKey(raw);
  if (!norm) return null;
  if (/^(overview|top[- ]level|revenue & direct costs?|income & direct costs?|p&l summary)$/.test(norm)) {
    return "overview";
  }
  if (/^(contractors?|subcontractors?|direct\s+contractors?|freelancers?)$/.test(norm)) {
    return "contractor";
  }
  if (/^(dividends?|div in lieu.*|dividends in lieu.*)$/.test(norm)) {
    return "dividends";
  }
  if (/^(salaries|payroll|staff costs?|employees?|wages & salaries)$/.test(norm)) {
    return "salary";
  }
  if (/^(other\s+expenses?|overheads?|operating\s+expenses?|expenses?)$/.test(norm)) {
    return "expense";
  }
  return null;
}

function classifyRowSection({ label, explicitSectionRaw, currentSectionHeading, contractorKeySet, expenseKeySet }) {
  const normLabel = normalizeMatchKey(label);
  if (isSummaryOrTotalLabel(normLabel)) return "ignore";

  const explicitNorm = normalizeMatchKey(explicitSectionRaw);
  if (explicitNorm) {
    if (explicitNorm.includes("ignore") || explicitNorm.includes("skip")) return "ignore";
    if (explicitNorm.includes("revenue") || explicitNorm.includes("income") || explicitNorm.includes("turnover")) {
      return "overview_revenue";
    }
    if (explicitNorm.includes("direct cost") || explicitNorm.includes("cost of sale") || explicitNorm === "cos") {
      return "overview_direct_costs";
    }
    if (explicitNorm.includes("dividend")) return "dividends";
    if (explicitNorm.includes("contractor") || explicitNorm.includes("subcontractor")) return "contractor";
    if (explicitNorm.includes("expense") || explicitNorm.includes("overhead")) return "expense";
    if (explicitNorm.includes("salary") || explicitNorm.includes("salaries") || explicitNorm.includes("payroll")) {
      return "salary";
    }
  }

  if (
    /^(revenue(\s+target)?|budgeted?\s+revenue|income(\s+target)?|turnover(\s+target)?|sales(\s+target)?)$/.test(
      normLabel
    )
  ) {
    return "overview_revenue";
  }
  if (
    /^(direct\s*costs?(\s+target)?|budgeted?\s+direct\s*costs?|pass[- ]?through(\s+costs?)?|cost\s+of\s+sales(\s+target)?)$/.test(
      normLabel
    )
  ) {
    return "overview_direct_costs";
  }
  if (/^(dividends?(\s+in\s+lieu(\s+of\s+salary)?)?|div\s+in\s+lieu.*)$/.test(normLabel)) {
    return "dividends";
  }

  if (currentSectionHeading === "contractor") return "contractor";
  if (currentSectionHeading === "expense") return "expense";
  if (currentSectionHeading === "dividends") return "dividends";
  if (currentSectionHeading === "salary") return "salary";

  if (contractorKeySet.has(normLabel)) return "contractor";
  if (expenseKeySet.has(normLabel)) return "expense";

  return "expense";
}

/**
 * Parse a 2D array of spreadsheet cells (e.g. from SheetJS `sheet_to_json(..., { header: 1, raw: true })`)
 * into normalized FY items and preview diagnostics.
 */
export function parseBudgetSpreadsheetRows(
  rows = [],
  {
    fyMonthLabels = [],
    existingExpenseCategories = [],
    existingContractors = [],
  } = {}
) {
  const warnings = [];
  if (!Array.isArray(rows) || rows.length === 0) {
    return {
      detectedHeaderRow: -1,
      matchedMonths: [],
      warnings: ["The selected worksheet appears to be empty."],
      items: [],
      stats: { totalRowsScanned: 0, matchedMonthsCount: 0, importableCount: 0 },
    };
  }

  const fyParsedHeaders = (fyMonthLabels || []).map((lbl, idx) => ({
    fySlotIdx: idx,
    label: String(lbl || `Month ${idx + 1}`),
    parsed: parseSpreadsheetMonthHeader(lbl),
  }));
  const fySlotByIsoYm = new Map();
  const fySlotByShort = new Map();
  fyParsedHeaders.forEach((entry) => {
    if (entry.parsed?.isoYm) fySlotByIsoYm.set(entry.parsed.isoYm, entry.fySlotIdx);
    if (entry.parsed?.shortLabel) fySlotByShort.set(normalizeMatchKey(entry.parsed.shortLabel), entry.fySlotIdx);
    fySlotByShort.set(normalizeMatchKey(entry.label), entry.fySlotIdx);
  });

  // 1. Scan first 25 rows for header row with >= 3 month headers
  let headerRowIdx = -1;
  let monthColumnMap = []; // [{ colIdx, fySlotIdx, headerText }]
  let labelColIdx = 0;
  let sectionColIdx = -1;
  let delPctColIdx = -1;

  const scanLimit = Math.min(rows.length, 25);
  for (let r = 0; r < scanLimit; r++) {
    const row = Array.isArray(rows[r]) ? rows[r] : [];
    const parsedCols = [];
    for (let c = 0; c < row.length; c++) {
      const p = parseSpreadsheetMonthHeader(row[c]);
      if (p) {
        parsedCols.push({ colIdx: c, parsed: p, raw: row[c] });
      }
    }
    if (parsedCols.length < 3) continue;

    // Try mapping to FY months by isoYm/shortLabel first; fallback to sequential Month 1..12 order
    const mapped = [];
    const usedSlots = new Set();
    let directHits = 0;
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
      if (Number.isInteger(slot) && slot >= 0 && slot < 12 && !usedSlots.has(slot)) {
        usedSlots.add(slot);
        mapped.push({
          colIdx: pc.colIdx,
          fySlotIdx: slot,
          headerText: pc.parsed.shortLabel || String(pc.raw || ""),
        });
      }
    }

    if (directHits === 0 && parsedCols.length >= 3) {
      mapped.length = 0;
      const limit = Math.min(12, parsedCols.length);
      for (let i = 0; i < limit; i++) {
        mapped.push({
          colIdx: parsedCols[i].colIdx,
          fySlotIdx: i,
          headerText: parsedCols[i].parsed.shortLabel || String(parsedCols[i].raw || ""),
        });
      }
      if (fyMonthLabels.length > 0) {
        warnings.push(
          "Month column headers did not match the selected financial year dates directly; mapped left-to-right into Months 1–" +
            limit +
            "."
        );
      }
    }

    if (mapped.length >= 3) {
      headerRowIdx = r;
      monthColumnMap = mapped;
      const monthColSet = new Set(parsedCols.map((pc) => pc.colIdx));
      const firstMonthCol = Math.min(...parsedCols.map((pc) => pc.colIdx));

      // Detect Section, Delivery %, and Category/Line item columns before the first month column
      for (let c = 0; c < Math.min(row.length, firstMonthCol + 1); c++) {
        if (monthColSet.has(c)) continue;
        const hNorm = normalizeMatchKey(row[c]);
        if (/^(section|group|type|category type)$/.test(hNorm)) {
          sectionColIdx = c;
        } else if (/^(del\s*%|delivery\s*%|delivery\s*pct|delivery\s*percentage)$/.test(hNorm)) {
          delPctColIdx = c;
        } else if (
          /^(category|line item|item|description|name|expense|account|contractor|cost category)$/.test(hNorm)
        ) {
          labelColIdx = c;
        }
      }
      if (sectionColIdx === labelColIdx && firstMonthCol >= 2) {
        labelColIdx = sectionColIdx === 0 ? 1 : 0;
      }
      break;
    }
  }

  if (headerRowIdx === -1 || monthColumnMap.length < 3) {
    return {
      detectedHeaderRow: -1,
      matchedMonths: [],
      warnings: [
        "Could not detect a header row with at least 3 month columns (e.g. Apr 26, May 26, Jun 26 or 2026-04).",
      ],
      items: [],
      stats: { totalRowsScanned: rows.length, matchedMonthsCount: 0, importableCount: 0 },
    };
  }

  const contractorKeySet = new Set((existingContractors || []).map((n) => normalizeMatchKey(n)).filter(Boolean));
  const expenseKeySet = new Set((existingExpenseCategories || []).map((n) => normalizeMatchKey(n)).filter(Boolean));

  const items = [];
  let currentSectionHeading = null;
  let salariesSkippedCount = 0;

  for (let r = headerRowIdx + 1; r < rows.length; r++) {
    const row = Array.isArray(rows[r]) ? rows[r] : [];
    const rawLabel = String(row[labelColIdx] ?? "").trim();
    const rawSectionCol = sectionColIdx >= 0 ? String(row[sectionColIdx] ?? "").trim() : "";

    // Check if row is a standalone section header (no month numbers)
    const months = new Array(12).fill(0);
    let hasAnyProvided = false;
    let hasNonZero = false;
    for (const mc of monthColumnMap) {
      const res = parseBudgetAmountCell(row[mc.colIdx]);
      if (res.provided) {
        hasAnyProvided = true;
        months[mc.fySlotIdx] = res.value;
        if (Math.abs(res.value) > 0.004) hasNonZero = true;
      }
    }

    if (!rawLabel && !hasAnyProvided) continue;

    // Detect standalone section header rows like "Other expenses" or "Contractors"
    if (rawLabel && !hasAnyProvided) {
      const heading = detectSectionFromText(rawLabel);
      if (heading) {
        currentSectionHeading = heading;
        continue;
      }
    }
    if (!rawLabel) continue;

    const section = classifyRowSection({
      label: rawLabel,
      explicitSectionRaw: rawSectionCol,
      currentSectionHeading,
      contractorKeySet,
      expenseKeySet,
    });

    if (section === "ignore") continue;
    if (section === "salary") {
      salariesSkippedCount += 1;
      continue;
    }

    const delPctParsed = delPctColIdx >= 0 ? parseBudgetPercentCell(row[delPctColIdx]) : null;
    const defaultDelPct =
      delPctParsed !== null
        ? delPctParsed
        : section === "contractor"
          ? 100
          : section === "dividends"
            ? 0
            : 0;

    const total = round2(months.reduce((s, n) => s + (Number(n) || 0), 0));
    const isMatchedExisting =
      (section === "contractor" && contractorKeySet.has(normalizeMatchKey(rawLabel))) ||
      (section === "expense" && expenseKeySet.has(normalizeMatchKey(rawLabel)));

    items.push({
      id: `imp-${r}`,
      sourceRowIndex: r + 1,
      section,
      name: rawLabel,
      deliveryPct: defaultDelPct,
      hasDeliveryPctColumn: delPctParsed !== null,
      months,
      total,
      hasNonZero,
      included: hasNonZero || isMatchedExisting || hasAnyProvided,
      matchedExisting: isMatchedExisting,
    });
  }

  if (salariesSkippedCount > 0) {
    warnings.push(
      `Skipped ${salariesSkippedCount} salary row${salariesSkippedCount === 1 ? "" : "s"} because budget salaries are calculated automatically from employee pay and tax rules.`
    );
  }

  const contractorCount = items.filter((i) => i.included && i.section === "contractor").length;
  if (contractorCount > 15) {
    warnings.push(`Up to 15 contractor rows are supported (${contractorCount} detected). Extra contractors may be truncated.`);
  }
  const expenseCount = items.filter((i) => i.included && i.section === "expense").length;
  if (expenseCount > 103) {
    warnings.push(`Up to 103 expense categories are supported (${expenseCount} detected).`);
  }

  return {
    detectedHeaderRow: headerRowIdx + 1,
    matchedMonths: monthColumnMap.map((m) => ({
      fySlotIdx: m.fySlotIdx,
      headerText: m.headerText,
      targetLabel: fyMonthLabels[m.fySlotIdx] || `Month ${m.fySlotIdx + 1}`,
    })),
    warnings,
    items,
    stats: {
      totalRowsScanned: rows.length,
      matchedMonthsCount: monthColumnMap.length,
      importableCount: items.filter((i) => i.included).length,
    },
  };
}

/**
 * Parse an .xlsx / .xls / .csv ArrayBuffer using SheetJS cleanly in the browser.
 */
export async function parseBudgetWorkbookBuffer(arrayBuffer, { sheetName = null, ...options } = {}) {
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
    throw new Error("The workbook contains no readable sheets.");
  }
  const selectedSheet = sheetName && sheetNames.includes(sheetName) ? sheetName : sheetNames[0];
  const worksheet = workbook.Sheets[selectedSheet];
  const rows = XLSX.utils.sheet_to_json(worksheet, { header: 1, raw: true, defval: "" });
  const parsed = parseBudgetSpreadsheetRows(rows, options);
  return { sheetNames, selectedSheet, parsed };
}

/**
 * Generate a ready-to-fill .xlsx budget import template Blob for the selected FY.
 */
export async function buildBudgetImportTemplateBlob(fyLabel = "FY", monthLabels = []) {
  const xlsxMod = /** @type {any} */ (await import("xlsx"));
  const XLSX = xlsxMod?.default?.read ? xlsxMod.default : xlsxMod;
  const headers12 =
    Array.isArray(monthLabels) && monthLabels.length === 12
      ? monthLabels
      : Array.from({ length: 12 }, (_, idx) => `Month ${idx + 1}`);

  const zeros = () => new Array(12).fill(0);
  const aoa = [
    [`Pulse Budget Import Template (${fyLabel})`],
    ["Section", "Line item", "Delivery %", ...headers12],
    ["Overview — revenue", "Revenue target", "", ...zeros()],
    ["Overview — direct costs", "Direct costs", "", ...zeros()],
    ["Dividends", "Dividends in lieu of salary", 0, ...zeros()],
    ["Contractor", "Example contractor", 100, ...zeros()],
    ["Other expense", "Software & subscriptions", 0, ...zeros()],
    ["Other expense", "Marketing & events", 0, ...zeros()],
    ["Other expense", "Rent & office", 0, ...zeros()],
  ];

  const ws = XLSX.utils.aoa_to_sheet(aoa);
  ws["!cols"] = [{ wch: 24 }, { wch: 28 }, { wch: 11 }, ...headers12.map(() => ({ wch: 11 }))];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Budget import");
  const out = XLSX.write(wb, { bookType: "xlsx", type: "array" });
  return new Blob([out], {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  });
}
